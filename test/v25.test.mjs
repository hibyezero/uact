import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  MAX_WAIT_HUMAN_MS,
  PINNED_EXT_ID,
  errorCodeToExitCode,
  EXIT_CODES,
  readAliases,
  resolveInstanceAlias,
  writeAliases,
} from '../lib/config.mjs';
import { TargetAxStore } from '../lib/ax-diff.mjs';
import { ExtHub } from '../lib/ext-hub.mjs';
import { KeyedMutex } from '../lib/mutex.mjs';
import {
  CdpBridge,
  CdpError,
  computeEasedScrollSteps,
  preValidateBrowserSteps,
  validateVerifyChecks,
} from '../lib/cdp-bridge.mjs';
import {
  HUD_ROOT_ID,
  buildEnsureHudExpression,
  ensureHud,
  pollHudSignal,
  removeHud,
  setHudPillVisible,
} from '../lib/hud-overlay.mjs';
import { createGatewayServer } from '../uactd.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UACT_ROOT = path.resolve(TEST_DIR, '..');
const UACT_CLI = path.join(UACT_ROOT, 'uact.mjs');

async function startTempGateway(opts = {}) {
  const { server, token, extToken } = createGatewayServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  server.setBoundPort(port);
  const req = async (method, route, body = null) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  return { server, port, token, extToken, req, close };
}

function makeMockSession(lockKey, sendHandler) {
  const calls = [];
  const sess = {
    key: lockKey,
    closed: false,
    hudEnabled: false,
    activeDialog: null,
    mainFrameId: 'FRAME_MAIN',
    mainUrl: 'http://127.0.0.1/demo',
    lastX: 10,
    lastY: 10,
    lastUsedAt: Date.now(),
    childSessions: new Map(),
    frameMeta: new Map([['FRAME_MAIN', { parentFrameId: null, sessionId: null, url: 'http://127.0.0.1/demo' }]]),
    isolatedWorlds: new Map([['main|FRAME_MAIN', 77]]),
    axStore: new TargetAxStore(),
    transport: { isOpen: () => !sess.closed },
    calls,
    async getIsolatedContextId(sid, fid) {
      const key = `${sid || 'main'}|${fid || this.mainFrameId}`;
      if (!this.isolatedWorlds.has(key)) this.isolatedWorlds.set(key, 88);
      return this.isolatedWorlds.get(key);
    },
    invalidateIsolatedContext(sid, fid) {
      this.isolatedWorlds.delete(`${sid || 'main'}|${fid || this.mainFrameId}`);
    },
    releaseObjectSafe() {},
    close() {
      this.closed = true;
    },
    async send(method, params = {}, _timeout, opts = {}) {
      calls.push({ kind: 'send', method, params, opts });
      return sendHandler(method, params, opts, sess);
    },
    async sendAllowDialog(method, params = {}, _timeout, opts = {}) {
      calls.push({ kind: 'sendAllowDialog', method, params, opts });
      const res = await sendHandler(method, params, opts, sess);
      return { _result: res };
    },
  };
  return sess;
}

// 1. C1 Guard: manifest permissions & key untouched, version & EXT_VERSION synced to 0.3.0
test('C1: manifest permissions & key untouched, version and EXT_VERSION synced to 0.3.0, Runtime.enable forbidden', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(UACT_ROOT, 'ext', 'manifest.json'), 'utf8'));
  const bgSource = fs.readFileSync(path.join(UACT_ROOT, 'ext', 'background.js'), 'utf8');

  assert.equal(manifest.version, '0.3.0');
  assert.deepEqual(manifest.permissions, ['debugger', 'tabs', 'tabGroups', 'alarms', 'storage']);
  assert.ok(typeof manifest.key === 'string' && manifest.key.startsWith('MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoh50j4BS'));
  assert.match(bgSource, /const EXT_VERSION = '0\.3\.0';/);
  assert.equal(/['"]Runtime\.enable['"]/.test(bgSource.split('const ALLOWED_CDP_METHODS')[1].split(']);')[0]), false);
  assert.equal(MAX_WAIT_HUMAN_MS, 300_000);
  assert.equal(errorCodeToExitCode('verify_unknown', 504), EXIT_CODES.OUTCOME_UNKNOWN);
  assert.equal(errorCodeToExitCode('user_tab_protected', 403), EXIT_CODES.FORBIDDEN);
  assert.equal(PINNED_EXT_ID, 'ahohppnjecoeflellnkbbbhkpfmpcgdd');
});

