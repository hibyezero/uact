import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  PINNED_EXT_ORIGIN,
  isCdpPortAllowed,
  isForbiddenUrl,
  parseTarget,
  resolveAllowedAppPath,
  validateScreenshotOutPath,
  validateUploadFiles,
} from '../lib/config.mjs';
import { KeyedMutex } from '../lib/mutex.mjs';
import { TargetAxStore } from '../lib/ax-diff.mjs';
import {
  detectChallengeHint,
  estimateHumanBatchBudgetMs,
  generateHumanPath,
  isSafeHumanKeyChar,
  preValidateBrowserSteps,
  resolveKeyDef,
  sampleHumanKeyDwellMs,
  sampleHumanKeyGapMs,
  sampleSafeClickOffset,
  validateWebSocketUrlForPort,
} from '../lib/cdp-bridge.mjs';
import { ExtHub, computeHmacHex } from '../lib/ext-hub.mjs';
import { formatDesktopSnapshot } from '../lib/win-bridge.mjs';
import {
  assertSafeDebugPort,
  buildBrowserLaunchArgs,
  buildDeterministicPrelude,
  buildFfmpegArgs,
  computeRenderPlan,
  createRenderTempDir,
  parseDevToolsWsUrl,
  parseRenderVideoOptions,
  resolveBrowserExecutable,
  resolveFfmpegExecutable,
} from '../lib/render-video.mjs';
import { createGatewayServer } from '../uactd.mjs';

test('CDP port whitelist & permanent 9223 block', () => {
  assert.equal(isCdpPortAllowed(9222).allowed, true);
  assert.equal(isCdpPortAllowed(9223).allowed, false);
  assert.equal(isCdpPortAllowed(9223).code, 'port_forbidden');
  // Even if someone tries to allow 9223 via env, it MUST stay blocked
  assert.equal(isCdpPortAllowed(9223, { UACT_ALLOWED_CDP_PORTS: '9223,9444' }).allowed, false);
  assert.equal(isCdpPortAllowed(9444, { UACT_ALLOWED_CDP_PORTS: '9223,9444' }).allowed, true);
  assert.equal(isCdpPortAllowed(8888).allowed, false);
});

test('launch absolute path whitelist defeats CWD/PATH hijacking', () => {
  const winOk = resolveAllowedAppPath('notepad', {}, { platform: 'win32' });
  assert.equal(winOk.ok, true);
  assert.equal(winOk.exePath, 'C:\\Windows\\System32\\notepad.exe');

  assert.equal(resolveAllowedAppPath('cmd.exe', {}, { platform: 'win32' }).ok, false);
  assert.equal(resolveAllowedAppPath('..\\notepad.exe', {}, { platform: 'win32' }).ok, false);
  // Relative entries in UACT_ALLOWED_APPS must be ignored
  assert.equal(resolveAllowedAppPath('evil', { UACT_ALLOWED_APPS: 'evil=evil.exe' }, { platform: 'win32' }).ok, false);
  assert.equal(resolveAllowedAppPath('evil', { UACT_ALLOWED_APPS: 'evil=C:\\Windows\\..\\evil.exe' }, { platform: 'win32' }).ok, false);

  const linOk = resolveAllowedAppPath('gedit', {}, { platform: 'linux' });
  assert.equal(linOk.ok, true);
  assert.equal(linOk.exePath, '/usr/bin/gedit');
  assert.equal(resolveAllowedAppPath('sh', {}, { platform: 'linux' }).ok, false);
  assert.equal(resolveAllowedAppPath('../gedit', {}, { platform: 'linux' }).ok, false);
  assert.equal(resolveAllowedAppPath('evil', { UACT_ALLOWED_APPS: 'evil=evil' }, { platform: 'linux' }).ok, false);
  assert.equal(resolveAllowedAppPath('evil', { UACT_ALLOWED_APPS: 'evil=/usr/bin/../evil' }, { platform: 'linux' }).ok, false);
});

test('upload root validation enforces separator boundary and blocks device paths', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-upl-'));
  const allowedDir = path.join(tmpBase, 'tmp');
  const siblingDir = path.join(tmpBase, 'tmpX');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  const goodFile = path.join(allowedDir, 'a.txt');
  const badSibling = path.join(siblingDir, 'b.txt');
  fs.writeFileSync(goodFile, 'ok');
  fs.writeFileSync(badSibling, 'nope');

  try {
    const env = { UACT_UPLOAD_ROOTS: allowedDir };
    const rGood = validateUploadFiles([goodFile], env);
    assert.equal(rGood.ok, true);
    assert.equal(rGood.files.length, 1);

    // Must NOT match sibling directory 'tmpX' when root is 'tmp'
    const rSibling = validateUploadFiles([badSibling], env);
    assert.equal(rSibling.ok, false);
    assert.equal(rSibling.code, 'upload_path_denied');

    const rDevice = validateUploadFiles(['\\\\.\\CON'], env);
    assert.equal(rDevice.ok, false);
    assert.equal(rDevice.code, 'upload_path_denied');

    const rEmpty = validateUploadFiles([], env);
    assert.equal(rEmpty.ok, false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('TargetAxStore: hoists ignored children, keeps stable refs & clean semantic diff on insertion above', () => {
  const store = new TargetAxStore({ maxSnapshots: 5 });
  const baseNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Test' }, childIds: ['2'], backendDOMNodeId: 10 },
    { nodeId: '2', ignored: true, role: { value: 'generic' }, childIds: ['3', '4'], backendDOMNodeId: 11 },
    { nodeId: '3', role: { value: 'button' }, name: { value: '暂存离开' }, childIds: [], backendDOMNodeId: 101 },
    { nodeId: '4', role: { value: 'button' }, name: { value: '发布' }, childIds: [], backendDOMNodeId: 102 },
  ];

  const s1 = store.buildSnapshot(baseNodes, { url: 'http://test' });
  assert.equal(s1.sinceStatus, 'full');
  assert.match(s1.text, /\[b[0-9a-f]+_\d+:\d+\] button "暂存离开"/);
  assert.match(s1.text, /\[b[0-9a-f]+_\d+:\d+\] button "发布"/);
  const saveRefMatch = /\[(b[0-9a-f]+_\d+:\d+)\] button "暂存离开"/.exec(s1.text);
  assert.ok(saveRefMatch);
  const saveRef = saveRefMatch[1];

  // Insert a new banner ABOVE existing buttons — buttons must NOT shift ref or churn as '~'
  const updatedNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Test' }, childIds: ['2'], backendDOMNodeId: 10 },
    { nodeId: '2', ignored: true, role: { value: 'generic' }, childIds: ['5', '3', '4'], backendDOMNodeId: 11 },
    { nodeId: '5', role: { value: 'StaticText' }, name: { value: '新顶部提示' }, childIds: [], backendDOMNodeId: 105 },
    { nodeId: '3', role: { value: 'button' }, name: { value: '暂存离开' }, childIds: [], backendDOMNodeId: 101 },
    { nodeId: '4', role: { value: 'button' }, name: { value: '发布' }, childIds: [], backendDOMNodeId: 102 },
  ];

  const s2 = store.buildSnapshot(updatedNodes, { since: 'latest', url: 'http://test' });
  assert.equal(s2.sinceStatus, 'diff');
  assert.deepEqual(s2.diffStats, { since: s1.snapshotId, added: 1, changed: 0, removed: 0 });
  assert.match(s2.text, /\+ - \[b[0-9a-f]+_\d+:\d+\] StaticText "新顶部提示"/);
  assert.doesNotMatch(s2.text, /暂存离开/);

  // Original ref still resolves to backendDOMNodeId 101
  assert.equal(store.resolveRef(saveRef).ok, true);
  assert.equal(store.resolveRef(saveRef).backendDOMNodeId, 101);

  // B3: A fresh rebuilt session store gets a strictly higher global docEpoch -> old ref MUST fail stale_ref
  const rebuiltStore = new TargetAxStore({ maxSnapshots: 5 });
  rebuiltStore.buildSnapshot(baseNodes, { url: 'http://test' });
  const crossSession = rebuiltStore.resolveRef(saveRef);
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.code, 'stale_ref');

  // After navigation reset, old ref is stale_ref
  store.resetDocument();
  const stale = store.resolveRef(saveRef);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'stale_ref');
});

test('KeyedMutex: serializes same key, enforces maxQueue and queue timeout', async () => {
  const m = new KeyedMutex({ maxQueue: 1 });
  const order = [];
  let releaseFirst;
  const p1 = m.run('k', async () => {
    order.push('start1');
    await new Promise((r) => { releaseFirst = r; });
    order.push('end1');
    return 1;
  });

  // Queue slot 1 (accepted)
  const p2 = m.run('k', async () => {
    order.push('start2');
    return 2;
  }, { deadlineMs: Date.now() + 5000 });

  // Queue slot 2 (exceeds maxQueue=1 -> busy 429)
  await assert.rejects(
    () => m.run('k', async () => 3, { deadlineMs: Date.now() + 5000 }),
    (err) => err.code === 'busy' && err.status === 429,
  );

  releaseFirst();
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
  assert.deepEqual(order, ['start1', 'end1', 'start2']);

  // Queue timeout
  let releaseHold;
  const hold = m.run('t', () => new Promise((r) => { releaseHold = r; }));
  await assert.rejects(
    () => m.run('t', async () => 'never', { deadlineMs: Date.now() + 60 }),
    (err) => err.code === 'queue_timeout' && err.retry === 'safe',
  );
  releaseHold();
  await hold;
});

