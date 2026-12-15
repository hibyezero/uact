import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TOOL_ROOT = path.resolve(__dirname, '..');
export const RUNTIME_DIR = path.join(TOOL_ROOT, '.runtime');

export const PINNED_EXT_ID = 'ahohppnjecoeflellnkbbbhkpfmpcgdd';
export const PINNED_EXT_ORIGIN = `chrome-extension://${PINNED_EXT_ID}`;

export const DEFAULT_PORT = 19470;
export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_RESPONSE_BYTES = 256 * 1024; // 256 KiB
export const DEFAULT_TIMEOUT_MS = 25_000;
export const MAX_TIMEOUT_MS = 60_000;
export const MAX_WAIT_HUMAN_MS = 300_000;
export const CDP_CMD_TIMEOUT_MS = 5_000;
export const CDP_NAVIGATE_TIMEOUT_MS = 15_000;
export const CUA_DRAIN_GRACE_MS = 3_000;

export const EXPECTED_CUA_VERSION = '0.70.7';
export const REQUIRED_CUA_TOOLS = [
  'list_windows',
  'get_window_state',
  'launch_app',
  'kill_app',
  'click',
  'double_click',
  'right_click',
  'set_value',
  'type_text',
  'press_key',
  'hotkey',
  'scroll',
  'run_steps',
];

export const FORBIDDEN_CDP_PORTS = new Set([9223]);
export const DEFAULT_ALLOWED_CDP_PORTS = [9222, 9332, 9444, 9445, 9446];

export const DEFAULT_FORBIDDEN_URL_HOSTS = Object.freeze([
  'gemini.google.com',
  'bard.google.com',
]);

export const DEFAULT_ALLOWED_APPS = Object.freeze({
  notepad: 'C:\\Windows\\System32\\notepad.exe',
  'notepad.exe': 'C:\\Windows\\System32\\notepad.exe',
});

export const DEFAULT_UPLOAD_ROOTS = Object.freeze([
  path.resolve(os.tmpdir()),
  path.join(os.homedir(), '.uact', 'uploads'),
]);

export const EXIT_CODES = Object.freeze({
  OK: 0,
  BAD_ARGS: 2,
  UNREACHABLE: 3,
  FORBIDDEN: 4,
  NOT_FOUND: 5,
  OUTCOME_UNKNOWN: 6,
  ENV_BLOCKED: 7,
  DIALOG_OPEN: 8,
});

export function getRuntimePaths(runtimeDir = RUNTIME_DIR) {
  return {
    dir: runtimeDir,
    gatewayFile: path.join(runtimeDir, 'gateway.json'),
    aliasesFile: path.join(runtimeDir, 'aliases.json'),
    auditFile: path.join(runtimeDir, 'audit.jsonl'),
    daemonLog: path.join(runtimeDir, 'daemon.log'),
  };
}

export function validateAliasName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(name.trim());
}

