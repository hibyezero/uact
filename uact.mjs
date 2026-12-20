#!/usr/bin/env node
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PORT,
  EXIT_CODES,
  MAX_WAIT_HUMAN_MS,
  errorCodeToExitCode,
  getRuntimePaths,
  readAliases,
  validateAliasName,
  writeAliases,
} from './lib/config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UACTD_PATH = path.join(__dirname, 'uactd.mjs');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function readGatewayInfo({
  runtimeDir = undefined,
  env = process.env,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const rt = getRuntimePaths(runtimeDir ?? (env?.UACT_RUNTIME_DIR || undefined), env);
  if (!existsSync(rt.gatewayFile)) {
    return { ok: false, code: 'unreachable', message: `Gateway not running (${rt.gatewayFile} not found). Run: node uact.mjs daemon start`, rt };
  }
  try {
    const info = JSON.parse(readFileSync(rt.gatewayFile, 'utf8'));
    if (!info || typeof info !== 'object' || !Number.isInteger(info.port) || info.port <= 0 || info.port > 65535 || typeof info.token !== 'string' || !info.token) {
      return { ok: false, code: 'token_unreadable', message: `Malformed gateway metadata: ${rt.gatewayFile}`, rt };
    }
    if (!Number.isInteger(info.pid) || info.pid <= 1) {
      return { ok: false, code: 'token_unreadable', invalidPid: true, message: `Malformed gateway metadata (invalid pid=${JSON.stringify(info.pid)}): ${rt.gatewayFile}`, rt };
    }
    return { ok: true, info, rt };
  } catch (err) {
    return { ok: false, code: 'token_unreadable', message: `Cannot read gateway token file (${rt.gatewayFile}): ${err.message}`, rt };
  }
}

export function isLinuxUactdProcess(pid, { readFileSync = fs.readFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { match: false, reason: 'invalid_pid' };
  }
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const parts = String(raw || '').split('\0').filter(Boolean);
    const matched = parts.some((p) => /(?:^|[\\/])uactd\.mjs$/.test(p));
    return matched ? { match: true, reason: 'matched' } : { match: false, reason: 'cmdline_mismatch' };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ESRCH') {
      return { match: false, reason: 'not_running' };
    }
    return { match: false, reason: 'unreadable' };
  }
}

function safeRemoveStaleGateway(rt, expectedInfo, { existsSync = fs.existsSync, readFileSync = fs.readFileSync, unlinkSync = fs.unlinkSync } = {}) {
  try {
    if (!rt?.gatewayFile || !existsSync(rt.gatewayFile)) return false;
    if (expectedInfo) {
      try {
        const cur = JSON.parse(readFileSync(rt.gatewayFile, 'utf8'));
        if (cur && (cur.pid !== expectedInfo.pid || cur.token !== expectedInfo.token)) {
          return false;
        }
      } catch {
        // Malformed file: safe to unlink
      }
    }
    unlinkSync(rt.gatewayFile);
    return true;
  } catch {
    return false;
  }
}

export async function stopGatewayDaemon({
  env = process.env,
  runtimeDir = undefined,
  platform = process.platform,
  apiCallFn = apiCall,
  killFn = process.kill,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  unlinkSync = fs.unlinkSync,
  sleepFn = sleep,
} = {}) {
  const gw = readGatewayInfo({ runtimeDir, env, existsSync, readFileSync });
  if (!gw.ok) {
    if (gw.invalidPid) {
      const staleCleaned = safeRemoveStaleGateway(gw.rt, null, { existsSync, readFileSync, unlinkSync });
      return {
        ok: true,
        alreadyStopped: true,
        refusedKill: true,
        staleCleaned,
        reason: 'invalid_pid',
        warning: `${gw.message}; refused to signal invalid pid${staleCleaned ? ' and removed stale gateway.json' : ''}`,
      };
    }
    return { ok: true, alreadyStopped: true };
  }

  const pid = gw.info.pid;
  if (!Number.isInteger(pid) || pid <= 1) {
    const staleCleaned = safeRemoveStaleGateway(gw.rt, gw.info, { existsSync, readFileSync, unlinkSync });
    return {
      ok: true,
      alreadyStopped: true,
      refusedKill: true,
      staleCleaned,
      reason: 'invalid_pid',
      warning: `Refused to signal invalid pid=${JSON.stringify(pid)}${staleCleaned ? ' and removed stale gateway.json' : ''}`,
    };
  }

  const checkLinuxTarget = () => {
    if (platform !== 'linux') return { allow: true };
    const procCheck = isLinuxUactdProcess(pid, { readFileSync });
    return procCheck.match ? { allow: true } : { allow: false, reason: procCheck.reason };
  };

  const res = await apiCallFn('POST', '/shutdown', {}, { timeoutMs: 5000 });
  let sigtermSent = false;
  if (!res.ok && platform !== 'win32') {
    const check = checkLinuxTarget();
    if (!check.allow) {
      const staleCleaned = safeRemoveStaleGateway(gw.rt, gw.info, { existsSync, readFileSync, unlinkSync });
      return {
        ok: true,
        alreadyStopped: true,
        refusedKill: true,
        staleCleaned,
        reason: check.reason,
        warning: check.reason === 'not_running'
          ? `uactd (pid=${pid}) is no longer running${staleCleaned ? '; removed stale gateway.json' : ''}.`
          : `Refused to send SIGTERM to pid=${pid}: /proc/${pid}/cmdline does not match uactd.mjs (${check.reason})${staleCleaned ? '; removed stale gateway.json' : ''}.`,
      };
    }
    try {
      killFn(pid, 'SIGTERM');
      sigtermSent = true;
    } catch {}
  }

  let exited = false;
  for (let i = 0; i < 75; i++) {
    await sleepFn(100);
    try {
      killFn(pid, 0);
    } catch {
      exited = true;
      break;
    }
    if (i === 35 && !sigtermSent && platform !== 'win32') {
      const check = checkLinuxTarget();
      if (!check.allow) {
        const staleCleaned = safeRemoveStaleGateway(gw.rt, gw.info, { existsSync, readFileSync, unlinkSync });
        return {
          ok: true,
          alreadyStopped: true,
          refusedKill: true,
          staleCleaned,
          reason: check.reason,
          warning: `Refused to send SIGTERM to pid=${pid}: /proc/${pid}/cmdline does not match uactd.mjs (${check.reason})${staleCleaned ? '; removed stale gateway.json' : ''}.`,
        };
      }
      try {
        killFn(pid, 'SIGTERM');
        sigtermSent = true;
      } catch {}
    }
  }
  if (!exited) {
    return {
      ok: false,
      status: 504,
      error: { code: 'shutdown_timeout', message: `uactd (pid=${pid}) did not exit within 7.5s after /shutdown` },
    };
  }
  return {
    ok: true,
    stoppedPid: pid,
    shutdownResp: res.data,
    ...(sigtermSent ? { signal: 'SIGTERM' } : {}),
  };
}