test('HTTP gateway security: real fetch auth, Origin/Sec-Fetch-Site/Host 403, 413 body cap, target guards', async () => {
  const token = 'test-secret-token-123456';
  const { server } = createGatewayServer({
    token,
    cuaBridge: { enabled: false, health: () => ({ enabled: false, status: 'disabled' }) },
    cdpBridge: { stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }), listPagesOnPorts: async () => [] },
    integrityLevel: 'Medium',
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  server.setBoundPort(port);

  try {
    // 1. Missing auth -> 401
    const rNoAuth = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(rNoAuth.status, 401);

    // 2. Real Node fetch with valid Bearer token -> 200 (undici sec-fetch-mode must NOT be blocked!)
    const rOk = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rOk.status, 200);
    const bodyOk = await rOk.json();
    assert.equal(bodyOk.ok, true);
    assert.equal(bodyOk.integrityLevel, 'Medium');
    assert.ok(typeof bodyOk.instanceId === 'string' && bodyOk.instanceId.length >= 8);

    // 3. Origin header -> TCP socket destroyed immediately (anti no-cors loopback port-probe)
    await assert.rejects(
      fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
      }),
    );

    // 4. Sec-Fetch-Site header -> TCP socket destroyed immediately
    await assert.rejects(
      fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${token}`, 'Sec-Fetch-Site': 'same-site' },
      }),
    );

    // 5. Evil Host header (DNS rebinding) via raw http.request -> 403
    const evilHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/health',
          method: 'GET',
          headers: { Host: `evil.rebind.test:${port}`, Authorization: `Bearer ${token}` },
        },
        (res) => { res.resume(); resolve(res.statusCode); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(evilHostStatus, 403);

    // 6. Port 9223 directly on /snap -> 403 port_forbidden
    const r9223 = await fetch(`http://127.0.0.1:${port}/snap`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'cdp:9223:ABC' }),
    });
    assert.equal(r9223.status, 403);
    const j9223 = await r9223.json();
    assert.equal(j9223.error.code, 'port_forbidden');

    // 7. /eval on win target -> 400
    const rEvalWin = await fetch(`http://127.0.0.1:${port}/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'win:100:200', expression: '1+1' }),
    });
    assert.equal(rEvalWin.status, 400);

    // 8. >4 MiB payload -> 413
    const bigPayload = JSON.stringify({ target: 'cdp:9444:ABC', expression: 'a'.repeat(4 * 1024 * 1024 + 100) });
    const r413 = await fetch(`http://127.0.0.1:${port}/eval`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: bigPayload,
    });
    assert.equal(r413.status, 413);

    // 9. B1: Raw malformed request URL must NOT crash server
    const rawResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(`GET http://a:b/ HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      sock.on('data', (c) => { data += c.toString('utf8'); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(rawResp, /^HTTP\/1\.1 400 /);

    // Server still alive after malformed request
    const rAfter = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rAfter.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('WS debugger URL validation pins host and port (blocks redirect to 9223)', () => {
  assert.equal(validateWebSocketUrlForPort('ws://127.0.0.1:9444/devtools/page/1', 9444), true);
  assert.equal(validateWebSocketUrlForPort('ws://localhost:9444/devtools/page/1', 9444), true);
  assert.equal(validateWebSocketUrlForPort('ws://127.0.0.1:9223/devtools/page/1', 9444), false);
  assert.equal(validateWebSocketUrlForPort('ws://evil.com:9444/devtools/page/1', 9444), false);
  assert.equal(validateWebSocketUrlForPort('not-a-url', 9444), false);
});

test('parseTarget handles valid and invalid target strings', () => {
  assert.equal(parseTarget('win:123:456').kind, 'win');
  assert.equal(parseTarget('win:launch').kind, 'win_launch');
  assert.equal(parseTarget('cdp:9444:TARGET_01').kind, 'cdp');
  assert.equal(parseTarget('ext:a1b2c3d4:42').kind, 'ext');
  assert.equal(parseTarget('ext:a1b2c3d4:42').tabId, 42);
  assert.equal(parseTarget('bad:123').ok, false);
});

test('isForbiddenUrl blocks trailing-dot, subdomain, blob/filesystem wrappers, and bard.google.com without false positives', () => {
  assert.equal(isForbiddenUrl('https://gemini.google.com/app').forbidden, true);
  assert.equal(isForbiddenUrl('https://gemini.google.com./app').forbidden, true);
  assert.equal(isForbiddenUrl('https://sub.gemini.google.com/chat').forbidden, true);
  assert.equal(isForbiddenUrl('https://BARD.GOOGLE.COM/').forbidden, true);
  assert.equal(isForbiddenUrl('blob:https://gemini.google.com/abc-123').forbidden, true);
  assert.equal(isForbiddenUrl('filesystem:https://gemini.google.com/temporary/a').forbidden, true);
  assert.equal(isForbiddenUrl('https://evilgemini.google.com/').forbidden, false);
  assert.equal(isForbiddenUrl('http://127.0.0.1:8080/bench').forbidden, false);
});

test('TargetAxStore multi-frame: isolates OOPIF backendNodeId/nodeId collisions and child frame invalidation', () => {
  const store = new TargetAxStore({ maxSnapshots: 5 });
  const snap = store.buildMultiFrameSnapshot([
    {
      sessionId: null,
      frameId: 'mainF',
      label: null,
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Main' }, childIds: ['2'], backendDOMNodeId: 10 },
        { nodeId: '2', role: { value: 'button' }, name: { value: '主按钮' }, childIds: [], backendDOMNodeId: 42 },
      ],
    },
    {
      sessionId: 'oopif-A',
      frameId: 'frameA',
      label: 'oopif:A',
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'ChildA' }, childIds: ['2'], backendDOMNodeId: 10 },
        { nodeId: '2', role: { value: 'button' }, name: { value: '子按钮A' }, childIds: [], backendDOMNodeId: 42 },
      ],
    },
    {
      sessionId: 'oopif-B',
      frameId: 'frameB',
      label: 'oopif:B',
      nodes: [
        { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'ChildB' }, childIds: ['2'], backendDOMNodeId: 10 },
        { nodeId: '2', role: { value: 'button' }, name: { value: '子按钮B' }, childIds: [], backendDOMNodeId: 42 },
      ],
    },
  ]);

  const mMain = /\[(b[0-9a-f]+_\d+:\d+)\] button "主按钮"/.exec(snap.text);
  const mA = /\[(b[0-9a-f]+_\d+:\d+)\] button "子按钮A"/.exec(snap.text);
  const mB = /\[(b[0-9a-f]+_\d+:\d+)\] button "子按钮B"/.exec(snap.text);
  assert.ok(mMain && mA && mB);
  assert.notEqual(mMain[1], mA[1]);
  assert.notEqual(mA[1], mB[1]);

  assert.equal(store.resolveRef(mMain[1]).sessionId, null);
  assert.equal(store.resolveRef(mA[1]).sessionId, 'oopif-A');
  assert.equal(store.resolveRef(mB[1]).sessionId, 'oopif-B');

  // Invalidating oopif-A must NOT invalidate main frame or oopif-B
  store.invalidateSession('oopif-A');
  assert.equal(store.resolveRef(mA[1]).ok, false);
  assert.equal(store.resolveRef(mA[1]).code, 'stale_ref');
  assert.equal(store.resolveRef(mMain[1]).ok, true);
  assert.equal(store.resolveRef(mB[1]).ok, true);
});

test('Human trajectory & N1 punctuation key safety', () => {
  for (const badCh of ['.', '-', '(', "'", '&', '%', '$', '#', '!', '"']) {
    assert.equal(isSafeHumanKeyChar(badCh), false, `Punctuation ${badCh} must NOT use dispatchKeyEvent`);
    assert.equal(resolveKeyDef(badCh).windowsVirtualKeyCode, 0, `Punctuation ${badCh} must NOT map to VK code`);
  }
  assert.equal(isSafeHumanKeyChar('a'), true);
  assert.equal(resolveKeyDef('Z').shift, true);
  assert.equal(resolveKeyDef('Z').windowsVirtualKeyCode, 90);

  const pts = generateHumanPath(10, 10, 300, 250, { vw: 800, vh: 600, steps: 8 });
  assert.equal(pts.length, 8);
  assert.equal(pts[pts.length - 1].x, 300);
  assert.equal(pts[pts.length - 1].y, 250);
  for (const p of pts) {
    assert.ok(p.x >= 1 && p.x <= 799 && p.y >= 1 && p.y <= 599);
  }
  assert.ok(estimateHumanBatchBudgetMs([{ op: 'click' }, { op: 'fill', value: 'hello world' }], { human: true }) > 1000);
});

test('RFC 6455 /ext WebSocket: Origin guard, permessage-deflate ignore, frame guards, mutual HMAC auth', async () => {
  const token = 'gw-token-12345';
  const extToken = 'ext-secret-9876543210';
  const extHub = new ExtHub({ extToken, authTimeoutMs: 2000 });
  const { server } = createGatewayServer({
    token,
    extToken,
    extHub,
    cuaBridge: { enabled: false, health: () => ({ enabled: false, status: 'disabled' }) },
    cdpBridge: { stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }), listPagesOnPorts: async () => [] },
    integrityLevel: 'Medium',
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  server.setBoundPort(port);

  const rawUpgrade = (headers) => new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      const hdrStr = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
      sock.write(`GET /ext HTTP/1.1\r\n${hdrStr}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0) {
        resolve({ head: buf.subarray(0, idx).toString('utf8'), rest: buf.subarray(idx + 4), sock });
      }
    });
    sock.on('error', reject);
  });

  const makeMaskedClientFrame = (opcode, payloadBuf, { masked = true, rsv = 0, fin = true, forceLenCode = null, forceBigLen = null } = {}) => {
    const len = payloadBuf.length;
    const hdr = [((fin ? 0x80 : 0) | (rsv << 4) | opcode)];
    if (forceLenCode === 126) {
      hdr.push((masked ? 0x80 : 0) | 126, (len >> 8) & 0xff, len & 0xff);
    } else if (forceLenCode === 127) {
      const b = Buffer.allocUnsafe(9);
      b[0] = (masked ? 0x80 : 0) | 127;
      b.writeBigUInt64BE(BigInt(forceBigLen ?? len), 1);
      hdr.push(...b);
    } else if (len < 126) {
      hdr.push((masked ? 0x80 : 0) | len);
    } else {
      hdr.push((masked ? 0x80 : 0) | 126, (len >> 8) & 0xff, len & 0xff);
    }
    if (!masked) return Buffer.concat([Buffer.from(hdr), payloadBuf]);
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const body = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) body[i] = payloadBuf[i] ^ mask[i & 3];
    return Buffer.concat([Buffer.from(hdr), mask, body]);
  };

  const readCloseCode = (sock, initialBuf) => new Promise((resolve) => {
    let acc = initialBuf || Buffer.alloc(0);
    const tryParse = () => {
      let off = 0;
      while (acc.length - off >= 2) {
        const op = acc[off] & 0x0f;
        let len = acc[off + 1] & 0x7f;
        let hdrLen = 2;
        if (len === 126) {
          if (acc.length - off < 4) return false;
          len = acc.readUInt16BE(off + 2);
          hdrLen = 4;
        }
        if (acc.length - off < hdrLen + len) return false;
        const payload = acc.subarray(off + hdrLen, off + hdrLen + len);
        off += hdrLen + len;
        if (op === 0x8 && payload.length >= 2) {
          resolve(payload.readUInt16BE(0));
          return true;
        }
      }
      return false;
    };
    if (tryParse()) return;
    const onData = (c) => {
      acc = Buffer.concat([acc, c]);
      if (tryParse()) sock.off('data', onData);
    };
    sock.on('data', onData);
    sock.once('close', () => resolve(null));
  });

  const openValidWs = () => rawUpgrade({
    Host: `127.0.0.1:${port}`,
    Origin: PINNED_EXT_ORIGIN,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits',
  });

  try {
    // 1. Web page Origin -> 403 on upgrade
    const badOrig = await rawUpgrade({
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.com',
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    });
    assert.match(badOrig.head, /^HTTP\/1\.1 403 /);
    badOrig.sock.destroy();

    // 2. Unmasked client frame -> 1002 (also verifies permessage-deflate ignored without rejecting 101)
    const cUnmasked = await openValidWs();
    assert.match(cUnmasked.head, /^HTTP\/1\.1 101 /);
    assert.doesNotMatch(cUnmasked.head, /Sec-WebSocket-Extensions/i);
    const pCode1 = readCloseCode(cUnmasked.sock, cUnmasked.rest);
    cUnmasked.sock.write(makeMaskedClientFrame(0x1, Buffer.from('hi'), { masked: false }));
    assert.equal(await pCode1, 1002);
    cUnmasked.sock.destroy();

    // 3. B2: RSV != 0 -> 1002
    const cRsv = await openValidWs();
    const pRsv = readCloseCode(cRsv.sock, cRsv.rest);
    cRsv.sock.write(makeMaskedClientFrame(0x1, Buffer.from('hi'), { rsv: 1 }));
    assert.equal(await pRsv, 1002);
    cRsv.sock.destroy();

    // 4. B2: Control frame >125B or fragmented -> 1002
    const cCtrlFrag = await openValidWs();
    const pCtrlFrag = readCloseCode(cCtrlFrag.sock, cCtrlFrag.rest);
    cCtrlFrag.sock.write(makeMaskedClientFrame(0x9, Buffer.from('ping'), { fin: false }));
    assert.equal(await pCtrlFrag, 1002);
    cCtrlFrag.sock.destroy();

    const cCtrlBig = await openValidWs();
    const pCtrlBig = readCloseCode(cCtrlBig.sock, cCtrlBig.rest);
    cCtrlBig.sock.write(makeMaskedClientFrame(0x9, Buffer.alloc(130, 0x41)));
    assert.equal(await pCtrlBig, 1002);
    cCtrlBig.sock.destroy();

    // 5. B2: Non-minimal 16-bit (126) and 64-bit (127) lengths -> 1002
    const cNonMin16 = await openValidWs();
    const pNonMin16 = readCloseCode(cNonMin16.sock, cNonMin16.rest);
    cNonMin16.sock.write(makeMaskedClientFrame(0x1, Buffer.from('abc'), { forceLenCode: 126 }));
    assert.equal(await pNonMin16, 1002);
    cNonMin16.sock.destroy();

    const cNonMin64 = await openValidWs();
    const pNonMin64 = readCloseCode(cNonMin64.sock, cNonMin64.rest);
    cNonMin64.sock.write(makeMaskedClientFrame(0x1, Buffer.from('abc'), { forceLenCode: 127, forceBigLen: 500n }));
    assert.equal(await pNonMin64, 1002);
    cNonMin64.sock.destroy();

    // 6. B2: 64-bit length exceeding maxMessageBytes -> 1009 (checked before Buffer.alloc!)
    const cBig64 = await openValidWs();
    const pBig64 = readCloseCode(cBig64.sock, cBig64.rest);
    cBig64.sock.write(makeMaskedClientFrame(0x1, Buffer.alloc(0), { forceLenCode: 127, forceBigLen: 100_000_000n }));
    assert.equal(await pBig64, 1009);
    cBig64.sock.destroy();

    // 7. B2: Fragment count > 256 -> 1009
    const cFrags = await openValidWs();
    const pFrags = readCloseCode(cFrags.sock, cFrags.rest);
    cFrags.sock.write(makeMaskedClientFrame(0x1, Buffer.from('a'), { fin: false }));
    for (let i = 0; i < 260; i++) {
      cFrags.sock.write(makeMaskedClientFrame(0x0, Buffer.from('a'), { fin: false }));
    }
    assert.equal(await pFrags, 1009);
    cFrags.sock.destroy();

    // 8. B2: Invalid UTF-8 in text frame -> 1007
    const cUtf8 = await openValidWs();
    const pUtf8 = readCloseCode(cUtf8.sock, cUtf8.rest);
    cUtf8.sock.write(makeMaskedClientFrame(0x1, Buffer.from([0xff, 0xfe, 0xfd])));
    assert.equal(await pUtf8, 1007);
    cUtf8.sock.destroy();

    // 9. B2: Wrong HMAC -> Close Code 4001
    const cBadMac = await openValidWs();
    const pBadMac = readCloseCode(cBadMac.sock, cBadMac.rest);
    cBadMac.sock.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(JSON.stringify({
          type: 'auth',
          instanceId: 'badinst1',
          extVersion: '0.2.0',
          clientNonce: '0123456789abcdef0123456789abcdef',
          clientMac: '0'.repeat(64),
        })),
      ),
    );
    assert.equal(await pBadMac, 4001);
    cBadMac.sock.destroy();

    // 10. B2: Concurrent unauthenticated connections > 8 -> HTTP 429
    const held = [];
    for (let i = 0; i < 8; i++) {
      const c = await openValidWs();
      assert.match(c.head, /^HTTP\/1\.1 101 /);
      held.push(c.sock);
    }
    const ninth = await openValidWs();
    assert.match(ninth.head, /^HTTP\/1\.1 429 /);
    ninth.sock.destroy();
    for (const s of held) s.destroy();
    await new Promise((r) => setTimeout(r, 40));

    // 11. Valid mutual HMAC-SHA256 handshake -> registers instanceId in ExtHub
    const good = await openValidWs();
    assert.match(good.head, /^HTTP\/1\.1 101 /);

    const readServerFrame = (sock, initialBuf) => new Promise((resolve) => {
      let acc = initialBuf || Buffer.alloc(0);
      const tryParse = () => {
        if (acc.length < 2) return false;
        let len = acc[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (acc.length < 4) return false;
          len = acc.readUInt16BE(2);
          off = 4;
        }
        if (acc.length < off + len) return false;
        const text = acc.subarray(off, off + len).toString('utf8');
        resolve({ msg: JSON.parse(text), rem: acc.subarray(off + len) });
        return true;
      };
      if (tryParse()) return;
      const onData = (c) => {
        acc = Buffer.concat([acc, c]);
        if (tryParse()) sock.off('data', onData);
      };
      sock.on('data', onData);
    });

    const f1 = await readServerFrame(good.sock, good.rest);
    assert.equal(f1.msg.type, 'challenge');
    const instanceId = 'inst1234';
    const clientNonce = '0123456789abcdef0123456789abcdef';
    const clientMac = computeHmacHex(extToken, `ext:${f1.msg.serverNonce}:${instanceId}`);
    good.sock.write(
      makeMaskedClientFrame(
        0x1,
        Buffer.from(JSON.stringify({ type: 'auth', instanceId, extVersion: '0.2.0', browser: 'Edge/158', clientNonce, clientMac }), 'utf8'),
      ),
    );

    const f2 = await readServerFrame(good.sock, f1.rem);
    assert.equal(f2.msg.type, 'auth_ok');
    assert.equal(f2.msg.serverMac, computeHmacHex(extToken, `srv:${clientNonce}:${instanceId}`));
    assert.equal(extHub.stats().connected, true);
    assert.equal(extHub.stats().instanceCount, 1);
    assert.equal(extHub.stats().instances[0].browser, 'Edge/158');

    good.sock.destroy();
  } finally {
    extHub.closeAll();
    await new Promise((r) => server.close(r));
  }
});