export function readAliases(runtimeDir = RUNTIME_DIR) {
  const { aliasesFile } = getRuntimePaths(runtimeDir);
  if (!fs.existsSync(aliasesFile)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(aliasesFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (validateAliasName(k) && typeof v === 'string' && /^[a-zA-Z0-9_-]{4,32}$/.test(v.trim())) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeAliases(aliasesObj, runtimeDir = RUNTIME_DIR) {
  const { aliasesFile } = getRuntimePaths(runtimeDir);
  const dir = path.dirname(aliasesFile);
  fs.mkdirSync(dir, { recursive: true });
  const clean = {};
  for (const [k, v] of Object.entries(aliasesObj || {})) {
    if (validateAliasName(k) && typeof v === 'string' && /^[a-zA-Z0-9_-]{4,32}$/.test(v.trim())) {
      clean[k.trim()] = v.trim();
    }
  }
  const json = JSON.stringify(clean, null, 2);
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    const tmpFile = path.join(dir, `.aliases.${process.pid}.${Date.now()}.${i}.tmp`);
    try {
      fs.writeFileSync(tmpFile, json, 'utf8');
      fs.renameSync(tmpFile, aliasesFile);
      return clean;
    } catch (err) {
      lastErr = err;
      try { fs.unlinkSync(tmpFile); } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
  throw new Error(`Failed atomic write of ${aliasesFile}: ${lastErr?.message || lastErr}`);
}

export function resolveInstanceAlias(nameOrId, runtimeDir = RUNTIME_DIR) {
  const raw = typeof nameOrId === 'string' ? nameOrId.trim() : '';
  if (!raw) return { input: '', alias: null, instanceId: '' };
  const aliases = readAliases(runtimeDir);
  if (Object.prototype.hasOwnProperty.call(aliases, raw)) {
    return { input: raw, alias: raw, instanceId: aliases[raw] };
  }
  return { input: raw, alias: null, instanceId: raw };
}

export function getAliasesForInstance(instanceId, aliasesMap = null) {
  const map = aliasesMap && typeof aliasesMap === 'object' ? aliasesMap : {};
  const names = [];
  for (const [k, v] of Object.entries(map)) {
    if (v === instanceId) names.push(k);
  }
  return names;
}

export function getExtConfigPath(env = process.env) {
  if (env.UACT_EXT_CONFIG_FILE) return env.UACT_EXT_CONFIG_FILE;
  return path.join(TOOL_ROOT, 'ext', 'config.local.json');
}

export function getForbiddenUrlHosts(env = process.env) {
  const set = new Set(DEFAULT_FORBIDDEN_URL_HOSTS);
  if (env.UACT_FORBIDDEN_URL_HOSTS) {
    for (const raw of env.UACT_FORBIDDEN_URL_HOSTS.split(',')) {
      const clean = raw.trim().replace(/\.+$/, '').toLowerCase();
      if (clean) set.add(clean);
    }
  }
  return [...set];
}

export function isForbiddenUrl(urlStr, env = process.env) {
  if (!urlStr || typeof urlStr !== 'string') return { forbidden: false };
  // A12: Unwrap blob: and filesystem: wrapper schemes so inner origin is checked
  let candidate = urlStr.trim();
  if (/^(blob|filesystem):/i.test(candidate)) {
    candidate = candidate.replace(/^(blob|filesystem):/i, '');
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { forbidden: false };
  }
  const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
  if (!host) return { forbidden: false };
  const hosts = getForbiddenUrlHosts(env);
  for (const d of hosts) {
    if (host === d || host.endsWith('.' + d)) {
      return {
        forbidden: true,
        code: 'url_forbidden',
        host,
        message: `Access to "${host}" is blocked by UACT account-safety policy (matched ${d})`,
      };
    }
  }
  return { forbidden: false };
}

export function getAllowedCdpPorts(env = process.env) {
  const raw = env.UACT_ALLOWED_CDP_PORTS;
  const source = raw
    ? raw.split(',').map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0 && n <= 65535)
    : DEFAULT_ALLOWED_CDP_PORTS;
  return new Set(source.filter((p) => !FORBIDDEN_CDP_PORTS.has(p)));
}

export function isCdpPortAllowed(port, env = process.env) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { allowed: false, code: 'invalid_port', message: `Invalid CDP port: ${port}` };
  }
  if (FORBIDDEN_CDP_PORTS.has(port)) {
    return { allowed: false, code: 'port_forbidden', message: `Port ${port} is permanently forbidden by policy` };
  }
  const allowedSet = getAllowedCdpPorts(env);
  if (!allowedSet.has(port)) {
    return { allowed: false, code: 'port_forbidden', message: `Port ${port} is not in allowed CDP ports whitelist` };
  }
  return { allowed: true };
}

function isStrictAbsoluteWinPath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  if (/^\\\\[.?]\\/.test(p)) return false;
  if (!path.win32.isAbsolute(p)) return false;
  const parts = p.split(/[\\/]+/);
  if (parts.some((seg) => seg === '..')) return false;
  return true;
}

export function getAllowedAppsMap(env = process.env) {
  const map = new Map();
  for (const [k, v] of Object.entries(DEFAULT_ALLOWED_APPS)) {
    map.set(k.toLowerCase(), v);
    map.set(v.toLowerCase(), v);
  }
  const raw = env.UACT_ALLOWED_APPS;
  if (raw) {
    for (const entry of raw.split(';').map((s) => s.trim()).filter(Boolean)) {
      let alias = null;
      let absPath = entry;
      const eqIdx = entry.indexOf('=');
      if (eqIdx > 0) {
        alias = entry.slice(0, eqIdx).trim();
        absPath = entry.slice(eqIdx + 1).trim();
      }
      if (!isStrictAbsoluteWinPath(absPath)) continue;
      const norm = path.win32.normalize(absPath);
      map.set(norm.toLowerCase(), norm);
      if (alias && !/[\\/:]/.test(alias)) {
        map.set(alias.toLowerCase(), norm);
      }
    }
  }
  return map;
}

