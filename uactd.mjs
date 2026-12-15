#!/usr/bin/env node
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PORT,
  DEFAULT_TIMEOUT_MS,
  EXIT_CODES,
  MAX_BODY_BYTES,
  MAX_TIMEOUT_MS,
  MAX_WAIT_HUMAN_MS,
  PINNED_EXT_ID,
  PINNED_EXT_ORIGIN,
  getAliasesForInstance,
  getExtConfigPath,
  getForbiddenUrlHosts,
  getRuntimePaths,
  hardenPathBestEffort,
  isBrowserTargetKind,
  isCdpPortAllowed,
  isDesktopTargetKind,
  isForbiddenUrl,
  parseTarget,
  readAliases,
  resolveInstanceAlias,
  validateUploadFiles,
} from './lib/config.mjs';
import { KeyedMutex, MutexError } from './lib/mutex.mjs';
import { WinBridge, WinBridgeError } from './lib/win-bridge.mjs';
import { LinuxBridge, LinuxBridgeError } from './lib/linux-bridge.mjs';
import { CdpBridge, CdpError } from './lib/cdp-bridge.mjs';
import { AdbBridge, AdbError } from './lib/adb-bridge.mjs';
import { attachUpgradeHandler } from './lib/ws-server.mjs';
import { ExtHub } from './lib/ext-hub.mjs';
import { ensureHud, pollHudSignal, probeHudSignal, removeHud } from './lib/hud-overlay.mjs';

export function detectIntegrityLevel({ platform = process.platform, geteuid = process.geteuid } = {}) {
  if (platform !== 'win32') {
    if (typeof geteuid === 'function') {
      return Promise.resolve(geteuid() === 0 ? 'root' : 'user');
    }
    return Promise.resolve('user');
  }
  return new Promise((resolve) => {
    const child = cp.spawn('whoami.exe', ['/groups'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve('unknown');
    }, 3000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', () => { clearTimeout(timer); resolve('unknown'); });
    child.on('close', () => {
      clearTimeout(timer);
      if (/S-1-16-12288|High Mandatory Level/i.test(out)) return resolve('High');
      if (/S-1-16-16384|System Mandatory Level/i.test(out)) return resolve('System');
      if (/S-1-16-8192|Medium Mandatory Level/i.test(out)) return resolve('Medium');
      if (/S-1-16-4096|Low Mandatory Level/i.test(out)) return resolve('Low');
      resolve('unknown');
    });
  });
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject({ status: 413, code: 'payload_too_large', message: `Request body exceeds ${maxBytes} bytes` });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject({ status: 400, code: 'invalid_args', message: 'JSON body must be an object' });
        }
        resolve(parsed);
      } catch (e) {
        reject({ status: 400, code: 'invalid_args', message: `Malformed JSON body: ${e.message}` });
      }
    });
    req.on('error', (err) => {
      if (!aborted) reject({ status: 400, code: 'invalid_args', message: err.message });
    });
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function appendAudit(auditFile, entry) {
  if (!auditFile) return;
  try {
    fs.appendFileSync(auditFile, JSON.stringify(entry) + '\n', 'utf8');
  } catch {}
}

// Minimal CDP method allowlist for POST /ext-cdp (zero-port extension CDP proxy; strictly blocks Runtime.enable/Network.*/Storage.*)
const EXT_CDP_ALLOWED_METHODS = new Set([
  'Runtime.evaluate',
  'DOM.setFileInputFiles',
  'Input.insertText',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Emulation.setFocusEmulationEnabled',
  'Page.enable',
  'Page.handleJavaScriptDialog',
  'Page.captureScreenshot',
]);
const EXT_CDP_MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB for large base64 PNG payloads (e.g. x-article-draft)
const EXT_CDP_MAX_SCREENSHOT_BYTES = 12 * 1024 * 1024;

// Write-class CDP methods blocked on /ext-cdp when tabOwnership === 'user_in_control'
const EXT_CDP_WRITE_METHODS = new Set([
  'DOM.setFileInputFiles',
  'DOM.focus',
  'Page.navigate',
  'Page.reload',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
]);

function isExtCdpWriteMethod(method) {
  return typeof method === 'string' && (method.startsWith('Input.') || EXT_CDP_WRITE_METHODS.has(method));
}

const AUTO_FRONT_BLOCK_CODES = new Set(['hit_mismatch', 'target_disabled', 'wait_failed_text']);