// 2. Extension VM: bringToFront, userAddedTabs protection (allows force & forceBeforeUnload), forbidden URL auto-ungroup
test('ext/background.js VM: bringToFront + drawAttention, userAddedTabs closeTab guard, forbidden URL auto-ungroup', async () => {
  const bgSource = fs.readFileSync(path.join(UACT_ROOT, 'ext', 'background.js'), 'utf8');
  const sentMessages = [];
  const winUpdates = [];
  const tabUpdates = [];
  const removedTabs = [];
  const ungroupedTabs = [];
  const badgeTexts = [];
  const detachedTabs = [];
  let sessionStore = {
    uactAttachedTabs: [301],
    uactUserCanceledTabs: [],
    uactAutoAcceptDialogTabs: [],
    uactUserAddedTabs: [],
  };
  let onUpdatedListener = null;
  let onActionClickedListener = null;

  const tabsMap = new Map([
    [101, { id: 101, groupId: -1, windowId: 7, url: 'https://example.com/user-tab', active: false }],
    [102, { id: 102, groupId: 10, windowId: 7, url: 'https://example.com/agent-tab', active: false }],
    [301, { id: 301, groupId: 10, windowId: 7, url: 'https://example.com/attached', active: false }],
    [302, { id: 302, groupId: 10, windowId: 7, url: 'https://example.com/unattached', active: false }],
  ]);

  const mockChrome = {
    storage: {
      local: { get: async () => ({ uactInstanceId: 'inst_v25' }), set: async () => {} },
      session: {
        get: async () => ({ ...sessionStore }),
        set: async (obj) => {
          sessionStore = { ...sessionStore, ...obj };
        },
      },
    },
    tabs: {
      get: async (id) => {
        const t = tabsMap.get(id);
        if (!t) throw new Error('no tab');
        return t;
      },
      query: async () => [...tabsMap.values()],
      update: async (id, opts) => {
        tabUpdates.push({ id, opts });
        const t = tabsMap.get(id);
        if (t && typeof opts.active === 'boolean') t.active = opts.active;
        return t || { id, ...opts };
      },
      group: async ({ tabIds }) => {
        for (const id of tabIds) {
          const t = tabsMap.get(id);
          if (t) t.groupId = 10;
        }
        return 10;
      },
      ungroup: async (id) => {
        ungroupedTabs.push(id);
        const t = tabsMap.get(id);
        if (t) t.groupId = -1;
      },
      remove: async (id) => {
        removedTabs.push(id);
        tabsMap.delete(id);
      },
      onUpdated: { addListener: (fn) => { onUpdatedListener = fn; } },
      onRemoved: { addListener: () => {} },
    },
    windows: {
      get: async (winId) => ({ id: winId, state: 'minimized', focused: false }),
      update: async (winId, opts) => {
        winUpdates.push({ winId, opts });
        return { id: winId, state: opts.state || 'normal', focused: true };
      },
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async () => [{ id: 10, title: 'UACT' }],
      update: async () => ({ id: 10, title: 'UACT' }),
      onUpdated: { addListener: () => {} },
    },
    debugger: {
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
      attach: async () => {},
      detach: async ({ tabId }) => { detachedTabs.push(tabId); },
      sendCommand: async () => ({ ok: true }),
    },
    action: {
      onClicked: { addListener: (fn) => { onActionClickedListener = fn; } },
      setBadgeText: async (arg) => { badgeTexts.push(arg); },
      setBadgeBackgroundColor: async () => {},
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    runtime: {
      getURL: (p) => `chrome-extension://${PINNED_EXT_ID}/${p}`,
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
  };

  const sandbox = {
    chrome: mockChrome,
    navigator: { userAgent: 'Chrome/144.0.0.0' },
    fetch: async () => ({ ok: false }),
    WebSocket: class { static OPEN = 1; static CONNECTING = 0; },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    TextEncoder,
    Uint8Array,
    crypto: globalThis.crypto,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(bgSource + '\nthis.__test = { handleRpc, setWs: (w) => { ws = w; } };', sandbox);
  sandbox.__test.setWs({ readyState: 1, send: (raw) => sentMessages.push(JSON.parse(raw)) });

  // A. User manually clicks UACT toolbar icon to add tab 101 -> persisted in uactUserAddedTabs
  await onActionClickedListener(tabsMap.get(101));
  assert.equal(tabsMap.get(101).groupId, 10);
  assert.ok(sessionStore.uactUserAddedTabs.includes(101));

  // B. bringToFront restores minimized window + focused + drawAttention
  await sandbox.__test.handleRpc(1, 'bringToFront', { tabId: 101 });
  const btf = sentMessages.find((m) => m.id === 1);
  assert.equal(btf.result?.ok, true);
  assert.equal(btf.result?.focused, true);
  assert.equal(btf.result?.attentionDrawn, true);
  assert.deepEqual(JSON.parse(JSON.stringify(winUpdates[0])), {
    winId: 7,
    opts: { state: 'normal', focused: true, drawAttention: true },
  });
  assert.equal(tabUpdates[0].id, 101);
  assert.equal(tabUpdates[0].opts.active, true);

  // Positive control: normal UACT-managed tab (not in userAddedTabs) closes WITHOUT force
  tabsMap.set(103, { id: 103, groupId: 10, windowId: 7, url: 'https://example.com/managed', active: false });
  await sandbox.__test.handleRpc(19, 'closeTab', { tabId: 103 });
  const closeNormal = sentMessages.find((m) => m.id === 19);
  assert.equal(closeNormal.result?.ok, true);
  assert.equal(removedTabs.includes(103), true);

  // C. closeTab refuses userAddedTabs without force / forceBeforeUnload
  await sandbox.__test.handleRpc(2, 'closeTab', { tabId: 101 });
  const closeRefused = sentMessages.find((m) => m.id === 2);
  assert.equal(closeRefused.error?.code, 'user_tab_protected');
  assert.equal(closeRefused.error?.status, 403);
  assert.equal(removedTabs.includes(101), false);

  // D. closeTab ALLOWS userAddedTabs when forceBeforeUnload=true (maitian path)
  await sandbox.__test.handleRpc(3, 'closeTab', { tabId: 101, forceBeforeUnload: true });
  const closeMaitian = sentMessages.find((m) => m.id === 3);
  assert.equal(closeMaitian.result?.ok, true);
  assert.equal(removedTabs.includes(101), true);

  // E. Re-add tab 102 as userAdded, verify force=true closes it
  tabsMap.get(102).groupId = -1;
  await onActionClickedListener(tabsMap.get(102));
  await sandbox.__test.handleRpc(4, 'closeTab', { tabId: 102, force: true });
  const closeForced = sentMessages.find((m) => m.id === 4);
  assert.equal(closeForced.result?.ok, true);
  assert.equal(removedTabs.includes(102), true);

  // F. tabs.onUpdated: forbidden URL forces ungroup on BOTH attached (301) and unattached (302) UACT tabs
  await onUpdatedListener(301, { url: 'https://gemini.google.com/app' }, { id: 301, groupId: 10, url: 'https://gemini.google.com/app' });
  await onUpdatedListener(302, { url: 'https://bard.google.com/chat' }, { id: 302, groupId: 10, url: 'https://bard.google.com/chat' });
  assert.ok(detachedTabs.includes(301), 'attached forbidden tab must detach');
  assert.ok(ungroupedTabs.includes(301), 'attached forbidden tab must be ungrouped');
  assert.ok(ungroupedTabs.includes(302), 'unattached forbidden tab in UACT group must ALSO be ungrouped');
  assert.ok(sentMessages.some((m) => m.type === 'cdp_detach' && m.tabId === 301 && m.reason === 'url_forbidden'));
  assert.ok(badgeTexts.some((b) => b.tabId === 301 && b.text === ''));
  assert.ok(badgeTexts.some((b) => b.tabId === 302 && b.text === ''));
});

// 3. ExtHub bringToFront graceful downgrade on old extension
test('ExtHub.bringToFront gracefully degrades on old extension returning Unknown op', async () => {
  const hub = new ExtHub({ extToken: 'tok' });
  hub.sendRpc = async () => {
    const err = new Error('Unknown op: bringToFront');
    err.code = 'invalid_args';
    err.status = 400;
    throw err;
  };
  const res = await hub.bringToFront('instOld', 42);
  assert.deepEqual(res, {
    ok: false,
    tabId: 42,
    focused: false,
    attentionDrawn: false,
    reason: 'ext_upgrade_required',
  });
});

// 4. Lock-free tabOwnership: no deadlock under KeyedMutex, blocks /act /eval /upload /close-tab and /ext-cdp writes, allows reads
test('C2: Lock-free tabOwnership never deadlocks on busy KeyedMutex & guards all write routes including /ext-cdp writes', async () => {
  const mutex = new KeyedMutex({ maxQueue: 8 });
  const target = 'ext:instA:10';
  const cdpCalls = [];
  const fakeExtHub = new EventEmitter();
  fakeExtHub.instances = new Map([['instA', { conn: { closed: false }, attachedTabs: new Set([10]) }]]);
  fakeExtHub.stats = () => ({ connected: true, instanceCount: 1, instances: [{ instanceId: 'instA', browser: 'Chrome/144' }] });
  fakeExtHub.attachTab = async () => ({ ok: true });
  fakeExtHub.getTab = async () => ({ tabId: 10, url: 'https://example.com' });
  fakeExtHub.closeTab = async () => ({ ok: true });
  fakeExtHub.sendCdpCommand = async (_i, _t, method, params) => {
    cdpCalls.push({ method, params });
    if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
    return { ok: true };
  };

  const fakeCdp = {
    sessions: new Map(),
    stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }),
    snapUnlocked: async () => ({ ok: true, text: 'snap-ok' }),
    actUnlocked: async () => ({ ok: true, completedSteps: 1, results: [] }),
    evalUnlocked: async () => ({ ok: true, value: 42 }),
    uploadUnlocked: async () => ({ ok: true, mode: 'direct', files: [] }),
    detachUnlocked: async () => ({ ok: true }),
  };

  const gw = await startTempGateway({
    env: { UACT_ALLOW_EXT_CDP: '1', UACT_EXT_CDP_INSTANCES: 'instA' },
    extHub: fakeExtHub,
    cdpBridge: fakeCdp,
    mutex,
  });

  try {
    // Hold KeyedMutex on target for 250ms while testing /takeover, /ownership, /resume do NOT deadlock!
    let releaseBusy;
    const busyPromise = mutex.run(target, () => new Promise((r) => { releaseBusy = r; }), { deadlineMs: Date.now() + 5000 });
    await new Promise((r) => setTimeout(r, 20));

    const t0 = Date.now();
    const tk = await gw.req('POST', '/takeover', { target, reason: 'manual check' });
    const own = await gw.req('GET', `/ownership?target=${encodeURIComponent(target)}`);
    const elapsed = Date.now() - t0;
    assert.equal(tk.status, 200);
    assert.equal(tk.data.owner, 'user_in_control');
    assert.equal(own.status, 200);
    assert.equal(own.data.owner, 'user_in_control');
    assert.ok(elapsed < 200, `lock-free routes must not block on KeyedMutex (took ${elapsed}ms)`);

    // While user_in_control, ALL write routes return 409 BEFORE entering KeyedMutex (even while busyPromise still holds lock!)
    const act409 = await gw.req('POST', '/act', { target, steps: [{ op: 'wait', ms: 10 }] });
    assert.equal(act409.status, 409);
    assert.equal(act409.data.error.code, 'user_in_control');
    assert.equal(act409.data.error.retry, 'safe');

    const eval409 = await gw.req('POST', '/eval', { target, expression: '1+1' });
    assert.equal(eval409.status, 409);
    assert.equal(eval409.data.error.code, 'user_in_control');

    const upload409 = await gw.req('POST', '/upload', { target, ref: 'r1', files: [path.join(os.tmpdir(), 'uact-v25-a.txt')] });
    assert.equal(upload409.status, 409);
    assert.equal(upload409.data.error.code, 'user_in_control');

    const close409 = await gw.req('POST', '/close-tab', { target });
    assert.equal(close409.status, 409);
    assert.equal(close409.data.error.code, 'user_in_control');

    const extCdpMouse409 = await gw.req('POST', '/ext-cdp', {
      target,
      method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 1, y: 1 },
    });
    assert.equal(extCdpMouse409.status, 409);
    assert.equal(extCdpMouse409.data.error.code, 'user_in_control');

    const extCdpEval409 = await gw.req('POST', '/ext-cdp', {
      target,
      method: 'Runtime.evaluate',
      params: { expression: '1' },
    });
    assert.equal(extCdpEval409.status, 409);
    assert.equal(extCdpEval409.data.error.code, 'user_in_control');

    releaseBusy();
    await busyPromise;

    // Read-only /ext-cdp Page.captureScreenshot and /snap are NOT blocked by user_in_control
    const shotOk = await gw.req('POST', '/ext-cdp', { target, method: 'Page.captureScreenshot', params: {} });
    assert.equal(shotOk.status, 200);
    assert.equal(shotOk.data.result.data, 'AAAA');

    const snapOk = await gw.req('POST', '/snap', { target });
    assert.equal(snapOk.status, 200);

    // cdp_detach clears tabOwnership automatically
    fakeExtHub.emit('cdp_detach', { instanceId: 'instA', tabId: 10, reason: 'detached' });
    const ownAfterDetach = await gw.req('GET', `/ownership?target=${encodeURIComponent(target)}`);
    assert.equal(ownAfterDetach.data.owner, 'agent');
  } finally {
    await gw.close();
  }
});

