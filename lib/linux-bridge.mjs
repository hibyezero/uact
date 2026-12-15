import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  INTERNAL_ALLOWED_ROOT_SYM,
  resolveAllowedAppPath,
  validateScreenshotOutPath,
} from './config.mjs';
import { formatDesktopSnapshot } from './win-bridge.mjs';

export class LinuxBridgeError extends Error {
  constructor(code, message, { status = 500, retry = 'unsafe', details = null } = {}) {
    super(message);
    this.name = 'LinuxBridgeError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.details = details;
  }
}

export const ATSPI_SNAP_SCRIPT = `
import json, sys
try:
    import pyatspi
except Exception as e:
    print(json.dumps({"ok": False, "error": "pyatspi_unavailable", "detail": str(e)}))
    sys.exit(0)

wid_arg = sys.argv[1] if len(sys.argv) > 1 else ""
title_hint = sys.argv[2] if len(sys.argv) > 2 else ""
max_nodes = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3].isdigit() else 400
target_pid = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4].isdigit() else 0

def safe_str(val):
    return "" if val is None else str(val)

def get_pid(obj):
    try:
        if hasattr(obj, "get_process_id"):
            val = int(obj.get_process_id())
            return val if val > 0 else 0
    except Exception:
        pass
    return 0

def pick_window(desktop):
    candidates = []
    for app in desktop:
        if app is None:
            continue
        app_name = safe_str(getattr(app, "name", ""))
        app_pid = get_pid(app)
        for win in app:
            if win is None:
                continue
            w_name = safe_str(getattr(win, "name", ""))
            w_pid = get_pid(win) or app_pid
            candidates.append((app_name, win, w_name, w_pid))

    hint_low = title_hint.lower() if title_hint else ""

    # 1. Strict match: target_pid + title_hint
    if target_pid > 0 and title_hint:
        for app_name, win, w_name, w_pid in candidates:
            if w_pid == target_pid and w_name == title_hint:
                return app_name, win
        for app_name, win, w_name, w_pid in candidates:
            if w_pid == target_pid and hint_low in w_name.lower():
                return app_name, win

    # 2. Match by target_pid
    if target_pid > 0:
        for app_name, win, w_name, w_pid in candidates:
            if w_pid == target_pid and w_name:
                return app_name, win
        for app_name, win, w_name, w_pid in candidates:
            if w_pid == target_pid:
                return app_name, win

    # 3. Match by title_hint
    if title_hint:
        for app_name, win, w_name, w_pid in candidates:
            if w_name == title_hint:
                return app_name, win
        for app_name, win, w_name, w_pid in candidates:
            if hint_low in w_name.lower():
                return app_name, win

    # Never fall back to unrelated candidates[0] (cross-window leakage guard)
    return "", None

desktop = pyatspi.Registry.getDesktop(0)
app_name, root = pick_window(desktop)
if root is None:
    print(json.dumps({"ok": False, "error": "window_not_found", "detail": "No accessible window matched target_pid or title_hint"}))
    sys.exit(0)

pw_role_const = getattr(pyatspi, "ROLE_PASSWORD_TEXT", None)
nodes = []
queue = [(root, 0, "0")]
while queue and len(nodes) < max_nodes:
    acc, depth, rpath = queue.pop(0)
    if acc is None or depth > 16:
        continue
    role_enum = None
    try:
        role_enum = acc.getRole()
    except Exception:
        role_enum = None
    role_failed = False
    try:
        role = safe_str(acc.getRoleName()).strip().lower().replace(" ", "-")
    except Exception:
        role = "unknown"
        role_failed = True
    try:
        name = safe_str(acc.name)
    except Exception:
        name = ""

    is_pw = False
    if pw_role_const is not None and role_enum == pw_role_const:
        is_pw = True
    if not is_pw and ("password" in role):
        is_pw = True
    if not is_pw:
        try:
            attrs = acc.getAttributes() if hasattr(acc, "getAttributes") else []
            for attr in (attrs or []):
                a_low = safe_str(attr).strip().lower()
                if a_low in ("text-input-type:password", "input-type:password"):
                    is_pw = True
                    break
        except Exception:
            pass

    val = ""
    if is_pw:
        role = "password-text"
        val = "[REDACTED]"
    elif not role_failed:
        try:
            ti = acc.queryText()
            char_cnt = min(ti.characterCount, 200)
            if char_cnt > 0:
                val = safe_str(ti.getText(0, char_cnt))
        except Exception:
            try:
                vi = acc.queryValue()
                val = safe_str(vi.currentValue)
            except Exception:
                val = ""
    enabled = True
    focusable = False
    offscreen = False
    toggle_state = ""
    try:
        st = acc.getState()
        enabled = st.contains(pyatspi.STATE_ENABLED) if hasattr(pyatspi, "STATE_ENABLED") else True
        focusable = st.contains(pyatspi.STATE_FOCUSABLE) if hasattr(pyatspi, "STATE_FOCUSABLE") else False
        showing = st.contains(pyatspi.STATE_SHOWING) if hasattr(pyatspi, "STATE_SHOWING") else True
        offscreen = not showing
        if st.contains(pyatspi.STATE_CHECKED):
            toggle_state = "checked"
    except Exception:
        pass
    bounds = None
    try:
        ci = acc.queryComponent()
        ext = ci.getExtents(pyatspi.DESKTOP_COORDS)
        if ext.width > 0 and ext.height > 0:
            bounds = {"x": int(ext.x), "y": int(ext.y), "width": int(ext.width), "height": int(ext.height)}
    except Exception:
        pass
    nodes.append({
        "idx": len(nodes),
        "depth": depth,
        "role": role,
        "name": name,
        "value": val,
        "isPassword": bool(is_pw),
        "enabled": bool(enabled),
        "focusable": bool(focusable),
        "offscreen": bool(offscreen),
        "toggleState": toggle_state,
        "runtimeId": rpath,
        "bounds": bounds,
    })
    try:
        cnt = acc.childCount
        for ci in range(min(cnt, 100)):
            queue.append((acc[ci], depth + 1, f"{rpath}.{ci}"))
    except Exception:
        pass

print(json.dumps({"ok": True, "title": safe_str(getattr(root, "name", "")), "app": app_name, "nodes": nodes}))
`.trim();

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function defaultExecFileAsync(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    cp.execFile(
      file,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: opts.timeout || 10_000,
        env: opts.env || process.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      },
    );
  });
}