test('TargetAxStore skips InlineTextBox noise and preserves root contenteditable without descendant bloat', () => {
  const store = new TargetAxStore();
  const snap = store.buildSnapshot([
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Editor' }, backendDOMNodeId: 1, childIds: ['2', '3'] },
    {
      nodeId: '2',
      role: { value: 'StaticText' },
      name: { value: '标题文字' },
      backendDOMNodeId: 2,
      childIds: ['2a', '2b'],
    },
    { nodeId: '2a', role: { value: 'InlineTextBox' }, name: { value: '标题' }, backendDOMNodeId: 21, childIds: [] },
    { nodeId: '2b', role: { value: 'InlineTextBox' }, name: { value: '文字' }, backendDOMNodeId: 22, childIds: [] },
    {
      nodeId: '3',
      role: { value: 'generic' },
      name: { value: '' },
      backendDOMNodeId: 30,
      properties: [
        { name: 'editable', value: { value: 'richtext' } },
        { name: 'multiline', value: { value: true } },
      ],
      childIds: ['3a'],
    },
    {
      nodeId: '3a',
      role: { value: 'generic' },
      name: { value: '' },
      backendDOMNodeId: 31,
      properties: [{ name: 'editable', value: { value: 'richtext' } }],
      childIds: ['3b'],
    },
    {
      nodeId: '3b',
      role: { value: 'StaticText' },
      name: { value: '正文内容' },
      backendDOMNodeId: 32,
      properties: [{ name: 'editable', value: { value: 'richtext' } }],
      childIds: [],
    },
  ]);

  assert.equal(snap.text.includes('InlineTextBox'), false, 'InlineTextBox must be skipped unconditionally');
  assert.match(snap.text, /StaticText "标题文字"/);
  assert.match(snap.text, /\[b[0-9a-f]+_\d+:\d+\] generic \[editable=richtext multiline\]/);
  // Inner editable generic wrapper collapses cleanly and StaticText does not repeat editable=richtext
  const editableOccurrences = (snap.text.match(/editable=richtext/g) || []).length;
  assert.equal(editableOccurrences, 1, `Expected editable=richtext only on root container:\n${snap.text}`);
  assert.match(snap.text, /StaticText "正文内容"(?! \[editable)/);
});

test('CLI flag validation, boolean-before-positional, and dialog pre-validation', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uactScript = path.join(testDir, '..', 'uact.mjs');
  const emptyRt = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-cli-test-'));
  try {
    const bad = cp.spawnSync(process.execPath, [uactScript, 'snap', 'ext:abc:1', '--bogus-flag'], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown flag\(s\) for "snap": --bogus-flag/);

    // Subcommand --help / -h returns exit 0 and prints step schema
    const actHelp = cp.spawnSync(process.execPath, [uactScript, 'act', '--help'], { encoding: 'utf8' });
    assert.equal(actHelp.status, 0);
    assert.match(actHelp.stdout, /"op":"dialog","accept":true/);
    const upHelp = cp.spawnSync(process.execPath, [uactScript, 'upload', '-h'], { encoding: 'utf8' });
    assert.equal(upHelp.status, 0);
    assert.match(upHelp.stdout, /--trigger-ref/);

    // Value flag missing a value fails with invalid_args instead of becoming "true"
    const missingVal = cp.spawnSync(process.execPath, [uactScript, 'snap', 'ext:abc:1', '--query'], { encoding: 'utf8' });
    assert.equal(missingVal.status, 2);
    assert.match(missingVal.stderr, /require a value: --query/);

    // Boolean flag --human BEFORE positional target must NOT swallow ext:abc:1 (reaches unreachable=3, not invalid_args=2!)
    const boolBeforePos = cp.spawnSync(
      process.execPath,
      [uactScript, 'click', '--human', 'ext:abc:1', 'b123_1:1', '--json'],
      { encoding: 'utf8', env: { ...process.env, UACT_RUNTIME_DIR: emptyRt } },
    );
    assert.equal(boolBeforePos.status, 3, `Expected unreachable (3), got ${boolBeforePos.status}: ${boolBeforePos.stdout} ${boolBeforePos.stderr}`);
    assert.match(boolBeforePos.stdout, /"code":\s*"unreachable"/);

    // Real preValidateBrowserSteps checks for dialog op
    assert.throws(() => preValidateBrowserSteps([{ op: 'dialog' }], process.env), /requires accept: true\|false or action/);
    assert.throws(
      () => preValidateBrowserSteps([{ op: 'dialog', accept: false, action: 'accept' }], process.env),
      /conflicting accept=false and action="accept"/,
    );
    assert.doesNotThrow(() => preValidateBrowserSteps([{ op: 'dialog', accept: true }], process.env));
    assert.doesNotThrow(() => preValidateBrowserSteps([{ op: 'dialog', action: 'dismiss' }], process.env));
  } finally {
    fs.rmSync(emptyRt, { recursive: true, force: true });
  }
});