// 5. P0-2: 409 pre-probe reads HUD resume signal to auto-recover, or reattaches HUD on navigation loss
test('C2 (P0-2): Pre-409 HUD probe auto-resumes on HUD resume signal and reattaches orange HUD when missing', async () => {
  const target = 'ext:instB:20';
  let hudState = { mounted: false, signal: null };
  const sess = makeMockSession(target, async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('__uactHudSignal')) {
        const sig = hudState.signal;
        if (sig) hudState.signal = null;
        if (!hudState.mounted && (!sig || sig.action !== 'resume')) {
          hudState.mounted = true;
          return { result: { value: { ok: true, mounted: true, signal: sig, reattached: true } } };
        }
        return { result: { value: { ok: true, mounted: hudState.mounted, signal: sig, reattached: false } } };
      }
      if (expr.includes('__uactHudState = null')) {
        hudState.mounted = false;
        return { result: { value: { ok: true } } };
      }
      return { result: { value: { ok: true, mounted: true } } };
    }
    return {};
  });

  const fakeCdp = {
    sessions: new Map([[target, sess]]),
    stats: () => ({ activeSockets: 1, cachedSnapshots: 0 }),
    actUnlocked: async () => ({ ok: true, completedSteps: 1, results: [] }),
  };

  const gw = await startTempGateway({ cdpBridge: fakeCdp });
  try {
    await gw.req('POST', '/takeover', { target, hud: false });

    // Case 1: HUD missing after navigation -> pre-409 probe reattaches orange HUD and returns 409
    hudState = { mounted: false, signal: null };
    const r409 = await gw.req('POST', '/act', { target, steps: [{ op: 'wait', ms: 1 }] });
    assert.equal(r409.status, 409);
    assert.equal(r409.data.error.code, 'user_in_control');
    assert.equal(r409.data.error.details.hudReattached, true);
    assert.equal(hudState.mounted, true);

    // Case 2: User clicked [▶ 继续] in HUD -> pre-409 probe detects resume, flips to agent, and lets /act succeed!
    hudState.signal = { action: 'resume', ts: Date.now() };
    const r200 = await gw.req('POST', '/act', { target, steps: [{ op: 'wait', ms: 1 }] });
    assert.equal(r200.status, 200);
    assert.equal(r200.data.ok, true);
    const own = await gw.req('GET', `/ownership?target=${encodeURIComponent(target)}`);
    assert.equal(own.data.owner, 'agent');
  } finally {
    await gw.close();
  }
});