function checkExtCdpDualGate(env, instanceId) {
  if (String(env?.UACT_ALLOW_EXT_CDP || '') !== '1') {
    return {
      ok: false,
      code: 'ext_cdp_disabled',
      message: 'POST /ext-cdp and auto-dialog modes are disabled (set UACT_ALLOW_EXT_CDP=1 and UACT_EXT_CDP_INSTANCES=<ids>)',
    };
  }
  const allowList = new Set(
    String(env?.UACT_EXT_CDP_INSTANCES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (allowList.size === 0 || !instanceId || !allowList.has(String(instanceId))) {
    return {
      ok: false,
      code: 'ext_cdp_instance_forbidden',
      message: `Extension instance "${instanceId || ''}" is not in UACT_EXT_CDP_INSTANCES allowlist`,
    };
  }
  return { ok: true };
}

export function createGatewayServer({
  token = crypto.randomBytes(32).toString('hex'),
  extToken = crypto.randomBytes(32).toString('hex'),
  env = process.env,
  cuaBridge,
  cdpBridge,
  adbBridge = null,
  extHub = null,
  mutex = new KeyedMutex({ maxQueue: 16 }),
  auditFile = null,
  runtimeDir = null,
  integrityLevel = 'unknown',
  allowedExtOrigins = new Set([PINNED_EXT_ORIGIN]),
  onShutdownRequest = null,
} = {}) {
  const startedAt = Date.now();
  const effectiveRuntimeDir = runtimeDir || getRuntimePaths(env?.UACT_RUNTIME_DIR || undefined, env).dir;
  let boundPort = null;

  // Lock-free ownership map: key = target lockKey (ext:<instId>:<tabId> | cdp:<port>:<id>), value = 'user_in_control' (default 'agent')
  const tabOwnership = new Map();
  // Tabs opened with --hud keep HUD active by default across actions until closed/detached
  const hudAutoTabs = new Set();

  // Lightweight attach cache for /ext-cdp; automatically invalidated on detach/disconnect/close
  const extCdpReadyTabs = new Set();
  if (extHub) {
    extHub.on('cdp_detach', (ev) => {
      if (ev?.instanceId && Number.isInteger(ev?.tabId)) {
        const key = `ext:${ev.instanceId}:${ev.tabId}`;
        extCdpReadyTabs.delete(key);
        tabOwnership.delete(key);
        hudAutoTabs.delete(key);
      }
    });
    extHub.on('disconnected', (instId) => {
      const prefix = `ext:${instId}:`;
      for (const k of [...extCdpReadyTabs]) {
        if (k.startsWith(prefix)) extCdpReadyTabs.delete(k);
      }
      for (const k of [...tabOwnership.keys()]) {
        if (k.startsWith(prefix)) tabOwnership.delete(k);
      }
      for (const k of [...hudAutoTabs]) {
        if (k.startsWith(prefix)) hudAutoTabs.delete(k);
      }
    });
  }

  const getOwner = (lockKey) => tabOwnership.get(lockKey) || 'agent';

  // Lock-free write guard + fast (<=300ms) HUD resume probe before returning 409 user_in_control
  const checkOwnershipBeforeWrite = async (parsed) => {
    if (!parsed || !isBrowserTargetKind(parsed.kind)) return { allowed: true };
    if (getOwner(parsed.lockKey) !== 'user_in_control') return { allowed: true };

    const probe = await probeHudSignal(cdpBridge, extHub, parsed, {
      consume: true,
      reattachOnMissing: true,
      mode: 'user_in_control',
      label: '人工接管中 · 完成后点继续',
      timeoutMs: 300,
    });
    if (probe?.signal?.action === 'resume') {
      tabOwnership.delete(parsed.lockKey);
      const sess = cdpBridge?.sessions?.get(parsed.lockKey);
      if (sess && !sess.closed && !hudAutoTabs.has(parsed.lockKey)) {
        removeHud(sess, { timeoutMs: 250 }).catch(() => {});
      }
      return { allowed: true, resumedByHud: true };
    }
    return { allowed: false, hudReattached: Boolean(probe?.reattached) };
  };

  const sendUserInControl409 = (res, parsed, { hudReattached = false } = {}) =>
    sendJson(res, 409, {
      ok: false,
      error: {
        code: 'user_in_control',
        retry: 'safe',
        message: `Target ${parsed.raw} is currently under user control. Click [▶ 继续] in HUD or run "uact resume ${parsed.raw}" to resume automation.`,
        details: { target: parsed.raw, owner: 'user_in_control', hudReattached },
      },
    });

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    let urlObj;
    let pathname = '/';
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = urlObj.pathname;
    } catch {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'invalid_args', retry: 'safe', message: 'Malformed request URL' },
      });
    }

    // 1. Drop ALL browser-originated HTTP requests at TCP level (anti CSRF / PNA / loopback port-probe);
    //    returning HTTP 403 lets web pages detect the gateway via fetch(..., {mode:'no-cors'}) resolving.
    if (req.headers['origin'] !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      req.socket.destroy();
      return;
    }

    // 2. Strict Host check (anti DNS-rebinding)
    const host = String(req.headers['host'] || '').toLowerCase();
    const expectedPort = boundPort ?? server.address()?.port;
    const validHosts = expectedPort
      ? new Set([`127.0.0.1:${expectedPort}`, `localhost:${expectedPort}`])
      : new Set(['127.0.0.1', 'localhost']);
    if (!validHosts.has(host)) {
      return sendJson(res, 403, {
        ok: false,
        error: { code: 'forbidden', retry: 'safe', message: `Invalid Host header: ${host}` },
      });
    }

    // 3. Bearer token auth (constant-time)
    const auth = String(req.headers['authorization'] || '');
    if (!auth.startsWith('Bearer ') || !safeEqualString(auth.slice(7), token)) {
      return sendJson(res, 401, {
        ok: false,
        error: { code: 'unauthorized', retry: 'safe', message: 'Missing or invalid Bearer token' },
      });
    }

    const handleErr = (err, auditMeta = null) => {
      let status = 500;
      if (typeof err?.status === 'number') status = err.status;
      else if (err instanceof WinBridgeError || err instanceof LinuxBridgeError || err instanceof CdpError || err instanceof AdbError || err instanceof MutexError) status = err.status;
      const code = err?.code || 'internal_error';
      const defaultRetry = status >= 400 && status < 500 && status !== 409 && status !== 422 ? 'safe' : 'unsafe';
      const retry = err?.retry || defaultRetry;
      const message = err?.message || String(err);
      if (auditMeta) {
        appendAudit(auditFile, {
          ts: new Date().toISOString(),
          route: pathname,
          target: auditMeta.target,
          ops: auditMeta.ops,
          durationMs: Date.now() - t0,
          ok: false,
          errorCode: code,
        });
      }
      return sendJson(res, status, {
        ok: false,
        error: { code, retry, message, ...(err?.details ? { details: err.details } : {}) },
      });
    };

    try {
      // GET /health
      if (req.method === 'GET' && pathname === '/health') {
        const aliases = readAliases(effectiveRuntimeDir);
        const rawExtStats = extHub ? { extId: PINNED_EXT_ID, ...extHub.stats() } : { connected: false, instanceCount: 0, instances: [] };
        const extWithAliases = {
          ...rawExtStats,
          aliases,
          instances: Array.isArray(rawExtStats.instances)
            ? rawExtStats.instances.map((x) => ({
                ...x,
                aliases: getAliasesForInstance(x.instanceId, aliases),
              }))
            : [],
        };
        const adbHealth = adbBridge
          ? await adbBridge.healthAsync()
          : { enabled: false, available: false, status: 'disabled', reason: 'not_configured', devices: { online: 0, unavailable: 0 } };
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          port: expectedPort,
          uptimeMs: Date.now() - startedAt,
          integrityLevel,
          integrityWarning:
            integrityLevel === 'High' || integrityLevel === 'System' || integrityLevel === 'root'
              ? `Gateway running at ${integrityLevel} privilege; unprivileged local clients can reach it via loopback.`
              : null,
          cua: cuaBridge ? cuaBridge.health() : { enabled: false, status: 'disabled' },
          desktop: cuaBridge ? cuaBridge.health() : { enabled: false, status: 'disabled' },
          cdp: cdpBridge ? cdpBridge.stats() : { activeSockets: 0, cachedSnapshots: 0 },
          adb: adbHealth,
          ext: extWithAliases,
          ownership: { userInControlCount: tabOwnership.size },
          mutex: mutex.stats(),
        });
      }

      // GET /ownership (lock-free, never enters KeyedMutex)
      if (req.method === 'GET' && pathname === '/ownership') {
        const targetRaw = urlObj.searchParams.get('target');
        if (targetRaw) {
          const parsed = parseTarget(targetRaw);
          if (!parsed.ok || !isBrowserTargetKind(parsed.kind)) {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/ownership requires ext: or cdp: target' } });
          }
          return sendJson(res, 200, { ok: true, target: parsed.raw, owner: getOwner(parsed.lockKey) });
        }
        const entries = {};
        for (const [k, v] of tabOwnership.entries()) entries[k] = v;
        return sendJson(res, 200, { ok: true, ownership: entries });
      }

      // POST /takeover (lock-free, never enters KeyedMutex)
      if (req.method === 'POST' && pathname === '/takeover') {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        if (!parsed.ok || !isBrowserTargetKind(parsed.kind)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/takeover requires ext: or cdp: target' } });
        }
        tabOwnership.set(parsed.lockKey, 'user_in_control');
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '人工接管中 · 完成后点继续';
        const sess = cdpBridge?.sessions?.get(parsed.lockKey);
        if (sess && !sess.closed && body.hud !== false) {
          ensureHud(sess, { mode: 'user_in_control', label: reason, timeoutMs: 300 }).catch(() => {});
        }
        return sendJson(res, 200, { ok: true, target: parsed.raw, owner: 'user_in_control' });
      }

      // POST /resume (lock-free, never enters KeyedMutex)
      if (req.method === 'POST' && pathname === '/resume') {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        if (!parsed.ok || !isBrowserTargetKind(parsed.kind)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/resume requires ext: or cdp: target' } });
        }
        tabOwnership.delete(parsed.lockKey);
        const sess = cdpBridge?.sessions?.get(parsed.lockKey);
        if (sess && !sess.closed && sess.hudEnabled) {
          if (hudAutoTabs.has(parsed.lockKey)) {
            ensureHud(sess, { mode: 'agent', label: 'UACT 运行中', timeoutMs: 300 }).catch(() => {});
          } else {
            removeHud(sess, { timeoutMs: 300 }).catch(() => {});
          }
        }
        return sendJson(res, 200, { ok: true, target: parsed.raw, owner: 'agent' });
      }

      // POST /bring-to-front (activates tab + focuses window with drawAttention; graceful downgrade on old extension)
      if (req.method === 'POST' && pathname === '/bring-to-front') {
        const body = await readJsonBody(req);
        if (!extHub) {
          return sendJson(res, 503, { ok: false, error: { code: 'ext_not_connected', retry: 'safe', message: 'Extension bridge not enabled' } });
        }
        const parsed = parseTarget(body.target);
        if (!parsed.ok || parsed.kind !== 'ext') {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/bring-to-front requires ext:<instanceId>:<tabId>' } });
        }
        const resFront = await extHub.bringToFront(parsed.instanceId, parsed.tabId, 4000);
        return sendJson(res, 200, { target: parsed.raw, ...resFront });
      }

      // POST /wait-human (dedicated lock-free polling route, up to 300s)
      if (req.method === 'POST' && pathname === '/wait-human') {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        if (!parsed.ok || !isBrowserTargetKind(parsed.kind)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/wait-human requires ext: or cdp: target' } });
        }
        const waitTimeoutMs = Math.min(
          MAX_WAIT_HUMAN_MS,
          Math.max(500, Number.isInteger(body.timeoutMs) ? body.timeoutMs : 120_000),
        );
        const pollMs = Math.min(1000, Math.max(40, Number.isInteger(body.pollIntervalMs) ? body.pollIntervalMs : 300));
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '等待人工处理 · 完成后点继续';
        const autoFront = body.autoFront !== false;
        const untilTerms = typeof body.untilText === 'string' && body.untilText.trim()
          ? body.untilText.split('|').map((s) => s.trim().toLowerCase()).filter(Boolean)
          : [];

        let bringToFrontRes = null;
        if (autoFront && parsed.kind === 'ext' && extHub) {
          bringToFrontRes = await extHub.bringToFront(parsed.instanceId, parsed.tabId, 3000).catch((e) => ({
            ok: false,
            reason: e?.code || 'bring_to_front_failed',
            message: e?.message || String(e),
          }));
        }

        // Briefly obtain session (if needed) to mount orange HUD pill, then immediately release KeyedMutex!
        let sess = cdpBridge?.sessions?.get(parsed.lockKey) || null;
        if ((!sess || sess.closed) && cdpBridge) {
          try {
            sess = await mutex.run(
              parsed.lockKey,
              (ctx) => cdpBridge._getSessionUnlocked(parsed, ctx),
              { deadlineMs: Date.now() + 5000 },
            );
          } catch {
            sess = null;
          }
        }
        if (sess && !sess.closed) {
          await ensureHud(sess, { mode: 'user_in_control', label: reason, timeoutMs: 800 });
        }

        tabOwnership.set(parsed.lockKey, 'user_in_control');
        const tStart = Date.now();
        let resumedBy = null;

        while (Date.now() - tStart < waitTimeoutMs) {
          // 1. External API / CLI `uact resume`
          if (getOwner(parsed.lockKey) !== 'user_in_control') {
            resumedBy = 'api_resume';
            break;
          }
          // 2. HUD button signal + cross-navigation HUD re-attachment
          const liveSess = cdpBridge?.sessions?.get(parsed.lockKey) || sess;
          if (liveSess && !liveSess.closed && liveSess.transport?.isOpen?.()) {
            const probe = await pollHudSignal(liveSess, {
              consume: true,
              reattachOnMissing: true,
              mode: 'user_in_control',
              label: reason,
              timeoutMs: 300,
            });
            if (probe?.signal?.action === 'resume') {
              resumedBy = 'hud_button';
              break;
            }
            // 3. Optional untilText check
            if (untilTerms.length > 0 && typeof cdpBridge?._collectAllFramesText === 'function') {
              const txt = (await cdpBridge._collectAllFramesText(liveSess, 500).catch(() => '')).toLowerCase();
              if (untilTerms.some((term) => txt.includes(term))) {
                resumedBy = 'until_text';
                break;
              }
            }
          }
          const rem = waitTimeoutMs - (Date.now() - tStart);
          if (rem <= 0) break;
          await new Promise((r) => setTimeout(r, Math.min(pollMs, rem)));
        }

        const elapsedMs = Date.now() - tStart;
        if (resumedBy) {
          tabOwnership.delete(parsed.lockKey);
          const liveSess = cdpBridge?.sessions?.get(parsed.lockKey) || sess;
          if (liveSess && !liveSess.closed) {
            if (hudAutoTabs.has(parsed.lockKey)) {
              await ensureHud(liveSess, { mode: 'agent', label: 'UACT 运行中', timeoutMs: 300 });
            } else {
              await removeHud(liveSess, { timeoutMs: 350 });
            }
          }
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: ['wait_human'], durationMs: elapsedMs, ok: true, errorCode: null });
          return sendJson(res, 200, {
            ok: true,
            target: parsed.raw,
            resumedBy,
            elapsedMs,
            ...(bringToFrontRes ? { bringToFront: bringToFrontRes } : {}),
          });
        }

        appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: ['wait_human'], durationMs: elapsedMs, ok: false, errorCode: 'wait_human_timeout' });
        return sendJson(res, 408, {
          ok: false,
          error: {
            code: 'wait_human_timeout',
            retry: 'safe',
            message: `wait-human timed out after ${elapsedMs}ms waiting for human resume on ${parsed.raw}`,
            details: { target: parsed.raw, elapsedMs, owner: getOwner(parsed.lockKey) },
          },
        });
      }

      // POST /verify (standalone read-only multi-predicate steady-state verification)
      if (req.method === 'POST' && pathname === '/verify') {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        if (!parsed.ok || !isBrowserTargetKind(parsed.kind)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/verify requires ext: or cdp: target' } });
        }
        if (parsed.kind === 'cdp') {
          const portCheck = isCdpPortAllowed(parsed.port, env);
          if (!portCheck.allowed) {
            return sendJson(res, 403, { ok: false, error: { code: portCheck.code, retry: 'safe', message: portCheck.message } });
          }
        }
        const reqTimeout = Math.min(
          MAX_TIMEOUT_MS,
          Math.max(1000, Number.isInteger(body.timeoutMs) ? body.timeoutMs + 2000 : DEFAULT_TIMEOUT_MS),
        );
        const deadlineMs = Date.now() + reqTimeout;
        const result = await mutex.run(
          parsed.lockKey,
          (ctx) => cdpBridge.verifyUnlocked(parsed, body, ctx),
          { deadlineMs },
        );
        return sendJson(res, 200, result);
      }

      // POST /shutdown
      if (req.method === 'POST' && pathname === '/shutdown') {
        sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid });
        if (onShutdownRequest) setImmediate(() => onShutdownRequest());
        return;
      }

      // POST /open-tab (creates a managed tab inside the UACT TabGroup via uact-ext)
      if (req.method === 'POST' && pathname === '/open-tab') {
        const body = await readJsonBody(req);
        if (!extHub) {
          return sendJson(res, 503, { ok: false, error: { code: 'ext_not_connected', retry: 'safe', message: 'Extension bridge not enabled' } });
        }
        const url = String(body.url || '');
        if (!/^https?:\/\//i.test(url)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_args', retry: 'safe', message: 'open-tab requires http(s) url' } });
        }
        const rawInst = typeof body.instanceId === 'string' && body.instanceId.trim() ? body.instanceId.trim() : null;
        const resolvedInst = rawInst ? resolveInstanceAlias(rawInst, effectiveRuntimeDir) : null;
        const targetInstanceId = resolvedInst ? resolvedInst.instanceId : null;
        const autoAcceptDialogs = Boolean(body.autoAcceptDialogs);
        if (autoAcceptDialogs) {
          const gate = checkExtCdpDualGate(env, targetInstanceId || null);
          if (!gate.ok) {
            return sendJson(res, 403, { ok: false, error: { code: gate.code, retry: 'safe', message: gate.message } });
          }
        }
        const instLockKey = `ext-tabgroup:${targetInstanceId || 'default'}`;
        const out = await mutex.run(instLockKey, async () => {
          const openOpts = {
            instanceId: targetInstanceId,
            requestedLabel: rawInst,
            requireInstanceId: Boolean(body.requireInstanceId),
            active: Boolean(body.active),
            autoAcceptDialogs,
          };
          try {
            return await extHub.openTab(url, openOpts, 5000);
          } catch (err) {
            if (/No group with id/i.test(String(err?.message || ''))) {
              await new Promise((r) => setTimeout(r, 150));
              return await extHub.openTab(url, openOpts, 5000);
            }
            throw err;
          }
        }, { deadlineMs: Date.now() + 12_000 });
        if (Boolean(body.hud) && out?.target) {
          hudAutoTabs.add(out.target);
        }
        appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: out.target, ops: ['open_tab'], durationMs: Date.now() - t0, ok: true, errorCode: null });
        return sendJson(res, 200, { ...out, ...(body.hud ? { hud: true } : {}), ...(resolvedInst?.alias ? { alias: resolvedInst.alias } : {}) });
      }

      // POST /close-tab (closes a managed tab inside the UACT TabGroup via uact-ext)
      if (req.method === 'POST' && pathname === '/close-tab') {
        const body = await readJsonBody(req);
        if (!extHub) {
          return sendJson(res, 503, { ok: false, error: { code: 'ext_not_connected', retry: 'safe', message: 'Extension bridge not enabled' } });
        }
        const parsed = parseTarget(body.target);
        if (!parsed.ok || parsed.kind !== 'ext') {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/close-tab requires ext:<instanceId>:<tabId>' } });
        }
        const ownCheck = await checkOwnershipBeforeWrite(parsed);
        if (!ownCheck.allowed) {
          return sendUserInControl409(res, parsed, ownCheck);
        }
        const force = Boolean(body.force);
        const forceBeforeUnload = Boolean(body.forceBeforeUnload);
        if (forceBeforeUnload) {
          const gate = checkExtCdpDualGate(env, parsed.instanceId);
          if (!gate.ok) {
            return sendJson(res, 403, { ok: false, error: { code: gate.code, retry: 'safe', message: gate.message } });
          }
        }
        const deadlineMs = Date.now() + 7000;
        try {
          const out = await mutex.run(parsed.lockKey, async () => {
            extCdpReadyTabs.delete(parsed.lockKey);
            if (!forceBeforeUnload) {
              await cdpBridge.detachUnlocked(parsed).catch(() => {});
            } else if (cdpBridge?.sessions?.has(parsed.lockKey)) {
              const s = cdpBridge.sessions.get(parsed.lockKey);
              cdpBridge.sessions.delete(parsed.lockKey);
              if (s) s.closed = true;
            }
            await mutex.run(`ext-tabgroup:${parsed.instanceId}`, async () => {
              await extHub.closeTab(parsed.instanceId, parsed.tabId, { force, forceBeforeUnload }, 6000);
            }, { deadlineMs });
            tabOwnership.delete(parsed.lockKey);
            hudAutoTabs.delete(parsed.lockKey);
            return { ok: true, target: parsed.raw, closed: true };
          }, { deadlineMs });
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: ['close_tab'], durationMs: Date.now() - t0, ok: true, errorCode: null });
          return sendJson(res, 200, out);
        } catch (err) {
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: ['close_tab'], durationMs: Date.now() - t0, ok: false, errorCode: err?.code || 'internal_error' });
          throw err;
        }
      }

      // POST /ext-tab (controlled tab get/update/list for ext: targets inside UACT TabGroup)
      if (req.method === 'POST' && pathname === '/ext-tab') {
        const body = await readJsonBody(req);
        if (!extHub) {
          return sendJson(res, 503, { ok: false, error: { code: 'ext_not_connected', retry: 'safe', message: 'Extension bridge not enabled' } });
        }
        const op = String(body.op || '');
        if (op === 'list') {
          const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
          if (!instanceId) {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_args', retry: 'safe', message: '/ext-tab list requires explicit instanceId' } });
          }
          const tabs = await extHub.listInstanceTabs(instanceId, 4000);
          return sendJson(res, 200, { ok: true, instanceId, tabs });
        }
        const parsed = parseTarget(body.target);
        if (!parsed.ok || parsed.kind !== 'ext') {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/ext-tab requires ext:<instanceId>:<tabId>' } });
        }
        if (op === 'get') {
          const tab = await extHub.getTab(parsed.instanceId, parsed.tabId, 4000);
          return sendJson(res, 200, { ok: true, target: parsed.raw, tab });
        }
        if (op === 'update') {
          if (typeof body.active !== 'boolean') {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_args', retry: 'safe', message: '/ext-tab update requires boolean active' } });
          }
          const out = await extHub.updateTab(parsed.instanceId, parsed.tabId, { active: body.active }, 4000);
          return sendJson(res, 200, { ok: true, target: parsed.raw, ...out });
        }
        return sendJson(res, 400, { ok: false, error: { code: 'invalid_args', retry: 'safe', message: `Unsupported /ext-tab op: ${op}` } });
      }

      // POST /ext-cdp (controlled zero-port CDP passthrough gated by UACT_ALLOW_EXT_CDP=1 + UACT_EXT_CDP_INSTANCES)
      if (req.method === 'POST' && pathname === '/ext-cdp') {
        const body = await readJsonBody(req, EXT_CDP_MAX_BODY_BYTES);
        if (!extHub) {
          return sendJson(res, 503, { ok: false, error: { code: 'ext_not_connected', retry: 'safe', message: 'Extension bridge not enabled' } });
        }
        const parsed = parseTarget(body.target);
        if (!parsed.ok || parsed.kind !== 'ext') {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/ext-cdp requires ext:<instanceId>:<tabId>' } });
        }
        const gate = checkExtCdpDualGate(env, parsed.instanceId);
        if (!gate.ok) {
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [String(body.method || '?')], durationMs: Date.now() - t0, ok: false, errorCode: gate.code });
          return sendJson(res, 403, { ok: false, error: { code: gate.code, retry: 'safe', message: gate.message } });
        }
        const method = String(body.method || '');
        if (!EXT_CDP_ALLOWED_METHODS.has(method)) {
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [method || '?'], durationMs: Date.now() - t0, ok: false, errorCode: 'cdp_method_forbidden' });
          return sendJson(res, 403, { ok: false, error: { code: 'cdp_method_forbidden', retry: 'safe', message: `CDP method "${method}" is not allowed on /ext-cdp` } });
        }
        if (isExtCdpWriteMethod(method)) {
          const ownCheck = await checkOwnershipBeforeWrite(parsed);
          if (!ownCheck.allowed) {
            appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [method], durationMs: Date.now() - t0, ok: false, errorCode: 'user_in_control' });
            return sendUserInControl409(res, parsed, ownCheck);
          }
        }
        let params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? { ...body.params } : {};
        if (method === 'Page.captureScreenshot') {
          const safeParams = {};
          if (typeof params.format === 'string') safeParams.format = params.format;
          if (typeof params.quality === 'number') safeParams.quality = params.quality;
          if (typeof params.fromSurface === 'boolean') safeParams.fromSurface = params.fromSurface;
          params = safeParams;
        }
        if (method === 'DOM.setFileInputFiles') {
          const check = validateUploadFiles(params.files, env);
          if (!check.ok) {
            appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [method], durationMs: Date.now() - t0, ok: false, errorCode: check.code });
            return sendJson(res, 403, { ok: false, error: { code: check.code, retry: 'safe', message: check.message } });
          }
          params.files = check.files;
        }
        const reqTimeout = Number.isInteger(body.timeoutMs)
          ? Math.min(MAX_TIMEOUT_MS, Math.max(1000, body.timeoutMs))
          : 30_000;
        const deadlineMs = Date.now() + reqTimeout;

        try {
          const result = await mutex.run(parsed.lockKey, async (ctx) => {
            const ensureAttachedLight = async () => {
              if (extCdpReadyTabs.has(parsed.lockKey)) return;
              const attachBudget = Math.min(5000, Math.max(1500, ctx.remainingMs()));
              await extHub.attachTab(parsed.instanceId, parsed.tabId, attachBudget);
              await extHub.sendCdpCommand(parsed.instanceId, parsed.tabId, 'Page.enable', {}, null, Math.min(3000, attachBudget)).catch(() => {});
              // Deliberately do NOT keep Emulation.setFocusEmulationEnabled(true) pinned across attaches
              // (avoids hidden tabs falsely reporting document.hasFocus() === true to anti-bot scripts).
              extCdpReadyTabs.add(parsed.lockKey);
            };

            if (method === 'Runtime.evaluate' || method === 'Page.captureScreenshot') {
              const liveTab = await extHub.getTab(parsed.instanceId, parsed.tabId, Math.min(3000, Math.max(1000, ctx.remainingMs())));
              if (isForbiddenUrl(liveTab?.url, env).forbidden || isForbiddenUrl(liveTab?.pendingUrl, env).forbidden) {
                extCdpReadyTabs.delete(parsed.lockKey);
                const err = new Error(`Blocked ${method} on forbidden domain`);
                err.code = 'url_forbidden';
                err.status = 403;
                throw err;
              }
            }

            await ensureAttachedLight();
            try {
              return await extHub.sendCdpCommand(parsed.instanceId, parsed.tabId, method, params, null, Math.max(1000, ctx.remainingMs()));
            } catch (cmdErr) {
              const msg = cmdErr?.message || '';
              if (/not attached|debugger is not attached|no target with given id/i.test(msg)) {
                extCdpReadyTabs.delete(parsed.lockKey);
                await ensureAttachedLight();
                return await extHub.sendCdpCommand(parsed.instanceId, parsed.tabId, method, params, null, Math.max(1000, ctx.remainingMs()));
              }
              throw cmdErr;
            }
          }, { deadlineMs });

          if (method === 'Page.captureScreenshot' && typeof result?.data === 'string' && result.data.length > EXT_CDP_MAX_SCREENSHOT_BYTES) {
            appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [method], durationMs: Date.now() - t0, ok: false, errorCode: 'payload_too_large' });
            return sendJson(res, 413, { ok: false, error: { code: 'payload_too_large', retry: 'safe', message: `Screenshot base64 exceeds ${EXT_CDP_MAX_SCREENSHOT_BYTES} bytes` } });
          }

          const respBytes = method === 'Page.captureScreenshot' ? (result?.data?.length || 0) : Buffer.byteLength(JSON.stringify(result || {}), 'utf8');
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [method], responseBytes: respBytes, durationMs: Date.now() - t0, ok: true, errorCode: null });
          return sendJson(res, 200, { ok: true, target: parsed.raw, result: result || {} });
        } catch (err) {
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: [method], durationMs: Date.now() - t0, ok: false, errorCode: err?.code || 'internal_error' });
          throw err;
        }
      }

      // POST /detach (explicitly detach chrome.debugger from an ext: or cdp: target)
      if (req.method === 'POST' && pathname === '/detach') {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        if (!parsed.ok || !isBrowserTargetKind(parsed.kind)) {
          return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: '/detach requires ext:<instanceId>:<tabId> or cdp:<port>:<targetId>' } });
        }
        const deadlineMs = Date.now() + 5000;
        const out = await mutex.run(parsed.lockKey, () => {
          if (parsed.kind === 'ext') extCdpReadyTabs.delete(parsed.lockKey);
          return cdpBridge.detachUnlocked(parsed);
        }, { deadlineMs });
        return sendJson(res, 200, out);
      }

      // GET /targets
      if (req.method === 'GET' && pathname === '/targets') {
        const deadlineMs = Date.now() + DEFAULT_TIMEOUT_MS;
        const portsRaw = urlObj.searchParams.get('ports') || env.UACT_DEFAULT_SCAN_PORTS || '';
        const noExt = urlObj.searchParams.get('noExt') === 'true';
        const instanceParam = (urlObj.searchParams.get('instance') || '').trim();
        const ports = portsRaw
          ? portsRaw.split(',').map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n))
          : [];
        for (const p of ports) {
          const check = isCdpPortAllowed(p, env);
          if (!check.allowed) {
            return sendJson(res, 403, { ok: false, error: { code: check.code, retry: 'safe', message: check.message } });
          }
        }

        const winFilter = {
          app: urlObj.searchParams.get('app') || undefined,
          pid: urlObj.searchParams.get('pid') ? Number.parseInt(urlObj.searchParams.get('pid'), 10) : undefined,
          onScreenOnly: urlObj.searchParams.get('onScreenOnly') === 'true',
          session: urlObj.searchParams.get('session') || undefined,
        };

        let extPagesPromise = Promise.resolve([]);
        if (instanceParam && !noExt) {
          if (!extHub) {
            return sendJson(res, 503, { ok: false, error: { code: 'ext_not_connected', retry: 'safe', message: `Extension bridge not enabled (requested instance "${instanceParam}")` } });
          }
          const resolved = resolveInstanceAlias(instanceParam, effectiveRuntimeDir);
          extPagesPromise = extHub.listInstanceTabs(resolved.instanceId, 3000).catch((err) => {
            if (err?.code === 'ext_not_connected') {
              const label = resolved.alias ? `${resolved.alias} (instanceId=${resolved.instanceId})` : resolved.instanceId;
              const wrapped = new Error(`Extension instance "${label}" is not connected (strictly refusing fallback to other instances)`);
              wrapped.code = 'ext_not_connected';
              wrapped.status = 503;
              wrapped.retry = 'safe';
              throw wrapped;
            }
            throw err;
          });
        } else if (extHub && !noExt) {
          extPagesPromise = extHub.listAllTabs(3000);
        }

        const [windows, extPagesRaw, pages, adbDevices] = await Promise.all([
          cuaBridge && cuaBridge.enabled
            ? mutex.run('cua:desktop', (ctx) => cuaBridge.listWindowsUnlocked(winFilter, ctx), { deadlineMs })
            : Promise.resolve([]),
          extPagesPromise,
          cdpBridge && ports.length > 0 ? cdpBridge.listPagesOnPorts(ports, 3000) : Promise.resolve([]),
          adbBridge ? adbBridge.listDevices({ remainingMs: () => deadlineMs - Date.now() }) : Promise.resolve({ online: [], unavailable: [] }),
        ]);

        const aliases = readAliases(effectiveRuntimeDir);
        const extPages = Array.isArray(extPagesRaw)
          ? extPagesRaw.map((p) => {
              const aList = getAliasesForInstance(p.instanceId, aliases);
              return aList.length > 0 ? { ...p, aliases: aList } : p;
            })
          : [];

        return sendJson(res, 200, {
          ok: true,
          windows,
          extPages,
          pages,
          android: adbDevices.online,
          androidUnavailable: adbDevices.unavailable,
        });
      }

      // POST /shot
      if (req.method === 'POST' && pathname === '/shot') {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        const isDesktop = parsed.ok && isDesktopTargetKind(parsed.kind);
        const isDesktopLaunch = parsed.ok && (parsed.kind === 'win_launch' || parsed.kind === 'lin_launch');
        if (!parsed.ok || isDesktopLaunch) {
          return sendJson(res, 400, {
            ok: false,
            error: {
              code: 'invalid_target',
              retry: 'safe',
              message: '/shot requires win:<pid>:<window_id>, lin:<wid>, ext:<instanceId>:<tabId>, cdp:<port>:<targetId>, or adb:<serial>',
            },
          });
        }
        if (isDesktop) {
          if (!cuaBridge) {
            return sendJson(res, 503, { ok: false, error: { code: 'desktop_disabled', retry: 'safe', message: 'Desktop bridge is disabled' } });
          }
          const bridgePlatform = cuaBridge.health?.()?.platform;
          if (bridgePlatform === 'linux' && parsed.kind === 'win') {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: `Target ${parsed.raw} is Windows-only; use lin:<wid> on Linux` } });
          }
          if (bridgePlatform === 'win32' && parsed.kind === 'lin') {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: `Target ${parsed.raw} is Linux-only; use win:<pid>:<wid> on Windows` } });
          }
        }
        if (parsed.kind === 'cdp') {
          const portCheck = isCdpPortAllowed(parsed.port, env);
          if (!portCheck.allowed) {
            return sendJson(res, 403, { ok: false, error: { code: portCheck.code, retry: 'safe', message: portCheck.message } });
          }
        }
        if (parsed.kind === 'adb' && !adbBridge) {
          return sendJson(res, 503, {
            ok: false,
            error: { code: 'adb_disabled', retry: 'safe', message: 'Android ADB channel is not enabled' },
          });
        }
        const rawShotPath =
          typeof body.screenshotPath === 'string' && body.screenshotPath.trim()
            ? body.screenshotPath.trim()
            : (typeof body.outPath === 'string' && body.outPath.trim() ? body.outPath.trim() : '');
        const outPath = rawShotPath || path.join(os.tmpdir(), `uact-shot-${Date.now()}.png`);
        const reqTimeout = Math.min(
          MAX_TIMEOUT_MS,
          Math.max(1000, Number.isInteger(body.timeoutMs) ? body.timeoutMs : DEFAULT_TIMEOUT_MS),
        );
        const deadlineMs = Date.now() + reqTimeout;
        const auditMeta = { target: parsed.raw, ops: ['shot'] };
        try {
          const result = await mutex.run(
            parsed.lockKey,
            async (ctx) => {
              if (parsed.kind === 'adb') {
                return adbBridge.shotUnlocked(parsed, outPath, ctx);
              }
              if (isDesktop) {
                return cuaBridge.snapWindowUnlocked(parsed, { ...body, noSnap: true, maxElements: 1, screenshotPath: outPath }, ctx);
              }
              return cdpBridge.snapUnlocked(parsed, { ...body, noSnap: true, screenshotPath: outPath }, ctx);
            },
            { deadlineMs },
          );
          appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: parsed.raw, ops: ['shot'], durationMs: Date.now() - t0, ok: true, errorCode: null });
          return sendJson(res, 200, result);
        } catch (err) {
          return handleErr(err, auditMeta);
        }
      }

      // POST /snap | /act | /eval | /upload
      if (req.method === 'POST' && ['/snap', '/act', '/eval', '/upload'].includes(pathname)) {
        const body = await readJsonBody(req);
        const parsed = parseTarget(body.target);
        if (!parsed.ok) {
          return sendJson(res, 400, { ok: false, error: { code: parsed.code, retry: 'safe', message: parsed.message } });
        }

        const isBrowser = isBrowserTargetKind(parsed.kind);
        const isDesktop = isDesktopTargetKind(parsed.kind);
        const isDesktopLaunch = parsed.kind === 'win_launch' || parsed.kind === 'lin_launch';
        if ((pathname === '/eval' || pathname === '/upload') && !isBrowser) {
          return sendJson(res, 400, {
            ok: false,
            error: { code: 'invalid_target', retry: 'safe', message: `${pathname} only supports ext:<instanceId>:<tabId> or cdp:<port>:<targetId> targets` },
          });
        }
        if (pathname === '/snap' && isDesktopLaunch) {
          return sendJson(res, 400, {
            ok: false,
            error: { code: 'invalid_target', retry: 'safe', message: '/snap requires win:<pid>:<window_id>, lin:<wid>, ext:<instanceId>:<tabId>, cdp:<port>:<targetId>, or adb:<serial>' },
          });
        }
        if (parsed.kind === 'adb' && !adbBridge) {
          return sendJson(res, 503, {
            ok: false,
            error: { code: 'adb_disabled', retry: 'safe', message: 'Android ADB channel is not enabled' },
          });
        }
        if (isDesktop || isDesktopLaunch) {
          if (!cuaBridge) {
            return sendJson(res, 503, { ok: false, error: { code: 'desktop_disabled', retry: 'safe', message: 'Desktop bridge is disabled' } });
          }
          const bridgePlatform = cuaBridge.health?.()?.platform;
          if (bridgePlatform === 'linux' && (parsed.kind === 'win' || parsed.kind === 'win_launch')) {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: `Target ${parsed.raw} is Windows-only; use lin:<wid> or lin:launch on Linux` } });
          }
          if (bridgePlatform === 'win32' && (parsed.kind === 'lin' || parsed.kind === 'lin_launch')) {
            return sendJson(res, 400, { ok: false, error: { code: 'invalid_target', retry: 'safe', message: `Target ${parsed.raw} is Linux-only; use win:<pid>:<wid> or win:launch on Windows` } });
          }
        }
        if (parsed.kind === 'cdp') {
          const portCheck = isCdpPortAllowed(parsed.port, env);
          if (!portCheck.allowed) {
            return sendJson(res, 403, { ok: false, error: { code: portCheck.code, retry: 'safe', message: portCheck.message } });
          }
        }

        const reqTimeout = Math.min(
          MAX_TIMEOUT_MS,
          Math.max(1000, Number.isInteger(body.timeoutMs) ? body.timeoutMs : DEFAULT_TIMEOUT_MS),
        );
        const deadlineMs = Date.now() + reqTimeout;

        let ops = [pathname.slice(1)];
        if (pathname === '/act') {
          ops = Array.isArray(body.steps) ? body.steps.map((s) => s?.op || '?') : [];
        }
        const auditMeta = pathname === '/snap' ? null : { target: parsed.raw, ops };

        // Lock-free write ownership check BEFORE entering KeyedMutex (covers /act, /eval, /upload)
        if (isBrowser && pathname !== '/snap') {
          const ownCheck = await checkOwnershipBeforeWrite(parsed);
          if (!ownCheck.allowed) {
            if (auditMeta) {
              appendAudit(auditFile, { ts: new Date().toISOString(), route: pathname, target: auditMeta.target, ops: auditMeta.ops, durationMs: Date.now() - t0, ok: false, errorCode: 'user_in_control' });
            }
            return sendUserInControl409(res, parsed, ownCheck);
          }
        }

        const triggerAutoFrontOnBlock = async (errCode, errMsg) => {
          if (!Boolean(body.autoFrontOnBlock) || !isBrowser || !AUTO_FRONT_BLOCK_CODES.has(errCode)) {
            return null;
          }
          tabOwnership.set(parsed.lockKey, 'user_in_control');
          let btf = null;
          if (parsed.kind === 'ext' && extHub) {
            btf = await extHub.bringToFront(parsed.instanceId, parsed.tabId, 3000).catch((e) => ({
              ok: false,
              reason: e?.code || 'bring_to_front_failed',
            }));
          }
          const sess = cdpBridge?.sessions?.get(parsed.lockKey);
          if (sess && !sess.closed) {
            await ensureHud(sess, {
              mode: 'user_in_control',
              label: `阻塞(${errCode}) · 处理后点继续`,
              timeoutMs: 600,
            });
          }
          return { autoFronted: true, owner: 'user_in_control', reason: errCode, message: errMsg, ...(btf ? { bringToFront: btf } : {}) };
        };

        try {
          const resolveFromEnvSteps = (rawSteps) => {
            if (!Array.isArray(rawSteps)) return rawSteps;
            const fromEnvFieldByOp = { fill: 'value', set_value: 'value', type: 'text', type_text: 'text' };
            return rawSteps.map((step, idx) => {
              const field = step && typeof step === 'object' ? fromEnvFieldByOp[step.op] : null;
              if (!field || step.fromEnv === undefined) {
                return step;
              }
              if (step[field] !== undefined) return step;
              if ((step.op === 'type' || step.op === 'type_text') && step.value !== undefined) return step;
              const envName = String(step.fromEnv || '').trim();
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
                const err = new Error(`Step ${idx} ${step.op} fromEnv has invalid variable name`);
                err.code = 'invalid_args';
                err.status = 400;
                throw err;
              }
              const secretVal = env?.[envName];
              if (typeof secretVal !== 'string' || secretVal.length === 0) {
                const err = new Error(`Step ${idx} ${step.op} fromEnv variable "${envName}" is not set or empty`);
                err.code = 'invalid_args';
                err.status = 400;
                throw err;
              }
              const { fromEnv: _drop, ...rest } = step;
              return { ...rest, [field]: secretVal, secret: true };
            });
          };

          const result = await mutex.run(
            parsed.lockKey,
            async (ctx) => {
              if (pathname === '/snap') {
                if (parsed.kind === 'adb') return adbBridge.snapUnlocked(parsed, body, ctx);
                return isDesktop
                  ? cuaBridge.snapWindowUnlocked(parsed, body, ctx)
                  : cdpBridge.snapUnlocked(parsed, body, ctx);
              }
              if (pathname === '/act') {
                if (parsed.kind === 'adb') {
                  const resolvedSteps = resolveFromEnvSteps(body.steps);
                  return adbBridge.actUnlocked(parsed, { ...body, steps: resolvedSteps }, ctx);
                }
                if (isBrowser) {
                  const resolvedSteps = resolveFromEnvSteps(body.steps);
                  if (Boolean(body.activate) && parsed.kind === 'ext' && extHub) {
                    await extHub.bringToFront(
                      parsed.instanceId,
                      parsed.tabId,
                      Math.min(3000, Math.max(1000, ctx.remainingMs())),
                    ).catch(() => null);
                    // Wait for Chrome tab activation + debugger infobar layout animation to settle
                    await new Promise((r) => setTimeout(r, 250));
                  }
                  const keepHud = hudAutoTabs.has(parsed.lockKey);
                  const actBody = {
                    ...body,
                    steps: resolvedSteps,
                    hud: Boolean(body.hud) || keepHud,
                    keepHud,
                    checkTakeover: async () => getOwner(parsed.lockKey) === 'user_in_control',
                    onHudTakeover: () => tabOwnership.set(parsed.lockKey, 'user_in_control'),
                  };
                  return cdpBridge.actUnlocked(parsed, actBody, ctx);
                }
                return cuaBridge.actUnlocked(parsed, body, ctx);
              }
              if (pathname === '/eval') {
                return cdpBridge.evalUnlocked(parsed, body, ctx);
              }
              if (pathname === '/upload') {
                return cdpBridge.uploadUnlocked(parsed, body, ctx);
              }
            },
            { deadlineMs },
          );

          if (result?.ok === false && result?.error?.code) {
            const af = await triggerAutoFrontOnBlock(result.error.code, result.error.message);
            if (af) {
              result.error.details = { ...(result.error.details || {}), ...af };
            }
          }

          if (auditMeta) {
            appendAudit(auditFile, {
              ts: new Date().toISOString(),
              route: pathname,
              target: auditMeta.target,
              ops: auditMeta.ops,
              durationMs: Date.now() - t0,
              ok: Boolean(result?.ok),
              errorCode: result?.error?.code || null,
            });
          }
          const httpStatus = result?.ok === false
            ? (result?.error?.code === 'user_in_control' ? 409 : 422)
            : 200;
          return sendJson(res, httpStatus, result);
        } catch (err) {
          const af = await triggerAutoFrontOnBlock(err?.code, err?.message);
          if (af && err && typeof err === 'object') {
            err.details = { ...(err.details || {}), ...af };
          }
          return handleErr(err, auditMeta);
        }
      }

      return sendJson(res, 404, { ok: false, error: { code: 'not_found', retry: 'safe', message: `Unknown route: ${req.method} ${pathname}` } });
    } catch (err) {
      return handleErr(err);
    }
  });

  // Mount RFC 6455 WebSocket upgrade handler strictly on /ext with pinned Extension Origin
  if (extHub) {
    attachUpgradeHandler(server, {
      expectedPath: '/ext',
      getExpectedHost: () => {
        const p = boundPort ?? server.address()?.port;
        return p ? `127.0.0.1:${p}` : '';
      },
      allowedOrigins: allowedExtOrigins,
      maxUnauthConnections: 8,
      preAuthMaxBytes: 4096,
      onConnection: (conn, meta) => extHub.handleIncomingWs(conn, meta),
    });
  }

  server.setBoundPort = (p) => { boundPort = p; };
  return { server, token, extToken };
}