async function apiCall(method, route, body = null, { timeoutMs = 30_000 } = {}) {
  const gw = readGatewayInfo();
  if (!gw.ok) {
    return { ok: false, status: 0, data: { ok: false, error: { code: gw.code, message: gw.message } } };
  }
  const { port, token } = gw.info;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const opts = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      signal: ctrl.signal,
    };
    if (body !== null) opts.body = JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${port}${route}`, opts);
    const data = await res.json().catch(() => ({ ok: false, error: { code: 'invalid_response', message: `HTTP ${res.status}` } }));
    return { ok: res.ok && data?.ok !== false, status: res.status, data };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      data: {
        ok: false,
        error: {
          code: isAbort ? 'outcome_unknown' : 'unreachable',
          retry: isAbort ? 'unsafe' : 'safe',
          message: isAbort ? `CLI timed out waiting for gateway (${timeoutMs}ms)` : `Cannot reach gateway on 127.0.0.1:${port}: ${err.message}`,
        },
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

const BOOLEAN_FLAGS = new Set([
  'desktop',
  'pin-instance',
  'resume',
  'json',
  'human',
  'foreground',
  'observe',
  'stdin',
  'isolated',
  'allow-main-eval',
  'no-await',
  'no-ext',
  'on-screen',
  'minimized',
  'browser-only',
  'tail',
  'forms',
  'no-snap',
  'active',
  'activate',
  'hud',
  'force',
  'auto-front-on-block',
  'no-auto-front',
  'exact',
  'help',
  'no-observe',
  'observe-tail',
  'observe-forms',
]);

// Opt-in post-action snapshot limiter for click/fill/key/press/hotkey/act.
// Default behavior is unchanged: no snapshot unless --observe (daemon-side full delta).
const OBSERVE_LIMIT_FLAGS = ['observe-max', 'observe-query', 'observe-tail', 'observe-forms', 'observe-frame'];
const OBSERVE_FLAG_NAMES = ['observe', 'no-observe', ...OBSERVE_LIMIT_FLAGS];

/**
 * Resolve how a mutating command should report the page after acting.
 *  - mode "none":    no snapshot (default, or forced by --no-observe)
 *  - mode "daemon":  legacy --observe (daemon returns full since=latest snapshot)
 *  - mode "limited": act without observe, then one bounded /snap (maxElements/query/tail/forms/frame)
 */
export function resolveObserveOptions(flags = {}) {
  if (flags['no-observe']) return { mode: 'none' };
  const hasLimit = OBSERVE_LIMIT_FLAGS.some((k) => flags[k] !== undefined && flags[k] !== false);
  if (!hasLimit) return { mode: flags.observe ? 'daemon' : 'none' };
  const snap = {};
  if (flags['observe-max'] !== undefined) {
    const n = Number.parseInt(String(flags['observe-max']), 10);
    if (!Number.isInteger(n) || n <= 0) {
      return { mode: 'error', message: '--observe-max must be a positive integer' };
    }
    snap.maxElements = n;
  }
  if (flags['observe-query'] !== undefined) snap.query = String(flags['observe-query']);
  if (flags['observe-tail']) snap.tail = true;
  if (flags['observe-forms']) snap.forms = true;
  if (flags['observe-frame'] !== undefined) snap.frame = String(flags['observe-frame']);
  return { mode: 'limited', snap };
}

async function attachLimitedObserve(res, target, observeOpts) {
  if (!res?.ok || observeOpts?.mode !== 'limited') return res;
  const sn = await apiCall('POST', '/snap', { target, ...observeOpts.snap }, { timeoutMs: 30_000 });
  if (sn.ok) {
    res.data.observe = sn.data?.text ?? null;
    res.data.observeLimit = observeOpts.snap;
  } else {
    res.data.observeError = sn.data?.error || { code: 'unknown', message: 'limited observe snapshot failed' };
  }
  return res;
}

const ALLOWED_FLAGS_BY_CMD = {
  setup: new Set(['instance', 'workspace', 'desktop', 'browser', 'upload-dir', 'json']),
  doctor: new Set(['instance', 'workspace', 'browser', 'upload-dir', 'json']),
  flow: new Set(['workspace', 'name', 'stdin', 'json']),
  collect: new Set(['instance', 'workspace', 'job', 'resume', 'json']),
  mcp: new Set(['instance', 'workspace', 'pin-instance', 'browser', 'upload-dir']),
  daemon: new Set(['port', 'browser-only', 'json']),
  health: new Set(['json']),
  alias: new Set(['json']),
  targets: new Set(['ports', 'no-ext', 'instance', 'app', 'pid', 'on-screen', 'session', 'json']),
  'open-tab': new Set(['instance', 'active', 'hud', 'json']),
  'close-tab': new Set(['force', 'json']),
  detach: new Set(['json']),
  takeover: new Set(['reason', 'json']),
  resume: new Set(['json']),
  ownership: new Set(['json']),
  'bring-to-front': new Set(['json']),
  'wait-human': new Set(['reason', 'until-text', 'timeout', 'no-auto-front', 'json']),
  verify: new Set(['checks-json', 'checks-file', 'stdin', 'stable-samples', 'timeout', 'json']),
  snap: new Set(['since', 'query', 'max-elements', 'max', 'limit', 'tail', 'forms', 'frame', 'no-snap', 'screenshot', 'session', 'timeout', 'flows', 'json']),
  shot: new Set(['foreground', 'session', 'timeout', 'json']),
  ocr: new Set(['query', 'exact', 'engine', 'lang', 'min-score', 'max', 'foreground', 'file', 'timeout', 'json']),
  act: new Set(['steps', 'steps-file', 'stdin', 'human', 'activate', 'foreground', ...OBSERVE_FLAG_NAMES, 'hud', 'auto-front-on-block', 'delay-ms', 'session', 'revision', 'timeout', 'json']),
  click: new Set(['selector', 'x', 'y', 'human', 'activate', 'foreground', ...OBSERVE_FLAG_NAMES, 'hud', 'auto-front-on-block', 'hold-ms', 'json']),
  fill: new Set(['selector', 'from-env', 'human', 'activate', 'foreground', ...OBSERVE_FLAG_NAMES, 'hud', 'auto-front-on-block', 'json']),
  key: new Set(['human', 'foreground', ...OBSERVE_FLAG_NAMES, 'json']),
  press: new Set(['human', 'foreground', ...OBSERVE_FLAG_NAMES, 'json']),
  hotkey: new Set(['human', 'foreground', ...OBSERVE_FLAG_NAMES, 'json']),
  scroll: new Set(['ref', 'delta-x', 'delta-y', 'direction', 'duration', 'human', 'observe', 'json']),
  drag: new Set(['from-ref', 'to-ref', 'dx', 'dy', 'x1', 'y1', 'x2', 'y2', 'duration', 'human', 'observe', 'json']),
  eval: new Set(['expr', 'stdin', 'isolated', 'allow-main-eval', 'no-await', 'json']),
  upload: new Set(['ref', 'selector', 'trigger-ref', 'trigger-selector', 'files', 'human', 'json']),
  launch: new Set(['target', 'minimized', 'json']),
  kill: new Set(['json']),
  'render-video': new Set([
    'out',
    'width',
    'height',
    'fps',
    'duration',
    'frames',
    'crf',
    'preset',
    'ffmpeg',
    'browser',
    'timeout',
    'json',
  ]),
};

export function parseFlags(argv, command) {
  // render-video already accepts --browser <executable>. Only MCP setup uses it as a switch.
  const isBoolean = key => BOOLEAN_FLAGS.has(key) ||
    (key === 'browser' && ['mcp', 'doctor', 'setup'].includes(command));
  const pos = [];
  const flags = {};
  const missingValueFlags = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (tok === '-h') {
      flags.help = true;
      continue;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq > 0) {
        const key = tok.slice(2, eq);
        const val = tok.slice(eq + 1);
        flags[key] = isBoolean(key) ? (val !== 'false' && val !== '0') : val;
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (key === 'files') {
          const list = [];
          while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
            list.push(argv[++i]);
          }
          flags.files = list;
        } else if (isBoolean(key)) {
          flags[key] = true;
        } else if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          missingValueFlags.push(key);
        }
      }
    } else {
      pos.push(tok);
    }
  }
  return { pos, flags, missingValueFlags };
}

function assertAllowedFlags(cmd, flags, missingValueFlags, asJson) {
  const allowed = ALLOWED_FLAGS_BY_CMD[cmd];
  if (!allowed) return;
  const allKeys = [...Object.keys(flags), ...missingValueFlags];
  const unknown = allKeys.filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    failAndExit(
      {
        ok: false,
        error: {
          code: 'invalid_args',
          message: `Unknown flag(s) for "${cmd}": ${unknown.map((k) => `--${k}`).join(', ')}. Allowed: ${[...allowed].map((k) => `--${k}`).join(', ')}`,
        },
      },
      400,
      asJson,
    );
  }
  if (missingValueFlags.length > 0) {
    failAndExit(
      {
        ok: false,
        error: {
          code: 'invalid_args',
          message: `Flag(s) require a value: ${missingValueFlags.map((k) => `--${k}`).join(', ')}`,
        },
      },
      400,
      asJson,
    );
  }
}

function printOutput(data, { asJson = false, formatter = null } = {}) {
  if (asJson || !formatter) {
    process.stdout.write(JSON.stringify(data, null, asJson ? 2 : 0) + '\n');
  } else {
    process.stdout.write(formatter(data) + '\n');
  }
}

function failAndExit(data, status = 0, asJson = false) {
  const err = data?.error || { code: 'unknown', message: JSON.stringify(data) };
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else {
    const fsInfo = data?.failedStep || err?.details?.failedStep;
    const stepTag = fsInfo
      ? ` [step #${fsInfo.index} op=${fsInfo.op}${fsInfo.ref ? ` ref=${fsInfo.ref}` : ''}${fsInfo.selector ? ` selector=${fsInfo.selector}` : ''}]`
      : '';
    process.stderr.write(`[uact:${err.code || 'error'}]${stepTag} ${err.message || 'failed'}${err.retry ? ` (retry=${err.retry})` : ''}\n`);
  }
  process.exit(errorCodeToExitCode(err.code, status));
}