export function resolveAllowedAppPath(appInput, env = process.env) {
  if (typeof appInput !== 'string' || !appInput.trim()) {
    return { ok: false, code: 'app_not_allowed', message: 'Missing app name' };
  }
  const trimmed = appInput.trim();
  if (trimmed.includes('..')) {
    return { ok: false, code: 'app_not_allowed', message: `App path must not contain '..': ${trimmed}` };
  }
  const map = getAllowedAppsMap(env);
  const direct = map.get(trimmed.toLowerCase());
  if (direct) return { ok: true, exePath: direct };
  if (isStrictAbsoluteWinPath(trimmed)) {
    const norm = path.win32.normalize(trimmed);
    const byNorm = map.get(norm.toLowerCase());
    if (byNorm) return { ok: true, exePath: byNorm };
  }
  return { ok: false, code: 'app_not_allowed', message: `App "${trimmed}" is not in UACT launch whitelist` };
}

export function getUploadRoots(env = process.env) {
  const raw = env.UACT_UPLOAD_ROOTS;
  const list = raw
    ? raw.split(';').map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_UPLOAD_ROOTS];
  const resolved = [];
  for (const r of list) {
    if (!isStrictAbsoluteWinPath(r)) continue;
    try {
      resolved.push(fs.realpathSync(r));
    } catch {
      resolved.push(path.win32.normalize(r));
    }
  }
  return resolved;
}

export const DEFAULT_SCREENSHOT_EXTS = Object.freeze(new Set(['.png', '.jpg', '.jpeg', '.webp']));

export function validateScreenshotOutPath(rawPath, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'invalid_args', message: 'screenshotPath must be a non-empty path string' };
  }
  const trimmed = rawPath.trim();
  const resolved = path.resolve(trimmed);
  const ext = path.extname(resolved).toLowerCase();
  if (!DEFAULT_SCREENSHOT_EXTS.has(ext)) {
    return { ok: false, code: 'invalid_args', message: `Unsupported screenshot extension "${ext || '(none)'}"; allowed: .png, .jpg, .jpeg, .webp` };
  }
  const allowedRoots = [
    ...getUploadRoots(env),
    path.resolve(os.tmpdir()),
    path.resolve(process.cwd()),
    path.join(os.homedir(), '.uact'),
  ].map((r) => path.resolve(r).toLowerCase());
  const norm = resolved.toLowerCase();
  const underAllowed = allowedRoots.some((root) => norm === root || norm.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  if (!underAllowed) {
    return {
      ok: false,
      code: 'screenshot_path_forbidden',
      message: `Screenshot path "${resolved}" is outside allowed directories (OS tmpdir, current working directory, ~/.uact, or UACT_UPLOAD_ROOTS)`,
    };
  }
  return { ok: true, path: resolved, ext };
}

export function validateUploadFiles(files, env = process.env) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, status: 400, code: 'invalid_files', message: 'files must be a non-empty string array' };
  }
  const roots = getUploadRoots(env).map((r) => {
    const clean = r.replace(/[\\/]+$/, '').toLowerCase();
    return clean + path.sep;
  });

  const resolvedFiles = [];
  for (const f of files) {
    if (typeof f !== 'string' || !f.trim()) {
      return { ok: false, status: 400, code: 'invalid_files', message: 'Each file path must be a non-empty string' };
    }
    if (/^\\\\[.?]\\/.test(f)) {
      return { ok: false, status: 403, code: 'upload_path_denied', message: `Device paths are forbidden: ${f}` };
    }
    if (!path.win32.isAbsolute(f)) {
      return { ok: false, status: 400, code: 'invalid_files', message: `Upload file must be an absolute path: ${f}` };
    }
    let realPath;
    try {
      realPath = fs.realpathSync(f);
    } catch {
      return { ok: false, status: 400, code: 'file_not_found', message: `File does not exist: ${f}` };
    }
    let st;
    try {
      st = fs.statSync(realPath);
    } catch {
      return { ok: false, status: 400, code: 'file_not_found', message: `Cannot stat file: ${f}` };
    }
    if (!st.isFile()) {
      return { ok: false, status: 400, code: 'invalid_files', message: `Not a regular file: ${f}` };
    }
    const lower = realPath.toLowerCase();
    const inRoot = roots.some((rootPrefix) => lower.startsWith(rootPrefix));
    if (!inRoot) {
      return { ok: false, status: 403, code: 'upload_path_denied', message: `File outside allowed upload roots: ${realPath}` };
    }
    resolvedFiles.push(realPath);
  }
  return { ok: true, files: resolvedFiles };
}