// 6. Dedicated lock-free /wait-human route (api_resume, hud_button, until_text, timeout, never holds KeyedMutex)
test('C2: /wait-human polls lock-free and resolves via api_resume, hud_button, until_text, or wait_human_timeout', async () => {
  const target = 'ext:instC:30';
  let hudSignal = null;
  let pageText = 'waiting for captcha';
  let bringToFrontCalls = 0;

  const sess = makeMockSession(target, async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('__uactHudSignal')) {
        const sig = hudSignal;
        hudSignal = null;
        return { result: { value: { ok: true, mounted: true, signal: sig, reattached: false } } };
      }
      if (expr.includes('innerText')) {
        return { result: { value: pageText } };
      }
      return { result: { value: { ok: true, mounted: true } } };
    }
    return {};
  });

  const fakeExtHub = new EventEmitter();
  fakeExtHub.bringToFront = async () => {
    bringToFrontCalls += 1;
    return { ok: true, tabId: 30, focused: true, attentionDrawn: true };
  };
  fakeExtHub.stats = () => ({ connected: true, instanceCount: 1, instances: [{ instanceId: 'instC' }] });

  const fakeCdp = {
    sessions: new Map([[target, sess]]),
    stats: () => ({ activeSockets: 1, cachedSnapshots: 0 }),
    snapUnlocked: async () => ({ ok: true, text: 'snap-during-wait-human' }),
    _collectAllFramesText: async () => pageText,
  };

  const gw = await startTempGateway({ extHub: fakeExtHub, cdpBridge: fakeCdp });
  try {
    // A. api_resume + verify /snap works concurrently (proving KeyedMutex is NOT held during /wait-human!)
    const waitP1 = gw.req('POST', '/wait-human', { target, reason: 'solve captcha', timeoutMs: 3000, pollIntervalMs: 40 });
    await new Promise((r) => setTimeout(r, 70));
    const snapConcurrent = await gw.req('POST', '/snap', { target });
    assert.equal(snapConcurrent.status, 200, 'read-only /snap must not block during /wait-human');
    const res1 = await gw.req('POST', '/resume', { target });
    assert.equal(res1.status, 200);
    const out1 = await waitP1;
    assert.equal(out1.status, 200);
    assert.equal(out1.data.resumedBy, 'api_resume');
    assert.equal(bringToFrontCalls, 1);

    // B. hud_button resume
    const waitP2 = gw.req('POST', '/wait-human', { target, timeoutMs: 3000, pollIntervalMs: 40, autoFront: false });
    await new Promise((r) => setTimeout(r, 60));
    hudSignal = { action: 'resume', ts: Date.now() };
    const out2 = await waitP2;
    assert.equal(out2.status, 200);
    assert.equal(out2.data.resumedBy, 'hud_button');

    // C. until_text resume
    pageText = 'still locked';
    const waitP3 = gw.req('POST', '/wait-human', { target, untilText: '已登录|Dashboard', timeoutMs: 3000, pollIntervalMs: 40, autoFront: false });
    await new Promise((r) => setTimeout(r, 60));
    pageText = 'Welcome Dashboard ready';
    const out3 = await waitP3;
    assert.equal(out3.status, 200);
    assert.equal(out3.data.resumedBy, 'until_text');

    // D. timeout returns 408 wait_human_timeout
    const out4 = await gw.req('POST', '/wait-human', { target, timeoutMs: 500, pollIntervalMs: 50, autoFront: false });
    assert.equal(out4.status, 408);
    assert.equal(out4.data.error.code, 'wait_human_timeout');
  } finally {
    await gw.close();
  }
});