async function isExistingGatewayAlive(gatewayFile) {
  if (!fs.existsSync(gatewayFile)) return null;
  let info;
  try {
    info = JSON.parse(fs.readFileSync(gatewayFile, 'utf8'));
  } catch {
    return null;
  }
  if (!info || !Number.isInteger(info.pid) || !Number.isInteger(info.port) || typeof info.token !== 'string') {
    return null;
  }
  try {
    process.kill(info.pid, 0);
  } catch {
    return null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (j && j.ok && j.pid === info.pid) return info;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  return null;
}

function writeAtomicJsonStrict(targetFile, payload, { retries = 5, hardenDir = false } = {}) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true, ...(process.platform !== 'win32' ? { mode: 0o700 } : {}) });
  const json = JSON.stringify(payload, null, 2);
  let lastErr = null;

  for (let i = 0; i < retries; i++) {
    const tmpFile = path.join(dir, `.${path.basename(targetFile)}.${process.pid}.${i}.tmp`);
    try {
      fs.writeFileSync(tmpFile, json, { encoding: 'utf8', ...(process.platform !== 'win32' ? { mode: 0o600 } : {}) });
      fs.renameSync(tmpFile, targetFile);
      if (hardenDir) hardenPathBestEffort(dir, { isDir: true, spawnSync: cp.spawnSync });
      hardenPathBestEffort(targetFile, { isDir: false, spawnSync: cp.spawnSync });
      return;
    } catch (err) {
      lastErr = err;
      try { fs.unlinkSync(tmpFile); } catch {}
      // Synchronous brief backoff (40ms) before retry
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
  const wrapped = new Error(`Failed atomic write of ${targetFile} after ${retries} attempts: ${lastErr?.message || lastErr}`);
  if (lastErr?.code) wrapped.code = lastErr.code;
  throw wrapped;
}

export function publishExtConfigWithFallback(
  primaryPath,
  runtimeDir,
  payload,
  { writeFn = writeAtomicJsonStrict, logFn = () => {} } = {},
) {
  const fallbackPath = path.join(runtimeDir, 'ext-config.local.json');
  try {
    writeFn(primaryPath, payload, { retries: 5, hardenDir: false });
    return { path: primaryPath, usedFallback: false };
  } catch (err) {
    const code = err?.code || '';
    const isReadOnly = code === 'EACCES' || code === 'EROFS' || code === 'EPERM' || /EACCES|EROFS|EPERM/i.test(String(err?.message || ''));
    if (isReadOnly && path.resolve(primaryPath) !== path.resolve(fallbackPath)) {
      writeFn(fallbackPath, payload, { retries: 5, hardenDir: false });
      logFn(`WARN ext config path "${primaryPath}" is not writable (${code || 'read-only'}); wrote extension config to fallback "${fallbackPath}". Set UACT_EXT_CONFIG_FILE if loading unpacked Chrome extension from a custom folder.`);
      return { path: fallbackPath, usedFallback: true };
    }
    throw err;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const browserOnly = args.includes('--browser-only');
  let port = Number.parseInt(process.env.UACT_PORT || String(DEFAULT_PORT), 10);
  const portIdx = args.indexOf('--port');
  if (portIdx >= 0 && args[portIdx + 1]) {
    port = Number.parseInt(args[portIdx + 1], 10);
  }
  const rt = getRuntimePaths(process.env.UACT_RUNTIME_DIR || undefined, process.env);
  let actualExtConfigFile = getExtConfigPath(process.env);
  fs.mkdirSync(rt.dir, { recursive: true, ...(process.platform !== 'win32' ? { mode: 0o700 } : {}) });
  hardenPathBestEffort(rt.dir, { isDir: true, spawnSync: cp.spawnSync });

  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try { fs.appendFileSync(rt.daemonLog, line, 'utf8'); } catch {}
    if (process.stderr.writable) process.stderr.write(line);
  };

  const alive = await isExistingGatewayAlive(rt.gatewayFile);
  if (alive) {
    log(`uactd already running on 127.0.0.1:${alive.port} (pid=${alive.pid})`);
    process.exit(0);
  }

  const integrityLevel = await detectIntegrityLevel();
  const cuaBridge = process.platform === 'win32'
    ? new WinBridge({ env: process.env, enabled: !browserOnly })
    : new LinuxBridge({ env: process.env, enabled: !browserOnly });
  const adbBridge = new AdbBridge({ env: process.env, enabled: true });
  const token = crypto.randomBytes(32).toString('hex');
  const extToken = crypto.randomBytes(32).toString('hex');
  const extHub = new ExtHub({ extToken, env: process.env });
  const cdpBridge = new CdpBridge({ env: process.env, extHub });

  await adbBridge.probe().catch(() => {});

  if (!browserOnly) {
    if (cuaBridge.enabled) {
      try {
        const st = await cuaBridge.start();
        log(`native desktop worker ready (version=${st.version}, epoch=${st.driverEpoch})`);
      } catch (err) {
        log(`native desktop startup failed: ${err.code || 'err'} - ${err.message}`);
        await cuaBridge.stop().catch(() => {});
        cdpBridge.closeAll();
        extHub.closeAll();
        process.exit(err?.code === 'isolated_desktop' ? EXIT_CODES.ENV_BLOCKED : 1);
      }
    } else if (process.platform !== 'win32') {
      const dh = cuaBridge.health();
      log(`linux desktop channel disabled (reason=${dh.reason || 'disabled'}); browser ext & render-video remain active`);
    }
  }

  let shuttingDown = false;
  const cleanupTokenFiles = () => {
    try {
      if (fs.existsSync(rt.gatewayFile)) {
        const cur = JSON.parse(fs.readFileSync(rt.gatewayFile, 'utf8'));
        if (cur && cur.pid === process.pid && cur.token === token) {
          fs.unlinkSync(rt.gatewayFile);
        }
      }
    } catch {}
    // Grok #7: Remove extToken file on shutdown so no stale token lingers while port is unbound
    try {
      if (fs.existsSync(actualExtConfigFile)) {
        const cur = JSON.parse(fs.readFileSync(actualExtConfigFile, 'utf8'));
        if (cur && cur.pid === process.pid && cur.extToken === extToken) {
          fs.unlinkSync(actualExtConfigFile);
        }
      }
    } catch {}
  };

  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`uactd shutting down (${reason})`);
    const forceExitTimer = setTimeout(() => {
      log('uactd shutdown forced exit after 6000ms timeout');
      process.exit(0);
    }, 6000);
    forceExitTimer.unref?.();
    cleanupTokenFiles();
    // B1: Close active CDP / Extension WebSocket connections BEFORE server.close() so upgraded sockets never hang shutdown!
    cdpBridge.closeAll();
    extHub.closeAll();
    server.closeAllConnections?.();
    await Promise.allSettled([
      new Promise((resolve) => server.close(() => resolve())),
      cuaBridge.stop().catch(() => {}),
    ]);
    clearTimeout(forceExitTimer);
    log('uactd shutdown clean exit');
    process.exit(0);
  };

  const { server } = createGatewayServer({
    token,
    extToken,
    env: process.env,
    cuaBridge,
    cdpBridge,
    adbBridge,
    extHub,
    auditFile: rt.auditFile,
    integrityLevel,
    onShutdownRequest: () => shutdown('POST /shutdown'),
  });

  // Grok #7: Bind & listen FIRST; only publish tokens AFTER bind succeeds!
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.setBoundPort(server.address().port);
      resolve();
    });
  });

  const actualPort = server.address().port;
  try {
    writeAtomicJsonStrict(
      rt.gatewayFile,
      {
        pid: process.pid,
        port: actualPort,
        token,
        startedAt: new Date().toISOString(),
        browserOnly,
        integrityLevel,
        cuaVersion: cuaBridge.serverVersion,
      },
      { retries: 5, hardenDir: true },
    );
    // Grok #8: Only harden config.local.json file ACL — NEVER strip inheritance on ext/ directory!
    // On read-only global installs (EACCES/EROFS), gracefully degrade to runtimeDir/ext-config.local.json.
    const extPub = publishExtConfigWithFallback(
      actualExtConfigFile,
      rt.dir,
      {
        pid: process.pid,
        port: actualPort,
        extToken,
        extId: PINNED_EXT_ID,
        forbiddenHosts: getForbiddenUrlHosts(process.env),
        updatedAt: new Date().toISOString(),
      },
      { writeFn: writeAtomicJsonStrict, logFn: log },
    );
    actualExtConfigFile = extPub.path;
  } catch (err) {
    // Grok #5: Never stay up with stale/split-brain token file!
    log(`FATAL token publish failed: ${err.message}`);
    await shutdown('token_publish_failed');
    return;
  }

  log(`uactd listening on http://127.0.0.1:${actualPort} (pid=${process.pid}, integrity=${integrityLevel}, browserOnly=${browserOnly}, extId=${PINNED_EXT_ID})`);

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  if (process.platform === 'win32') {
    process.on('SIGBREAK', () => shutdown('SIGBREAK'));
  }
  process.on('unhandledRejection', (reason) => {
    log(`WARN unhandledRejection caught: ${reason?.stack || reason}`);
  });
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
    process.stderr.write(`uactd fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