export function parseTarget(targetStr) {
  if (typeof targetStr !== 'string' || !targetStr.trim()) {
    return { ok: false, code: 'invalid_target', message: 'target is required' };
  }
  const trimmed = targetStr.trim();
  if (trimmed === 'win:launch') {
    return { ok: true, kind: 'win_launch', raw: trimmed, lockKey: 'cua:desktop' };
  }
  const winMatch = /^win:(\d+):(\d+)$/.exec(trimmed);
  if (winMatch) {
    return {
      ok: true,
      kind: 'win',
      pid: Number.parseInt(winMatch[1], 10),
      windowId: Number.parseInt(winMatch[2], 10),
      raw: trimmed,
      lockKey: 'cua:desktop',
    };
  }
  const cdpMatch = /^cdp:(\d+):([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (cdpMatch) {
    const port = Number.parseInt(cdpMatch[1], 10);
    const targetId = cdpMatch[2];
    return {
      ok: true,
      kind: 'cdp',
      port,
      targetId,
      raw: trimmed,
      lockKey: `cdp:${port}:${targetId}`,
    };
  }
  const extMatch = /^ext:([a-zA-Z0-9_-]{4,32}):(\d+)$/.exec(trimmed);
  if (extMatch) {
    const instanceId = extMatch[1];
    const tabId = Number.parseInt(extMatch[2], 10);
    return {
      ok: true,
      kind: 'ext',
      instanceId,
      tabId,
      raw: trimmed,
      lockKey: `ext:${instanceId}:${tabId}`,
    };
  }
  const adbMatch = /^adb:([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/.exec(trimmed);
  if (adbMatch && !adbMatch[1].includes('..')) {
    const serial = adbMatch[1];
    return {
      ok: true,
      kind: 'adb',
      serial,
      raw: trimmed,
      lockKey: `adb:${serial}`,
    };
  }
  return {
    ok: false,
    code: 'invalid_target',
    message: `Invalid target format "${trimmed}". Expected win:<pid>:<window_id>, win:launch, cdp:<port>:<targetId>, ext:<instanceId>:<tabId>, or adb:<serial>`,
  };
}

export function isBrowserTargetKind(kind) {
  return kind === 'cdp' || kind === 'ext';
}

export function truncateText(str, maxBytes = MAX_RESPONSE_BYTES) {
  if (typeof str !== 'string') return { text: '', truncated: false };
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return { text: str, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return {
    text: buf.subarray(0, end).toString('utf8') + '\n...[truncated]',
    truncated: true,
  };
}

export function errorCodeToExitCode(code, status) {
  if (code === 'dialog_open') return EXIT_CODES.DIALOG_OPEN;
  if (code === 'outcome_unknown' || code === 'timeout' || code === 'queue_timeout' || code === 'verify_unknown' || code === 'wait_human_timeout') {
    return EXIT_CODES.OUTCOME_UNKNOWN;
  }
  if (
    code === 'isolated_desktop' ||
    code === 'needs_elevation' ||
    code === 'cua_down' ||
    code === 'schema_mismatch' ||
    code === 'user_in_control' ||
    code === 'adb_not_found' ||
    code === 'adb_disabled' ||
    code === 'device_offline' ||
    code === 'device_unauthorized'
  ) {
    return EXIT_CODES.ENV_BLOCKED;
  }
  if (
    status === 401 ||
    status === 403 ||
    code === 'unauthorized' ||
    code === 'forbidden' ||
    code === 'port_forbidden' ||
    code === 'url_forbidden' ||
    code === 'tab_not_authorized' ||
    code === 'user_tab_protected' ||
    code === 'cdp_method_forbidden' ||
    code === 'canceled_by_user' ||
    code === 'restricted_page' ||
    code === 'upload_needs_file_access' ||
    code === 'main_eval_disabled' ||
    code === 'app_not_allowed' ||
    code === 'package_not_allowed' ||
    code === 'pid_not_owned' ||
    code === 'upload_path_denied'
  ) {
    return EXIT_CODES.FORBIDDEN;
  }
  if (
    code === 'not_found' ||
    code === 'target_not_found' ||
    code === 'device_not_found' ||
    code === 'ref_not_found' ||
    code === 'stale_ref' ||
    code === 'stale_token' ||
    code === 'stale_revision' ||
    code === 'hit_mismatch' ||
    code === 'unsupported_frame' ||
    code === 'unsupported_frame_transform'
  ) {
    return EXIT_CODES.NOT_FOUND;
  }
  if (status === 400 || status === 413 || code === 'invalid_target' || code === 'invalid_args' || code === 'budget_exceeded') {
    return EXIT_CODES.BAD_ARGS;
  }
  if (code === 'token_unreadable' || code === 'unreachable' || code === 'ext_not_connected') return EXIT_CODES.UNREACHABLE;
  return 1;
}