// 7. C3: HUD Closed Shadow DOM contract, silent-by-default, hide pill before click + restore + auto-remove + fail-open
test('C3: HUD uses Closed Shadow DOM & pointer-events:none, hides pill during click, silent by default, fail-open', async () => {
  // Check generated expression properties
  const expr = buildEnsureHudExpression({ mode: 'agent', label: 'click step' });
  assert.ok(expr.includes("attachShadow({ mode: 'closed' })"));
  assert.ok(expr.includes('pointer-events:none'));
  assert.ok(expr.includes("data-uact-hud"));
  assert.ok(expr.includes("aria-hidden"));
  assert.ok(expr.includes(HUD_ROOT_ID));

  // Verify sequence during _clickTargetNode when hudEnabled=true: hide pill -> hit-test -> mouse events -> show pill
  const trace = [];
  const bridge = new CdpBridge({ env: {} });
  const target = { ok: true, kind: 'ext', instanceId: 'i1', tabId: 5, raw: 'ext:i1:5', lockKey: 'ext:i1:5' };
  const sess = makeMockSession(target.lockKey, async (method, params) => {
    if (method === 'Runtime.evaluate') {
      const e = String(params.expression || '');
      if (e.includes('setPillVisible(false)')) trace.push('hud:hide');
      else if (e.includes('setPillVisible(true)')) trace.push('hud:show');
      else if (e.includes('__uactHudState = null')) trace.push('hud:remove');
      else if (e.includes('attachShadow')) trace.push('hud:mount');
      return { result: { value: { ok: true, mounted: true } } };
    }
    if (method === 'DOM.getNodeForLocation') {
      trace.push('cdp:hit_test');
      return { backendNodeId: 500 };
    }
    if (method === 'Input.dispatchMouseEvent') {
      trace.push(`cdp:${params.type}`);
      return {};
    }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj1' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: { disabled: false, tag: 'button' } } };
    return {};
  });
  bridge.sessions.set(target.lockKey, sess);
  bridge._assertNoForbiddenFrames = async () => {};
  bridge._resolveTargetNode = async () => ({ sessionId: null, frameId: 'FRAME_MAIN', backendDOMNodeId: 500 });
  bridge._resolveClickGeometry = async () => ({
    topX: 100,
    topY: 200,
    topVw: 1280,
    topVh: 800,
    parentChecks: [],
    innerSessionId: null,
    innerFrameId: 'FRAME_MAIN',
    innerDocX: 100,
    innerDocY: 200,
  });

  const ctx = { remainingMs: () => 15_000 };

  // Silent by default (no hud:mount / hud:hide / hud:show!)
  await bridge.actUnlocked(target, { steps: [{ op: 'click', ref: 'r1' }] }, ctx);
  assert.equal(trace.some((t) => t.startsWith('hud:')), false, 'default silent mode must NOT mount or touch HUD');

  // With hud: true -> mount, hide pill before hit-test/click, show pill after, remove on completion
  trace.length = 0;
  await bridge.actUnlocked(target, { steps: [{ op: 'click', ref: 'r1' }], hud: true }, ctx);
  const hideIdx = trace.indexOf('hud:hide');
  const hitIdx = trace.indexOf('cdp:hit_test');
  const upIdx = trace.indexOf('cdp:mouseReleased');
  const showIdx = trace.indexOf('hud:show');
  const rmIdx = trace.indexOf('hud:remove');
  assert.ok(hideIdx >= 0 && hitIdx > hideIdx && upIdx > hitIdx && showIdx > upIdx && rmIdx > showIdx, `unexpected HUD trace order: ${trace.join(' -> ')}`);

  // Fail-open: HUD Runtime.evaluate throws -> ensureHud / setHudPillVisible / pollHudSignal / removeHud never throw
  const brokenSess = makeMockSession('ext:i1:6', async () => {
    throw new Error('simulated isolated world failure');
  });
  assert.equal((await ensureHud(brokenSess)).ok, false);
  brokenSess.hudEnabled = true;
  assert.equal((await setHudPillVisible(brokenSess, false)).ok, false);
  assert.equal((await pollHudSignal(brokenSess)).ok, false);
  assert.equal((await removeHud(brokenSess)).ok, false);
});