export function whichTool(
  name,
  env = process.env,
  existsFn = null,
  { accessFn = fs.accessSync, statFn = fs.statSync } = {},
) {
  if (typeof name !== 'string' || !name.trim() || /[\\/\0]/.test(name)) return null;
  const pathEnv = String(env?.PATH || '');
  const rawDirs = [
    ...pathEnv.split(':'),
    '/usr/bin',
    '/usr/local/bin',
    '/bin',
    '/snap/bin',
  ];
  const useCustomExists = typeof existsFn === 'function' && existsFn !== fs.existsSync;
  const seen = new Set();
  for (const rawDir of rawDirs) {
    const dir = String(rawDir || '').trim();
    if (!dir || !path.posix.isAbsolute(dir) || dir.includes('\0') || dir.split('/').includes('..')) {
      continue;
    }
    const normDir = path.posix.normalize(dir);
    if (seen.has(normDir)) continue;
    seen.add(normDir);
    const full = path.posix.join(normDir, name);
    if (useCustomExists) {
      if (existsFn(full)) return full;
      continue;
    }
    try {
      accessFn(full, fs.constants.X_OK);
      const st = statFn(full);
      if (st && typeof st.isDirectory === 'function' && !st.isDirectory()) {
        return full;
      }
    } catch {
      // Not executable, missing, or inaccessible
    }
  }
  return null;
}

export function detectLinuxSession({
  env = process.env,
  platform = process.platform,
  existsFn = null,
  accessFn = fs.accessSync,
  statFn = fs.statSync,
} = {}) {
  const display = typeof env?.DISPLAY === 'string' ? env.DISPLAY.trim() : '';
  const waylandDisplay = typeof env?.WAYLAND_DISPLAY === 'string' ? env.WAYLAND_DISPLAY.trim() : '';
  const xdgSessionType = typeof env?.XDG_SESSION_TYPE === 'string' ? env.XDG_SESSION_TYPE.trim().toLowerCase() : '';

  const toolOpts = { accessFn, statFn };
  const tools = {
    wmctrl: whichTool('wmctrl', env, existsFn, toolOpts),
    xdotool: whichTool('xdotool', env, existsFn, toolOpts),
    ydotool: whichTool('ydotool', env, existsFn, toolOpts),
    scrot: whichTool('scrot', env, existsFn, toolOpts),
    import: whichTool('import', env, existsFn, toolOpts),
    gnomeScreenshot: whichTool('gnome-screenshot', env, existsFn, toolOpts),
    grim: whichTool('grim', env, existsFn, toolOpts),
    python3: whichTool('python3', env, existsFn, toolOpts),
  };

  if (platform !== 'linux') {
    return {
      platform,
      hasDisplay: false,
      sessionType: 'unsupported',
      reason: 'non_linux_host',
      xwayland: false,
      tools,
      missingTools: [],
    };
  }

  if (!display && !waylandDisplay) {
    return {
      platform: 'linux',
      hasDisplay: false,
      sessionType: 'headless',
      reason: 'no_display',
      xwayland: false,
      tools,
      missingTools: [],
    };
  }

  let sessionType = 'x11';
  if (xdgSessionType === 'wayland' || (waylandDisplay && xdgSessionType !== 'x11')) {
    sessionType = 'wayland';
  } else if (xdgSessionType === 'x11' || display) {
    sessionType = 'x11';
  }

  const missingTools = [];
  if (sessionType === 'x11') {
    if (!tools.wmctrl && !tools.xdotool) missingTools.push('wmctrl');
    if (!tools.xdotool) missingTools.push('xdotool');
    if (!tools.scrot && !tools.import && !tools.gnomeScreenshot) missingTools.push('scrot');
  } else if (sessionType === 'wayland') {
    if (!tools.ydotool) missingTools.push('ydotool');
    if (!tools.grim && !tools.gnomeScreenshot) missingTools.push('grim');
  }

  return {
    platform: 'linux',
    hasDisplay: true,
    sessionType,
    reason: null,
    xwayland: Boolean(display),
    tools,
    missingTools,
  };
}

