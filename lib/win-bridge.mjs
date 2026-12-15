import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTERNAL_ALLOWED_ROOT_SYM,
  MAX_RESPONSE_BYTES,
  resolveAllowedAppPath,
  truncateText,
  validateScreenshotOutPath,
} from './config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.join(__dirname, 'win-uia.ps1');

export class WinBridgeError extends Error {
  constructor(code, message, { status = 500, retry = 'unsafe', details = null } = {}) {
    super(message);
    this.name = 'WinBridgeError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.details = details;
  }
}

function escapeOneLine(str, maxLen = 140) {
  const clean = String(str ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + '…';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function formatDesktopSnapshot(raw, { since = null, query = null, maxElements = 250, tail = false, prevSnapshots = [], tokenPrefix = 'w' } = {}) {
  const rev = Number(raw?.revision || 0);
  const rawNodes = Array.isArray(raw?.nodes) ? raw.nodes : [];
  const allItems = [];

  for (const n of rawNodes) {
    const role = String(n.role || 'Control');
    const isPasswordRole = Boolean(n.isPassword || n.protected || /password[-_\s]?text/i.test(role));
    const name = escapeOneLine(n.name || '');
    const value = isPasswordRole ? '[REDACTED]' : escapeOneLine(n.value || '');
    const autoId = escapeOneLine(n.automationId || '', 60);
    const states = [];
    if (n.enabled === false) states.push('disabled');
    if (n.focusable) states.push('focusable');
    if (n.offscreen) states.push('offscreen');
    if (n.toggleState) states.push(`toggle=${n.toggleState}`);

    // Skip empty non-interactive wrapper containers to save tokens
    const isNoiseWrapper = (role === 'Pane' || role === 'Group' || role === 'Custom' || role === 'panel' || role === 'filler') && !name && !value && !n.focusable;
    if (isNoiseWrapper) continue;

    const token = `${tokenPrefix}${rev}:${n.idx}`;
    const indent = '  '.repeat(Math.min(Number(n.depth || 0), 12));
    const attrs = [];
    if (value) attrs.push(`value=${JSON.stringify(value)}`);
    if (autoId && autoId !== name) attrs.push(`id=${JSON.stringify(autoId)}`);
    for (const s of states) attrs.push(s);
    const attrSuffix = attrs.length > 0 ? ` [${attrs.join(' ')}]` : '';
    const namePart = name ? ` ${JSON.stringify(name)}` : '';
    const line = `${indent}- [${token}] ${role}${namePart}${attrSuffix}`;
    const key = n.runtimeId ? `rid:${n.runtimeId}` : `pos:${role}:${n.depth}:${name}:${autoId}`;
    const sig = JSON.stringify([role, name, value, states]);

    allItems.push({ idx: allItems.length, token, role, name, value, autoId, states, line, key, sig });
  }

  const totalElements = allItems.length;
  let projected = allItems;
  const normQuery = typeof query === 'string' && query.trim() ? query.trim() : null;
  if (normQuery) {
    const terms = normQuery.split('|').map((t) => t.trim().toLowerCase()).filter(Boolean);
    projected = allItems.filter((item) => {
      const hay = `${item.role} ${item.name} ${item.value} ${item.autoId} ${item.states.join(' ')}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    });
  }

  const cap = Math.max(1, Number.isInteger(maxElements) ? maxElements : 250);
  const useTail = Boolean(tail);
  const elementTruncated = projected.length > cap;
  const kept = elementTruncated ? (useTail ? projected.slice(-cap) : projected.slice(0, cap)) : projected;

  const entries = new Map();
  const orderedKeys = [];
  for (const item of kept) {
    let k = item.key;
    if (entries.has(k)) {
      let dup = 1;
      while (entries.has(`${k}#${dup}`)) dup++;
      k = `${k}#${dup}`;
    }
    entries.set(k, { line: item.line, sig: item.sig, token: item.token });
    orderedKeys.push(k);
  }

  const snapshotId = `ds${String(rev).padStart(6, '0')}`;
  const currentSnap = { snapshotId, revision: rev, query: normQuery, maxElements: cap, tail: useTail, orderedKeys, entries };

  let baseline = null;
  let sinceStatus = 'full';
  if (since) {
    if (since === 'latest') {
      for (let i = prevSnapshots.length - 1; i >= 0; i--) {
        const s = prevSnapshots[i];
        if (s.query === normQuery && s.maxElements === cap && Boolean(s.tail) === useTail) {
          baseline = s;
          break;
        }
      }
    } else {
      const found = prevSnapshots.find((s) => s.snapshotId === since);
      if (found && found.query === normQuery && found.maxElements === cap && Boolean(found.tail) === useTail) {
        baseline = found;
      }
    }
    sinceStatus = baseline ? 'diff' : 'fallback_full';
  }

  const header = [
    `snapshot_id=${snapshotId} ui_tree_revision=${rev} elements=${kept.length}/${totalElements} since_status=${sinceStatus}`,
    raw?.title ? `title=${JSON.stringify(escapeOneLine(raw.title, 100))}` : null,
    elementTruncated ? `truncated_elements=true (maxElements=${cap}${useTail ? ', tail=true' : ''})` : null,
  ].filter(Boolean).join(' ');

  let bodyLines = [];
  if (baseline) {
    let added = 0;
    let changed = 0;
    let removed = 0;
    for (const k of orderedKeys) {
      const cur = entries.get(k);
      const prev = baseline.entries.get(k);
      if (!prev) {
        added++;
        bodyLines.push(`+ ${cur.line.trimStart()}`);
      } else if (prev.sig !== cur.sig) {
        changed++;
        bodyLines.push(`~ ${cur.line.trimStart()}`);
      }
    }
    for (const k of baseline.orderedKeys) {
      if (!entries.has(k)) {
        removed++;
        const prev = baseline.entries.get(k);
        bodyLines.push(`- ${prev.line.trimStart()}`);
      }
    }
    if (bodyLines.length === 0) bodyLines.push(`since ${baseline.snapshotId}: no change`);
    else bodyLines.unshift(`since ${baseline.snapshotId}: +${added} ~${changed} -${removed}`);
  } else {
    bodyLines = orderedKeys.map((k) => entries.get(k).line);
  }

  const rawText = `${header}\n\n${bodyLines.join('\n')}`;
  const { text, truncated: byteTruncated } = truncateText(rawText, MAX_RESPONSE_BYTES);
  return {
    snapshotId,
    uiTreeRevision: rev,
    sinceStatus,
    totalElements,
    returnedElements: kept.length,
    truncated: elementTruncated || byteTruncated,
    text,
    snapRecord: currentSnap,
  };
}

export class WinBridge {
  constructor({ env = process.env, enabled = true } = {}) {
    this.env = env;
    this.enabled = Boolean(enabled) && process.platform === 'win32';
    this.status = this.enabled ? 'stopped' : 'disabled';
    this.statusDetail = process.platform !== 'win32' ? 'non_windows_host' : null;
    this.serverVersion = 'uact-win-uia-1.0';
    this.driverEpoch = 0;
    this.restartCount = 0;
    this.missingTools = [];
    this.launchedPids = new Map();
    this.windowSnaps = new Map(); // lockKey -> snapshot[]
    this.current = null;
    this.nextReqId = 1;
  }

  async start() {
    if (!this.enabled) {
      this.status = 'disabled';
      return { enabled: false, version: this.serverVersion, driverEpoch: this.driverEpoch };
    }
    if (this.current && !this.current.exited && this.status === 'ready') {
      return { enabled: true, version: this.serverVersion, driverEpoch: this.driverEpoch };
    }

    if (!fs.existsSync(WORKER_SCRIPT)) {
      throw new WinBridgeError('worker_missing', `Built-in Win UIA worker not found: ${WORKER_SCRIPT}`, { status: 500, retry: 'safe' });
    }

    this.status = 'starting';
    const proc = cp.spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WORKER_SCRIPT],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...this.env },
      },
    );

    const state = {
      proc,
      exited: false,
      closing: false,
      stdoutBuf: '',
      stderrTail: '',
      pending: new Map(),
      readyResolve: null,
      readyReject: null,
    };
    this.current = state;

    const readyPromise = new Promise((resolve, reject) => {
      state.readyResolve = resolve;
      state.readyReject = reject;
    });

    const readyTimer = setTimeout(() => {
      if (state.readyReject) {
        const rej = state.readyReject;
        state.readyResolve = null;
        state.readyReject = null;
        rej(new WinBridgeError('worker_timeout', `Native Windows UIA worker startup timed out: ${state.stderrTail.slice(-400)}`, { status: 503, retry: 'safe' }));
      }
    }, 15_000);

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this._onStdoutChunk(state, chunk, readyTimer));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      state.stderrTail = (state.stderrTail + chunk).slice(-4000);
    });
    proc.on('exit', (code, signal) => {
      clearTimeout(readyTimer);
      state.exited = true;
      const isIsolated = code === 3221225794 || code === -1073741502;
      const errCode = isIsolated ? 'isolated_desktop' : 'worker_exited';
      const errMsg = isIsolated
        ? 'Native Windows UIA worker exited with 0xC0000142: desktop control requires an interactive desktop session (or pass --browser-only).'
        : `Native Windows UIA worker exited (code=${code}, signal=${signal}): ${state.stderrTail.slice(-300)}`;
      const err = new WinBridgeError(errCode, errMsg, { status: 503, retry: 'safe' });

      if (state.readyReject) {
        const rej = state.readyReject;
        state.readyResolve = null;
        state.readyReject = null;
        rej(err);
      }
      for (const [, p] of state.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      state.pending.clear();
      if (this.current === state) {
        this.status = state.closing ? 'stopped' : 'crashed';
        this.statusDetail = errMsg;
      }
    });

    try {
      const info = await readyPromise;
      clearTimeout(readyTimer);
      this.driverEpoch += 1;
      this.serverVersion = info?.version || 'uact-win-uia-1.0';
      this.status = 'ready';
      this.statusDetail = null;
      return { enabled: true, version: this.serverVersion, driverEpoch: this.driverEpoch };
    } catch (err) {
      clearTimeout(readyTimer);
      this.status = 'failed';
      this.statusDetail = err.message;
      throw err;
    }
  }

  _onStdoutChunk(state, chunk, readyTimer) {
    state.stdoutBuf += chunk;
    let nl;
    while ((nl = state.stdoutBuf.indexOf('\n')) >= 0) {
      const line = state.stdoutBuf.slice(0, nl).trim();
      state.stdoutBuf = state.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.ready && state.readyResolve) {
        clearTimeout(readyTimer);
        const res = state.readyResolve;
        state.readyResolve = null;
        state.readyReject = null;
        res(msg);
        continue;
      }
      if (msg.id !== undefined && state.pending.has(msg.id)) {
        const entry = state.pending.get(msg.id);
        state.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          const rawErr = String(msg.error || 'desktop_error');
          const m = /^([a-z_]+):\s*(.*)$/i.exec(rawErr);
          const code = m ? m[1] : 'desktop_error';
          const text = m ? m[2] : rawErr;
          const status = code === 'invalid_args' ? 400 : code === 'window_not_found' || code === 'stale_ref' ? 404 : 422;
          entry.reject(new WinBridgeError(code, text, { status, retry: 'safe' }));
        }
      }
    }
  }

  async _callRpc(method, params, ctx) {
    if (!this.enabled) {
      throw new WinBridgeError('desktop_disabled', 'Desktop channel is disabled (--browser-only or non-Windows host)', { status: 503, retry: 'safe' });
    }
    if (!this.current || this.current.exited || this.status !== 'ready') {
      this.restartCount += 1;
      await this.start();
    }
    const state = this.current;
    const id = this.nextReqId++;
    const timeoutMs = Math.min(20_000, Math.max(1500, ctx?.remainingMs?.() ?? 15_000));

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new WinBridgeError('timeout', `Desktop RPC ${method} timed out after ${timeoutMs}ms`, { status: 504, retry: 'unsafe' }));
      }, timeoutMs);
      state.pending.set(id, { resolve, reject, timer });
      try {
        state.proc.stdin.write(JSON.stringify({ id, method, params: params || {} }) + '\n', 'utf8');
      } catch (e) {
        clearTimeout(timer);
        state.pending.delete(id);
        reject(new WinBridgeError('worker_io', `Failed writing to desktop worker: ${e.message}`, { status: 503, retry: 'safe' }));
      }
    });
  }

  async listWindowsUnlocked(filter, ctx) {
    const res = await this._callRpc('list_windows', {
      app: filter?.app || '',
      pid: Number.isInteger(filter?.pid) ? filter.pid : 0,
      onScreenOnly: Boolean(filter?.onScreenOnly),
    }, ctx);
    const list = Array.isArray(res?.windows) ? res.windows : [];
    return list.map((w) => ({
      target: `win:${w.pid}:${w.hwnd}`,
      pid: Number(w.pid),
      windowId: Number(w.hwnd),
      title: String(w.title || ''),
      app: String(w.app || ''),
      onScreen: Boolean(w.onScreen),
      bounds: { x: w.x, y: w.y, width: w.width, height: w.height },
    }));
  }

  async snapWindowUnlocked(target, opts, ctx) {
    let screenshotPath = '';
    if (opts?.screenshotPath) {
      const internalRoot = opts?.[INTERNAL_ALLOWED_ROOT_SYM];
      const check = validateScreenshotOutPath(opts.screenshotPath, this.env, {
        ...(internalRoot ? { internalExtraRoots: [internalRoot] } : {}),
      });
      if (!check.ok) {
        throw new WinBridgeError(check.code, check.message, { status: check.code === 'screenshot_path_forbidden' ? 403 : 400, retry: 'safe' });
      }
      screenshotPath = check.path;
    }

    if (opts?.noSnap && screenshotPath) {
      const cap = await this._callRpc('capture_window', {
        windowId: target.windowId,
        screenshotPath,
        foreground: Boolean(opts?.foreground),
      }, ctx);
      return {
        ok: true,
        target: target.raw,
        driverEpoch: this.driverEpoch,
        noSnap: true,
        screenshotPath: cap?.screenshotPath || screenshotPath,
        screenshotBytes: Number(cap?.screenshotBytes || 0),
        captureMethod: cap?.method || 'unknown',
      };
    }

    const raw = await this._callRpc('snap_window', {
      windowId: target.windowId,
      maxElements: Number.isInteger(opts?.maxElements) ? Math.min(1200, Math.max(opts.maxElements * 2, 300)) : 400,
      screenshotPath,
    }, ctx);

    const history = this.windowSnaps.get(target.lockKey) || [];
    const built = formatDesktopSnapshot(raw, {
      since: opts?.since || null,
      query: opts?.query || null,
      maxElements: Number.isInteger(opts?.maxElements) ? opts.maxElements : 250,
      tail: Boolean(opts?.tail),
      prevSnapshots: history,
    });
    history.push(built.snapRecord);
    if (history.length > 5) history.shift();
    this.windowSnaps.set(target.lockKey, history);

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
      text: built.text,
      ...(raw?.screenshotPath ? { screenshotPath: raw.screenshotPath, screenshotBytes: raw.screenshotBytes } : {}),
    };
  }

  async actUnlocked(target, body, ctx) {
    const steps = Array.isArray(body.steps) ? body.steps : [];
    if (steps.length === 0) {
      throw new WinBridgeError('invalid_args', 'steps must be a non-empty array', { status: 400, retry: 'safe' });
    }
    const foreground = Boolean(body.foreground);
    const human = Boolean(body.human);
    const results = [];
    let completedSteps = 0;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!s || typeof s.op !== 'string') {
        throw new WinBridgeError('invalid_args', `Step ${i} missing op`, { status: 400, retry: 'safe' });
      }

      if (s.op === 'launch') {
        const resolved = resolveAllowedAppPath(s.app, this.env);
        if (!resolved.ok) {
          throw new WinBridgeError(resolved.code, resolved.message, { status: 403, retry: 'safe' });
        }
        const child = cp.spawn(resolved.exePath, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: Boolean(s.startMinimized),
        });
        child.unref();
        const pid = child.pid;
        this.launchedPids.set(pid, { exePath: resolved.exePath, launchedAt: Date.now() });

        // Wait up to 3s for main window to appear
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
          target: foundWin?.target ?? `win:${pid}:0`,
        });
        continue;
      }

      if (s.op === 'kill') {
        const pid = Number.parseInt(String(s.pid), 10);
        if (!Number.isInteger(pid) || pid <= 0) {
          throw new WinBridgeError('invalid_args', `Step ${i} kill requires valid positive pid`, { status: 400, retry: 'safe' });
        }
        if (!this.launchedPids.has(pid) && this.env.UACT_ALLOW_KILL_ANY !== '1') {
          throw new WinBridgeError('kill_forbidden', `Refusing to kill pid ${pid} not launched by uact (set UACT_ALLOW_KILL_ANY=1 to override)`, { status: 403, retry: 'safe' });
        }
        try {
          process.kill(pid);
        } catch (e) {
          if (e.code !== 'ESRCH') {
            cp.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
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
        const out = await this._callRpc('click', {
          windowId: target.windowId,
          elementToken: s.elementToken || s.ref || '',
          x: Number.isFinite(s.x) ? s.x : null,
          y: Number.isFinite(s.y) ? s.y : null,
          button,
          clickCount,
          foreground,
          human,
        }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: s.op, ok: true, ...out });
        continue;
      }

      if (s.op === 'set_value' || s.op === 'fill') {
        const out = await this._callRpc('set_value', {
          windowId: target.windowId,
          elementToken: s.elementToken || s.ref || '',
          value: String(s.value ?? ''),
          foreground,
          human,
        }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'set_value', ok: true, ...out });
        continue;
      }

      if (s.op === 'type_text' || s.op === 'type') {
        const out = await this._callRpc('type_text', {
          windowId: target.windowId,
          elementToken: s.elementToken || s.ref || '',
          text: String(s.text ?? ''),
          foreground,
          human,
        }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'type_text', ok: true, ...out });
        continue;
      }

      if (s.op === 'press_key' || s.op === 'key') {
        const out = await this._callRpc('press_key', {
          windowId: target.windowId,
          key: String(s.key || ''),
          foreground,
        }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'press_key', ok: true, ...out });
        continue;
      }

      if (s.op === 'hotkey') {
        const out = await this._callRpc('hotkey', {
          windowId: target.windowId,
          keys: Array.isArray(s.keys) ? s.keys : [],
          foreground,
        }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'hotkey', ok: true, ...out });
        continue;
      }

      if (s.op === 'scroll') {
        const out = await this._callRpc('scroll', {
          windowId: target.windowId,
          elementToken: s.elementToken || s.ref || '',
          deltaY: Number(s.deltaY || 360),
          foreground,
        }, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'scroll', ok: true, ...out });
        continue;
      }

      throw new WinBridgeError('invalid_args', `Unsupported desktop op: ${s.op}`, { status: 400, retry: 'safe' });
    }

    let observe = null;
    if (body.observe && target.kind === 'win') {
      const snap = await this.snapWindowUnlocked(target, { since: 'latest' }, ctx);
      observe = snap.text;
    }

    return { ok: true, target: target.raw, completedSteps, results, observe };
  }

  health() {
    return {
      enabled: this.enabled,
      platform: 'win32',
      status: this.status,
      detail: this.statusDetail,
      version: this.serverVersion,
      pid: this.current?.proc?.pid ?? null,
      driverEpoch: this.driverEpoch,
      restartCount: this.restartCount,
      ownedLaunchedPids: this.launchedPids.size,
    };
  }

  async stop() {
    const state = this.current;
    if (!state) return;
    state.closing = true;
    this.current = null;
    if (state.exited) return;
    const proc = state.proc;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t1);
        clearTimeout(t2);
        resolve();
      };
      proc.once('exit', finish);
      const t1 = setTimeout(() => { try { proc.kill(); } catch {} }, 1500);
      const t2 = setTimeout(finish, 3000);
      try { proc.stdin.end(); } catch { try { proc.kill(); } catch {} }
    });
  }
}