// 8. C3: Alias table & strict 503 no-fallback on offline instance + open-tab --active/--hud + CLI alias commands
test('C3: uact alias CRUD, strict 503 no-fallback when target instance offline, open-tab --active/--hud', async () => {
  const tmpRt = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-v25-alias-'));
  try {
    // Test CLI alias set / list / rm using isolated UACT_RUNTIME_DIR
    const runCli = (args) =>
      cp.spawnSync(process.execPath, [UACT_CLI, ...args], {
        env: { ...process.env, UACT_RUNTIME_DIR: tmpRt },
        encoding: 'utf8',
      });

    const setBig = runCli(['alias', 'set', 'big', 'instBig123', '--json']);
    assert.equal(setBig.status, 0, setBig.stderr);
    const setSmall = runCli(['alias', 'set', 'small', 'instSmall9', '--json']);
    assert.equal(setSmall.status, 0, setSmall.stderr);

    assert.deepEqual(readAliases(tmpRt), { big: 'instBig123', small: 'instSmall9' });
    assert.deepEqual(resolveInstanceAlias('big', tmpRt), { input: 'big', alias: 'big', instanceId: 'instBig123' });

    // Real ExtHub with ONLY instSmall9 connected (instBig123 offline!)
    const hub = new ExtHub({ extToken: 'tok-alias' });
    const rpcLog = [];
    hub.instances.set('instSmall9', {
      conn: { closed: false },
      instanceId: 'instSmall9',
      extVersion: '0.3.0',
      browser: 'Chrome/144',
      lastHeartbeatAt: Date.now(),
      reqId: 0,
      pending: new Map(),
      attachedTabs: new Set(),
    });
    hub.sendRpc = async (instanceId, op, payload) => {
      rpcLog.push({ instanceId, op, payload });
      if (op === 'openTab') return { tabId: 88, windowId: 1, groupId: 2, url: payload.url };
      if (op === 'listTabs') return { tabs: [{ tabId: 88, windowId: 1, title: 'Small', url: 'https://example.com', active: true, attached: false }] };
      return {};
    };

    const gw = await startTempGateway({ extHub: hub, runtimeDir: tmpRt });
    try {
      // Requesting offline alias "big" MUST fail 503 and NEVER fall back to online "instSmall9"!
      const openOffline = await gw.req('POST', '/open-tab', { url: 'https://example.com', instanceId: 'big' });
      assert.equal(openOffline.status, 503);
      assert.equal(openOffline.data.error.code, 'ext_not_connected');
      assert.match(openOffline.data.error.message, /big/);
      assert.equal(rpcLog.length, 0, 'must NEVER send openTab RPC to another online instance');

      const targetsOffline = await gw.req('GET', '/targets?instance=big');
      assert.equal(targetsOffline.status, 503);
      assert.equal(targetsOffline.data.error.code, 'ext_not_connected');
      assert.match(targetsOffline.data.error.message, /big/);

      // Requesting online alias "small" with active: true & hud: true succeeds directly
      const openOnline = await gw.req('POST', '/open-tab', { url: 'https://example.com/ok', instanceId: 'small', active: true, hud: true });
      assert.equal(openOnline.status, 200);
      assert.equal(openOnline.data.target, 'ext:instSmall9:88');
      assert.equal(openOnline.data.alias, 'small');
      assert.equal(openOnline.data.hud, true);
      assert.equal(rpcLog[0].payload.active, true);

      // /health exposes aliases on connected instance
      const health = await gw.req('GET', '/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.data.ext.instances[0].aliases, ['small']);

      // /targets?instance=small succeeds with alias tags
      const targetsOnline = await gw.req('GET', '/targets?instance=small');
      assert.equal(targetsOnline.status, 200);
      assert.equal(targetsOnline.data.extPages.length, 1);
      assert.deepEqual(targetsOnline.data.extPages[0].aliases, ['small']);
    } finally {
      await gw.close();
    }

    const rmBig = runCli(['alias', 'rm', 'big', '--json']);
    assert.equal(rmBig.status, 0);
    assert.deepEqual(readAliases(tmpRt), { small: 'instSmall9' });
    writeAliases({ small: 'instSmall9' }, tmpRt);
  } finally {
    fs.rmSync(tmpRt, { recursive: true, force: true });
  }
});

// 9. C4: actUnlocked spawnedTabs diff (silent when none, populated when new tabs appear)
test('C4: actUnlocked reports spawnedTabs diff only when new tabs appear', async () => {
  let tabSnapshots = [
    [{ target: 'ext:i1:1', tabId: 1, url: 'https://a.com', title: 'A' }],
    [{ target: 'ext:i1:1', tabId: 1, url: 'https://a.com', title: 'A' }],
  ];
  let idx = 0;
  const fakeExtHub = {
    listInstanceTabs: async () => tabSnapshots[Math.min(idx++, tabSnapshots.length - 1)],
  };
  const bridge = new CdpBridge({ env: {}, extHub: fakeExtHub });
  const target = { ok: true, kind: 'ext', instanceId: 'i1', tabId: 1, raw: 'ext:i1:1', lockKey: 'ext:i1:1' };
  const sess = makeMockSession(target.lockKey, async () => ({}));
  bridge.sessions.set(target.lockKey, sess);
  bridge._assertNoForbiddenFrames = async () => {};

  const ctx = { remainingMs: () => 15_000 };
  const noSpawn = await bridge.actUnlocked(target, { steps: [{ op: 'wait', ms: 1 }] }, ctx);
  assert.equal(noSpawn.ok, true);
  assert.equal('spawnedTabs' in noSpawn, false, 'zero extra keys when no new tabs spawned');

  idx = 0;
  tabSnapshots = [
    [{ target: 'ext:i1:1', tabId: 1, url: 'https://a.com', title: 'A' }],
    [
      { target: 'ext:i1:1', tabId: 1, url: 'https://a.com', title: 'A' },
      { target: 'ext:i1:9', tabId: 9, url: 'https://a.com/popup', title: 'Popup' },
    ],
  ];
  const withSpawn = await bridge.actUnlocked(target, { steps: [{ op: 'wait', ms: 1 }] }, ctx);
  assert.equal(withSpawn.ok, true);
  assert.deepEqual(withSpawn.spawnedTabs, [{ target: 'ext:i1:9', url: 'https://a.com/popup', title: 'Popup' }]);
});

// 10. C4: verify 5-predicate navigation-tolerant tri-state (satisfied, unsatisfied, unknown NEVER false-passes)
test('C4: verify 5 predicates with navigation tolerance and strict tri-state (unknown never false-passes)', async () => {
  // Validation checks
  assert.throws(() => validateVerifyChecks([]), /1-8 checks/);
  assert.throws(() => validateVerifyChecks([{ type: 'bogus', value: 'x' }]), /unsupported type/);
  assert.throws(() => validateVerifyChecks([{ type: 'url_contains', value: '   ' }]), /non-empty/);

  const bridge = new CdpBridge({ env: {} });
  const target = { ok: true, kind: 'ext', instanceId: 'i1', tabId: 2, raw: 'ext:i1:2', lockKey: 'ext:i1:2' };
  bridge._assertNoForbiddenFrames = async () => {};
  const ctx = { remainingMs: () => 10_000 };

  // A. Navigation resets stability streak: pass -> nav context destroyed (reset!) -> pass -> pass => satisfied (4 samples)
  let seq = 0;
  const sessNav = makeMockSession(target.lockKey, async (method) => {
    if (method === 'Runtime.evaluate') {
      seq += 1;
      if (seq === 2) throw new Error('Execution context was destroyed.');
      return {
        result: {
          value: {
            definitive: true,
            readyState: 'complete',
            url: 'https://app.test/done',
            allPass: true,
            checks: [
              { type: 'url_contains', value: '/done', passed: true },
              { type: 'text_contains', value: 'Success', passed: true },
              { type: 'text_absent', value: 'Error', passed: true },
              { type: 'selector_exists', value: '.ok', passed: true },
              { type: 'selector_absent', value: '.spinner', passed: true },
            ],
          },
        },
      };
    }
    return {};
  });
  bridge.sessions.set(target.lockKey, sessNav);
  const sat = await bridge.verifyUnlocked(
    target,
    {
      checks: [
        { type: 'url_contains', value: '/done' },
        { type: 'text_contains', value: 'Success' },
        { type: 'text_absent', value: 'Error' },
        { type: 'selector_exists', value: '.ok' },
        { type: 'selector_absent', value: '.spinner' },
      ],
      stableSamples: 2,
      timeoutMs: 2000,
      pollIntervalMs: 40,
    },
    ctx,
  );
  assert.equal(sat.ok, true);
  assert.equal(sat.state, 'satisfied');
  assert.equal(sat.stableSamples, 2);
  assert.equal(sat.samples, 4, 'sample #2 nav reset must force two fresh consecutive passes (#3 and #4)');

  // B. Definitive false -> 422 verify_unsatisfied
  const sessFalse = makeMockSession(target.lockKey, async (method) => {
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            definitive: true,
            readyState: 'complete',
            url: 'https://app.test/form',
            allPass: false,
            checks: [{ type: 'url_contains', value: '/done', passed: false }],
          },
        },
      };
    }
    return {};
  });
  bridge.sessions.set(target.lockKey, sessFalse);
  await assert.rejects(
    () =>
      bridge.verifyUnlocked(
        target,
        { checks: [{ type: 'url_contains', value: '/done' }], stableSamples: 2, timeoutMs: 220, pollIntervalMs: 40 },
        ctx,
      ),
    (err) => err instanceof CdpError && err.code === 'verify_unsatisfied' && err.status === 422 && err.details?.state === 'unsatisfied',
  );

  // C. Zero definitive evaluations (perpetual navigation / context destroyed) -> 504 verify_unknown (NEVER false-passes!)
  const sessUnknown = makeMockSession(target.lockKey, async (method) => {
    if (method === 'Runtime.evaluate') {
      throw new Error('Cannot find context with specified id');
    }
    return {};
  });
  bridge.sessions.set(target.lockKey, sessUnknown);
  await assert.rejects(
    () =>
      bridge.verifyUnlocked(
        target,
        { checks: [{ type: 'text_absent', value: 'Loading' }], stableSamples: 2, timeoutMs: 220, pollIntervalMs: 40 },
        ctx,
      ),
    (err) => err instanceof CdpError && err.code === 'verify_unknown' && err.status === 504 && err.details?.state === 'unknown',
  );
});