async function handleDaemon(sub, flags) {
  const asJson = Boolean(flags.json);
  const rt = getRuntimePaths(process.env.UACT_RUNTIME_DIR || undefined);

  if (sub === 'status') {
    const res = await apiCall('GET', '/health', null, { timeoutMs: 3000 });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const dt = d.desktop || d.cua;
        return `uactd RUNNING pid=${d.pid} port=${d.port} integrity=${d.integrityLevel} desktop=${dt?.status}(${dt?.reason || `v${dt?.version || '?'}`}) ext=${d.ext?.connected ? `connected(${d.ext.instanceCount})` : 'disconnected'} cdpSockets=${d.cdp?.activeSockets}`;
      },
    });
    return;
  }

  if (sub === 'stop') {
    const stopRes = await stopGatewayDaemon();
    if (!stopRes.ok) {
      return failAndExit({ ok: false, error: stopRes.error }, stopRes.status || 504, asJson);
    }
    if (stopRes.alreadyStopped) {
      printOutput(stopRes, {
        asJson,
        formatter: (d) => (d.warning ? d.warning : 'uactd is not running.'),
      });
      return;
    }
    printOutput(stopRes, { asJson, formatter: (d) => `uactd stopped (pid=${d.stoppedPid})` });
    return;
  }

  if (sub === 'start' || sub === 'restart') {
    if (sub === 'restart') {
      await handleDaemon('stop', { json: true }).catch(() => {});
    } else {
      const existing = await apiCall('GET', '/health', null, { timeoutMs: 2000 });
      if (existing.ok) {
        printOutput(existing.data, {
          asJson,
          formatter: (d) => `uactd already running pid=${d.pid} port=${d.port}`,
        });
        return;
      }
    }

    const spawnArgs = [UACTD_PATH];
    if (flags.port) spawnArgs.push('--port', String(flags.port));
    if (flags['browser-only']) spawnArgs.push('--browser-only');

    fs.mkdirSync(rt.dir, { recursive: true, ...(process.platform !== 'win32' ? { mode: 0o700 } : {}) });
    const spawnEnv = { ...process.env, ...(flags.port ? { UACT_PORT: String(flags.port) } : {}) };
    if (process.platform === 'win32' && !process.env.UACT_RUNTIME_DIR) {
      const readUserRegEnv = (name) => {
        try {
          const out = cp.execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', name], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 1500,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          const m = out.match(new RegExp(`^\\s*${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'im'));
          return m ? m[1].trim() : '';
        } catch {
          return '';
        }
      };
      const regAllow = readUserRegEnv('UACT_ALLOW_EXT_CDP');
      if (regAllow === '1' && !spawnEnv.UACT_ALLOW_EXT_CDP) spawnEnv.UACT_ALLOW_EXT_CDP = '1';
      const regInst = readUserRegEnv('UACT_EXT_CDP_INSTANCES');
      if (regInst) {
        const merged = new Set([
          ...String(spawnEnv.UACT_EXT_CDP_INSTANCES || '').split(',').map((s) => s.trim()).filter(Boolean),
          ...regInst.split(',').map((s) => s.trim()).filter(Boolean),
        ]);
        if (merged.size > 0) spawnEnv.UACT_EXT_CDP_INSTANCES = [...merged].join(',');
      }
    }
    const child = cp.spawn(process.execPath, spawnArgs, {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: spawnEnv,
    });
    child.unref();

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await sleep(200);
      const res = await apiCall('GET', '/health', null, { timeoutMs: 1500 });
      if (res.ok && res.data?.pid === child.pid) {
        printOutput(res.data, {
          asJson,
          formatter: (d) => {
            const dt = d.desktop || d.cua;
            return `uactd STARTED pid=${d.pid} port=${d.port} integrity=${d.integrityLevel} desktop=${dt?.status}(${dt?.reason || dt?.version || '?'}) extId=${d.ext?.extId || '?'}`;
          },
        });
        return;
      }
      let stillAlive = true;
      try { process.kill(child.pid, 0); } catch { stillAlive = false; }
      if (!stillAlive) {
        let logTail = '';
        try {
          const lines = fs.readFileSync(rt.daemonLog, 'utf8').trim().split(/\r?\n/);
          logTail = lines.slice(-4).join(' | ');
        } catch {}
        const isIso = /isolated_desktop|0xC0000142/i.test(logTail);
        failAndExit(
          {
            ok: false,
            error: {
              code: isIso ? 'isolated_desktop' : 'cua_down',
              message: `uactd exited early during startup. ${logTail}`,
            },
          },
          503,
          asJson,
        );
      }
    }

    failAndExit(
      { ok: false, error: { code: 'unreachable', message: 'Timed out waiting for uactd to become healthy' } },
      0,
      asJson,
    );
    return;
  }

  failAndExit({ ok: false, error: { code: 'invalid_args', message: `Unknown daemon subcommand: ${sub}` } }, 400, asJson);
}

const FROM_ENV_OP_FIELD = Object.freeze({
  fill: 'value',
  set_value: 'value',
  type: 'text',
  type_text: 'text',
});

function resolveCliEnvSecret(varName, env = process.env) {
  const name = String(varName || '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    return { ok: false, message: `Invalid --from-env variable name: ${JSON.stringify(name)} (expected [A-Za-z_][A-Za-z0-9_]*)` };
  }
  const val = env?.[name];
  if (typeof val !== 'string' || val.length === 0) {
    return { ok: false, message: `Environment variable "${name}" is not set or empty` };
  }
  return { ok: true, value: val };
}

export function resolveStepsFromEnv(steps, env = process.env) {
  if (!Array.isArray(steps)) return { ok: true, steps };
  const resolvedSteps = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const field = s && typeof s === 'object' ? FROM_ENV_OP_FIELD[s.op] : null;
    if (field && s.fromEnv !== undefined) {
      if (s[field] !== undefined || ((s.op === 'type' || s.op === 'type_text') && s.value !== undefined)) {
        return {
          ok: false,
          message: `Step ${i} ${s.op} cannot specify both ${field} and fromEnv`,
        };
      }
      const envRes = resolveCliEnvSecret(s.fromEnv, env);
      if (!envRes.ok) {
        return {
          ok: false,
          message: `Step ${i} ${s.op}: ${envRes.message}`,
        };
      }
      const { fromEnv: _drop, ...rest } = s;
      resolvedSteps.push({ ...rest, [field]: envRes.value, secret: true });
    } else {
      resolvedSteps.push(s);
    }
  }
  return { ok: true, steps: resolvedSteps };
}

function usage() {
  return `uact v2.11.1 — Chrome/Edge automation on authorized tabs · optional desktop, Android and OCR
Usage (recommended: uact ... or node uact.mjs ...):
  uact setup [--desktop] [--instance <alias|id>] [--workspace <recipeDir>] [--browser [--upload-dir <dir>]] [--json]
  uact doctor [--instance <alias|id>] [--workspace <recipeDir>] [--browser [--upload-dir <dir>]] [--json]
  uact flow learn|match|run|repair <extTarget> --workspace <flowDir> [--name <slug>] [--stdin] [--json] (see FLOW.md)
  uact collect --instance <alias|id> --workspace <recipeDir> --job <name> [--resume] [--json]
  uact mcp --instance <alias|id> [--pin-instance] --workspace <recipeDir> [--browser [--upload-dir <dir>]] (stdio; see BROWSER-MCP.md)
  uact health [--json]
  uact alias set <name> <instanceId> | list | rm <name> [--json]
  uact targets [--ports 9222,9332] [--no-ext] [--instance <nameOrId>] [--app <name>] [--pid <n>] [--on-screen] [--json]
  uact open-tab <httpUrl> [--instance <nameOrId>] [--active] [--hud] [--json]
  uact close-tab <extTarget> [--force] [--json]
  uact detach <extTarget|cdpTarget> [--json]
  uact takeover <extTarget|cdpTarget> [--reason <str>] [--json]
  uact resume <extTarget|cdpTarget> [--json]
  uact ownership [extTarget|cdpTarget] [--json]
  uact bring-to-front <extTarget> [--json]
  uact wait-human <extTarget|cdpTarget> [--reason <str>] [--until-text <str>] [--timeout <ms>] [--no-auto-front] [--json]
  uact verify <extTarget|cdpTarget> (--checks-json '<json>' | --checks-file <path> | --stdin) [--stable-samples <n>] [--timeout <ms>] [--json]
  uact snap <target> [--since <id|latest>] [--query <str>] [--forms] [--frame <main|iframe|idx|substr>] [--max <n>|--limit <n>] [--tail] [--screenshot <path>] [--no-snap] [--json]
  uact shot <target> [outPath] [--json]
  uact ocr <target|imagePath> [--query <pat>] [--exact] [--engine auto|rapidocr|winrt|tesseract] [--lang <lang>] [--min-score <n>] [--max <n>] [--foreground] [--json]
  uact key|press <target> <key> [--human] [--observe] [--json]
  uact hotkey <target> <Control+a|...> [--human] [--observe] [--json]
  uact scroll <target> [deltaY] [--delta-x <n>] [--delta-y <n>] [--direction <up|down|left|right>] [--ref <ref>] [--duration <ms>] [--human] [--observe] [--json]
  uact drag <target> (<fromRef> <toRef> | --from-ref <r> --to-ref <r> | --x1 <n> --y1 <n> --x2 <n> --y2 <n>) [--duration <ms>] [--human] [--observe] [--json]
  uact act <target> (--steps '<json>' | --steps-file <path> | --stdin) [--human] [--activate] [--foreground] [--observe] [--hud] [--auto-front-on-block] [--delay-ms <n>] [--json]
  uact eval <extTarget|cdpTarget> (--expr '<js>' | --stdin) [--isolated] [--allow-main-eval] [--no-await] [--json]
  uact upload <extTarget|cdpTarget> (--ref <ref> | --selector <css> | --trigger-ref <ref> | --trigger-selector <css>) --files <p1> [p2...] [--human] [--json]
  uact click <target> <refOrToken> [--selector <css>] [--x <n> --y <n>] [--hold-ms <n>] [--human] [--activate] [--foreground] [--observe] [--hud] [--auto-front-on-block] [--json]
  uact fill <target> <refOrToken> (<value> | --from-env <ENV_VAR>) [--selector <css>] [--human] [--activate] [--observe] [--hud] [--auto-front-on-block] [--json]
  uact launch (<app> | <adbTarget> <packageOrComponent>) [--target <adbTarget>] [--minimized] [--json]
  uact kill <pid> [--json]
  uact render-video <htmlPathOrUrl> --out <out.mp4> [--width 1920] [--height 1080] [--fps 24] [--duration <sec>] [--frames <n>] [--crf 17] [--preset medium] [--ffmpeg <path>] [--browser <chrome|edge|path>] [--json]
  uact daemon start|stop|status|restart [--port ${DEFAULT_PORT}] [--browser-only] [--json]

Target formats:
  ext:<instanceId>:<tabId>   Chrome/Edge extension tab
  cdp:<port>:<targetId>      Whitelisted CDP tab
  win:<pid>:<windowId>       Native Windows UIA window
  lin:<windowId>             Native Linux X11/Wayland/AT-SPI2 window (also lin:<pid>:<windowId>)
  adb:<serial>               Android device via ADB (USB or host:port)

Browser --steps ops (for "uact act <ext|cdp> --steps '<json>'"):
  {"op":"click","ref":"...","holdMs":0} | {"op":"drag","ref":"...","toRef":"..."} (or {"dx":120,"dy":0} / {"x1":...,"y1":...,"x2":...,"y2":...})
  {"op":"fill","ref":"...","value":"..."} (or "fromEnv":"MY_SECRET") | {"op":"type","text":"..."}
  {"op":"dialog","accept":true} (or "action":"accept"|"dismiss", optional "promptText")
  {"op":"navigate","url":"https://..."} | {"op":"reload"} | {"op":"wait","ms":1000}
  {"op":"wait_text","text":"已成功提交|Thank you","timeoutMs":10000} | {"op":"wait_gone","text":"Uploading","timeoutMs":10000}
  {"op":"verify","checks":[{"type":"url_contains","value":"/done"}],"stableSamples":2,"timeoutMs":5000}
  {"op":"key","key":"Enter"} | {"op":"hotkey","keys":["Control","a"]} | {"op":"scroll","deltaY":500}

Android --steps ops (for "uact act adb:<serial> --steps '<json>'"):
  {"op":"click","ref":"a1:5"} | {"op":"click","x":540,"y":1200} | {"op":"fill","ref":"a1:3","value":"..."} (or "fromEnv":"MY_SECRET")
  {"op":"key","key":"Back|Home|Enter|KEYCODE_..."} | {"op":"scroll","deltaY":600} | {"op":"drag","ref":"a1:2","toRef":"a1:8"}
  {"op":"launch","package":"com.android.settings"} (or "com.android.settings/.Settings") | {"op":"shot","screenshotPath":"..."} | {"op":"wait","ms":500}
Run "uact <command> --help" for per-command details.
Post-action snapshot (click/fill/key/press/hotkey/act): default = none. --observe = full since=latest delta (legacy).
  Bounded instead: --observe-max <n> [--observe-query <str>] [--observe-tail] [--observe-forms] [--observe-frame <f>]
  Force none: --no-observe (overrides --observe and --observe-*).
`;
}