export function parseWmctrlOutput(stdout, { readCommFn = null } = {}) {
  const lines = String(stdout || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const windows = [];
  const lineRe = /^(0x[0-9a-fA-F]+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)\s+\S+\s*(.*)$/;

  for (const line of lines) {
    const m = lineRe.exec(line.trim());
    if (!m) continue;
    const wid = m[1].toLowerCase();
    const desktop = Number.parseInt(m[2], 10);
    const pid = Number.parseInt(m[3], 10);
    const x = Number.parseInt(m[4], 10);
    const y = Number.parseInt(m[5], 10);
    const width = Number.parseInt(m[6], 10);
    const height = Number.parseInt(m[7], 10);
    const title = (m[8] || '').trim();

    let app = '';
    if (pid > 0) {
      if (typeof readCommFn === 'function') {
        app = String(readCommFn(pid) || '').trim();
      } else {
        try {
          app = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
        } catch {}
      }
    }

    windows.push({
      target: `lin:${wid}`,
      pid,
      windowId: wid,
      desktop,
      title,
      app,
      onScreen: desktop >= -1 && width > 0 && height > 0,
      bounds: { x, y, width, height },
    });
  }
  return windows;
}

export function redactAtSpiNodes(nodes) {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((n) => {
    if (!n || typeof n !== 'object') return n;
    const role = String(n.role || '');
    const isPassword = Boolean(n.isPassword || n.protected || /password[-_\s]?text/i.test(role));
    return {
      ...n,
      role: isPassword ? 'password-text' : role,
      value: isPassword ? '[REDACTED]' : (n.value ?? ''),
      ...(isPassword ? { isPassword: true, protected: true } : {}),
    };
  });
}

export function formatLinuxSnapshot(raw, opts = {}) {
  const redactedRaw = {
    ...raw,
    nodes: redactAtSpiNodes(raw?.nodes || []),
  };
  return formatDesktopSnapshot(redactedRaw, {
    ...opts,
    tokenPrefix: opts.tokenPrefix || 'l',
  });
}

const XDOTOOL_KEY_MAP = Object.freeze({
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  space: 'space',
  ' ': 'space',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pagedown: 'Next',
  insert: 'Insert',
  control: 'ctrl',
  ctrl: 'ctrl',
  shift: 'shift',
  alt: 'alt',
  meta: 'super',
  super: 'super',
  win: 'super',
});

export function mapKeyNameToXdotool(key) {
  const clean = String(key || '').trim();
  if (!clean || /[\r\n\0]/.test(clean)) {
    throw new LinuxBridgeError('invalid_args', `Invalid key name: ${JSON.stringify(key)}`, { status: 400, retry: 'safe' });
  }
  const lower = clean.toLowerCase();
  if (XDOTOOL_KEY_MAP[lower]) return XDOTOOL_KEY_MAP[lower];
  if (/^[fF](\d{1,2})$/.test(clean)) return `F${clean.slice(1)}`;
  if (/^[A-Za-z0-9_]+$/.test(clean)) return clean;
  throw new LinuxBridgeError('invalid_args', `Unsupported X11 key name: ${clean}`, { status: 400, retry: 'safe' });
}

// Linux input-event-codes.h keycodes for ydotool
const YDOTOOL_KEYCODE_MAP = Object.freeze({
  escape: 1,
  esc: 1,
  '1': 2, '2': 3, '3': 4, '4': 5, '5': 6, '6': 7, '7': 8, '8': 9, '9': 10, '0': 11,
  minus: 12,
  equal: 13,
  backspace: 14,
  tab: 15,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  enter: 28,
  return: 28,
  control: 29,
  ctrl: 29,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  shift: 42,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
  alt: 56,
  space: 57,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
  home: 102,
  up: 103,
  arrowup: 103,
  pageup: 104,
  left: 105,
  arrowleft: 105,
  right: 106,
  arrowright: 106,
  end: 107,
  down: 108,
  arrowdown: 108,
  pagedown: 109,
  insert: 110,
  delete: 111,
  del: 111,
  meta: 125,
  super: 125,
  win: 125,
});

export function mapKeyNameToYdotool(key) {
  const clean = String(key || '').trim();
  if (!clean || /[\r\n\0]/.test(clean)) {
    throw new LinuxBridgeError('invalid_args', `Invalid key name: ${JSON.stringify(key)}`, { status: 400, retry: 'safe' });
  }
  const code = YDOTOOL_KEYCODE_MAP[clean.toLowerCase()];
  if (!Number.isInteger(code)) {
    throw new LinuxBridgeError('invalid_args', `Unsupported Wayland ydotool key name: ${clean}`, { status: 400, retry: 'safe' });
  }
  return code;
}

export class LinuxBridge {
  constructor({
    env = process.env,
    enabled = true,
    platform = process.platform,
    execFileFn = defaultExecFileAsync,
    spawnFn = cp.spawn,
    existsFn = null,
    accessFn = fs.accessSync,
    statFn = fs.statSync,
    lstatFn = fs.lstatSync,
    realpathFn = fs.realpathSync,
    readCommFn = null,
  } = {}) {
    this.env = env;
    this.platform = platform;
    this.execFile = execFileFn;
    this.spawn = spawnFn;
    this.existsFn = typeof existsFn === 'function' ? existsFn : fs.existsSync;
    this.accessFn = accessFn;
    this.statFn = statFn;
    this.lstatFn = lstatFn;
    this.realpathFn = realpathFn;
    this.readCommFn = readCommFn;

    this.serverVersion = 'uact-linux-1.0';
    this.driverEpoch = 0;
    this.restartCount = 0;
    this.launchedPids = new Map();
    this.windowSnaps = new Map();
    this.windowRevisions = new Map();
    this.elementCoords = new Map(); // lockKey -> Map<token, { x, y, width, height, role, name }>

    this.requestedEnabled = Boolean(enabled);
    const detected = detectLinuxSession({
      env: this.env,
      platform: this.platform,
      existsFn,
      accessFn: this.accessFn,
      statFn: this.statFn,
    });
    this.sessionType = detected.sessionType;
    this.xwayland = detected.xwayland;
    this.tools = detected.tools;
    this.missingTools = detected.missingTools;
    this.hasPyatspi = null; // null until probed

    if (!this.requestedEnabled) {
      this.enabled = false;
      this.status = 'disabled';
      this.reason = 'browser_only';
      this.statusDetail = 'browser_only';
    } else if (!detected.hasDisplay) {
      this.enabled = false;
      this.status = 'disabled';
      this.reason = detected.reason || 'no_display';
      this.statusDetail = this.reason;
    } else {
      this.enabled = true;
      this.status = 'stopped';
      this.reason = null;
      this.statusDetail = null;
    }
  }

  async _probePyatspi() {
    if (this.hasPyatspi !== null) return this.hasPyatspi;
    if (!this.tools.python3) {
      this.hasPyatspi = false;
      return false;
    }
    try {
      await this.execFile(this.tools.python3, ['-c', 'import pyatspi; print("ok")'], {
        timeout: 3000,
        env: this.env,
      });
      this.hasPyatspi = true;
    } catch {
      this.hasPyatspi = false;
    }
    return this.hasPyatspi;
  }

  async start() {
    if (!this.enabled) {
      this.status = 'disabled';
      return {
        enabled: false,
        platform: this.platform,
        reason: this.reason,
        version: this.serverVersion,
        driverEpoch: this.driverEpoch,
      };
    }
    await this._probePyatspi();
    this.driverEpoch += 1;
    this.status = 'ready';
    this.statusDetail = null;
    return {
      enabled: true,
      platform: this.platform,
      sessionType: this.sessionType,
      version: this.serverVersion,
      driverEpoch: this.driverEpoch,
    };
  }

  async stop() {
    if (this.enabled) {
      this.status = 'stopped';
    }
  }

  health() {
    const base = {
      enabled: this.enabled,
      platform: this.platform,
      status: this.status,
      ...(this.reason ? { reason: this.reason } : {}),
      detail: this.statusDetail,
      sessionType: this.sessionType,
      version: this.serverVersion,
      driverEpoch: this.driverEpoch,
      restartCount: this.restartCount,
      ownedLaunchedPids: this.launchedPids.size,
      missingTools: this.missingTools,
      tools: {
        wmctrl: Boolean(this.tools.wmctrl),
        xdotool: Boolean(this.tools.xdotool),
        ydotool: Boolean(this.tools.ydotool),
        scrot: Boolean(this.tools.scrot),
        import: Boolean(this.tools.import),
        grim: Boolean(this.tools.grim),
        gnomeScreenshot: Boolean(this.tools.gnomeScreenshot),
        python3: Boolean(this.tools.python3),
        pyatspi: this.hasPyatspi,
      },
    };
    return base;
  }

  _assertEnabled() {
    if (!this.enabled) {
      throw new LinuxBridgeError(
        this.reason === 'no_display' ? 'no_display' : 'desktop_disabled',
        this.reason === 'no_display'
          ? 'Linux desktop channel disabled: no DISPLAY or WAYLAND_DISPLAY detected (headless mode)'
          : 'Desktop channel is disabled (--browser-only)',
        { status: 503, retry: 'safe' },
      );
    }
  }

  async listWindowsUnlocked(filter = {}, ctx = null) {
    if (!this.enabled) return [];

    let windows = [];
    if (this.tools.wmctrl) {
      try {
        const res = await this.execFile(this.tools.wmctrl, ['-lpG'], {
          timeout: Math.min(5000, ctx?.remainingMs?.() ?? 5000),
          env: this.env,
        });
        windows = parseWmctrlOutput(res.stdout, { readCommFn: this.readCommFn });
      } catch {
        windows = [];
      }
    } else if (this.tools.xdotool) {
      try {
        const res = await this.execFile(this.tools.xdotool, ['search', '--onlyvisible', '--name', '.*'], {
          timeout: Math.min(5000, ctx?.remainingMs?.() ?? 5000),
          env: this.env,
        });
        const wids = String(res.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 50);
        for (const wid of wids) {
          const [nameRes, pidRes, geomRes] = await Promise.all([
            this.execFile(this.tools.xdotool, ['getwindowname', wid], { timeout: 1500, env: this.env }).catch(() => ({ stdout: '' })),
            this.execFile(this.tools.xdotool, ['getwindowpid', wid], { timeout: 1500, env: this.env }).catch(() => ({ stdout: '0' })),
            this.execFile(this.tools.xdotool, ['getwindowgeometry', '--shell', wid], { timeout: 1500, env: this.env }).catch(() => ({ stdout: '' })),
          ]);
          const pid = Number.parseInt(String(pidRes.stdout || '0').trim(), 10) || 0;
          const xMatch = /X=(-?\d+)/.exec(geomRes.stdout || '');
          const yMatch = /Y=(-?\d+)/.exec(geomRes.stdout || '');
          const wMatch = /WIDTH=(\d+)/.exec(geomRes.stdout || '');
          const hMatch = /HEIGHT=(\d+)/.exec(geomRes.stdout || '');
          const width = wMatch ? Number.parseInt(wMatch[1], 10) : 0;
          const height = hMatch ? Number.parseInt(hMatch[1], 10) : 0;
          windows.push({
            target: `lin:${wid}`,
            pid,
            windowId: wid,
            desktop: 0,
            title: String(nameRes.stdout || '').trim(),
            app: '',
            onScreen: width > 0 && height > 0,
            bounds: {
              x: xMatch ? Number.parseInt(xMatch[1], 10) : 0,
              y: yMatch ? Number.parseInt(yMatch[1], 10) : 0,
              width,
              height,
            },
          });
        }
      } catch {
        windows = [];
      }
    }

    return windows.filter((w) => {
      if (filter?.app) {
        const needle = String(filter.app).toLowerCase();
        if (!w.app.toLowerCase().includes(needle) && !w.title.toLowerCase().includes(needle)) return false;
      }
      if (Number.isInteger(filter?.pid) && filter.pid > 0 && w.pid !== filter.pid) return false;
      if (filter?.onScreenOnly && !w.onScreen) return false;
      return true;
    });
  }

  async _findWindowMeta(target, ctx) {
    const wins = await this.listWindowsUnlocked({}, ctx).catch(() => []);
    const widNorm = String(target.windowId).toLowerCase();
    return wins.find((w) => {
      if (String(w.windowId).toLowerCase() === widNorm) return true;
      // Handle hex vs decimal match if X11
      if (/^0x/i.test(widNorm) && /^\d+$/.test(String(w.windowId))) {
        return Number.parseInt(widNorm, 16) === Number.parseInt(String(w.windowId), 10);
      }
      if (/^\d+$/.test(widNorm) && /^0x/i.test(String(w.windowId))) {
        return Number.parseInt(widNorm, 10) === Number.parseInt(String(w.windowId), 16);
      }
      return false;
    }) || null;
  }

  async _activateWindow(windowId, ctx) {
    if (!windowId || this.sessionType !== 'x11' || !this.tools.xdotool) return;
    await this.execFile(this.tools.xdotool, ['windowactivate', '--sync', String(windowId)], {
      timeout: Math.min(3000, ctx?.remainingMs?.() ?? 3000),
      env: this.env,
    }).catch(() => {});
  }

  async _captureScreenshot(windowId, outPath, { foreground = false, bounds = null } = {}, ctx = null) {
    const timeout = Math.min(8000, ctx?.remainingMs?.() ?? 8000);
    if (this.sessionType === 'wayland') {
      if (this.tools.grim) {
        const hasRegion = Boolean(bounds && bounds.width > 0 && bounds.height > 0);
        const args = hasRegion
          ? ['-g', `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`, outPath]
          : [outPath];
        await this.execFile(this.tools.grim, args, { timeout, env: this.env });
        const bytes = this._statFileSize(outPath);
        return {
          screenshotPath: outPath,
          screenshotBytes: bytes,
          method: hasRegion ? 'grim' : 'grim-fullscreen',
          isFullScreen: !hasRegion,
        };
      }
      if (this.tools.gnomeScreenshot) {
        await this.execFile(this.tools.gnomeScreenshot, ['-f', outPath], { timeout, env: this.env });
        return {
          screenshotPath: outPath,
          screenshotBytes: this._statFileSize(outPath),
          method: 'gnome-screenshot-fullscreen',
          isFullScreen: true,
        };
      }
      throw new LinuxBridgeError('missing_tool', 'No Wayland screenshot tool available (install grim or gnome-screenshot)', { status: 503, retry: 'safe' });
    }

    // X11 screenshot
    if (this.tools.import && windowId) {
      if (foreground) await this._activateWindow(windowId, ctx);
      await this.execFile(this.tools.import, ['-window', String(windowId), outPath], { timeout, env: this.env });
      return {
        screenshotPath: outPath,
        screenshotBytes: this._statFileSize(outPath),
        method: 'imagemagick-import',
        isFullScreen: false,
      };
    }
    if (this.tools.scrot) {
      if (windowId) await this._activateWindow(windowId, ctx);
      const args = windowId ? ['-u', '-o', outPath] : ['-o', outPath];
      await this.execFile(this.tools.scrot, args, { timeout, env: this.env });
      return {
        screenshotPath: outPath,
        screenshotBytes: this._statFileSize(outPath),
        method: windowId ? 'scrot' : 'scrot-fullscreen',
        isFullScreen: !windowId,
      };
    }
    if (this.tools.gnomeScreenshot) {
      if (windowId) await this._activateWindow(windowId, ctx);
      const args = windowId ? ['-w', '-f', outPath] : ['-f', outPath];
      await this.execFile(this.tools.gnomeScreenshot, args, { timeout, env: this.env });
      return {
        screenshotPath: outPath,
        screenshotBytes: this._statFileSize(outPath),
        method: windowId ? 'gnome-screenshot-window' : 'gnome-screenshot-fullscreen',
        isFullScreen: !windowId,
      };
    }
    throw new LinuxBridgeError('missing_tool', 'No X11 screenshot tool available (install scrot, imagemagick, or gnome-screenshot)', { status: 503, retry: 'safe' });
  }

  _statFileSize(p) {
    try {
      const st = this.statFn(p);
      return Number(st?.size || 0);
    } catch {
      return 0;
    }
  }

  async snapWindowUnlocked(target, opts = {}, ctx = null) {
    this._assertEnabled();

    let screenshotPath = '';
    if (opts?.screenshotPath) {
      const internalRoot = opts?.[INTERNAL_ALLOWED_ROOT_SYM];
      const check = validateScreenshotOutPath(opts.screenshotPath, this.env, {
        platform: this.platform,
        lstatSync: this.lstatFn,
        realpathSync: this.realpathFn,
        ...(internalRoot ? { internalExtraRoots: [internalRoot] } : {}),
      });
      if (!check.ok) {
        throw new LinuxBridgeError(check.code, check.message, {
          status: check.code === 'screenshot_path_forbidden' ? 403 : 400,
          retry: 'safe',
        });
      }
      screenshotPath = check.path;
    }

    const winMeta = await this._findWindowMeta(target, ctx);

    if (opts?.noSnap && screenshotPath) {
      const cap = await this._captureScreenshot(
        target.windowId,
        screenshotPath,
        { foreground: Boolean(opts?.foreground), bounds: winMeta?.bounds || null },
        ctx,
      );
      return {
        ok: true,
        target: target.raw,
        driverEpoch: this.driverEpoch,
        noSnap: true,
        screenshotPath: cap.screenshotPath,
        screenshotBytes: cap.screenshotBytes,
        captureMethod: cap.method,
        isFullScreen: Boolean(cap.isFullScreen),
      };
    }

    const rev = (this.windowRevisions.get(target.lockKey) || 0) + 1;
    this.windowRevisions.set(target.lockKey, rev);

    const maxEls = Number.isInteger(opts?.maxElements) ? Math.min(1200, Math.max(opts.maxElements * 2, 300)) : 400;
    let rawSnap = null;
    let degraded = false;
    let degradedReason = null;

    const pyatspiOk = await this._probePyatspi();
    if (pyatspiOk && this.tools.python3) {
      try {
        const res = await this.execFile(
          this.tools.python3,
          [
            '-c',
            ATSPI_SNAP_SCRIPT,
            String(target.windowId),
            String(winMeta?.title || ''),
            String(maxEls),
            String(winMeta?.pid || target.pid || 0),
          ],
          { timeout: Math.min(10_000, ctx?.remainingMs?.() ?? 10_000), env: this.env },
        );
        const parsed = JSON.parse(res.stdout || '{}');
        if (parsed.ok) {
          rawSnap = {
            revision: rev,
            title: parsed.title || winMeta?.title || '',
            nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
          };
        } else if (parsed.error === 'pyatspi_unavailable') {
          this.hasPyatspi = false;
          degraded = true;
          degradedReason = 'pyatspi_unavailable';
        } else {
          degraded = true;
          degradedReason = parsed.error || 'atspi_unavailable';
        }
      } catch {
        degraded = true;
        degradedReason = 'atspi_exec_failed';
      }
    } else {
      degraded = true;
      degradedReason = 'pyatspi_unavailable';
    }

    if (!rawSnap) {
      const b = winMeta?.bounds;
      const boundsStr = b ? `bounds=${b.x},${b.y},${b.width}x${b.height}` : 'bounds=unknown';
      rawSnap = {
        revision: rev,
        title: winMeta?.title || `Window ${target.windowId}`,
        nodes: [
          {
            idx: 0,
            depth: 0,
            role: 'frame',
            name: winMeta?.title || `Window ${target.windowId}`,
            value: `degraded=window_coordinate_fallback (${degradedReason}); ${boundsStr}`,
            enabled: true,
            focusable: true,
            offscreen: false,
            runtimeId: `win:${target.windowId}`,
            bounds: b || null,
          },
        ],
      };
    }

    // Cache element coordinates by token for follow-up click/fill by token
    const coordMap = new Map();
    for (const n of rawSnap.nodes) {
      if (n?.bounds && n.bounds.width > 0 && n.bounds.height > 0) {
        coordMap.set(`l${rev}:${n.idx}`, {
          bounds: n.bounds,
          x: Math.round(n.bounds.x + n.bounds.width / 2),
          y: Math.round(n.bounds.y + n.bounds.height / 2),
          role: n.role,
          name: n.name,
        });
      }
    }
    this.elementCoords.set(target.lockKey, coordMap);

    const history = this.windowSnaps.get(target.lockKey) || [];
    const built = formatLinuxSnapshot(rawSnap, {
      since: opts?.since || null,
      query: opts?.query || null,
      maxElements: Number.isInteger(opts?.maxElements) ? opts.maxElements : 250,
      tail: Boolean(opts?.tail),
      prevSnapshots: history,
      tokenPrefix: 'l',
    });
    history.push(built.snapRecord);
    if (history.length > 5) history.shift();
    this.windowSnaps.set(target.lockKey, history);

    let capture = null;
    if (screenshotPath) {
      capture = await this._captureScreenshot(
        target.windowId,
        screenshotPath,
        { foreground: Boolean(opts?.foreground), bounds: winMeta?.bounds || null },
        ctx,
      );
    }

    const noteText = degraded
      ? `\n\n[note] AT-SPI2 (${degradedReason}) unavailable; degraded to window/screenshot+coordinate mode. Install python3-pyatspi (Debian/Ubuntu) or python-atspi (Arch) for semantic control tree.`
      : '';

    return {
      ok: true,
      target: target.raw,
      driverEpoch: this.driverEpoch,
      snapshotId: built.snapshotId,
      uiTreeRevision: built.uiTreeRevision,
      sinceStatus: built.sinceStatus,
      totalElements: built.totalElements,
      returnedElements: built.returnedElements,
      truncated: built.truncated,
      degraded,
      ...(degradedReason ? { degradedReason, mode: 'window_coordinate_fallback' } : { mode: 'atspi2' }),
      text: `${built.text}${noteText}`,
      ...(capture ? { screenshotPath: capture.screenshotPath, screenshotBytes: capture.screenshotBytes, captureMethod: capture.method } : {}),
    };
  }

  _resolvePoint(target, step) {
    if (Number.isFinite(step.x) && Number.isFinite(step.y)) {
      return { x: Math.round(step.x), y: Math.round(step.y) };
    }
    const tok = step.elementToken || step.ref || '';
    if (tok) {
      const map = this.elementCoords.get(target.lockKey);
      const hit = map?.get(tok);
      if (hit) return { x: hit.x, y: hit.y };
      throw new LinuxBridgeError(
        'stale_ref',
        `Desktop elementToken '${tok}' is not found in latest snapshot or has no bounding box. Take a fresh snap or pass numeric x,y coordinates.`,
        { status: 404, retry: 'safe' },
      );
    }
    return null;
  }

  _resolveSecretValue(step, index, field = 'value') {
    if (step.fromEnv !== undefined && step[field] === undefined) {
      const envName = String(step.fromEnv || '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
        throw new LinuxBridgeError('invalid_args', `Step ${index} ${step.op} fromEnv has invalid variable name`, { status: 400, retry: 'safe' });
      }
      const val = this.env?.[envName];
      if (typeof val !== 'string' || val.length === 0) {
        throw new LinuxBridgeError('invalid_args', `Step ${index} ${step.op} fromEnv variable "${envName}" is not set or empty`, { status: 400, retry: 'safe' });
      }
      return { text: val, isSecret: true };
    }
    return { text: String(step[field] ?? ''), isSecret: Boolean(step.secret) };
  }

  async _execClick(target, pt, { button = 'left', clickCount = 1, foreground = false } = {}, ctx = null) {
    const timeout = Math.min(8000, ctx?.remainingMs?.() ?? 8000);
    if (this.sessionType === 'wayland') {
      if (!this.tools.ydotool) {
        throw new LinuxBridgeError('missing_tool', 'ydotool is required for Wayland pointer actions', { status: 503, retry: 'safe' });
      }
      if (pt) {
        await this.execFile(this.tools.ydotool, ['mousemove', '--absolute', '-x', String(pt.x), '-y', String(pt.y)], { timeout, env: this.env });
      }
      const btnCode = button === 'right' ? '0xC1' : button === 'middle' ? '0xC2' : '0xC0';
      for (let c = 0; c < clickCount; c++) {
        await this.execFile(this.tools.ydotool, ['click', btnCode], { timeout, env: this.env });
      }
      return { backend: 'ydotool', ...(pt || {}) };
    }

    if (!this.tools.xdotool) {
      throw new LinuxBridgeError('missing_tool', 'xdotool is required for X11 pointer actions', { status: 503, retry: 'safe' });
    }
    if (foreground && target.windowId) {
      await this._activateWindow(target.windowId, ctx);
    }
    const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1';
    const args = [];
    if (pt) {
      args.push('mousemove', '--sync', '--', String(pt.x), String(pt.y));
    }
    args.push('click');
    if (clickCount > 1) {
      args.push('--repeat', String(clickCount), '--delay', '60');
    }
    args.push(btnNum);
    await this.execFile(this.tools.xdotool, args, { timeout, env: this.env });
    return { backend: 'xdotool', ...(pt || {}) };
  }

  _spawnWithStdin(file, args, inputText, { timeout = 12_000 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let child;
      try {
        child = this.spawn(file, args, {
          stdio: ['pipe', 'ignore', 'ignore'],
          env: this.env,
        });
      } catch (err) {
        const e = new Error('spawn_failed');
        e.code = err?.code || 'SPAWN_FAILED';
        return reject(e);
      }

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        try { child.kill?.('SIGKILL'); } catch {}
        const e = new Error('timeout');
        e.code = 'ETIMEDOUT';
        e.killed = true;
        finish(e);
      }, timeout);

      child.once?.('error', (err) => {
        const e = new Error('spawn_error');
        e.code = err?.code || 'SPAWN_ERROR';
        finish(e);
      });

      child.once?.('close', (code, signal) => {
        if (code === 0) {
          finish(null);
        } else {
          const e = new Error('nonzero_exit');
          e.exitCode = code;
          e.signal = signal;
          finish(e);
        }
      });

      if (child.stdin) {
        child.stdin.on?.('error', () => {
          // Ignore EPIPE when child exits early; close/error event reports status safely
        });
        try {
          child.stdin.end(inputText, 'utf8');
        } catch (err) {
          const e = new Error('stdin_write_failed');
          e.code = err?.code || 'STDIN_WRITE_FAILED';
          finish(e);
        }
      } else {
        const e = new Error('stdin_unavailable');
        e.code = 'STDIN_UNAVAILABLE';
        finish(e);
      }
    });
  }

  async _execType(text, { replace = false } = {}, ctx = null) {
    if (typeof text !== 'string' || text.includes('\0')) {
      throw new LinuxBridgeError('invalid_args', 'Text input must be a string without NUL bytes', { status: 400, retry: 'safe' });
    }
    const timeout = Math.min(12_000, ctx?.remainingMs?.() ?? 12_000);
    const isWayland = this.sessionType === 'wayland';
    const backend = isWayland ? 'ydotool' : 'xdotool';

    if (isWayland && !this.tools.ydotool) {
      throw new LinuxBridgeError('missing_tool', 'ydotool is required for Wayland text input', { status: 503, retry: 'safe' });
    }
    if (!isWayland && !this.tools.xdotool) {
      throw new LinuxBridgeError('missing_tool', 'xdotool is required for X11 text input', { status: 503, retry: 'safe' });
    }

    try {
      if (isWayland) {
        if (replace) {
          await this.execFile(this.tools.ydotool, ['key', '29:1', '30:1', '30:0', '29:0', '14:1', '14:0'], { timeout, env: this.env });
        }
        if (text.length > 0) {
          await this._spawnWithStdin(this.tools.ydotool, ['type', '--file', '-'], text, { timeout });
        }
      } else {
        if (replace) {
          await this.execFile(this.tools.xdotool, ['key', '--clearmodifiers', 'ctrl+a', 'BackSpace'], { timeout, env: this.env });
        }
        if (text.length > 0) {
          await this._spawnWithStdin(this.tools.xdotool, ['type', '--clearmodifiers', '--delay', '12', '--file', '-'], text, { timeout });
        }
      }
      return { backend };
    } catch (err) {
      if (err instanceof LinuxBridgeError) throw err;
      const isTimeout = err?.code === 'ETIMEDOUT' || Boolean(err?.killed);
      const reasonTag = Number.isInteger(err?.exitCode)
        ? `exit code ${err.exitCode}`
        : (typeof err?.code === 'string' && err.code ? err.code : 'execution error');
      // Never include input text, err.cmd, stdout, stderr, or raw err.message in thrown error
      throw new LinuxBridgeError(
        isTimeout ? 'timeout' : 'type_failed',
        isTimeout
          ? `${backend} text input timed out after ${timeout}ms`
          : `${backend} text input failed (${reasonTag})`,
        { status: isTimeout ? 504 : 500, retry: 'unsafe' },
      );
    }
  }

  async _execKey(keys, ctx = null) {
    const timeout = Math.min(8000, ctx?.remainingMs?.() ?? 8000);
    if (this.sessionType === 'wayland') {
      if (!this.tools.ydotool) {
        throw new LinuxBridgeError('missing_tool', 'ydotool is required for Wayland key actions', { status: 503, retry: 'safe' });
      }
      const codes = keys.map((k) => mapKeyNameToYdotool(k));
      const seq = [
        ...codes.map((c) => `${c}:1`),
        ...[...codes].reverse().map((c) => `${c}:0`),
      ];
      await this.execFile(this.tools.ydotool, ['key', ...seq], { timeout, env: this.env });
      return { backend: 'ydotool' };
    }

    if (!this.tools.xdotool) {
      throw new LinuxBridgeError('missing_tool', 'xdotool is required for X11 key actions', { status: 503, retry: 'safe' });
    }
    const mapped = keys.map((k) => mapKeyNameToXdotool(k)).join('+');
    await this.execFile(this.tools.xdotool, ['key', '--clearmodifiers', '--', mapped], { timeout, env: this.env });
    return { backend: 'xdotool' };
  }

  async _execScroll(deltaY, ctx = null) {
    const timeout = Math.min(8000, ctx?.remainingMs?.() ?? 8000);
    const steps = Math.max(1, Math.min(20, Math.round(Math.abs(Number(deltaY || 360)) / 120) || 1));
    const down = Number(deltaY || 360) >= 0;

    if (this.sessionType === 'wayland') {
      if (!this.tools.ydotool) {
        throw new LinuxBridgeError('missing_tool', 'ydotool is required for Wayland scroll actions', { status: 503, retry: 'safe' });
      }
      await this.execFile(this.tools.ydotool, ['mousemove', '--wheel', '-x', '0', '-y', String(down ? -steps : steps)], { timeout, env: this.env });
      return { backend: 'ydotool', steps };
    }

    if (!this.tools.xdotool) {
      throw new LinuxBridgeError('missing_tool', 'xdotool is required for X11 scroll actions', { status: 503, retry: 'safe' });
    }
    const btn = down ? '5' : '4';
    await this.execFile(this.tools.xdotool, ['click', '--repeat', String(steps), '--delay', '25', btn], { timeout, env: this.env });
    return { backend: 'xdotool', steps };
  }

  async actUnlocked(target, body, ctx = null) {
    this._assertEnabled();
    const steps = Array.isArray(body?.steps) ? body.steps : [];
    if (steps.length === 0) {
      throw new LinuxBridgeError('invalid_args', 'steps must be a non-empty array', { status: 400, retry: 'safe' });
    }
    const foreground = Boolean(body.foreground);
    const results = [];
    let completedSteps = 0;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!s || typeof s.op !== 'string') {
        throw new LinuxBridgeError('invalid_args', `Step ${i} missing op`, { status: 400, retry: 'safe' });
      }

      if (s.op === 'launch') {
        const resolved = resolveAllowedAppPath(s.app, this.env, { platform: this.platform });
        if (!resolved.ok) {
          throw new LinuxBridgeError(resolved.code, resolved.message, { status: 403, retry: 'safe' });
        }
        if (!this.existsFn(resolved.exePath)) {
          throw new LinuxBridgeError('app_not_found', `Allowed app executable not found: ${resolved.exePath}`, { status: 404, retry: 'safe' });
        }
        let spawnErr = null;
        let child;
        try {
          child = this.spawn(resolved.exePath, [], {
            detached: true,
            stdio: 'ignore',
            env: this.env,
          });
        } catch (err) {
          throw new LinuxBridgeError('launch_failed', `Failed to launch ${resolved.exePath}: ${err?.code || err?.message || 'spawn error'}`, { status: 500, retry: 'safe' });
        }
        child.on?.('error', (err) => {
          spawnErr = err;
        });
        await new Promise((resolve) => {
          let done = false;
          const fin = () => {
            if (!done) {
              done = true;
              resolve();
            }
          };
          child.once?.('spawn', fin);
          child.once?.('error', fin);
          setTimeout(fin, 50);
        });
        if (spawnErr) {
          throw new LinuxBridgeError('launch_failed', `Failed to launch ${resolved.exePath}: ${spawnErr?.code || spawnErr?.message || 'spawn error'}`, { status: 500, retry: 'safe' });
        }
        const pid = child.pid;
        if (!Number.isInteger(pid) || pid <= 0) {
          throw new LinuxBridgeError('launch_failed', `Failed to launch ${resolved.exePath}: child process did not start`, { status: 500, retry: 'safe' });
        }
        child.unref?.();
        this.launchedPids.set(pid, { exePath: resolved.exePath, launchedAt: Date.now() });

        let foundWin = null;
        for (let attempt = 0; attempt < 15; attempt++) {
          await sleep(200);
          const wins = await this.listWindowsUnlocked({ pid }, ctx).catch(() => []);
          if (wins.length > 0) {
            foundWin = wins[0];
            break;
          }
        }
        completedSteps += 1;
        results.push({
          index: i,
          op: 'launch',
          ok: true,
          pid,
          windowId: foundWin?.windowId ?? null,
          target: foundWin?.target ?? `lin:${pid}:0`,
        });
        continue;
      }

      if (s.op === 'kill') {
        const pid = Number.parseInt(String(s.pid), 10);
        if (!Number.isInteger(pid) || pid <= 0) {
          throw new LinuxBridgeError('invalid_args', `Step ${i} kill requires valid positive pid`, { status: 400, retry: 'safe' });
        }
        if (!this.launchedPids.has(pid) && this.env.UACT_ALLOW_KILL_ANY !== '1') {
          throw new LinuxBridgeError('kill_forbidden', `Refusing to kill pid ${pid} not launched by uact (set UACT_ALLOW_KILL_ANY=1 to override)`, { status: 403, retry: 'safe' });
        }
        try {
          process.kill(pid, 'SIGTERM');
        } catch (e) {
          if (e.code !== 'ESRCH') {
            throw new LinuxBridgeError('kill_failed', `Failed to terminate pid ${pid}: ${e.message}`, { status: 500, retry: 'unsafe' });
          }
        }
        this.launchedPids.delete(pid);
        completedSteps += 1;
        results.push({ index: i, op: 'kill', ok: true, pid });
        continue;
      }

      if (s.op === 'wait') {
        const ms = Math.min(10_000, Math.max(0, Number(s.ms || 0)));
        await sleep(ms);
        completedSteps += 1;
        results.push({ index: i, op: 'wait', ok: true, ms });
        continue;
      }

      if (s.op === 'click' || s.op === 'double_click' || s.op === 'right_click') {
        const button = s.op === 'right_click' ? 'right' : (s.button || 'left');
        const clickCount = s.op === 'double_click' ? 2 : ([1, 2, 3].includes(s.clickCount) ? s.clickCount : 1);
        const pt = this._resolvePoint(target, s);
        const out = await this._execClick(target, pt, { button, clickCount, foreground }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: s.op, ok: true, ...out });
        continue;
      }

      if (s.op === 'set_value' || s.op === 'fill') {
        const { text, isSecret } = this._resolveSecretValue(s, i, 'value');
        const pt = (s.elementToken || s.ref || (Number.isFinite(s.x) && Number.isFinite(s.y)))
          ? this._resolvePoint(target, s)
          : null;
        if (pt) {
          await this._execClick(target, pt, { button: 'left', clickCount: 1, foreground }, ctx);
        } else if (foreground && target.windowId) {
          await this._activateWindow(target.windowId, ctx);
        }
        const out = await this._execType(text, { replace: true }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'set_value', ok: true, ...out, ...(isSecret ? { redacted: true } : {}) });
        continue;
      }

      if (s.op === 'type_text' || s.op === 'type') {
        const { text, isSecret } = this._resolveSecretValue(s, i, 'text');
        const pt = (s.elementToken || s.ref || (Number.isFinite(s.x) && Number.isFinite(s.y)))
          ? this._resolvePoint(target, s)
          : null;
        if (pt) {
          await this._execClick(target, pt, { button: 'left', clickCount: 1, foreground }, ctx);
        } else if (foreground && target.windowId) {
          await this._activateWindow(target.windowId, ctx);
        }
        const out = await this._execType(text, { replace: false }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'type_text', ok: true, ...out, ...(isSecret ? { redacted: true } : {}) });
        continue;
      }

      if (s.op === 'press_key' || s.op === 'key') {
        if (foreground && target.windowId) await this._activateWindow(target.windowId, ctx);
        const out = await this._execKey([String(s.key || '')], ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'press_key', ok: true, ...out });
        continue;
      }

      if (s.op === 'hotkey') {
        const keys = Array.isArray(s.keys) ? s.keys : [];
        if (keys.length < 2) {
          throw new LinuxBridgeError('invalid_args', `Step ${i} hotkey requires at least 2 keys`, { status: 400, retry: 'safe' });
        }
        if (foreground && target.windowId) await this._activateWindow(target.windowId, ctx);
        const out = await this._execKey(keys, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'hotkey', ok: true, ...out });
        continue;
      }

      if (s.op === 'scroll') {
        const pt = (s.elementToken || s.ref || (Number.isFinite(s.x) && Number.isFinite(s.y)))
          ? this._resolvePoint(target, s)
          : null;
        if (pt) {
          await this._execClick(target, pt, { button: 'left', clickCount: 1, foreground }, ctx);
        } else if (foreground && target.windowId) {
          await this._activateWindow(target.windowId, ctx);
        }
        const out = await this._execScroll(s.deltaY, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'scroll', ok: true, ...out });
        continue;
      }

      if (s.op === 'shot') {
        const check = validateScreenshotOutPath(s.screenshotPath || s.outPath, this.env, {
          platform: this.platform,
          lstatSync: this.lstatFn,
          realpathSync: this.realpathFn,
        });
        if (!check.ok) {
          throw new LinuxBridgeError(check.code, check.message, {
            status: check.code === 'screenshot_path_forbidden' ? 403 : 400,
            retry: 'safe',
          });
        }
        const winMeta = await this._findWindowMeta(target, ctx);
        const cap = await this._captureScreenshot(
          target.windowId,
          check.path,
          { foreground: foreground || Boolean(s.foreground), bounds: winMeta?.bounds || null },
          ctx,
        );
        completedSteps += 1;
        results.push({ index: i, op: 'shot', ok: true, ...cap });
        continue;
      }

      throw new LinuxBridgeError('invalid_args', `Unsupported Linux desktop op: ${s.op}`, { status: 400, retry: 'safe' });
    }

    let observe = null;
    if (body.observe && target.kind === 'lin') {
      const snap = await this.snapWindowUnlocked(target, { since: 'latest' }, ctx);
      observe = snap.text;
    }

    return { ok: true, target: target.raw, completedSteps, results, observe };
  }
}