test('uact-ext closeTab refuses tabs in userCanceledTabs (B2 regression)', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const bgSource = fs.readFileSync(path.join(testDir, '..', 'ext', 'background.js'), 'utf8');
  const sentMessages = [];
  let removeCalled = false;

  const mockChrome = {
    storage: {
      local: { get: async () => ({ uactInstanceId: 'testinst1' }), set: async () => {} },
      session: {
        get: async () => ({ uactAttachedTabs: [], uactUserCanceledTabs: [777] }),
        set: async () => {},
      },
    },
    tabs: {
      get: async (id) => ({ id, groupId: 10, url: 'http://127.0.0.1/test', windowId: 1 }),
      query: async () => [],
      remove: async () => { removeCalled = true; },
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async (id) => ({ id, title: 'UACT' }),
      query: async () => [{ id: 10, title: 'UACT' }],
      onUpdated: { addListener: () => {} },
    },
    debugger: {
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
      getTargets: async () => [],
      detach: async () => {},
    },
    action: {
      onClicked: { addListener: () => {} },
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    runtime: {
      getURL: (p) => `chrome-extension://ahohppnjecoeflellnkbbbhkpfmpcgdd/${p}`,
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
  };

  const sandbox = {
    chrome: mockChrome,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/158.0.0.0 Edg/158.0.0.0' },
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
  vm.runInContext(bgSource + '\nthis.__test = { handleRpc, detectBrowserLabel, setWs: (w) => { ws = w; } };', sandbox);
  sandbox.__test.setWs({ readyState: 1, send: (raw) => sentMessages.push(JSON.parse(raw)) });

  assert.equal(sandbox.__test.detectBrowserLabel(), 'Edge/158');
  await sandbox.__test.handleRpc(99, 'closeTab', { tabId: 777 });

  assert.equal(removeCalled, false, 'chrome.tabs.remove must NEVER be called for a user-canceled tab');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].id, 99);
  assert.equal(sentMessages[0].error.code, 'canceled_by_user');
  assert.equal(sentMessages[0].error.status, 403);

  // Positive control: a non-canceled tab inside UACT group closes cleanly
  await sandbox.__test.handleRpc(100, 'closeTab', { tabId: 888 });
  assert.equal(removeCalled, true, 'chrome.tabs.remove must be called for an authorized UACT tab');
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].id, 100);
  assert.equal(sentMessages[1].result?.ok, true);
  assert.equal(sentMessages[1].result?.tabId, 888);
});