// 11. C4: Self-disabled precheck (target_disabled) + autoFrontOnBlock + ax-diff zero-width/NBSP strip
test('C4: target_disabled self-only check, autoFrontOnBlock opt-in, and ax-diff zero-width/NBSP noise stripping', async () => {
  // A. ax-diff strips zero-width chars and skips empty/NBSP-only StaticText
  const store = new TargetAxStore();
  const snap = store.buildSnapshot([
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Demo' }, childIds: ['2', '3', '4', '5'] },
    { nodeId: '2', role: { value: 'StaticText' }, name: { value: '\u200B\uFEFF\u200D' } },
    { nodeId: '3', role: { value: 'StaticText' }, name: { value: '\u00A0\u00A0' } },
    { nodeId: '4', role: { value: 'button' }, name: { value: '提\u200B交\uFEFF表单' }, backendDOMNodeId: 10 },
    { nodeId: '5', role: { value: 'textbox' }, name: { value: '密码' }, value: { value: '' }, backendDOMNodeId: 11 },
  ]);
  assert.equal(snap.text.includes('StaticText'), false, 'zero-width and NBSP-only StaticText must be filtered out');
  assert.ok(snap.text.includes('"提交表单"'), 'zero-width chars inside visible text must be stripped');
  assert.equal(snap.text.includes('\u200B'), false);
  assert.equal(snap.text.includes('value='), false, 'empty value must stay empty, never faked');

  // B. target_disabled precheck & autoFrontOnBlock opt-in
  const target = 'ext:instD:40';
  let disabledMode = 'native_disabled';
  const sess = makeMockSession(target, async (method) => {
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-btn' } };
    if (method === 'Runtime.callFunctionOn') {
      if (disabledMode) return { result: { value: { disabled: true, reason: disabledMode, tag: 'button' } } };
      return { result: { value: { disabled: false, tag: 'button' } } };
    }
    if (method === 'Runtime.evaluate') return { result: { value: { ok: true, mounted: true } } };
    return {};
  });

  let btfCount = 0;
  const fakeExtHub = new EventEmitter();
  fakeExtHub.bringToFront = async () => {
    btfCount += 1;
    return { ok: true, tabId: 40, focused: true, attentionDrawn: true };
  };
  fakeExtHub.listInstanceTabs = async () => [{ target, tabId: 40, url: 'https://x.test', title: 'X' }];
  fakeExtHub.stats = () => ({ connected: true, instanceCount: 1, instances: [{ instanceId: 'instD' }] });

  const bridge = new CdpBridge({ env: {}, extHub: fakeExtHub });
  bridge.sessions.set(target, sess);
  bridge._assertNoForbiddenFrames = async () => {};
  bridge._resolveTargetNode = async () => ({ sessionId: null, frameId: 'FRAME_MAIN', backendDOMNodeId: 90 });

  const gw = await startTempGateway({ extHub: fakeExtHub, cdpBridge: bridge });
  try {
    // Default (autoFrontOnBlock=false): returns 422 target_disabled, does NOT bringToFront or change ownership
    const r1 = await gw.req('POST', '/act', { target, steps: [{ op: 'click', ref: 'b1' }] });
    assert.equal(r1.status, 422);
    assert.equal(r1.data.error.code, 'target_disabled');
    assert.equal(btfCount, 0);
    assert.equal((await gw.req('GET', `/ownership?target=${encodeURIComponent(target)}`)).data.owner, 'agent');

    // Opt-in autoFrontOnBlock=true with aria_disabled: brings to front, mounts HUD, flips to user_in_control
    disabledMode = 'aria_disabled';
    const r2 = await gw.req('POST', '/act', { target, steps: [{ op: 'click', ref: 'b1' }], autoFrontOnBlock: true });
    assert.equal(r2.status, 422);
    assert.equal(r2.data.error.code, 'target_disabled');
    assert.equal(r2.data.error.details.autoFronted, true);
    assert.equal(btfCount, 1);
    assert.equal((await gw.req('GET', `/ownership?target=${encodeURIComponent(target)}`)).data.owner, 'user_in_control');
  } finally {
    await gw.close();
  }
});