const SUBCMD_HELP = {
  act: `Usage: uact act <target> (--steps '<json>' | --steps-file <path> | --stdin) [--human] [--activate] [--foreground] [--observe] [--delay-ms <n>] [--timeout <n>] [--json]

Browser (ext:/cdp:) step ops:
  click:     {"op":"click","ref":"<ref>"} | {"op":"click","selector":"<css>"} | {"op":"click","x":120,"y":80}
  click_ocr: {"op":"click_ocr","text":"提交","index":0,"exact":false,"minScore":0.5} (all channels: ext:/cdp:/win:/lin:/adb:)
  drag:      {"op":"drag","ref":"<ref>","toRef":"<ref>"} | {"op":"drag","ref":"<ref>","dx":180,"dy":0} | {"op":"drag","x1":100,"y1":200,"x2":320,"y2":200}
  fill:      {"op":"fill","ref":"<ref>","value":"..."} | {"op":"fill","ref":"<ref>","fromEnv":"MY_SECRET"} (secret injected locally without echoing value)
  type:      {"op":"type","text":"..."} | {"op":"type","fromEnv":"MY_SECRET"}
  dialog:    {"op":"dialog","accept":true} (or "action":"accept"|"dismiss", optional "promptText":"...")
  navigate:  {"op":"navigate","url":"https://...","waitUntil":"load"|"domcontentloaded"}
  reload:    {"op":"reload"}
  key:       {"op":"key","key":"Enter"|"Escape"|"Tab"|...}
  hotkey:    {"op":"hotkey","keys":["Control","a"]}
  scroll:    {"op":"scroll","deltaY":500}
  wait:      {"op":"wait","ms":1000}
  wait_text: {"op":"wait_text","text":"已成功提交|Thank you","failText":"Field is Required|必填","timeoutMs":10000}
  wait_gone: {"op":"wait_gone","text":"Uploading","timeoutMs":10000}

Desktop (win: / lin:) step ops:
  click | click_ocr | double_click | right_click | set_value | type_text | press_key | hotkey | scroll | launch | kill (lin: also supports shot)

Android (adb:) step ops:
  click | click_ocr | fill | type | key | press_key | scroll | drag | shot | launch | wait
Tip: Pass --activate on anti-bot pages with --human so Chrome lifts 1Hz background-tab throttling for full 60Hz Bezier mouse paths.
Tip: On PowerShell, use --stdin or --steps-file for complex JSON to avoid quote escaping issues.
Tip: --observe-max <n> [--observe-query <str>] [--observe-tail] [--observe-forms] returns one bounded snapshot after acting; --no-observe forces none.
`,
  scroll: `Usage: uact scroll <target> [deltaY] [--delta-x <n>] [--delta-y <n>] [--direction <up|down|left|right>] [--ref <ref>] [--duration <ms>] [--human] [--observe] [--json]
Example: uact scroll adb:emulator-5554 600 --human
`,
  drag: `Usage: uact drag <target> (<fromRef> <toRef> | --from-ref <r> --to-ref <r> | --dx <n> --dy <n> | --x1 <n> --y1 <n> --x2 <n> --y2 <n>) [--duration <ms>] [--human] [--observe] [--json]
Example: uact drag adb:emulator-5554 a1:2 a1:8 --human
`,
  fill: `Usage: uact fill <target> <refOrToken> (<value> | --from-env <ENV_VAR>) [--selector <css>] [--human] [--activate] [--observe] [--hud] [--auto-front-on-block] [--json]
Note: Use --from-env <ENV_VAR> to inject passwords/tokens directly from a local environment variable so secrets never enter prompts, shell args, or tool output.
`,
  eval: `Usage: uact eval <extTarget|cdpTarget> (--expr '<js>' | --stdin) [--isolated] [--allow-main-eval] [--no-await] [--json]
Note: ext: targets default to safe isolated-world eval (zero Runtime.enable). Do NOT pass --allow-main-eval for normal DOM reads or window.close().
`,
  upload: `Usage: uact upload <extTarget|cdpTarget> (--ref <ref> | --selector <css> | --trigger-ref <ref> | --trigger-selector <css>) --files <p1> [p2...] [--human] [--json]
Tip: Use --trigger-ref on visible upload buttons (even with pointer-events:none labels) to intercept hidden <input type="file"> pickers without OS dialogs.
`,
  snap: `Usage: uact snap <target> [--since <id|latest>] [--query <str>] [--forms] [--frame <main|iframe|idx|substr>] [--max-elements <n>|--max <n>|--limit <n>] [--tail] [--screenshot <path>] [--no-snap] [--timeout <n>] [--flows <trustedDir>] [--json]
For an ext: target, --flows includes a read-only flow match. It never runs a stored action.
Note: Use --forms to keep ONLY interactive form controls/labels (huge token saver); --frame iframe/main/0/1/<substr> filters frames; --tail keeps latest N elements from bottom; --no-snap with --screenshot skips AX tree capture.
`,
  shot: `Usage: uact shot <target> [outPath] [--foreground] [--timeout <n>] [--json]
Note: Captures a screenshot of a browser (ext:/cdp:), desktop (win:/lin:), or Android (adb:) target directly to outPath (default: uact-shot-<ts>.png in the OS temp directory). For occluded GPU/Electron windows, pass --foreground.
`,
  ocr: `Usage: uact ocr <target|imagePath> [--query <pat>] [--exact] [--engine auto|rapidocr|winrt|tesseract] [--lang <lang>] [--min-score <n>] [--max <n>] [--foreground] [--file <path>] [--timeout <n>] [--json]

Zero-bundled local OCR across all channels (ext:/cdp:/win:/lin:/adb:) or an existing local image file.
Auto-probed engine fallback: rapidocr (Python rapidocr-onnxruntime) -> winrt (Windows 10/11 built-in) -> tesseract.
Examples:
  uact ocr ext:abc123:42 --query "Submit|Confirm" --min-score 0.5
  uact ocr win:1234:567890 --foreground --engine winrt --json
  uact ocr adb:emulator-5554 --max 30
  uact ocr ./screen.png --engine rapidocr
`,
  key: `Usage: uact key <target> <key> [--human] [--foreground] [--observe] [--json] (alias: press)
Example: uact key ext:abc:123 Enter
`,
  press: `Usage: uact press <target> <key> [--human] [--foreground] [--observe] [--json] (alias for key)
`,
  hotkey: `Usage: uact hotkey <target> <k1+k2|k1 k2> [--human] [--foreground] [--observe] [--json]
Example: uact hotkey ext:abc:123 Control+a
`,
  'close-tab': `Usage: uact close-tab <extTarget> [--force] [--json]
Closes a managed tab inside the "UACT" TabGroup (detaches debugger first). Refuses ungrouped, user-canceled, or user-added tabs (pass --force for user-added tabs).
`,
  alias: `Usage:
  uact alias set <name> <instanceId> [--json]
  uact alias list [--json]
  uact alias rm <name> [--json]
Maps human-friendly browser names (e.g. big/small) to uact-ext instanceIds. Explicit --instance never falls back to another browser when offline (503).
`,
  'wait-human': `Usage: uact wait-human <extTarget|cdpTarget> [--reason <str>] [--until-text <str>] [--timeout <ms>] [--no-auto-front] [--json]
Brings tab to front, shows orange HUD takeover pill, sets user_in_control, and polls lock-free (up to 300000ms) until user clicks [▶ 继续], runs "uact resume", or --until-text appears.
`,
  verify: `Usage: uact verify <extTarget|cdpTarget> (--checks-json '<json>' | --checks-file <path> | --stdin) [--stable-samples <1..5>] [--timeout <ms>] [--json]
Evaluates 1-8 AND predicates (url_contains | text_contains | text_absent | selector_exists | selector_absent) in isolated world with navigation tolerance and strict tri-state (satisfied/unsatisfied/unknown).
`,
  'render-video': `Usage: uact render-video <htmlPathOrUrl> --out <out.mp4> [--width 1920] [--height 1080] [--fps 24] [--duration <sec>] [--frames <n>] [--crf 17] [--preset medium] [--ffmpeg <path>] [--browser <chrome|edge|path>] [--timeout <ms>] [--json]

Zero-dependency deterministic offscreen HTML-to-MP4 renderer (isolated headless Chrome/Edge + native CDP + ffmpeg pipe).
  - Does NOT require uactd daemon, does NOT touch desktop Chrome or port 9223, writes zero temp files to C: drive.
  - HTML contract: optional window.DURATION (auto-calculates frames = round(DURATION * fps)), optional window.renderFrame(t), optional window.__renderReady / window.__ready / window.__bootError.
  - Defaults: 1920x1080, 24fps, crf=17, preset=medium, yuv420p bt709 +faststart.
`,
};