test('uact-ext VM: A6 userCanceledTabs blocks getTab/updateTab/sendCommand, B2 forceBeforeUnload & B3 autoAcceptDialogTabs', async () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const bgSource = fs.readFileSync(path.join(testDir, '..', 'ext', 'background.js'), 'utf8');
  const sentMessages = [];
  const dbgCalls = [];
  const removedTabs = [];
  let onEventHandler = null;

  const mockChrome = {
    storage: {
      local: { get: async () => ({ uactInstanceId: 'testinst2' }), set: async () => {} },
      session: {
        get: async () => ({
          uactAttachedTabs: [501],
          uactUserCanceledTabs: [777],
          uactAutoAcceptDialogTabs: [501],
        }),
        set: async () => {},
      },
    },
    tabs: {
      get: async (id) => ({ id, groupId: 10, url: 'http://127.0.0.1/page', title: 'Test', active: false, windowId: 1 }),
      query: async () => [],
      update: async (id, opts) => ({ id, ...opts }),
      remove: async (id) => { removedTabs.push(id); },
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    tabGroups: {
      get: async (id) => ({ id, title: 'UACT' }),
      query: async () => [{ id: 10, title: 'UACT' }],
      onUpdated: { addListener: () => {} },
    },
    debugger: {
      onEvent: { addListener: (fn) => { onEventHandler = fn; } },
      onDetach: { addListener: () => {} },
      getTargets: async () => [{ tabId: 501, attached: true }],
      attach: async (target) => { dbgCalls.push({ op: 'attach', tabId: target.tabId }); },
      detach: async (target) => { dbgCalls.push({ op: 'detach', tabId: target.tabId }); },
      sendCommand: async (target, method, params) => {
        dbgCalls.push({ op: 'sendCommand', tabId: target.tabId, method, params });
        return { ok: true };
      },
    },
    action: {
      onClicked: { addListener: () => {} },
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    runtime: {
      getURL: (p) => `chrome-extension://ahohppnjecoeflellnkbbbhkpfmpcgdd/${p}`,
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
  };

  const sandbox = {
    chrome: mockChrome,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/158.0.0.0' },
    fetch: async () => ({ ok: false }),
    WebSocket: class { static OPEN = 1; static CONNECTING = 0; },
    setTimeout: (fn) => { return 0; },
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

  // A6: getTab, updateTab, sendCommand all refuse userCanceledTabs (777) with 403 canceled_by_user
  await sandbox.__test.handleRpc(1, 'getTab', { tabId: 777 });
  await sandbox.__test.handleRpc(2, 'updateTab', { tabId: 777, active: true });
  await sandbox.__test.handleRpc(3, 'sendCommand', { tabId: 777, method: 'Runtime.evaluate', params: { expression: '1' } });
  for (const m of sentMessages.slice(0, 3)) {
    assert.equal(m.error?.code, 'canceled_by_user');
    assert.equal(m.error?.status, 403);
  }

  // B3: Page.javascriptDialogOpening auto-accepts ONLY tabs in autoAcceptDialogTabs (501), NOT normal tab (502)
  assert.ok(typeof onEventHandler === 'function');
  dbgCalls.length = 0;
  onEventHandler({ tabId: 502 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'normal' });
  onEventHandler({ tabId: 501 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'opt-in' });
  await new Promise((r) => setTimeout(r, 10));
  const dialogHandles = dbgCalls.filter((c) => c.op === 'sendCommand' && c.method === 'Page.handleJavaScriptDialog');
  assert.equal(dialogHandles.length, 1);
  assert.equal(dialogHandles[0].tabId, 501);
  assert.equal(dialogHandles[0].params?.accept, true);

  // B2: closeTab with forceBeforeUnload=true keeps debugger attached (NO detach before remove) & calls Page.enable
  dbgCalls.length = 0;
  removedTabs.length = 0;
  await sandbox.__test.handleRpc(4, 'closeTab', { tabId: 501, forceBeforeUnload: true });
  assert.equal(dbgCalls.some((c) => c.op === 'detach' && c.tabId === 501), false, 'forceBeforeUnload must NOT detach before tabs.remove');
  assert.equal(dbgCalls.some((c) => c.op === 'sendCommand' && c.method === 'Page.enable' && c.tabId === 501), true);
  assert.deepEqual(removedTabs, [501]);

  // Normal closeTab (not in autoAcceptDialogTabs, forceBeforeUnload=false) still detaches first
  dbgCalls.length = 0;
  removedTabs.length = 0;
  await sandbox.__test.handleRpc(5, 'closeTab', { tabId: 600 });
  assert.equal(dbgCalls.some((c) => c.op === 'detach' && c.tabId === 600), true);
  assert.deepEqual(removedTabs, [600]);
});

test('/ext-cdp dual gate, 9-method allowlist, canonical upload path, 16MiB limit, and /open-tab requireInstanceId', async () => {
  const token = 'gw-extcdp-token-123';
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-extcdp-up-'));
  const sampleFile = path.join(uploadDir, 'demo.txt');
  fs.writeFileSync(sampleFile, 'hello', 'utf8');

  const cdpSent = [];
  const fakeExtHub = new EventEmitter();
  fakeExtHub.stats = () => ({ connected: true, instanceCount: 1, instances: [{ instanceId: 'instA' }] });
  fakeExtHub.attachTab = async () => ({ attached: true });
  fakeExtHub.getTab = async (inst, tabId) => ({ tabId, windowId: 1, url: 'http://127.0.0.1/editor', title: 'Editor', active: false });
  fakeExtHub.updateTab = async (inst, tabId, opts) => ({ tabId, ...opts });
  fakeExtHub.listInstanceTabs = async () => [{ tabId: 11, url: 'http://127.0.0.1/editor', title: 'Editor' }];
  fakeExtHub.openTab = async (url, opts) => {
    if (opts.requireInstanceId && !opts.instanceId) {
      const err = new Error('openTab with requireInstanceId=true requires an explicit instanceId');
      err.code = 'invalid_args';
      err.status = 400;
      throw err;
    }
    return { ok: true, target: `ext:${opts.instanceId || 'instA'}:11`, instanceId: opts.instanceId || 'instA', tabId: 11, url };
  };
  fakeExtHub.closeTab = async () => ({ ok: true });
  fakeExtHub.sendCdpCommand = async (inst, tabId, method, params) => {
    cdpSent.push({ inst, tabId, method, params });
    if (method === 'Page.captureScreenshot') return { data: 'A'.repeat(300_000) };
    return { result: { value: 'ok' } };
  };

  const makePost = (port, p, bodyObj, rawStr = null) => new Promise((resolve, reject) => {
    const payload = rawStr !== null ? rawStr : JSON.stringify(bodyObj);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: p,
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });

  // 1. Default env (UACT_ALLOW_EXT_CDP unset) -> 403 ext_cdp_disabled
  const srvOff = createGatewayServer({
    token,
    extHub: fakeExtHub,
    env: { UACT_UPLOAD_ROOTS: uploadDir },
    cuaBridge: { enabled: false, health: () => ({ enabled: false }) },
    cdpBridge: { stats: () => ({}), detachUnlocked: async () => {} },
  });
  await new Promise((r) => srvOff.server.listen(0, '127.0.0.1', r));
  const portOff = srvOff.server.address().port;
  srvOff.server.setBoundPort(portOff);

  try {
    const r1 = await makePost(portOff, '/ext-cdp', { target: 'ext:instA:11', method: 'Runtime.evaluate', params: { expression: '1' } });
    assert.equal(r1.status, 403);
    assert.equal(r1.json.error.code, 'ext_cdp_disabled');

    const rOpenAuto = await makePost(portOff, '/open-tab', { url: 'http://127.0.0.1/x', instanceId: 'instA', autoAcceptDialogs: true });
    assert.equal(rOpenAuto.status, 403);
    assert.equal(rOpenAuto.json.error.code, 'ext_cdp_disabled');

    const rCloseForce = await makePost(portOff, '/close-tab', { target: 'ext:instA:11', forceBeforeUnload: true });
    assert.equal(rCloseForce.status, 403);
    assert.equal(rCloseForce.json.error.code, 'ext_cdp_disabled');
  } finally {
    await new Promise((r) => srvOff.server.close(r));
  }

  // 2. Enabled env with allowlist UACT_EXT_CDP_INSTANCES=instA
  const srvOn = createGatewayServer({
    token,
    extHub: fakeExtHub,
    env: {
      UACT_ALLOW_EXT_CDP: '1',
      UACT_EXT_CDP_INSTANCES: 'instA',
      UACT_UPLOAD_ROOTS: uploadDir,
    },
    cuaBridge: { enabled: false, health: () => ({ enabled: false }) },
    cdpBridge: { stats: () => ({}), detachUnlocked: async () => {} },
  });
  await new Promise((r) => srvOn.server.listen(0, '127.0.0.1', r));
  const portOn = srvOn.server.address().port;
  srvOn.server.setBoundPort(portOn);

  try {
    // Non-allowlisted instance -> 403 ext_cdp_instance_forbidden
    const rBadInst = await makePost(portOn, '/ext-cdp', { target: 'ext:instB:11', method: 'Runtime.evaluate', params: { expression: '1' } });
    assert.equal(rBadInst.status, 403);
    assert.equal(rBadInst.json.error.code, 'ext_cdp_instance_forbidden');

    // Forbidden CDP methods -> 403 cdp_method_forbidden
    for (const badMethod of ['Runtime.enable', 'Network.getCookies', 'Runtime.callFunctionOn', 'Page.navigate']) {
      const rBad = await makePost(portOn, '/ext-cdp', { target: 'ext:instA:11', method: badMethod, params: {} });
      assert.equal(rBad.status, 403, `Expected 403 for ${badMethod}`);
      assert.equal(rBad.json.error.code, 'cdp_method_forbidden');
    }

    // /open-tab requireInstanceId=true without instanceId -> 400 invalid_args (never falls back)
    const rNoInst = await makePost(portOn, '/open-tab', { url: 'http://127.0.0.1/x', requireInstanceId: true });
    assert.equal(rNoInst.status, 400);
    assert.equal(rNoInst.json.error.code, 'invalid_args');

    // DOM.setFileInputFiles out-of-root -> 403
    const outFile = path.join(os.tmpdir(), 'uact-outside-file.txt');
    fs.writeFileSync(outFile, 'x', 'utf8');
    try {
      const rOut = await makePost(portOn, '/ext-cdp', { target: 'ext:instA:11', method: 'DOM.setFileInputFiles', params: { objectId: 'o1', files: [outFile] } });
      assert.equal(rOut.status, 403);
    } finally {
      fs.rmSync(outFile, { force: true });
    }

    // DOM.setFileInputFiles valid path with '..' -> allowed & replaced with canonical realpath
    cdpSent.length = 0;
    const unnorm = path.join(uploadDir, '.', '..', path.basename(uploadDir), 'demo.txt');
    const rIn = await makePost(portOn, '/ext-cdp', { target: 'ext:instA:11', method: 'DOM.setFileInputFiles', params: { objectId: 'o1', files: [unnorm] } });
    assert.equal(rIn.status, 200);
    const setFilesCall = cdpSent.find((c) => c.method === 'DOM.setFileInputFiles');
    assert.ok(setFilesCall);
    assert.equal(setFilesCall.params.files[0], fs.realpathSync(sampleFile));
    // Anti-bot hygiene: attach must NOT pin Emulation.setFocusEmulationEnabled(true) by default
    assert.equal(cdpSent.some((c) => c.method === 'Emulation.setFocusEmulationEnabled'), false);

    // Opt-in transient focusEmulation pulses true -> method -> false
    cdpSent.length = 0;
    const rFocus = await makePost(portOn, '/ext-cdp', {
      target: 'ext:instA:11',
      method: 'Runtime.evaluate',
      params: { expression: '1' },
      focusEmulation: true,
    });
    assert.equal(rFocus.status, 200);
    assert.deepEqual(
      cdpSent.map((c) => (c.method === 'Emulation.setFocusEmulationEnabled' ? `focus:${c.params.enabled}` : c.method)),
      ['focus:true', 'Runtime.evaluate', 'focus:false'],
    );

    // Page.captureScreenshot > 256KiB is NOT truncated
    const rShot = await makePost(portOn, '/ext-cdp', { target: 'ext:instA:11', method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 70 } });
    assert.equal(rShot.status, 200);
    assert.equal(rShot.json.result.data.length, 300_000);

    // Payload > 16MiB -> 413 payload_too_large
    const huge = `{"target":"ext:instA:11","method":"Runtime.evaluate","params":{"expression":"${'x'.repeat(16 * 1024 * 1024 + 100)}"}}`;
    const rHuge = await makePost(portOn, '/ext-cdp', null, huge);
    assert.equal(rHuge.status, 413);
    assert.equal(rHuge.json.error.code, 'payload_too_large');
  } finally {
    await new Promise((r) => srvOn.server.close(r));
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

test('TargetAxStore --tail keeps latest N elements, screenshot path guard, and key/shot CLI help', () => {
  const store = new TargetAxStore();
  const nodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Chat' }, backendDOMNodeId: 1, childIds: ['2', '3', '4', '5', '6'] },
    { nodeId: '2', role: { value: 'StaticText' }, name: { value: 'OLD_MSG_1' }, backendDOMNodeId: 2, childIds: [] },
    { nodeId: '3', role: { value: 'StaticText' }, name: { value: 'OLD_MSG_2' }, backendDOMNodeId: 3, childIds: [] },
    { nodeId: '4', role: { value: 'StaticText' }, name: { value: 'MID_MSG_3' }, backendDOMNodeId: 4, childIds: [] },
    { nodeId: '5', role: { value: 'StaticText' }, name: { value: 'NEW_MSG_4' }, backendDOMNodeId: 5, childIds: [] },
    { nodeId: '6', role: { value: 'StaticText' }, name: { value: 'LATEST_MSG_5' }, backendDOMNodeId: 6, childIds: [] },
  ];
  const head = store.buildMultiFrameSnapshot([{ sessionId: null, frameId: 'm', label: 'main', nodes }], { maxElements: 3, tail: false });
  assert.match(head.text, /OLD_MSG_1/);
  assert.doesNotMatch(head.text, /LATEST_MSG_5/);

  const tail = store.buildMultiFrameSnapshot([{ sessionId: null, frameId: 'm', label: 'main', nodes }], { maxElements: 3, tail: true });
  assert.match(tail.text, /tail=true/);
  assert.match(tail.text, /NEW_MSG_4/);
  assert.match(tail.text, /LATEST_MSG_5/);
  assert.doesNotMatch(tail.text, /OLD_MSG_1/);

  // Screenshot output path validation
  assert.equal(validateScreenshotOutPath(path.join(os.tmpdir(), 'demo.png')).ok, true);
  assert.equal(validateScreenshotOutPath(path.join(os.tmpdir(), 'demo.jpg')).ext, '.jpg');
  assert.equal(validateScreenshotOutPath(path.join(os.tmpdir(), 'bad.exe')).ok, false);
  const forbiddenShotPath = process.platform === 'win32' ? 'C:\\Windows\\System32\\evil.png' : '/etc/evil.png';
  assert.equal(validateScreenshotOutPath(forbiddenShotPath).code, 'screenshot_path_forbidden');
  assert.equal(validateScreenshotOutPath('C:\\Windows\\System32\\evil.png').code, 'screenshot_path_forbidden');
  assert.equal(validateScreenshotOutPath('\\\\server\\share\\evil.png').code, 'screenshot_path_forbidden');

  // CLI help & flag acceptance for key/press/hotkey/shot/snap --tail --limit
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uactScript = path.join(testDir, '..', 'uact.mjs');
  for (const sub of ['key', 'press', 'hotkey', 'shot']) {
    const r = cp.spawnSync(process.execPath, [uactScript, sub, '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${sub} --help failed: ${r.stderr}`);
  }
  const badHk = cp.spawnSync(process.execPath, [uactScript, 'hotkey', 'ext:abc:1', 'Enter'], { encoding: 'utf8' });
  assert.equal(badHk.status, 2);
});

test('TargetAxStore --forms and --frame filter tokens cleanly & isolate diff baselines', () => {
  const store = new TargetAxStore();
  const mainNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Editor' }, backendDOMNodeId: 1, childIds: ['2', '3'] },
    { nodeId: '2', role: { value: 'StaticText' }, name: { value: 'ToolbarNoise' }, backendDOMNodeId: 2, childIds: [] },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'BackToEditor' }, backendDOMNodeId: 3, childIds: [] },
  ];
  const iframeNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, backendDOMNodeId: 10, childIds: ['2', '3', '4', '5'] },
    { nodeId: '2', role: { value: 'StaticText' }, name: { value: 'HelperParagraphNoise' }, backendDOMNodeId: 11, childIds: [] },
    { nodeId: '3', role: { value: 'LabelText' }, name: { value: 'Oil Change' }, backendDOMNodeId: 12, childIds: [] },
    { nodeId: '4', role: { value: 'textbox' }, name: { value: 'Owner First Name' }, backendDOMNodeId: 13, childIds: [] },
    { nodeId: '5', role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 14, childIds: [] },
  ];
  const trees = [
    { sessionId: null, frameId: 'f_main', label: null, nodes: mainNodes },
    { sessionId: null, frameId: 'f_form', label: 'preview-form', nodes: iframeNodes },
  ];

  // --frame iframe --forms drops main frame toolbar AND helper StaticText, keeping only form controls/labels
  const filtered = store.buildMultiFrameSnapshot(trees, { frame: 'iframe', forms: true });
  assert.match(filtered.text, /frames=1\/2/);
  assert.match(filtered.text, /forms=true/);
  assert.match(filtered.text, /frame=iframe/);
  assert.match(filtered.text, /Owner First Name/);
  assert.match(filtered.text, /Oil Change/);
  assert.match(filtered.text, /Submit/);
  assert.doesNotMatch(filtered.text, /ToolbarNoise/);
  assert.doesNotMatch(filtered.text, /BackToEditor/);
  assert.doesNotMatch(filtered.text, /HelperParagraphNoise/);

  // --frame main keeps only main frame
  const onlyMain = store.buildMultiFrameSnapshot(trees, { frame: 'main' });
  assert.match(onlyMain.text, /BackToEditor/);
  assert.doesNotMatch(onlyMain.text, /Owner First Name/);

  // --since latest with matching projection diffs cleanly, while different projection falls back to full
  const diffHit = store.buildMultiFrameSnapshot(trees, { frame: 'iframe', forms: true, since: 'latest' });
  assert.equal(diffHit.sinceStatus, 'diff');
  const diffMiss = store.buildMultiFrameSnapshot(trees, { frame: 'preview-form', forms: false, since: 'latest' });
  assert.equal(diffMiss.sinceStatus, 'fallback_full');
});

test('wait_text / wait_gone validation & budget estimation + snap/act CLI help', () => {
  assert.doesNotThrow(() => preValidateBrowserSteps([
    { op: 'wait_text', text: '已成功提交|Thank you', timeoutMs: 10000 },
    { op: 'wait_gone', text: 'Uploading', timeoutMs: 8000 },
  ]));
  assert.throws(() => preValidateBrowserSteps([{ op: 'wait_text', text: '   ' }]), /requires non-empty text/);
  assert.throws(() => preValidateBrowserSteps([{ op: 'wait_gone' }]), /requires non-empty text/);

  const est = estimateHumanBatchBudgetMs([
    { op: 'click', ref: 'b1_1:1' },
    { op: 'wait_text', text: 'Done', timeoutMs: 15000 },
  ], { human: true });
  assert.ok(est <= 2500, `Expected bounded estimate for wait_text, got ${est}`);

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uactScript = path.join(testDir, '..', 'uact.mjs');
  const snapHelp = cp.spawnSync(process.execPath, [uactScript, 'snap', '--help'], { encoding: 'utf8' });
  assert.equal(snapHelp.status, 0);
  assert.match(snapHelp.stdout, /--forms/);
  assert.match(snapHelp.stdout, /--frame/);
  assert.match(snapHelp.stdout, /--no-snap/);
  const actHelp = cp.spawnSync(process.execPath, [uactScript, 'act', '--help'], { encoding: 'utf8' });
  assert.equal(actHelp.status, 0);
  assert.match(actHelp.stdout, /wait_text/);
  assert.match(actHelp.stdout, /wait_gone/);
  assert.match(actHelp.stdout, /failText/);
  assert.match(actHelp.stdout, /"x":120,"y":80/);
});

test('TargetAxStore getLastProjection, frame_list, HTML5 form roles & coordinate click validation', () => {
  const store = new TargetAxStore();
  const mainNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Host' }, backendDOMNodeId: 1, childIds: ['2'] },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'NavBtn' }, backendDOMNodeId: 2, childIds: [] },
  ];
  const iframeNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Form' }, backendDOMNodeId: 10, childIds: ['2', '3', '4'] },
    { nodeId: '2', role: { value: 'date' }, name: { value: 'Service Date' }, backendDOMNodeId: 11, childIds: [] },
    { nodeId: '3', role: { value: 'FileUploadButton' }, name: { value: 'Upload Receipt' }, backendDOMNodeId: 12, childIds: [] },
    { nodeId: '4', role: { value: 'alert' }, name: { value: 'Field is Required.' }, backendDOMNodeId: 13, childIds: [] },
  ];
  const snap = store.buildMultiFrameSnapshot(
    [
      { sessionId: null, frameId: 'f0', label: null, nodes: mainNodes },
      { sessionId: null, frameId: 'f1', label: 'preview-form', nodes: iframeNodes },
    ],
    { forms: true, frame: '1', maxElements: 120 },
  );
  assert.match(snap.text, /frame_list=\[0:main\(2\), 1:preview-form\(4\)\]/);
  assert.match(snap.text, /Service Date/);
  assert.match(snap.text, /Upload Receipt/);
  assert.match(snap.text, /Field is Required\./);

  const proj = store.getLastProjection();
  assert.deepEqual(proj, { query: null, maxElements: 120, tail: false, forms: true, frame: '1' });

  // Coordinate click validation
  assert.doesNotThrow(() => preValidateBrowserSteps([
    { op: 'click', x: 1893, y: 32 },
    { op: 'wait_text', text: 'Done', failText: 'Field is Required|必填' },
  ]));
  assert.throws(() => preValidateBrowserSteps([{ op: 'click', x: -5, y: 10 }]), /must be >= 0/);
  assert.throws(() => preValidateBrowserSteps([{ op: 'click' }]), /requires ref, selector, or numeric \{x, y\}/);
});

