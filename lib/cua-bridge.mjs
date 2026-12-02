import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  CUA_DRAIN_GRACE_MS,
  EXPECTED_CUA_VERSION,
  MAX_RESPONSE_BYTES,
  REQUIRED_CUA_TOOLS,
  getCuaPaths,
  resolveAllowedAppPath,
  truncateText,
} from './config.mjs';

export class CuaError extends Error {
  constructor(code, message, { status = 500, retry = 'unsafe', details = null } = {}) {
    super(message);
    this.name = 'CuaError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.details = details;
  }
}

export function parseRefusedText(text) {
  if (typeof text !== 'string' || !text) return null;
  const trimmed = text.trimStart();
  const m = /^refused \(([\w-]+)\)(?::\s*([^\r\n]*))?/.exec(trimmed);
  if (!m) return null;
  const rawCode = m[1];
  const detail = (m[2] || '').trim();
  const firstLine = `${rawCode} ${detail}`;
  // Never map filesystem 'os error 5' to needs_elevation; match elevation keywords on refusal line only
  const isElevation =
    !/os error 5|拒绝访问/i.test(firstLine) &&
    /(uipi|elevat|high.?integrity|administrator|privileged)/i.test(firstLine);
  return {
    code: isElevation ? 'needs_elevation' : rawCode,
    rawCode,
    message: detail || trimmed.split(/\r?\n/)[0].trim(),
  };
}

export function hasUnverifiedMarker(text) {
  if (typeof text !== 'string') return false;
  return /\bnot verified\b|effect not verified/i.test(text);
}

export function unpackMcpToolResult(rpcResponse) {
  if (!rpcResponse || typeof rpcResponse !== 'object') {
    throw new CuaError('cua_protocol_error', 'Empty JSON-RPC response from cua-driver', { status: 502 });
  }
  if (rpcResponse.error) {
    const msg = rpcResponse.error.message || JSON.stringify(rpcResponse.error);
    throw new CuaError('cua_rpc_error', msg, { status: 502, details: rpcResponse.error });
  }
  const result = rpcResponse.result || {};
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
  const structuredContent = result.structuredContent ?? null;
  const isError = Boolean(result.isError);

  // Always check text for refused (...) even when structuredContent exists
  const refused = parseRefusedText(text);
  const verified = !hasUnverifiedMarker(text);

  if (isError || refused) {
    const code = refused ? refused.code : 'cua_tool_error';
    const message = refused ? refused.message : text || 'cua-driver tool returned isError=true';
    return { ok: false, code, message, text, structuredContent, verified: false };
  }

  return { ok: true, text, structuredContent, verified };
}

function resolveWindowAppName(w) {
  if (typeof w.app_name === 'string') return w.app_name;
  if (typeof w.app === 'string') return w.app;
  return '';
}

export function parseListWindows(unpacked) {
  const sc = unpacked?.structuredContent;
  const arr = sc?.windows || sc?._legacy_windows;
  if (Array.isArray(arr)) {
    return arr
      .filter((w) => w && Number.isInteger(w.pid) && Number.isInteger(w.window_id))
      .map((w) => ({
        target: `win:${w.pid}:${w.window_id}`,
        pid: w.pid,
        windowId: w.window_id,
        title: typeof w.title === 'string' ? w.title : '',
        app: resolveWindowAppName(w),
        onScreen: Boolean(w.is_on_screen ?? !w.minimized),
        minimized: Boolean(w.minimized),
      }));
  }

  // Robust fallback parser anchored on (pid N) "..." [window_id: W]
  const windows = [];
  const lines = String(unpacked?.text || '').split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*-\s*(.*?)\s*\(pid\s+(\d+)\)\s+"([\s\S]*)"\s+\[window_id:\s*(\d+)\](.*)$/.exec(line);
    if (!m) continue;
    const app = m[1].trim();
    const pid = Number.parseInt(m[2], 10);
    const title = m[3];
    const windowId = Number.parseInt(m[4], 10);
    const tail = m[5] || '';
    windows.push({
      target: `win:${pid}:${windowId}`,
      pid,
      windowId,
      title,
      app,
      onScreen: !/\[off-screen\]/i.test(tail),
      minimized: /\[minimized\]/i.test(tail),
    });
  }
  return windows;
}