function subcmdUsage(cmd) {
  if (SUBCMD_HELP[cmd]) return SUBCMD_HELP[cmd];
  const line = usage().split('\n').find((l) => l.trim().startsWith(`uact ${cmd} `));
  return line ? `Usage:\n${line}\n` : usage();
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(usage());
    process.exit(EXIT_CODES.OK);
  }

  const cmd = argv[0];
  const { pos, flags, missingValueFlags } = parseFlags(argv.slice(1), cmd);
  if (flags.help) {
    process.stdout.write(subcmdUsage(cmd));
    process.exit(EXIT_CODES.OK);
  }
  const asJson = Boolean(flags.json);
  assertAllowedFlags(cmd, flags, missingValueFlags, asJson);

  if (cmd === 'setup' || cmd === 'doctor') {
    if (pos.length) throw new Error(subcmdUsage(cmd));
    const { runSetup } = await import('./lib/setup.mjs');
    process.exitCode = await runSetup(cmd, flags, apiCall);
    return;
  }

  if (cmd === 'flow') {
    const { runFlow } = await import('./lib/flow.mjs');
    process.exitCode = await runFlow(pos, flags, apiCall);
    return;
  }

  if (cmd === 'collect' || cmd === 'mcp') {
    if (pos.length || !flags.workspace || !flags.instance || (cmd === 'collect' && !flags.job)) {
      throw new Error(subcmdUsage(cmd));
    }
    if ((flags.browser && !flags['pin-instance']) ||
        ('upload-dir' in flags && (!flags.browser || !flags['upload-dir']))) {
      throw new Error('Browser tools require --browser --pin-instance and a fixed instance ID. File inputs also require --upload-dir.');
    }
    const { runCollection } = await import('./lib/collection.mjs');
    process.exitCode = await runCollection(cmd, flags, apiCall);
    return;
  }

  if (cmd === 'daemon') {
    await handleDaemon(pos[0] || 'status', flags);
    return;
  }

  if (cmd === 'render-video') {
    try {
      const { parseRenderVideoOptions, renderVideo } = await import('./lib/render-video.mjs');
      const opts = parseRenderVideoOptions(pos, flags);
      const result = await renderVideo(opts);
      printOutput(result, {
        asJson,
        formatter: (d) =>
          `RENDERED out=${d.out} ${d.width}x${d.height}@${d.fps}fps frames=${d.frames} duration=${d.duration_s}s wall=${d.wall_sec}s browser=${d.browser} bytes=${d.bytes}`,
      });
      return;
    } catch (err) {
      return failAndExit(
        { ok: false, error: { code: err?.code || 'render_error', message: err?.message || String(err) } },
        err?.status || 500,
        asJson,
      );
    }
  }

  if (cmd === 'alias') {
    const sub = pos[0] || 'list';
    const runtimeDir = process.env.UACT_RUNTIME_DIR || undefined;
    if (sub === 'list') {
      const aliases = readAliases(runtimeDir, process.env);
      printOutput({ ok: true, aliases }, {
        asJson,
        formatter: (d) => {
          const entries = Object.entries(d.aliases || {});
          if (entries.length === 0) return 'ALIASES (0): (none)';
          return `ALIASES (${entries.length}):\n` + entries.map(([k, v]) => `  ${k} -> ${v}`).join('\n');
        },
      });
      return;
    }
    if (sub === 'set') {
      const name = pos[1];
      const instId = pos[2];
      if (!name || !instId || !validateAliasName(name) || !/^[a-zA-Z0-9_-]{4,32}$/.test(instId)) {
        return failAndExit(
          { ok: false, error: { code: 'invalid_args', message: 'Usage: uact alias set <name> <instanceId> (alphanumeric/_/-)' } },
          400,
          asJson,
        );
      }
      const cur = readAliases(runtimeDir, process.env);
      cur[name.trim()] = instId.trim();
      const saved = writeAliases(cur, runtimeDir, process.env);
      printOutput({ ok: true, name: name.trim(), instanceId: instId.trim(), aliases: saved }, {
        asJson,
        formatter: (d) => `ALIAS SET ${d.name} -> ${d.instanceId}`,
      });
      return;
    }
    if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
      const name = pos[1];
      if (!name) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact alias rm <name>' } }, 400, asJson);
      }
      const cur = readAliases(runtimeDir, process.env);
      const existed = Object.prototype.hasOwnProperty.call(cur, name);
      delete cur[name];
      const saved = writeAliases(cur, runtimeDir, process.env);
      printOutput({ ok: true, removed: name, existed, aliases: saved }, {
        asJson,
        formatter: (d) => (d.existed ? `ALIAS REMOVED ${d.removed}` : `ALIAS NOT FOUND ${d.removed}`),
      });
      return;
    }
    return failAndExit({ ok: false, error: { code: 'invalid_args', message: `Unknown alias subcommand: ${sub}. Use set|list|rm` } }, 400, asJson);
  }

  if (cmd === 'health') {
    const res = await apiCall('GET', '/health');
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const instTags = Array.isArray(d.ext?.instances) && d.ext.instances.length > 0
          ? `[${d.ext.instances.map((x) => {
              const aliasTag = Array.isArray(x.aliases) && x.aliases.length > 0 ? `(${x.aliases.join(',')})` : '';
              return `${x.instanceId}${aliasTag}${x.browser ? `:${x.browser}` : ''}`;
            }).join(',')}]`
          : '';
        const dt = d.desktop || d.cua;
        const adbStr = d.adb?.enabled
          ? `ready(${d.adb?.devices?.online ?? 0})`
          : (d.adb?.available ? `no_devices(0)` : (d.adb?.reason || 'disabled'));
        const ocrStr = d.ocr?.available
          ? `${d.ocr.defaultEngine || d.ocr.engines?.[0] || 'ready'}(${(d.ocr.engines || []).join(',')})`
          : 'unavailable';
        return `OK pid=${d.pid} port=${d.port} uptime=${d.uptimeMs}ms integrity=${d.integrityLevel} desktop=${dt?.status}(${dt?.reason || dt?.version || '?'},epoch=${dt?.driverEpoch}) ext=${d.ext?.connected ? `connected(${d.ext.instanceCount})${instTags}` : 'disconnected'} adb=${adbStr} ocr=${ocrStr} cdpSockets=${d.cdp?.activeSockets} snaps=${d.cdp?.cachedSnapshots}${d.integrityWarning ? `\nWARN: ${d.integrityWarning}` : ''}`;
      },
    });
    return;
  }

  if (cmd === 'open-tab') {
    const url = pos[0];
    if (!url) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact open-tab <httpUrl>' } }, 400, asJson);
    const res = await apiCall('POST', '/open-tab', {
      url,
      instanceId: flags.instance ? String(flags.instance) : null,
      active: Boolean(flags.active),
      hud: Boolean(flags.hud),
    });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => `OPENED ${d.target} (${d.url})${d.hud ? ' [hud]' : ''}`,
    });
    return;
  }

  if (cmd === 'close-tab') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact close-tab <extTarget>' } }, 400, asJson);
    const res = await apiCall('POST', '/close-tab', { target, force: Boolean(flags.force) });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: (d) => `CLOSED ${d.target}` });
    return;
  }

  if (cmd === 'takeover') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact takeover <target>' } }, 400, asJson);
    const res = await apiCall('POST', '/takeover', { target, ...(flags.reason ? { reason: String(flags.reason) } : {}) });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: (d) => `TAKEOVER ${d.target} owner=${d.owner}` });
    return;
  }

  if (cmd === 'resume') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact resume <target>' } }, 400, asJson);
    const res = await apiCall('POST', '/resume', { target });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: (d) => `RESUMED ${d.target} owner=${d.owner}` });
    return;
  }

  if (cmd === 'ownership') {
    const target = pos[0];
    const route = target ? `/ownership?target=${encodeURIComponent(target)}` : '/ownership';
    const res = await apiCall('GET', route);
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        if (d.target) return `OWNERSHIP ${d.target} owner=${d.owner}`;
        const entries = Object.entries(d.ownership || {});
        return entries.length === 0 ? 'OWNERSHIP: all tabs in agent control' : entries.map(([k, v]) => `${k} -> ${v}`).join('\n');
      },
    });
    return;
  }

  if (cmd === 'bring-to-front') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact bring-to-front <extTarget>' } }, 400, asJson);
    const res = await apiCall('POST', '/bring-to-front', { target });
    if (!res.ok && res.data?.reason === 'ext_upgrade_required') {
      printOutput(res.data, { asJson, formatter: (d) => `DEGRADED ${d.target || target} reason=${d.reason}` });
      return;
    }
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: (d) => `FRONT ${d.target} focused=${d.focused} attentionDrawn=${d.attentionDrawn}` });
    return;
  }

  if (cmd === 'wait-human') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact wait-human <target>' } }, 400, asJson);
    const rawTimeout = flags.timeout ? Number.parseInt(String(flags.timeout), 10) : 120_000;
    const timeoutMs = Math.min(MAX_WAIT_HUMAN_MS, Math.max(500, Number.isFinite(rawTimeout) ? rawTimeout : 120_000));
    const body = {
      target,
      timeoutMs,
      autoFront: !flags['no-auto-front'],
      ...(flags.reason ? { reason: String(flags.reason) } : {}),
      ...(flags['until-text'] ? { untilText: String(flags['until-text']) } : {}),
    };
    const res = await apiCall('POST', '/wait-human', body, { timeoutMs: timeoutMs + 5000 });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => `RESUMED ${d.target} by=${d.resumedBy} elapsed=${d.elapsedMs}ms`,
    });
    return;
  }

  if (cmd === 'verify') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact verify <target> --checks-json|--checks-file|--stdin' } }, 400, asJson);
    let checks;
    try {
      let raw;
      if (flags.stdin) raw = await readStdinText();
      else if (flags['checks-file']) raw = fs.readFileSync(String(flags['checks-file']), 'utf8');
      else if (flags['checks-json']) raw = String(flags['checks-json']);
      else return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Provide --checks-json, --checks-file, or --stdin' } }, 400, asJson);
      const parsed = JSON.parse(raw);
      checks = Array.isArray(parsed) ? parsed : parsed?.checks;
    } catch (e) {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: `Failed parsing verify checks JSON: ${e.message}` } }, 400, asJson);
    }
    const body = { target, checks };
    if (flags['stable-samples']) body.stableSamples = Number.parseInt(String(flags['stable-samples']), 10);
    if (flags.timeout) body.timeoutMs = Number.parseInt(String(flags.timeout), 10);
    const res = await apiCall('POST', '/verify', body, { timeoutMs: (body.timeoutMs || 5000) + 5000 });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => `SATISFIED ${d.target} stableSamples=${d.stableSamples} samples=${d.samples} elapsed=${d.elapsedMs}ms`,
    });
    return;
  }

  if (cmd === 'detach') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact detach <target>' } }, 400, asJson);
    const res = await apiCall('POST', '/detach', { target });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: (d) => `DETACHED ${d.target}` });
    return;
  }

  if (cmd === 'targets') {
    const qs = new URLSearchParams();
    if (flags.ports) qs.set('ports', String(flags.ports));
    if (flags['no-ext']) qs.set('noExt', 'true');
    if (flags.instance) qs.set('instance', String(flags.instance));
    if (flags.app) qs.set('app', String(flags.app));
    if (flags.pid) qs.set('pid', String(flags.pid));
    if (flags['on-screen']) qs.set('onScreenOnly', 'true');
    if (flags.session) qs.set('session', String(flags.session));
    const qStr = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiCall('GET', `/targets${qStr}`);
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const lines = [];
        lines.push(`WINDOWS (${d.windows.length}):`);
        for (const w of d.windows) {
          lines.push(`  ${w.target}  ${JSON.stringify(w.title)}${w.onScreen ? '' : ' [off-screen]'}`);
        }
        const extPages = Array.isArray(d.extPages) ? d.extPages : [];
        lines.push(`EXT_PAGES (${extPages.length}):`);
        for (const p of extPages) {
          const aliasPart = Array.isArray(p.aliases) && p.aliases.length > 0 ? ` (${p.aliases.join(',')})` : '';
          lines.push(`  ${p.target}${aliasPart}${p.browser ? ` [${p.browser}]` : ''}  ${JSON.stringify(p.title)}  ${p.url}${p.attached ? ' [attached]' : ''}`);
        }
        lines.push(`CDP_PAGES (${d.pages.length}):`);
        for (const p of d.pages) {
          lines.push(`  ${p.target}  ${JSON.stringify(p.title)}  ${p.url}`);
        }
        const android = Array.isArray(d.android) ? d.android : [];
        const androidUnavailable = Array.isArray(d.androidUnavailable) ? d.androidUnavailable : [];
        lines.push(`ANDROID_DEVICES (${android.length}):`);
        for (const a of android) {
          const meta = [a.model ? `model=${a.model}` : null, a.product ? `product=${a.product}` : null, a.transportId != null ? `transport=${a.transportId}` : null].filter(Boolean).join(' ');
          lines.push(`  ${a.target}${meta ? `  ${meta}` : ''}`);
        }
        if (androidUnavailable.length > 0) {
          lines.push(`ANDROID_UNAVAILABLE (${androidUnavailable.length}):`);
          for (const a of androidUnavailable) {
            lines.push(`  ${a.target}  [${a.state}]${a.detail ? ` ${a.detail}` : ''}`);
          }
        }
        return lines.join('\n');
      },
    });
    return;
  }

  if (cmd === 'snap') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact snap <target>' } }, 400, asJson);
    const body = { target };
    if (flags.since) body.since = String(flags.since);
    if (flags.query) body.query = String(flags.query);
    const maxElRaw = flags['max-elements'] ?? flags.max ?? flags.limit;
    if (maxElRaw !== undefined && maxElRaw !== true) body.maxElements = Number.parseInt(String(maxElRaw), 10);
    if (flags.tail) body.tail = true;
    if (flags.forms) body.forms = true;
    if (flags.frame) body.frame = String(flags.frame);
    if (flags['no-snap']) body.noSnap = true;
    if (flags.screenshot) body.screenshotPath = path.resolve(String(flags.screenshot));
    if (flags.session) body.session = String(flags.session);
    if (flags.timeout) body.timeoutMs = Number.parseInt(String(flags.timeout), 10);
    const res = await apiCall('POST', '/snap', body, { timeoutMs: (body.timeoutMs || 25_000) + 5000 });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    if (flags.flows) {
      const { runFlow } = await import('./lib/flow.mjs');
      let match = { ok: false, reason: 'human_required' };
      if (!res.data.challengeHint) {
        await runFlow(['match', target], { workspace: flags.flows }, apiCall, {
          stdout: { write: line => { match = JSON.parse(line); } },
        });
      }
      res.data.flowMatch = match;
    }
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        if (d.noSnap) return `SHOT saved=${d.screenshotPath || '?'} bytes=${d.screenshotBytes ?? '?'}`;
        const text = d.screenshotPath ? `${d.text}\nscreenshot=${d.screenshotPath} (${d.screenshotBytes ?? '?'} bytes)` : d.text;
        return d.flowMatch ? text + '\nflow_match=' + JSON.stringify(d.flowMatch) : text;
      },
    });
    return;
  }

  if (cmd === 'shot') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact shot <target> [outPath]' } }, 400, asJson);
    const outPath = pos[1]
      ? path.resolve(String(pos[1]))
      : path.resolve(os.tmpdir(), `uact-shot-${Date.now()}.png`);
    const isDesktop = target.startsWith('win:') || target.startsWith('lin:');
    const body = isDesktop
      ? { target, noSnap: true, maxElements: 1, screenshotPath: outPath, ...(flags.foreground ? { foreground: true } : {}) }
      : { target, noSnap: true, screenshotPath: outPath };
    if (flags.session) body.session = String(flags.session);
    if (flags.timeout) body.timeoutMs = Number.parseInt(String(flags.timeout), 10);
    const res = await apiCall('POST', '/snap', body, { timeoutMs: (body.timeoutMs || 25_000) + 5000 });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => `SHOT saved=${d.screenshotPath || outPath} bytes=${d.screenshotBytes ?? '?'}`,
    });
    return;
  }

  if (cmd === 'ocr') {
    const targetOrFile = pos[0] || '';
    const explicitFile = flags.file ? String(flags.file) : '';
    if (!targetOrFile && !explicitFile) {
      return failAndExit({
        ok: false,
        error: { code: 'invalid_args', message: 'Usage: uact ocr <target|imagePath> [--query <pat>] [--engine auto|rapidocr|winrt|tesseract] [--min-score <n>] [--max <n>] [--foreground] [--json]' },
      }, 400, asJson);
    }
    const isTargetPrefix = /^(ext|cdp|win|lin|adb):/.test(targetOrFile);
    const body = {};
    if (explicitFile) {
      body.imagePath = path.resolve(explicitFile);
    } else if (isTargetPrefix) {
      body.target = targetOrFile;
    } else {
      body.imagePath = path.resolve(targetOrFile);
    }
    if (flags.query !== undefined) body.query = String(flags.query);
    if (flags.exact) body.exact = true;
    if (flags.engine !== undefined) body.engine = String(flags.engine);
    if (flags.lang !== undefined) body.lang = String(flags.lang);
    if (flags['min-score'] !== undefined) {
      const n = Number(flags['min-score']);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: '--min-score must be a number between 0 and 1' } }, 400, asJson);
      }
      body.minScore = n;
    }
    if (flags.max !== undefined) {
      const n = Number.parseInt(String(flags.max), 10);
      if (!Number.isInteger(n) || n <= 0) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: '--max must be a positive integer' } }, 400, asJson);
      }
      body.max = n;
    }
    if (flags.foreground) body.foreground = true;
    if (flags.timeout !== undefined) {
      const n = Number.parseInt(String(flags.timeout), 10);
      if (Number.isInteger(n) && n > 0) body.timeoutMs = n;
    }
    const res = await apiCall('POST', '/ocr', body, { timeoutMs: (body.timeoutMs || 25_000) + 5000 });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => d.text || `ocr_engine=${d.engine || '?'} blocks=${Array.isArray(d.blocks) ? d.blocks.length : 0}/${d.totalBlocks ?? 0}`,
    });
    return;
  }

  if (cmd === 'key' || cmd === 'press' || cmd === 'hotkey') {
    const target = pos[0];
    if (!target || pos.length < 2) {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: `Usage: uact ${cmd} <target> <key|k1+k2>` } }, 400, asJson);
    }
    const isDesktop = target.startsWith('win:') || target.startsWith('lin:');
    let step;
    if (cmd === 'hotkey') {
      const keys = pos.length === 2 ? String(pos[1]).split('+').map((s) => s.trim()).filter(Boolean) : pos.slice(1).map((s) => String(s).trim()).filter(Boolean);
      if (keys.length < 2) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'hotkey requires at least 2 keys (e.g. Control+a)' } }, 400, asJson);
      }
      step = { op: 'hotkey', keys };
    } else {
      const keyName = String(pos[1]);
      step = isDesktop ? { op: 'press_key', key: keyName } : { op: 'key', key: keyName };
    }
    const keyObserve = resolveObserveOptions(flags);
    if (keyObserve.mode === 'error') {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: keyObserve.message } }, 400, asJson);
    }
    const body = {
      target,
      steps: [step],
      human: Boolean(flags.human),
      foreground: Boolean(flags.foreground),
      observe: keyObserve.mode === 'daemon',
    };
    const res = await attachLimitedObserve(await apiCall('POST', '/act', body), target, keyObserve);
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const warns = Array.isArray(d.results)
          ? d.results.filter((r) => r?.warning).map((r) => `WARN(step ${r.index} ${r.op}): ${r.warning}`)
          : [];
        const head = warns.length > 0 ? `OK completed=${d.completedSteps}\n${warns.join('\n')}` : `OK completed=${d.completedSteps}`;
        return d.observe ? `${head}\n---\n${d.observe}` : head;
      },
    });
    return;
  }

  if (cmd === 'act') {
    let body;
    if (flags.stdin) {
      const raw = await readStdinText();
      try {
        body = JSON.parse(raw);
      } catch (e) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: `Invalid JSON on stdin: ${e.message}` } }, 400, asJson);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'stdin JSON body must be an object' } }, 400, asJson);
      }
      if (!body.target && pos[0]) body.target = pos[0];
    } else {
      const target = pos[0];
      if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact act <target> --steps|--steps-file|--stdin' } }, 400, asJson);
      let steps;
      try {
        if (flags['steps-file']) {
          steps = JSON.parse(fs.readFileSync(String(flags['steps-file']), 'utf8'));
        } else if (flags.steps) {
          steps = JSON.parse(String(flags.steps));
        } else {
          return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Provide --steps, --steps-file, or --stdin' } }, 400, asJson);
        }
      } catch (e) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: `Failed parsing steps JSON: ${e.message}` } }, 400, asJson);
      }
      if (!steps || (!Array.isArray(steps) && !Array.isArray(steps.steps))) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'steps must be a JSON array or { steps: [...] } object' } }, 400, asJson);
      }
      body = { target, steps: Array.isArray(steps) ? steps : steps.steps };
    }
    if (flags.human) body.human = true;
    if (flags.activate) body.activate = true;
    if (flags.foreground) body.foreground = true;
    const actObserve = resolveObserveOptions(flags);
    if (actObserve.mode === 'error') {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: actObserve.message } }, 400, asJson);
    }
    if (actObserve.mode === 'daemon') body.observe = true;
    else if (flags['no-observe'] || actObserve.mode === 'limited') body.observe = false;
    if (flags.hud) body.hud = true;
    if (flags['auto-front-on-block']) body.autoFrontOnBlock = true;
    if (flags['delay-ms']) body.delayMs = Number.parseInt(String(flags['delay-ms']), 10);
    if (flags.session) body.session = String(flags.session);
    if (flags.revision) body.uiTreeRevision = Number.parseInt(String(flags.revision), 10);
    if (flags.timeout) body.timeoutMs = Number.parseInt(String(flags.timeout), 10);

    // Resolve client-side fromEnv secret placeholders on fill/set_value/type/type_text steps before posting to gateway
    if (Array.isArray(body.steps)) {
      const envStepsRes = resolveStepsFromEnv(body.steps, process.env);
      if (!envStepsRes.ok) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: envStepsRes.message } }, 400, asJson);
      }
      body.steps = envStepsRes.steps;
    }

    const res = await attachLimitedObserve(
      await apiCall('POST', '/act', body, { timeoutMs: (body.timeoutMs || 25_000) + 5000 }),
      body.target,
      actObserve,
    );
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const head = d.pendingDialog
          ? `${d.delivered ? 'DELIVERED' : 'PAUSED'} completed=${d.completedSteps} stoppedAt=${d.stoppedAt} pendingDialog=${d.pendingDialog.type}:${JSON.stringify(d.pendingDialog.message)}`
          : `OK completed=${d.completedSteps}${d.verified === false ? ' (unverified)' : ''}`;
        const warns = Array.isArray(d.results)
          ? d.results.filter((r) => r?.warning).map((r) => `WARN(step ${r.index} ${r.op}): ${r.warning}`)
          : [];
        const spawned = Array.isArray(d.spawnedTabs) && d.spawnedTabs.length > 0
          ? [`SPAWNED_TABS (${d.spawnedTabs.length}): ${d.spawnedTabs.map((t) => `${t.target} ${t.url}`).join(' | ')}`]
          : [];
        const bodyOut = [head, ...warns, ...spawned].join('\n');
        return d.observe ? `${bodyOut}\n---\n${d.observe}` : bodyOut;
      },
    });
    return;
  }

  if (cmd === 'click' || cmd === 'fill') {
    const target = pos[0];
    const refOrToken = pos[1];
    const val = pos[2];
    const hasCoords = flags.x !== undefined && flags.y !== undefined;
    if (!target || (!refOrToken && !flags.selector && !(cmd === 'click' && hasCoords))) {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: `Usage: uact ${cmd} <target> <refOrToken> [value]` } }, 400, asJson);
    }
    const isDesktop = target.startsWith('win:') || target.startsWith('lin:');
    const isAdb = target.startsWith('adb:');
    let step;
    if (cmd === 'click') {
      if (isDesktop) {
        step = { op: 'click', elementToken: refOrToken };
      } else if (isAdb && hasCoords) {
        step = { op: 'click', x: Number(flags.x), y: Number(flags.y) };
        if (flags['hold-ms'] !== undefined) step.holdMs = Number.parseInt(String(flags['hold-ms']), 10);
      } else if (isAdb && /^\d+\s*,\s*\d+$/.test(String(refOrToken || ''))) {
        const [cx, cy] = String(refOrToken).split(',').map((n) => Number.parseInt(n.trim(), 10));
        step = { op: 'click', x: cx, y: cy };
        if (flags['hold-ms'] !== undefined) step.holdMs = Number.parseInt(String(flags['hold-ms']), 10);
      } else {
        step = flags.selector ? { op: 'click', selector: String(flags.selector) } : { op: 'click', ref: refOrToken };
        if (flags['hold-ms'] !== undefined) {
          step.holdMs = Number.parseInt(String(flags['hold-ms']), 10);
        }
      }
    } else {
      const fromEnv = flags['from-env'];
      let effectiveVal = flags.selector && val === undefined ? refOrToken : val;
      let isSecret = false;
      if (fromEnv !== undefined) {
        if (flags.selector ? (refOrToken !== undefined) : (val !== undefined)) {
          return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'fill cannot combine positional <value> with --from-env' } }, 400, asJson);
        }
        const envRes = resolveCliEnvSecret(fromEnv);
        if (!envRes.ok) {
          return failAndExit({ ok: false, error: { code: 'invalid_args', message: envRes.message } }, 400, asJson);
        }
        effectiveVal = envRes.value;
        isSecret = true;
      } else if (effectiveVal === undefined) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'fill requires <value> or --from-env <ENV_VAR>' } }, 400, asJson);
      }
      if (isDesktop) {
        step = { op: 'set_value', elementToken: refOrToken, value: String(effectiveVal), ...(isSecret ? { secret: true } : {}) };
      } else {
        step = flags.selector
          ? { op: 'fill', selector: String(flags.selector), value: String(effectiveVal), ...(isSecret ? { secret: true } : {}) }
          : { op: 'fill', ref: refOrToken, value: String(effectiveVal), ...(isSecret ? { secret: true } : {}) };
      }
    }
    const clickObserve = resolveObserveOptions(flags);
    if (clickObserve.mode === 'error') {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: clickObserve.message } }, 400, asJson);
    }
    const body = {
      target,
      steps: [step],
      human: Boolean(flags.human),
      ...(flags.activate ? { activate: true } : {}),
      foreground: Boolean(flags.foreground),
      observe: clickObserve.mode === 'daemon',
      ...(flags.hud ? { hud: true } : {}),
      ...(flags['auto-front-on-block'] ? { autoFrontOnBlock: true } : {}),
    };
    const res = await attachLimitedObserve(await apiCall('POST', '/act', body), target, clickObserve);
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const warns = Array.isArray(d.results)
          ? d.results.filter((r) => r?.warning).map((r) => `WARN(step ${r.index} ${r.op}): ${r.warning}`)
          : [];
        const head = warns.length > 0 ? `OK completed=${d.completedSteps}\n${warns.join('\n')}` : `OK completed=${d.completedSteps}`;
        return d.observe ? `${head}\n---\n${d.observe}` : head;
      },
    });
    return;
  }

  if (cmd === 'scroll') {
    const target = pos[0];
    if (!target) {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact scroll <target> [deltaY] [--delta-x <n>] [--delta-y <n>] [--direction <up|down|left|right>] [--ref <ref>]' } }, 400, asJson);
    }
    const step = { op: 'scroll' };
    if (flags.ref) step.ref = String(flags.ref);
    if (flags.direction) step.direction = String(flags.direction);
    if (flags['delta-x'] !== undefined) step.deltaX = Number(flags['delta-x']);
    if (flags['delta-y'] !== undefined) step.deltaY = Number(flags['delta-y']);
    else if (pos[1] !== undefined) step.deltaY = Number(pos[1]);
    if (flags.duration !== undefined) step.durationMs = Number.parseInt(String(flags.duration), 10);
    const res = await apiCall('POST', '/act', {
      target,
      steps: [step],
      human: Boolean(flags.human),
      observe: Boolean(flags.observe),
    });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => (d.observe ? `OK completed=${d.completedSteps}\n---\n${d.observe}` : `OK completed=${d.completedSteps}`),
    });
    return;
  }

  if (cmd === 'drag') {
    const target = pos[0];
    if (!target) {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact drag <target> (<fromRef> <toRef> | --from-ref <r> --to-ref <r> | --x1 <n> --y1 <n> --x2 <n> --y2 <n>)' } }, 400, asJson);
    }
    const step = { op: 'drag' };
    const fromRef = flags['from-ref'] ? String(flags['from-ref']) : pos[1];
    const toRef = flags['to-ref'] ? String(flags['to-ref']) : pos[2];
    if (fromRef) step.ref = fromRef;
    if (toRef) step.toRef = toRef;
    if (flags.dx !== undefined) step.dx = Number(flags.dx);
    if (flags.dy !== undefined) step.dy = Number(flags.dy);
    if (flags.x1 !== undefined) step.x1 = Number(flags.x1);
    if (flags.y1 !== undefined) step.y1 = Number(flags.y1);
    if (flags.x2 !== undefined) step.x2 = Number(flags.x2);
    if (flags.y2 !== undefined) step.y2 = Number(flags.y2);
    if (flags.duration !== undefined) step.durationMs = Number.parseInt(String(flags.duration), 10);
    const res = await apiCall('POST', '/act', {
      target,
      steps: [step],
      human: Boolean(flags.human),
      observe: Boolean(flags.observe),
    });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => (d.observe ? `OK completed=${d.completedSteps}\n---\n${d.observe}` : `OK completed=${d.completedSteps}`),
    });
    return;
  }

  if (cmd === 'launch') {
    const adbTarget = flags.target ? String(flags.target) : (pos[0]?.startsWith('adb:') ? pos[0] : null);
    if (adbTarget) {
      const pkg = flags.target ? pos[0] : pos[1];
      if (!pkg) {
        return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact launch <adbTarget> <packageOrComponent> | uact launch <packageOrComponent> --target <adbTarget>' } }, 400, asJson);
      }
      const res = await apiCall('POST', '/act', {
        target: adbTarget,
        steps: [{ op: 'launch', package: pkg }],
      });
      if (!res.ok) return failAndExit(res.data, res.status, asJson);
      printOutput(res.data, {
        asJson,
        formatter: (d) => {
          const r0 = d.results?.[0];
          return `LAUNCHED target=${d.target} package=${r0?.package || pkg}${r0?.component ? ` component=${r0.component}` : ''}`;
        },
      });
      return;
    }
    const app = pos[0];
    if (!app) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact launch <app>' } }, 400, asJson);
    const launchTarget = process.platform === 'win32' ? 'win:launch' : 'lin:launch';
    const res = await apiCall('POST', '/act', {
      target: launchTarget,
      steps: [{ op: 'launch', app, startMinimized: Boolean(flags.minimized) }],
    });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => {
        const r0 = d.results?.[0];
        return `LAUNCHED target=${r0?.target || '?'} pid=${r0?.pid || '?'} windowId=${r0?.windowId || '?'}`;
      },
    });
    return;
  }

  if (cmd === 'kill') {
    const pid = Number.parseInt(pos[0], 10);
    if (!Number.isInteger(pid)) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact kill <pid>' } }, 400, asJson);
    const launchTarget = process.platform === 'win32' ? 'win:launch' : 'lin:launch';
    const res = await apiCall('POST', '/act', { target: launchTarget, steps: [{ op: 'kill', pid }] });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: () => `KILLED pid=${pid}` });
    return;
  }

  if (cmd === 'eval') {
    const target = pos[0];
    if (!target) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact eval <target> --expr <js>|--stdin' } }, 400, asJson);
    let expression = pos[1];
    if (flags.stdin) expression = await readStdinText();
    else if (flags.expr) expression = String(flags.expr);
    if (!expression) return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Provide --expr or --stdin' } }, 400, asJson);
    const res = await apiCall('POST', '/eval', {
      target,
      expression,
      isolated: Boolean(flags.isolated),
      allowMainWorld: Boolean(flags['allow-main-eval']),
      awaitPromise: !flags['no-await'],
    });
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, {
      asJson,
      formatter: (d) => (d.truncated ? d.valuePreview : JSON.stringify(d.value)),
    });
    return;
  }

  if (cmd === 'upload') {
    const target = pos[0];
    const files = Array.isArray(flags.files) ? flags.files : [];
    if (!target || files.length === 0) {
      return failAndExit({ ok: false, error: { code: 'invalid_args', message: 'Usage: uact upload <target> (--ref|--selector|--trigger-ref|--trigger-selector) --files <p1>...' } }, 400, asJson);
    }
    const body = { target, files, human: Boolean(flags.human) };
    if (flags.ref) body.ref = String(flags.ref);
    if (flags.selector) body.selector = String(flags.selector);
    if (flags['trigger-ref']) body.triggerRef = String(flags['trigger-ref']);
    if (flags['trigger-selector']) body.triggerSelector = String(flags['trigger-selector']);
    const res = await apiCall('POST', '/upload', body);
    if (!res.ok) return failAndExit(res.data, res.status, asJson);
    printOutput(res.data, { asJson, formatter: (d) => `UPLOADED (${d.mode}) ${d.files.length} file(s)` });
    return;
  }

  failAndExit({ ok: false, error: { code: 'invalid_args', message: `Unknown command: ${cmd}` } }, 400, asJson);
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainEntry()) {
  main().catch((err) => {
    process.stderr.write(`[uact:fatal] ${err?.message || err}\n`);
    process.exit(1);
  });
}