test('Self-developed WinBridge formatDesktopSnapshot filters noise, supports query/tail & semantic diff', () => {
  const raw1 = {
    revision: 1,
    title: 'Notepad',
    nodes: [
      { idx: 1, depth: 0, role: 'Window', name: 'Notepad', value: '', enabled: true, focusable: false, runtimeId: '1.1' },
      { idx: 2, depth: 1, role: 'Pane', name: '', value: '', enabled: true, focusable: false, runtimeId: '1.2' },
      { idx: 3, depth: 1, role: 'Edit', name: 'Text Editor', value: 'Hello', enabled: true, focusable: true, runtimeId: '1.3' },
      { idx: 4, depth: 1, role: 'Button', name: 'Save', value: '', enabled: true, focusable: true, runtimeId: '1.4' },
    ],
  };
  const s1 = formatDesktopSnapshot(raw1, {});
  assert.equal(s1.sinceStatus, 'full');
  assert.match(s1.text, /\[w1:3\] Edit "Text Editor" \[value="Hello" focusable\]/);
  assert.doesNotMatch(s1.text, /Pane/);

  const raw2 = {
    revision: 2,
    title: 'Notepad',
    nodes: [
      ...raw1.nodes.slice(0, 2),
      { idx: 3, depth: 1, role: 'Edit', name: 'Text Editor', value: 'Hello ShipFirst', enabled: true, focusable: true, runtimeId: '1.3' },
      raw1.nodes[3],
    ],
  };
  const s2 = formatDesktopSnapshot(raw2, { since: 'latest', prevSnapshots: [s1.snapRecord] });
  assert.equal(s2.sinceStatus, 'diff');
  assert.match(s2.text, /~ - \[w2:3\] Edit "Text Editor" \[value="Hello ShipFirst" focusable\]/);
  assert.doesNotMatch(s2.text, /Save/);
});