// 12. C4: Eased segmented scroll + click holdMs (with takeover-safe mouse release) + CLI help/validation
test('C4: computeEasedScrollSteps, click holdMs with takeover-safe release, and CLI subcommand help', async () => {
  // Eased scroll pure function
  const nonHuman = computeEasedScrollSteps(0, 600, { human: false });
  assert.equal(nonHuman.length, 1);
  assert.equal(nonHuman[0].deltaY, 600);

  const shortHuman = computeEasedScrollSteps(0, 100, { human: true });
  assert.equal(shortHuman.length, 1);

  const longHuman = computeEasedScrollSteps(150, 720, { human: true });
  assert.ok(longHuman.length >= 4 && longHuman.length <= 12, `expected 4..12 steps, got ${longHuman.length}`);
  assert.equal(longHuman.reduce((s, p) => s + p.deltaX, 0), 150);
  assert.equal(longHuman.reduce((s, p) => s + p.deltaY, 0), 720);

  // holdMs validation
  assert.throws(() => preValidateBrowserSteps([{ op: 'click', x: 10, y: 10, holdMs: -5 }], {}), /0\.\.5000/);
  assert.throws(() => preValidateBrowserSteps([{ op: 'click', x: 10, y: 10, holdMs: 6000 }], {}), /0\.\.5000/);

  // click holdMs timing & safe mouseReleased on takeover interrupt
  const bridge = new CdpBridge({ env: {} });
  const target = { ok: true, kind: 'cdp', port: 9222, targetId: 't1', raw: 'cdp:9222:t1', lockKey: 'cdp:9222:t1' };
  const events = [];
  const sess = makeMockSession(target.lockKey, async (method, params) => {
    if (method === 'Input.dispatchMouseEvent') {
      events.push({ type: params.type, ts: Date.now(), deltaY: params.deltaY });
    }
    return {};
  });
  bridge.sessions.set(target.lockKey, sess);
  bridge._assertNoForbiddenFrames = async () => {};
  const ctx = { remainingMs: () => 15_000 };

  // Normal holdMs = 110ms
  const rHold = await bridge.actUnlocked(target, { steps: [{ op: 'click', x: 50, y: 60, holdMs: 110 }] }, ctx);
  assert.equal(rHold.ok, true);
  const downEv = events.find((e) => e.type === 'mousePressed');
  const upEv = events.find((e) => e.type === 'mouseReleased');
  assert.ok(downEv && upEv && upEv.ts - downEv.ts >= 90, `holdMs elapsed too short: ${upEv?.ts - downEv?.ts}ms`);

  // Takeover during holdMs=600ms aborts early AND still sends mouseReleased!
  events.length = 0;
  let takeoverFlag = false;
  setTimeout(() => { takeoverFlag = true; }, 60);
  const t0 = Date.now();
  await assert.rejects(
    () =>
      bridge.actUnlocked(
        target,
        {
          steps: [{ op: 'click', x: 50, y: 60, holdMs: 600 }],
          checkTakeover: async () => takeoverFlag,
        },
        ctx,
      ),
    (err) => err instanceof CdpError && err.code === 'user_in_control' && err.status === 409,
  );
  assert.ok(Date.now() - t0 < 400, 'holdMs must abort promptly on takeover');
  assert.equal(events.some((e) => e.type === 'mouseReleased'), true, 'mouseReleased MUST be sent before throwing user_in_control');

  // Human eased scroll dispatches multiple mouseWheel events summing to deltaY
  events.length = 0;
  const rScroll = await bridge.actUnlocked(target, { steps: [{ op: 'scroll', deltaY: 600 }], human: true }, ctx);
  assert.equal(rScroll.ok, true);
  const wheels = events.filter((e) => e.type === 'mouseWheel');
  assert.ok(wheels.length >= 4 && wheels.length <= 12);
  assert.equal(wheels.reduce((s, e) => s + e.deltaY, 0), 600);

  // CLI help smoke for new commands
  for (const sub of ['alias', 'wait-human', 'verify']) {
    const out = cp.spawnSync(process.execPath, [UACT_CLI, sub, '--help'], { encoding: 'utf8' });
    assert.equal(out.status, 0, `${sub} --help failed: ${out.stderr}`);
    assert.ok(out.stdout.includes(`uact ${sub}`), `${sub} --help missing usage`);
  }
});