export function queryWindowsProcessIdentity(pid) {
  return new Promise((resolve) => {
    if (!Number.isInteger(pid) || pid <= 0) return resolve({ ok: false, reason: 'invalid_pid' });
    const psCmd = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { @{ found=$true; pid=$p.ProcessId; exe=$p.ExecutablePath; created=if($p.CreationDate){$p.CreationDate.ToUniversalTime().ToString('o')}else{''} } | ConvertTo-Json -Compress } else { '{"found":false}' }`;
    const child = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ ok: false, reason: 'query_timeout' });
    }, 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, reason: 'query_error' }); });
    child.on('close', () => {
      clearTimeout(timer);
      const trimmed = out.trim();
      if (!trimmed) return resolve({ ok: false, reason: 'empty_output' });
      try {
        const j = JSON.parse(trimmed);
        if (j && j.found === false) {
          resolve({ ok: true, found: false });
          return;
        }
        if (j && j.pid === pid && typeof j.exe === 'string' && j.exe && typeof j.created === 'string' && j.created) {
          resolve({ ok: true, found: true, pid: j.pid, exePath: j.exe, creationDate: j.created });
          return;
        }
      } catch {}
      resolve({ ok: false, reason: 'parse_error' });
    });
  });
}

export function estimateDesktopStepsBudgetMs(steps, delayMs = 0) {
  let total = 0;
  for (const s of steps) {
    const base = Number.isInteger(s.timeoutMs) ? s.timeoutMs : 3000;
    const typing = s.op === 'type_text' && typeof s.text === 'string'
      ? s.text.length * Math.max(0, Number(s.delayMs || 0))
      : 0;
    total += base + typing;
  }
  if (steps.length > 1) {
    total += Math.min(2000, Math.max(0, Number(delayMs || 0))) * (steps.length - 1);
  }
  return total;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class CuaBridge {
  constructor({ env = process.env, enabled = true, queryProcessIdentity = queryWindowsProcessIdentity } = {}) {
    this.env = env;
    this.enabled = enabled;
    this.queryProcessIdentity = queryProcessIdentity;
    const { exe, home } = getCuaPaths(env);
    this.exe = exe;
    this.home = home;

    // B5: Per-process isolated state object { proc, pending, decoder, lineBuf, closing }
    this.current = null;
    this.reqId = 0;
    this.stderrRing = [];
    this.status = enabled ? 'starting' : 'disabled';
    this.statusDetail = null;
    this.serverVersion = null;
    this.missingTools = [];
    this.driverEpoch = 0;
    this.restartCount = 0;
    this.maxAutoRestarts = 1;
    this.launchedPids = new Map(); // pid -> { exePath, creationDate }
  }

  _buildIsolatedEnv() {
    const subdirs = ['appdata', 'localappdata', 'temp'];
    fs.mkdirSync(this.home, { recursive: true });
    for (const d of subdirs) {
      fs.mkdirSync(path.join(this.home, d), { recursive: true });
    }
    return {
      ...this.env,
      USERPROFILE: this.home,
      HOME: this.home,
      APPDATA: path.join(this.home, 'appdata'),
      LOCALAPPDATA: path.join(this.home, 'localappdata'),
      TEMP: path.join(this.home, 'temp'),
      TMP: path.join(this.home, 'temp'),
      CUA_TELEMETRY_DISABLED: '1',
    };
  }

  async start() {
    if (!this.enabled) {
      this.status = 'disabled';
      return { ok: true, status: 'disabled' };
    }
    // B5: Always cleanly stop any lingering previous process first
    if (this.current) {
      await this.stop();
    }
    if (!fs.existsSync(this.exe)) {
      this.status = 'cua_down';
      this.statusDetail = `cua-driver executable not found: ${this.exe}`;
      throw new CuaError('cua_down', this.statusDetail, { status: 503, retry: 'safe' });
    }

    const childEnv = this._buildIsolatedEnv();
    const proc = cp.spawn(this.exe, ['mcp', '--direct', '--no-overlay'], {
      cwd: this.home,
      env: childEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const state = {
      proc,
      pending: new Map(),
      decoder: new StringDecoder('utf8'),
      lineBuf: '',
      closing: false,
      exited: false,
    };
    this.current = state;
    this.driverEpoch += 1;
    this.status = 'handshaking';

    let earlyExitCode = null;
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', (chunk) => this._onStdoutChunk(state, chunk));
    proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      this.stderrRing.push(s);
      if (this.stderrRing.length > 40) this.stderrRing.shift();
    });
    proc.on('exit', (code, signal) => {
      state.exited = true;
      earlyExitCode = code;
      const isIsolated = code === 3221225794 || code === -1073741502;

      // B5: Reject only THIS process instance's pending map
      const errCode = isIsolated ? 'isolated_desktop' : 'cua_down';
      const errMsg = isIsolated
        ? `cua-driver exited with 0xC0000142 (${code}): daemon must run in interactive WinSta0\\Default desktop`
        : `cua-driver exited unexpectedly (code=${code}, signal=${signal})`;
      const err = new CuaError(errCode, errMsg, { status: 503, retry: 'unsafe' });
      for (const [, waiter] of state.pending.entries()) {
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      state.pending.clear();

      // B5: Ignore late exit from an already-replaced process instance!
      if (this.current !== state) return;
      this.current = null;

      if (isIsolated) {
        this.status = 'isolated_desktop';
        this.statusDetail = errMsg;
      } else if (!state.closing) {
        this.status = 'cua_down';
        this.statusDetail = errMsg;
      }
    });

    try {
      const initRes = await this._rawRpc(state, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'uactd', version: '0.1.0' },
      }, 10_000);

      const ver = initRes?.result?.serverInfo?.version || null;
      this.serverVersion = ver;
      if (ver !== EXPECTED_CUA_VERSION) {
        this.status = 'schema_mismatch';
        this.statusDetail = `Expected cua-driver ${EXPECTED_CUA_VERSION}, got ${ver || 'missing'}`;
        await this.stop();
        throw new CuaError('schema_mismatch', this.statusDetail, { status: 503, retry: 'safe' });
      }

      // Notification: do NOT wait for a response
      this._sendJson(state, { jsonrpc: '2.0', method: 'notifications/initialized' });

      const toolsRes = await this._rawRpc(state, 'tools/list', {}, 10_000);
      const toolNames = new Set((toolsRes?.result?.tools || []).map((t) => t.name));
      this.missingTools = REQUIRED_CUA_TOOLS.filter((name) => !toolNames.has(name));
      if (this.missingTools.length > 0) {
        this.status = 'schema_mismatch';
        this.statusDetail = `Missing required cua-driver tools: ${this.missingTools.join(', ')}`;
        await this.stop();
        throw new CuaError('schema_mismatch', this.statusDetail, { status: 503, retry: 'safe' });
      }

      this.status = 'ready';
      this.statusDetail = null;
      return { ok: true, status: 'ready', version: this.serverVersion, driverEpoch: this.driverEpoch };
    } catch (err) {
      if (earlyExitCode === 3221225794 || earlyExitCode === -1073741502 || this.status === 'isolated_desktop') {
        throw new CuaError(
          'isolated_desktop',
          this.statusDetail || 'cua-driver exited with 0xC0000142 (isolated desktop)',
          { status: 503, retry: 'safe' },
        );
      }
      throw err;
    }
  }

  _sendJson(state, obj) {
    if (!state || !state.proc || !state.proc.stdin || state.proc.stdin.destroyed) {
      throw new CuaError('cua_down', 'cua-driver stdin is not writable', { status: 503, retry: 'unsafe' });
    }
    state.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  _onStdoutChunk(state, chunk) {
    state.lineBuf += state.decoder.write(chunk);
    let nlIdx;
    while ((nlIdx = state.lineBuf.indexOf('\n')) >= 0) {
      const line = state.lineBuf.slice(0, nlIdx).trim();
      state.lineBuf = state.lineBuf.slice(nlIdx + 1);
      if (!line || !line.startsWith('{')) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      // Respond to server-initiated JSON-RPC requests (e.g. ping)
      if (msg.method && msg.id !== undefined && msg.result === undefined && msg.error === undefined) {
        try {
          if (msg.method === 'ping') {
            this._sendJson(state, { jsonrpc: '2.0', id: msg.id, result: {} });
          } else {
            this._sendJson(state, {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: `Method not found: ${msg.method}` },
            });
          }
        } catch {}
        continue;
      }

      if (msg.id !== undefined && state.pending.has(msg.id)) {
        const waiter = state.pending.get(msg.id);
        state.pending.delete(msg.id);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
    }
  }

  _rawRpc(state, method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!state || !state.proc || state.exited) {
        const code = this.status === 'isolated_desktop' ? 'isolated_desktop' : 'cua_down';
        return reject(new CuaError(code, this.statusDetail || 'cua-driver not running', { status: 503, retry: 'safe' }));
      }
      const id = ++this.reqId;
      const waiter = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          reject(
            new CuaError('rpc_timeout', `cua-driver RPC ${method} timed out after ${timeoutMs}ms`, {
              status: 504,
              retry: 'unsafe',
              details: { reqId: id, state },
            }),
          );
        }, timeoutMs);
      }
      state.pending.set(id, waiter);
      try {
        this._sendJson(state, { jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (waiter.timer) clearTimeout(waiter.timer);
        state.pending.delete(id);
        reject(err);
      }
    });
  }

  async _ensureReadyUnlocked() {
    if (!this.enabled) {
      throw new CuaError('cua_disabled', 'Desktop bridge disabled (--browser-only)', { status: 503, retry: 'safe' });
    }
    if (this.status === 'isolated_desktop' || this.status === 'schema_mismatch') {
      throw new CuaError(this.status, this.statusDetail || `cua-driver unavailable (${this.status})`, { status: 503, retry: 'safe' });
    }
    if (this.current && !this.current.exited && this.status === 'ready') return;
    if (this.restartCount >= this.maxAutoRestarts) {
      throw new CuaError('cua_down', `cua-driver exceeded max auto-restarts (${this.maxAutoRestarts}); run daemon restart`, { status: 503, retry: 'safe' });
    }
    this.restartCount += 1;
    await this.start();
  }

  async callToolUnlocked(name, args, ctx) {
    await this._ensureReadyUnlocked();
    const rem = ctx.remainingMs();
    if (rem <= 0) {
      throw new CuaError('queue_timeout', `No remaining budget before calling ${name}`, { status: 504, retry: 'safe' });
    }
    const state = this.current;
    const budget = Math.min(rem, 60_000);
    try {
      const resp = await this._rawRpc(state, 'tools/call', { name, arguments: args || {} }, budget);
      return unpackMcpToolResult(resp);
    } catch (err) {
      if (err instanceof CuaError && err.code === 'rpc_timeout') {
        const reqId = err.details?.reqId;
        // B2: Hold outer lock through drain grace period; if still stuck, kill & restart cua-driver
        const drained = await this._drainOrRestartUnlocked(state, reqId);
        throw new CuaError(
          'outcome_unknown',
          drained
            ? `cua-driver ${name} exceeded request budget (late response drained); do not blindly retry`
            : `cua-driver ${name} timed out and driver was restarted (all prior tokens invalidated)`,
          { status: 504, retry: 'unsafe', details: { drained, driverEpoch: this.driverEpoch } },
        );
      }
      throw err;
    }
  }

  async _drainOrRestartUnlocked(state, reqId) {
    if (state && reqId && state.pending.has(reqId)) {
      const gotLate = await new Promise((resolve) => {
        const prev = state.pending.get(reqId);
        if (prev?.timer) clearTimeout(prev.timer);
        const drainTimer = setTimeout(() => {
          state.pending.delete(reqId);
          resolve(false);
        }, CUA_DRAIN_GRACE_MS);
        state.pending.set(reqId, {
          timer: drainTimer,
          resolve: () => { clearTimeout(drainTimer); resolve(true); },
          reject: () => { clearTimeout(drainTimer); resolve(false); },
        });
      });
      if (gotLate) return true;
    }
    await this.stop();
    if (this.restartCount < this.maxAutoRestarts) {
      this.restartCount += 1;
      try {
        await this.start();
      } catch {}
    } else {
      this.status = 'cua_down';
      this.statusDetail = 'cua-driver timed out and exhausted auto-restart limit; run daemon restart';
    }
    return false;
  }

  async listWindowsUnlocked(filter, ctx) {
    const args = {};
    if (filter?.app) args.app = String(filter.app);
    if (Number.isInteger(filter?.pid)) args.pid = filter.pid;
    if (filter?.onScreenOnly) args.on_screen_only = true;
    if (filter?.session) args.session = String(filter.session);
    const unpacked = await this.callToolUnlocked('list_windows', args, ctx);
    if (!unpacked.ok) {
      throw new CuaError(unpacked.code, unpacked.message, { status: 422, retry: 'safe' });
    }
    return parseListWindows(unpacked);
  }

  async snapWindowUnlocked(target, opts, ctx) {
    const args = {
      pid: target.pid,
      window_id: target.windowId,
      include_screenshot: Boolean(opts?.screenshotPath),
    };
    if (opts?.screenshotPath) args.screenshot_out_file = String(opts.screenshotPath);
    if (opts?.since) args.since = String(opts.since);
    if (opts?.query) args.query = String(opts.query);
    if (Number.isInteger(opts?.maxElements)) args.max_elements = opts.maxElements;
    if (opts?.session) args.session = String(opts.session);

    const unpacked = await this.callToolUnlocked('get_window_state', args, ctx);
    if (!unpacked.ok) {
      const httpStatus = unpacked.code === 'needs_elevation' ? 403 : 422;
      throw new CuaError(unpacked.code, unpacked.message, { status: httpStatus, retry: 'safe' });
    }
    const snapMatch = /snapshot_id=(s[0-9a-f]+)/i.exec(unpacked.text);
    const revMatch = /ui_tree_revision=(\d+)/i.exec(unpacked.text);
    const { text, truncated } = truncateText(unpacked.text, MAX_RESPONSE_BYTES);
    return {
      ok: true,
      target: target.raw,
      driverEpoch: this.driverEpoch,
      snapshotId: snapMatch ? snapMatch[1] : null,
      uiTreeRevision: revMatch ? Number.parseInt(revMatch[1], 10) : null,
      truncated,
      text,
    };
  }

  async _queryIdentityWithRetry(pid) {
    const first = await this.queryProcessIdentity(pid);
    if (first.ok && first.found) return first;
    await sleep(250);
    return this.queryProcessIdentity(pid);
  }

  async actUnlocked(target, body, ctx) {
    const steps = Array.isArray(body.steps) ? body.steps : [];
    if (steps.length === 0) {
      throw new CuaError('invalid_args', 'steps must be a non-empty array', { status: 400, retry: 'safe' });
    }
    const foreground = Boolean(body.foreground);
    const deliveryMode = foreground ? 'foreground' : 'background';
    const delayMs = Math.min(2000, Math.max(0, Number.isInteger(body.delayMs) ? body.delayMs : 0));
    const observe = Boolean(body.observe);
    const session = typeof body.session === 'string' ? body.session : undefined;
    const uiTreeRevision = Number.isInteger(body.uiTreeRevision) ? body.uiTreeRevision : undefined;

    // B4: Pre-validate ALL steps and cumulative budget BEFORE executing step 0
    const segments = [];
    let currentBatch = [];
    let hasTargetForBatch = target.kind === 'win';
    let cumulativeBudgetMs = 0;

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!s || typeof s.op !== 'string') {
        throw new CuaError('invalid_args', `Step ${i} missing string op`, { status: 400, retry: 'safe' });
      }
      if (s.op === 'launch') {
        const resolved = resolveAllowedAppPath(s.app, this.env);
        if (!resolved.ok) {
          throw new CuaError(resolved.code, resolved.message, { status: 403, retry: 'safe' });
        }
        if (currentBatch.length > 0) {
          segments.push({ kind: 'batch', items: currentBatch });
          currentBatch = [];
        }
        segments.push({ kind: 'launch', step: s, exePath: resolved.exePath, index: i });
        hasTargetForBatch = true;
        cumulativeBudgetMs += 3000;
      } else if (s.op === 'kill') {
        if (!Number.isInteger(s.pid) || s.pid <= 0) {
          throw new CuaError('invalid_args', `Step ${i} kill requires positive integer pid`, { status: 400, retry: 'safe' });
        }
        if (s.pid === process.pid || s.pid === this.current?.proc?.pid) {
          throw new CuaError('pid_not_owned', `Refusing to kill gateway/driver PID ${s.pid}`, { status: 403, retry: 'safe' });
        }
        if (currentBatch.length > 0) {
          segments.push({ kind: 'batch', items: currentBatch });
          currentBatch = [];
        }
        segments.push({ kind: 'kill', step: s, index: i });
        cumulativeBudgetMs += 2000;
      } else {
        if (!hasTargetForBatch) {
          throw new CuaError('invalid_target', `Step ${i} (${s.op}) requires target win:<pid>:<window_id> or prior launch`, { status: 400, retry: 'safe' });
        }
        const mapped = this._mapDesktopStep(s, i, { deliveryMode, uiTreeRevision });
        currentBatch.push({ step: s, mapped, index: i });
      }
    }
    if (currentBatch.length > 0) {
      segments.push({ kind: 'batch', items: currentBatch });
    }

    for (const seg of segments) {
      if (seg.kind === 'batch') {
        cumulativeBudgetMs += estimateDesktopStepsBudgetMs(seg.items.map((x) => x.step), delayMs);
      }
    }
    if (cumulativeBudgetMs > ctx.remainingMs()) {
      throw new CuaError(
        'budget_exceeded',
        `Estimated cumulative desktop batch duration (${cumulativeBudgetMs}ms) exceeds remaining budget (${ctx.remainingMs()}ms). Split into <=8 steps or raise timeoutMs.`,
        { status: 400, retry: 'safe' },
      );
    }

    const results = [];
    let completedSteps = 0;
    let currentStepIndex = 0;
    let observeText = null;
    let activeTarget = target;

    try {
      for (let segIdx = 0; segIdx < segments.length; segIdx++) {
        const seg = segments[segIdx];
        const isLastSeg = segIdx === segments.length - 1;

        if (seg.kind === 'launch') {
          currentStepIndex = seg.index;
          const launchArgs = { path: seg.exePath };
          if (seg.step.startMinimized) launchArgs.start_minimized = true;
          if (session) launchArgs.session = session;
          const unpacked = await this.callToolUnlocked('launch_app', launchArgs, ctx);
          if (!unpacked.ok) {
            return {
              ok: false,
              completedSteps,
              failedAt: seg.index,
              error: { code: unpacked.code, retry: completedSteps > 0 ? 'unsafe' : 'safe', message: unpacked.message },
              results,
            };
          }
          const mp = /pid\s+(\d+)/i.exec(unpacked.text);
          const mw = /window_id:\s*(\d+)/i.exec(unpacked.text);
          const pid = unpacked.structuredContent?.pid ?? (mp ? Number.parseInt(mp[1], 10) : null);
          const windowId = unpacked.structuredContent?.window_id ?? (mw ? Number.parseInt(mw[1], 10) : null);
          if (Number.isInteger(pid)) {
            const identity = await this._queryIdentityWithRetry(pid);
            this.launchedPids.set(pid, {
              exePath: identity.ok && identity.found ? identity.exePath : seg.exePath,
              creationDate: identity.ok && identity.found ? identity.creationDate : null,
            });
            if (Number.isInteger(windowId)) {
              activeTarget = { kind: 'win', pid, windowId, raw: `win:${pid}:${windowId}` };
            }
          }
          completedSteps += 1;
          results.push({
            index: seg.index,
            op: 'launch',
            ok: true,
            verified: unpacked.verified,
            pid,
            windowId,
            target: pid && windowId ? `win:${pid}:${windowId}` : null,
            text: unpacked.text,
          });
        } else if (seg.kind === 'kill') {
          currentStepIndex = seg.index;
          const pid = seg.step.pid;
          const owned = this.launchedPids.get(pid);
          if (!owned) {
            throw new CuaError('pid_not_owned', `PID ${pid} was not launched by this gateway`, { status: 403, retry: 'safe' });
          }
          if (!owned.creationDate) {
            throw new CuaError('pid_not_owned', `PID ${pid} lacks verified CreationDate; refusing kill to prevent PID-reuse attack`, { status: 403, retry: 'safe' });
          }
          const current = await this.queryProcessIdentity(pid);
          if (!current.ok) {
            // Transient query failure: refuse kill WITHOUT deleting ownership record
            throw new CuaError('pid_verify_failed', `Could not verify PID ${pid} identity (${current.reason}); refusing kill`, { status: 503, retry: 'safe' });
          }
          if (
            !current.found ||
            current.exePath.toLowerCase() !== owned.exePath.toLowerCase() ||
            current.creationDate !== owned.creationDate
          ) {
            this.launchedPids.delete(pid);
            throw new CuaError('pid_not_owned', `PID ${pid} exited or was reused by a different process; refusing kill`, { status: 403, retry: 'safe' });
          }
          const killArgs = { pid };
          if (session) killArgs.session = session;
          const unpacked = await this.callToolUnlocked('kill_app', killArgs, ctx);
          this.launchedPids.delete(pid);
          if (!unpacked.ok) {
            return {
              ok: false,
              completedSteps,
              failedAt: seg.index,
              error: { code: unpacked.code, retry: 'unsafe', message: unpacked.message },
              results,
            };
          }
          completedSteps += 1;
          results.push({ index: seg.index, op: 'kill', ok: true, pid, verified: unpacked.verified, text: unpacked.text });
        } else {
          currentStepIndex = seg.items[0].index;
          const runArgs = {
            pid: activeTarget.pid,
            window_id: activeTarget.windowId,
            delivery_mode: deliveryMode,
            foreground_fallback: foreground,
            delay_ms: delayMs,
            steps: seg.items.map((x) => x.mapped),
          };
          if (session) runArgs.session = session;
          if (observe && isLastSeg) {
            runArgs.observe = { since: 'latest', include_screenshot: false };
          }
          const unpacked = await this.callToolUnlocked('run_steps', runArgs, ctx);
          if (!unpacked.ok) {
            return {
              ok: false,
              completedSteps,
              failedAt: seg.items[0].index,
              error: { code: unpacked.code, retry: 'unsafe', message: unpacked.message },
              results,
            };
          }
          completedSteps += seg.items.length;
          const truncatedOut = truncateText(unpacked.text, MAX_RESPONSE_BYTES);
          if (observe && isLastSeg) observeText = truncatedOut.text;
          results.push({
            indices: seg.items.map((x) => x.index),
            op: 'run_steps',
            ok: true,
            verified: unpacked.verified,
            text: truncatedOut.text,
          });
        }
      }

      if (observe && !observeText && activeTarget.kind === 'win' && segments[segments.length - 1]?.kind !== 'kill') {
        const snapRes = await this.snapWindowUnlocked(activeTarget, { since: 'latest', session }, ctx);
        observeText = snapRes.text;
      }

      return {
        ok: true,
        target: activeTarget.raw,
        driverEpoch: this.driverEpoch,
        completedSteps,
        verified: results.every((r) => r.verified !== false),
        results,
        observe: observeText,
      };
    } catch (err) {
      // B4: Preserve partial progress and force retry:'unsafe' whenever any step already executed
      if (completedSteps > 0) {
        return {
          ok: false,
          target: activeTarget.raw,
          completedSteps,
          failedAt: currentStepIndex,
          results,
          error: {
            code: err?.code || 'internal_error',
            retry: 'unsafe',
            message: err?.message || String(err),
          },
        };
      }
      throw err;
    }
  }

  _mapDesktopStep(step, index, { deliveryMode, uiTreeRevision }) {
    const allowed = new Set([
      'click',
      'double_click',
      'right_click',
      'set_value',
      'type_text',
      'press_key',
      'hotkey',
      'scroll',
    ]);
    if (!allowed.has(step.op)) {
      throw new CuaError('invalid_args', `Unsupported desktop op "${step.op}" at step ${index}`, { status: 400, retry: 'safe' });
    }
    const args = { delivery_mode: deliveryMode };
    if (step.elementToken) args.element_token = String(step.elementToken);
    if (uiTreeRevision !== undefined) args.ui_tree_revision = uiTreeRevision;

    switch (step.op) {
      case 'click':
      case 'double_click':
      case 'right_click':
        if (typeof step.x === 'number' && typeof step.y === 'number') {
          args.x = step.x;
          args.y = step.y;
        }
        if (step.action) args.action = String(step.action);
        break;
      case 'set_value':
        if (!step.elementToken) {
          throw new CuaError('invalid_args', `Step ${index} set_value requires elementToken`, { status: 400, retry: 'safe' });
        }
        if (typeof step.value !== 'string') {
          throw new CuaError('invalid_args', `Step ${index} set_value requires string value`, { status: 400, retry: 'safe' });
        }
        args.value = step.value;
        break;
      case 'type_text':
        if (typeof step.text !== 'string') {
          throw new CuaError('invalid_args', `Step ${index} type_text requires string text`, { status: 400, retry: 'safe' });
        }
        args.text = step.text;
        if (Number.isInteger(step.delayMs)) args.delay_ms = Math.min(200, Math.max(0, step.delayMs));
        break;
      case 'press_key':
        if (typeof step.key !== 'string' || !step.key) {
          throw new CuaError('invalid_args', `Step ${index} press_key requires key`, { status: 400, retry: 'safe' });
        }
        args.key = step.key;
        if (Array.isArray(step.modifiers)) args.modifiers = step.modifiers.map(String);
        break;
      case 'hotkey':
        if (!Array.isArray(step.keys) || step.keys.length < 2) {
          throw new CuaError('invalid_args', `Step ${index} hotkey requires keys array (>=2)`, { status: 400, retry: 'safe' });
        }
        args.keys = step.keys.map(String);
        break;
      case 'scroll':
        if (!['up', 'down', 'left', 'right'].includes(step.direction)) {
          throw new CuaError('invalid_args', `Step ${index} scroll requires valid direction`, { status: 400, retry: 'safe' });
        }
        args.direction = step.direction;
        if (Number.isInteger(step.amount)) args.amount = Math.min(50, Math.max(1, step.amount));
        break;
    }

    const mapped = { tool: step.op, args };
    if (Number.isInteger(step.timeoutMs)) mapped.timeout_ms = Math.min(10_000, Math.max(0, step.timeoutMs));
    return mapped;
  }

  health() {
    return {
      enabled: this.enabled,
      status: this.status,
      detail: this.statusDetail,
      version: this.serverVersion,
      expectedVersion: EXPECTED_CUA_VERSION,
      pid: this.current?.proc?.pid ?? null,
      driverEpoch: this.driverEpoch,
      restartCount: this.restartCount,
      missingTools: this.missingTools,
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
        clearTimeout(graceTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      proc.once('exit', finish);
      const graceTimer = setTimeout(() => {
        try { proc.kill(); } catch {}
      }, 2000);
      // B5: After kill(), wait up to 2 more seconds for exit event before returning
      const hardTimer = setTimeout(finish, 4000);
      try {
        proc.stdin.end();
      } catch {
        try { proc.kill(); } catch {}
      }
    });
  }
}