test('render-video: option parsing, frame plan calculation, port/URL/C-drive guards, and CLI flags', () => {
  const fakeStatFile = () => ({ isFile: () => true });

  // 1. Defaults + local HTML file resolution
  const opts = parseRenderVideoOptions(
    ['D:\\example\\tmp\\demo.html'],
    { out: 'D:\\example\\tmp\\out.mp4' },
    {},
    { statFn: fakeStatFile },
  );
  assert.equal(opts.width, 1920);
  assert.equal(opts.height, 1080);
  assert.equal(opts.fps, 24);
  assert.equal(opts.crf, 17);
  assert.equal(opts.preset, 'medium');
  assert.equal(opts.duration, null);
  assert.equal(opts.frames, null);
  assert.equal(opts.targetUrl, pathToFileURL(path.resolve('D:\\example\\tmp\\demo.html')).href);

  // 2. Odd dimensions rejected (yuv420p safety), invalid preset/crf/missing --out rejected
  assert.throws(
    () => parseRenderVideoOptions(['D:\\example\\tmp\\demo.html'], { out: 'D:\\example\\tmp\\o.mp4', width: '1921' }, {}, { statFn: fakeStatFile }),
    (e) => e.code === 'invalid_args' && /even integer/.test(e.message),
  );
  assert.throws(
    () => parseRenderVideoOptions(['D:\\example\\tmp\\demo.html'], { out: 'D:\\example\\tmp\\o.mp4', preset: 'turbo' }, {}, { statFn: fakeStatFile }),
    (e) => e.code === 'invalid_args',
  );
  assert.throws(
    () => parseRenderVideoOptions(['D:\\example\\tmp\\demo.html'], { out: 'D:\\example\\tmp\\o.mp4', crf: '60' }, {}, { statFn: fakeStatFile }),
    (e) => e.code === 'invalid_args',
  );
  assert.throws(
    () => parseRenderVideoOptions(['D:\\example\\tmp\\demo.html'], {}, {}, { statFn: fakeStatFile }),
    (e) => e.code === 'invalid_args' && /--out/.test(e.message),
  );

  // 3. Security guards: forbidden Gemini URL, C: drive output & temp dir, port 9223 & non-loopback WS
  assert.throws(
    () => parseRenderVideoOptions(['https://gemini.google.com/app'], { out: 'D:\\example\\tmp\\o.mp4' }, {}),
    (e) => e.code === 'url_forbidden' && e.status === 403,
  );
  assert.throws(
    () => parseRenderVideoOptions(['https://bard.google.com/'], { out: 'D:\\example\\tmp\\o.mp4' }, {}),
    (e) => e.code === 'url_forbidden' && e.status === 403,
  );
  if (process.platform === 'win32') {
    assert.throws(
      () => parseRenderVideoOptions(['D:\\example\\tmp\\demo.html'], { out: 'C:\\temp\\bad.mp4' }, {}, { statFn: fakeStatFile }),
      (e) => e.code === 'forbidden' && e.status === 403,
    );
    assert.throws(
      () => createRenderTempDir({ UACT_RENDER_TMP_DIR: 'C:\\Windows\\Temp\\uact-bad' }),
      (e) => e.code === 'forbidden' && e.status === 403,
    );
  }

  assert.throws(() => assertSafeDebugPort(9223), (e) => e.code === 'port_forbidden');
  assert.throws(() => assertSafeDebugPort(0), (e) => e.code === 'port_forbidden');
  assert.equal(assertSafeDebugPort(54321), 54321);

  assert.throws(
    () => parseDevToolsWsUrl('DevTools listening on ws://127.0.0.1:9223/devtools/browser/abc'),
    (e) => e.code === 'port_forbidden',
  );
  assert.throws(
    () => parseDevToolsWsUrl('DevTools listening on ws://192.0.2.9:43210/devtools/browser/abc'),
    (e) => e.code === 'port_forbidden',
  );
  const parsedWs = parseDevToolsWsUrl('DevTools listening on ws://127.0.0.1:51234/devtools/browser/guid-1');
  assert.deepEqual(parsedWs, {
    wsUrl: 'ws://127.0.0.1:51234/devtools/browser/guid-1',
    port: 51234,
  });

  // 4. Frame count calculation priority: --frames > --duration > page window.DURATION
  assert.deepEqual(computeRenderPlan({ frames: 50, duration: 10, pageDuration: 2.792, fps: 24 }), {
    frames: 50,
    duration_s: Number((50 / 24).toFixed(6)),
    source: 'flag:frames',
  });
  assert.deepEqual(computeRenderPlan({ duration: 2.5, pageDuration: 9.0, fps: 30 }), {
    frames: 75,
    duration_s: 2.5,
    source: 'flag:duration',
  });
  assert.deepEqual(computeRenderPlan({ pageDuration: 2.792, fps: 24 }), {
    frames: 67,
    duration_s: 2.792,
    source: 'page:window.DURATION',
  });
  assert.throws(() => computeRenderPlan({ fps: 24 }), (e) => e.code === 'invalid_args');

  // 5. Launch args, ffmpeg args, browser/ffmpeg resolution
  const launchArgs = buildBrowserLaunchArgs({ userDataDir: 'D:\\example\\tmp\\uact-render-1', width: 1920, height: 1080, platform: 'win32' });
  for (const requiredFlag of [
    '--headless=new',
    '--remote-debugging-port=0',
    '--disable-gpu-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--mute-audio',
    '--force-color-profile=srgb',
    '--use-angle=d3d11',
    '--force_high_performance_gpu',
    '--user-data-dir=D:\\example\\tmp\\uact-render-1',
  ]) {
    assert.ok(launchArgs.includes(requiredFlag), `Missing launch flag: ${requiredFlag}`);
  }

  const prelude = buildDeterministicPrelude();
  assert.match(prelude, /__uactRenderClock/);
  assert.match(prelude, /Math\.round\(n \* 32\) \/ 32/);
  assert.match(prelude, /0\.001/);
  assert.match(prelude, /waitVisibleImages/);

  const ffArgs = buildFfmpegArgs({ fps: 24, preset: 'medium', crf: 17, outPath: 'D:\\example\\tmp\\out.mp4' });
  const ffStr = ffArgs.join(' ');
  assert.match(ffStr, /-f image2pipe -vcodec png -r 24 -i pipe:0/);
  assert.match(ffStr, /colorspace=ispace=bt709:irange=pc:iprimaries=bt709:itrc=srgb:space=bt709:range=tv:primaries=bt709:trc=bt709:format=yuv420p/);
  assert.match(ffStr, /-c:v libx264 -preset medium -crf 17 -pix_fmt yuv420p/);
  assert.match(ffStr, /-colorspace bt709 -color_primaries bt709 -color_trc bt709 -movflags \+faststart/);

  const edgeMock = resolveBrowserExecutable('edge', {}, (p) => p.endsWith('msedge.exe'), { platform: 'win32' });
  assert.equal(edgeMock.kind, 'edge');
  const ffEnv = resolveFfmpegExecutable(null, { FFMPEG_EXE: 'D:\\custom\\ffmpeg.exe' }, (p) => p === 'D:\\custom\\ffmpeg.exe', { platform: 'win32' });
  assert.equal(ffEnv, 'D:\\custom\\ffmpeg.exe');
  assert.equal(resolveFfmpegExecutable(null, {}, () => false), 'ffmpeg');

  // 6. CLI surface: --help, unknown flag (exit 2), forbidden Gemini URL (exit 4)
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uactScript = path.join(testDir, '..', 'uact.mjs');

  const helpRes = cp.spawnSync(process.execPath, [uactScript, 'render-video', '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /window\.DURATION/);
  assert.match(helpRes.stdout, /window\.renderFrame/);

  const badFlag = cp.spawnSync(process.execPath, [uactScript, 'render-video', 'a.html', '--out', 'D:\\example\\tmp\\x.mp4', '--bogus'], { encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown flag\(s\) for "render-video"/);

  const forbRes = cp.spawnSync(
    process.execPath,
    [uactScript, 'render-video', 'https://gemini.google.com/app', '--out', 'D:\\example\\tmp\\x.mp4', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(forbRes.status, 4);
  const forbJson = JSON.parse(forbRes.stdout);
  assert.equal(forbJson.ok, false);
  assert.equal(forbJson.error.code, 'url_forbidden');
});

test('Human biometrics (key dwell, safe click offset, adaptive path), protected AX redaction & fill --from-env CLI guards', () => {
  // 1. Key dwell & gap samplers stay within natural human bounds
  for (let i = 0; i < 60; i++) {
    const dwell = sampleHumanKeyDwellMs();
    const gap = sampleHumanKeyGapMs();
    assert.ok(dwell >= 32 && dwell <= 81, `dwell out of range: ${dwell}`);
    assert.ok(gap >= 20 && gap <= 83, `gap out of range: ${gap}`);
  }

  // 2. Safe click offset stays strictly inside inner 30%..70% box & returns 0 for tiny icons
  assert.deepEqual(sampleSafeClickOffset(6, 6), { dx: 0, dy: 0 });
  const seenOffsets = new Set();
  for (let i = 0; i < 80; i++) {
    const off = sampleSafeClickOffset(220, 56);
    assert.ok(Math.abs(off.dx) <= 14 && Math.abs(off.dy) <= 10, `offset out of clamp: ${JSON.stringify(off)}`);
    seenOffsets.add(`${off.dx},${off.dy}`);
  }
  assert.ok(seenOffsets.size > 5, `Expected non-degenerate click spread, got ${seenOffsets.size} unique coords`);

  // 3. Distance-adaptive Bezier path (longer distances produce more points than tiny hops)
  const shortPts = generateHumanPath(100, 100, 120, 110, { vw: 1280, vh: 800 });
  const longPts = generateHumanPath(50, 100, 950, 500, { vw: 1280, vh: 800 });
  assert.ok(shortPts.length >= 7 && shortPts.length <= 14, `shortPts=${shortPts.length}`);
  assert.ok(longPts.length > shortPts.length && longPts.length <= 18, `longPts=${longPts.length} vs shortPts=${shortPts.length}`);
  assert.equal(longPts[longPts.length - 1].x, 950);
  assert.equal(longPts[longPts.length - 1].y, 500);

  // 4. TargetAxStore redacts protected/password field values & descendant StaticText while preserving field label
  const store = new TargetAxStore();
  const snap = store.buildSnapshot([
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' }, backendDOMNodeId: 1, childIds: ['2', '3'] },
    {
      nodeId: '2',
      role: { value: 'textbox' },
      name: { value: 'Password' },
      value: { value: 'SuperSecret123!' },
      backendDOMNodeId: 2,
      properties: [
        { name: 'editable', value: { value: 'plaintext' } },
        { name: 'protected', value: { value: true } },
      ],
      childIds: ['20'],
    },
    { nodeId: '20', role: { value: 'StaticText' }, name: { value: 'SuperSecret123!' }, backendDOMNodeId: 20, childIds: [] },
    {
      nodeId: '3',
      role: { value: 'textbox' },
      name: { value: 'Username' },
      value: { value: 'alice' },
      backendDOMNodeId: 3,
      properties: [{ name: 'editable', value: { value: 'plaintext' } }],
      childIds: [],
    },
    {
      nodeId: '4',
      role: { value: 'textbox' },
      name: { value: 'ChromeBulletPwd' },
      value: { value: '••••••••••••' },
      backendDOMNodeId: 4,
      properties: [{ name: 'editable', value: { value: 'plaintext' } }],
      childIds: [],
    },
  ]);
  assert.match(snap.text, /textbox "Password" \[value="\[REDACTED\]".*protected\]/);
  assert.match(snap.text, /textbox "ChromeBulletPwd" \[value="\[REDACTED\]".*protected\]/);
  assert.doesNotMatch(snap.text, /SuperSecret123!|••••/);
  assert.match(snap.text, /textbox "Username" \[value="alice"/);

  // 5. CLI guards for fill --from-env & --activate help
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const uactScript = path.join(testDir, '..', 'uact.mjs');

  const fillHelp = cp.spawnSync(process.execPath, [uactScript, 'fill', '--help'], { encoding: 'utf8' });
  assert.equal(fillHelp.status, 0);
  assert.match(fillHelp.stdout, /--from-env/);
  assert.match(fillHelp.stdout, /--activate/);

  const actHelp = cp.spawnSync(process.execPath, [uactScript, 'act', '--help'], { encoding: 'utf8' });
  assert.equal(actHelp.status, 0);
  assert.match(actHelp.stdout, /--activate/);
  assert.match(actHelp.stdout, /fromEnv/);

  const missingEnv = cp.spawnSync(
    process.execPath,
    [uactScript, 'fill', 'ext:abc:1', 'b1_1:1', '--from-env', 'UACT_DEFINITELY_UNSET_SECRET_999', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(missingEnv.status, 2);
  assert.match(missingEnv.stdout, /not set or empty/);

  const conflictVal = cp.spawnSync(
    process.execPath,
    [uactScript, 'fill', 'ext:abc:1', 'b1_1:1', 'plain', '--from-env', 'PATH', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(conflictVal.status, 2);
  assert.match(conflictVal.stdout, /cannot combine positional/);

  // 6. drag op validation & passive challenge hint detection (zero false positives)
  assert.doesNotThrow(() => preValidateBrowserSteps([
    { op: 'drag', ref: 'b1_1:1', toRef: 'b1_1:2' },
    { op: 'drag', ref: 'b1_1:1', dx: 180, dy: 0 },
    { op: 'drag', x1: 50, y1: 100, x2: 260, y2: 100, steps: 12 },
  ]));
  assert.throws(() => preValidateBrowserSteps([{ op: 'drag', ref: 'b1_1:1' }]), /requires target/);
  assert.throws(() => preValidateBrowserSteps([{ op: 'drag', x1: -5, y1: 10, x2: 50, y2: 10 }]), /must be >= 0/);
  assert.match(actHelp.stdout, /"op":"drag"/);

  assert.equal(detectChallengeHint({ url: 'https://example.com/login', title: 'Sign in - SMS Verification', frameUrls: [] }), null);
  assert.equal(detectChallengeHint({ url: 'https://example.com', title: 'Just a moment...', frameUrls: [] })?.vendor, 'cloudflare_turnstile');
  assert.equal(detectChallengeHint({ url: 'https://site.com', title: 'Home', frameUrls: ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b'] })?.vendor, 'cloudflare_turnstile');
  assert.equal(detectChallengeHint({ url: 'https://site.com', title: 'Home', frameUrls: ['https://t.captcha.qq.com/cap_union_new_show'] })?.vendor, 'tencent_captcha');
  assert.equal(detectChallengeHint({ url: 'https://site.com', title: 'Home', frameUrls: ['https://geo.captcha-delivery.com/captcha/'] })?.vendor, 'datadome');
});
