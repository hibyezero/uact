import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ALLOWED_APPS_LINUX,
  getExtConfigPath,
  getUploadRoots,
  hardenPathBestEffort,
  isDesktopTargetKind,
  parseTarget,
  readAliases,
  resolveAllowedAppPath,
  resolveInstanceAlias,
  resolveRuntimeDir,
  validateScreenshotOutPath,
  validateUploadFiles,
  writeAliases,
} from '../lib/config.mjs';
import {
  ATSPI_SNAP_SCRIPT,
  LinuxBridge,
  LinuxBridgeError,
  detectLinuxSession,
  formatLinuxSnapshot,
  mapKeyNameToXdotool,
  mapKeyNameToYdotool,
  parseWmctrlOutput,
  redactAtSpiNodes,
  whichTool,
} from '../lib/linux-bridge.mjs';
import { KeyedMutex } from '../lib/mutex.mjs';
import {
  buildBrowserLaunchArgs,
  getBrowserCandidatePaths,
  resolveBrowserExecutable,
  resolveFfmpegExecutable,
} from '../lib/render-video.mjs';
import { WinBridge, formatDesktopSnapshot } from '../lib/win-bridge.mjs';
import {
  isLinuxUactdProcess,
  readGatewayInfo,
  resolveStepsFromEnv,
  stopGatewayDaemon,
} from '../uact.mjs';
import {
  createGatewayServer,
  detectIntegrityLevel,
  publishExtConfigWithFallback,
} from '../uactd.mjs';

function makeMockStdinSpawn(records, { exitCode = 0, emitError = null, hang = false } = {}) {
  return (file, args, opts) => {
    const child = new EventEmitter();
    const rec = { file, args: [...args], opts, stdin: '' };
    records.push(rec);
    child.pid = 42424;
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.stdin = new EventEmitter();
    child.stdin.end = (chunk) => {
      if (chunk !== undefined) rec.stdin += String(chunk);
      if (hang) return;
      queueMicrotask(() => {
        if (emitError) {
          child.emit('error', emitError);
        } else {
          child.emit('close', exitCode, null);
        }
      });
    };
    return child;
  };
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');

async function startTestGateway(opts) {
  const { server, token, extToken } = createGatewayServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  server.setBoundPort(port);
  return {
    server,
    port,
    token,
    extToken,
    async req(method, route, body = null) {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: await res.json() };
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test('Linux entrypoints have #!/usr/bin/env node shebang and pure LF line endings', () => {
  for (const rel of ['uact.mjs', 'uactd.mjs']) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(raw.startsWith('#!/usr/bin/env node\n'), `${rel} must start with #!/usr/bin/env node + LF`);
    assert.equal(/\r\n/.test(raw), false, `${rel} must not contain CRLF`);
  }
  for (const dir of ['lib', 'test']) {
    const entries = fs.readdirSync(path.join(REPO_ROOT, dir));
    for (const name of entries) {
      if (!name.endsWith('.mjs')) continue;
      const raw = fs.readFileSync(path.join(REPO_ROOT, dir, name), 'utf8');
      assert.equal(/\r\n/.test(raw), false, `${dir}/${name} must use LF line endings`);
    }
  }
});

test('POSIX permissions (0700/0600), UACT_RUNTIME_DIR, XDG fallback, and Linux detectIntegrityLevel', async () => {
  const chmodCalls = [];
  let spawnCalled = false;
  const okDir = hardenPathBestEffort('/home/dev/.uact/rt', {
    isDir: true,
    platform: 'linux',
    chmodSync: (p, mode) => chmodCalls.push({ p, mode }),
    spawnSync: () => { spawnCalled = true; },
  });
  const okFile = hardenPathBestEffort('/home/dev/.uact/rt/gateway.json', {
    isDir: false,
    platform: 'linux',
    chmodSync: (p, mode) => chmodCalls.push({ p, mode }),
    spawnSync: () => { spawnCalled = true; },
  });
  assert.equal(okDir, true);
  assert.equal(okFile, true);
  assert.equal(spawnCalled, false);
  assert.deepEqual(chmodCalls, [
    { p: '/home/dev/.uact/rt', mode: 0o700 },
    { p: '/home/dev/.uact/rt/gateway.json', mode: 0o600 },
  ]);

  // UACT_RUNTIME_DIR overrides default
  assert.equal(
    resolveRuntimeDir(null, { UACT_RUNTIME_DIR: '/var/tmp/uact-rt' }, { platform: 'linux' }),
    path.resolve('/var/tmp/uact-rt'),
  );

  // Read-only global install falls back to XDG_RUNTIME_DIR or XDG_STATE_HOME
  const throwAccess = () => { throw new Error('EACCES'); };
  assert.equal(
    resolveRuntimeDir(null, { XDG_RUNTIME_DIR: '/run/user/1000' }, { platform: 'linux', accessSync: throwAccess }),
    '/run/user/1000/uact',
  );
  assert.equal(
    resolveRuntimeDir(null, { XDG_STATE_HOME: '/home/dev/.state' }, { platform: 'linux', accessSync: throwAccess, homedirFn: () => '/home/dev' }),
    '/home/dev/.state/uact',
  );
  assert.equal(
    resolveRuntimeDir(null, {}, { platform: 'linux', accessSync: throwAccess, homedirFn: () => '/home/dev' }),
    '/home/dev/.local/state/uact',
  );

  // Linux integrity detection never runs whoami.exe
  assert.equal(await detectIntegrityLevel({ platform: 'linux', geteuid: () => 1000 }), 'user');
  assert.equal(await detectIntegrityLevel({ platform: 'linux', geteuid: () => 0 }), 'root');
});

test('Linux paths, upload roots, allowed apps, screenshot paths, and parseTarget lin: support', () => {
  const roots = getUploadRoots(
    { UACT_UPLOAD_ROOTS: '/tmp/uact-up:/home/dev/uploads' },
    { platform: 'linux', realpathSync: (p) => p },
  );
  assert.deepEqual(roots, ['/tmp/uact-up', '/home/dev/uploads']);

  const upOk = validateUploadFiles(
    ['/tmp/uact-up/report.pdf'],
    { UACT_UPLOAD_ROOTS: '/tmp/uact-up' },
    { platform: 'linux', realpathSync: (p) => p, statSync: () => ({ isFile: () => true }) },
  );
  assert.equal(upOk.ok, true);
  assert.deepEqual(upOk.files, ['/tmp/uact-up/report.pdf']);

  const upBad = validateUploadFiles(
    ['/etc/passwd'],
    { UACT_UPLOAD_ROOTS: '/tmp/uact-up' },
    { platform: 'linux', realpathSync: (p) => p, statSync: () => ({ isFile: () => true }) },
  );
  assert.equal(upBad.ok, false);
  assert.equal(upBad.code, 'upload_path_denied');

  const appDef = resolveAllowedAppPath('gedit', {}, { platform: 'linux' });
  assert.equal(appDef.ok, true);
  assert.equal(appDef.exePath, '/usr/bin/gedit');

  const appCustom = resolveAllowedAppPath(
    'editor',
    { UACT_ALLOWED_APPS: 'editor=/opt/editor/bin/ed:evil=../bad' },
    { platform: 'linux' },
  );
  assert.equal(appCustom.ok, true);
  assert.equal(appCustom.exePath, '/opt/editor/bin/ed');
  assert.equal(resolveAllowedAppPath('evil', { UACT_ALLOWED_APPS: 'evil=../bad' }, { platform: 'linux' }).ok, false);

  const shotOk = validateScreenshotOutPath(
    '/tmp/frame.png',
    { UACT_UPLOAD_ROOTS: '/tmp' },
    { platform: 'linux', cwd: '/home/dev', tmpdir: '/tmp', homedir: '/home/dev', realpathSync: (p) => p },
  );
  assert.equal(shotOk.ok, true);

  const shotBad = validateScreenshotOutPath(
    '/etc/evil.png',
    { UACT_UPLOAD_ROOTS: '/tmp' },
    { platform: 'linux', cwd: '/home/dev', tmpdir: '/tmp', homedir: '/home/dev', realpathSync: (p) => p },
  );
  assert.equal(shotBad.ok, false);
  assert.equal(shotBad.code, 'screenshot_path_forbidden');

  // Target parsing symmetry (lin: vs win:)
  const tHex = parseTarget('lin:0x04600003');
  assert.equal(tHex.ok, true);
  assert.equal(tHex.kind, 'lin');
  assert.equal(tHex.windowId, '0x04600003');
  assert.equal(isDesktopTargetKind(tHex.kind), true);

  const tDec = parseTarget('lin:73400323');
  assert.equal(tDec.ok, true);
  assert.equal(tDec.kind, 'lin');
  assert.equal(tDec.windowId, '73400323');

  const tPidWid = parseTarget('lin:1234:0x04600003');
  assert.equal(tPidWid.ok, true);
  assert.equal(tPidWid.pid, 1234);
  assert.equal(tPidWid.windowId, '0x04600003');

  assert.equal(parseTarget('lin:launch').kind, 'lin_launch');
  assert.equal(parseTarget('win:123:456').kind, 'win');
  assert.equal(parseTarget('win:launch').kind, 'win_launch');
});

test('Linux browser & ffmpeg detection across /usr/bin, /snap/bin, and PATH', () => {
  const cands = getBrowserCandidatePaths({ PATH: '/usr/local/bin:/usr/bin' }, 'linux');
  assert.ok(cands.chrome.includes('/usr/bin/google-chrome'));
  assert.ok(cands.chrome.includes('/usr/bin/google-chrome-stable'));
  assert.ok(cands.chromium.includes('/usr/bin/chromium'));
  assert.ok(cands.chromium.includes('/usr/bin/chromium-browser'));
  assert.ok(cands.chromium.includes('/snap/bin/chromium'));
  assert.ok(cands.brave.includes('/usr/bin/brave-browser'));
  assert.ok(cands.edge.includes('/usr/bin/microsoft-edge'));

  const snapChrom = resolveBrowserExecutable(
    null,
    { PATH: '/usr/bin' },
    (p) => p === '/snap/bin/chromium',
    { platform: 'linux' },
  );
  assert.equal(snapChrom.kind, 'chromium');
  assert.equal(snapChrom.executablePath, '/snap/bin/chromium');

  const braveHit = resolveBrowserExecutable(
    'brave',
    {},
    (p) => p === '/usr/bin/brave-browser',
    { platform: 'linux' },
  );
  assert.equal(braveHit.kind, 'brave');
  assert.equal(braveHit.executablePath, '/usr/bin/brave-browser');

  const edgeHit = resolveBrowserExecutable(
    'edge',
    {},
    (p) => p === '/usr/bin/microsoft-edge',
    { platform: 'linux' },
  );
  assert.equal(edgeHit.kind, 'edge');
  assert.equal(edgeHit.executablePath, '/usr/bin/microsoft-edge');

  const ff = resolveFfmpegExecutable(
    null,
    { PATH: '/opt/bin:/usr/bin' },
    (p) => p === '/opt/bin/ffmpeg',
    { platform: 'linux' },
  );
  assert.equal(ff, '/opt/bin/ffmpeg');

  const launchDefault = buildBrowserLaunchArgs({
    userDataDir: '/tmp/uact-p',
    width: 1280,
    height: 720,
    platform: 'linux',
    env: {},
    geteuid: () => 1000,
  });
  assert.equal(launchDefault.includes('--use-angle=d3d11'), false);
  assert.equal(launchDefault.includes('--no-sandbox'), false);

  const launchNoSandbox = buildBrowserLaunchArgs({
    userDataDir: '/tmp/uact-p',
    width: 1280,
    height: 720,
    platform: 'linux',
    env: { UACT_NO_SANDBOX: '1' },
    geteuid: () => 1000,
  });
  assert.equal(launchNoSandbox.includes('--no-sandbox'), true);

  const launchRoot = buildBrowserLaunchArgs({
    userDataDir: '/tmp/uact-p',
    width: 1280,
    height: 720,
    platform: 'linux',
    env: {},
    geteuid: () => 0,
  });
  assert.equal(launchRoot.includes('--no-sandbox'), true);
});

test('LinuxBridge session detection (X11 / Wayland / Headless no_display) and wmctrl parsing', async () => {
  const x11 = detectLinuxSession({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/wmctrl', '/usr/bin/xdotool', '/usr/bin/scrot', '/usr/bin/python3'].includes(p),
  });
  assert.equal(x11.hasDisplay, true);
  assert.equal(x11.sessionType, 'x11');
  assert.deepEqual(x11.missingTools, []);

  const wayland = detectLinuxSession({
    env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/ydotool', '/usr/bin/grim', '/usr/bin/python3'].includes(p),
  });
  assert.equal(wayland.hasDisplay, true);
  assert.equal(wayland.sessionType, 'wayland');
  assert.deepEqual(wayland.missingTools, []);

  const headless = new LinuxBridge({
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: () => false,
  });
  const startRes = await headless.start();
  assert.equal(startRes.enabled, false);
  assert.equal(startRes.reason, 'no_display');
  assert.deepEqual(
    {
      enabled: headless.health().enabled,
      platform: headless.health().platform,
      reason: headless.health().reason,
    },
    { enabled: false, platform: 'linux', reason: 'no_display' },
  );
  assert.deepEqual(await headless.listWindowsUnlocked({}, null), []);
  await assert.rejects(
    () => headless.snapWindowUnlocked(parseTarget('lin:0x1'), {}, null),
    (e) => e.code === 'no_display' && e.status === 503,
  );

  // wmctrl -lpG parser
  const wmctrlSample = [
    '0x04600003  0 12345  100  80 1024 768 devbox Terminal - bash',
    '0x05200010 -1 22222    0   0 1920 1080 devbox Panel',
    '0x06000007  0 33333   50  50  800 600 devbox Mozilla Firefox',
  ].join('\n');
  const parsed = parseWmctrlOutput(wmctrlSample, {
    readCommFn: (pid) => ({ 12345: 'gnome-terminal', 22222: 'xfce4-panel', 33333: 'firefox' }[pid] || ''),
  });
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    target: 'lin:0x04600003',
    pid: 12345,
    windowId: '0x04600003',
    desktop: 0,
    title: 'Terminal - bash',
    app: 'gnome-terminal',
    onScreen: true,
    bounds: { x: 100, y: 80, width: 1024, height: 768 },
  });
});

test('LinuxBridge AT-SPI2 snap, password-text [REDACTED], --since latest diff, and missing pyatspi fallback', async () => {
  let atspiCall = 0;
  const mockCalls = [];
  const execFileMock = async (bin, args) => {
    mockCalls.push({ bin, args });
    if (bin.endsWith('wmctrl')) {
      return {
        stdout: '0x04600003  0 4444  100  80  900 600 devbox Login Dialog\n',
        stderr: '',
      };
    }
    if (bin.endsWith('python3') && args[0] === '-c' && args[1] === 'import pyatspi; print("ok")') {
      return { stdout: 'ok\n', stderr: '' };
    }
    if (bin.endsWith('python3') && args[0] === '-c' && args[1] === ATSPI_SNAP_SCRIPT) {
      atspiCall += 1;
      const statusText = atspiCall === 1 ? 'Ready' : 'Signed in';
      return {
        stdout: JSON.stringify({
          ok: true,
          title: 'Login Dialog',
          app: 'demo-app',
          nodes: [
            { idx: 0, depth: 0, role: 'frame', name: 'Login Dialog', value: '', enabled: true, focusable: false, runtimeId: '0' },
            { idx: 1, depth: 1, role: 'text', name: 'Username', value: 'alice', enabled: true, focusable: true, runtimeId: '0.1', bounds: { x: 150, y: 140, width: 200, height: 32 } },
            { idx: 2, depth: 1, role: 'password text', name: 'Password', value: 'TOP_SECRET_PW_999', enabled: true, focusable: true, runtimeId: '0.2', bounds: { x: 150, y: 190, width: 200, height: 32 } },
            { idx: 3, depth: 1, role: 'push-button', name: 'Sign In', value: '', enabled: true, focusable: true, runtimeId: '0.3', bounds: { x: 200, y: 250, width: 100, height: 36 } },
            { idx: 4, depth: 1, role: 'label', name: statusText, value: '', enabled: true, focusable: false, runtimeId: '0.4' },
          ],
        }),
        stderr: '',
      };
    }
    if (bin.endsWith('xdotool')) {
      return { stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected execFile: ${bin} ${JSON.stringify(args)}`);
  };

  const bridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/wmctrl', '/usr/bin/xdotool', '/usr/bin/scrot', '/usr/bin/python3'].includes(p),
    execFileFn: execFileMock,
    readCommFn: () => 'demo-app',
  });
  await bridge.start();
  const target = parseTarget('lin:0x04600003');

  const s1 = await bridge.snapWindowUnlocked(target, {}, null);
  assert.equal(s1.ok, true);
  assert.equal(s1.degraded, false);
  assert.equal(s1.mode, 'atspi2');
  assert.match(s1.text, /\[l1:2\] password-text "Password" \[value="\[REDACTED\]" focusable\]/);
  assert.equal(s1.text.includes('TOP_SECRET_PW_999'), false, 'Raw password must never appear in snapshot');

  // Verify formatLinuxSnapshot standalone helper also redacts password-text
  const standalone = formatLinuxSnapshot({
    revision: 1,
    nodes: [{ idx: 0, depth: 0, role: 'password-text', name: 'PIN', value: '123456', focusable: true }],
  });
  assert.match(standalone.text, /\[REDACTED\]/);
  assert.equal(standalone.text.includes('123456'), false);

  // Second snap with --since latest diff (stable runtimeId '0.4' emits '~' instead of '+/-')
  const s2 = await bridge.snapWindowUnlocked(target, { since: 'latest' }, null);
  assert.equal(s2.sinceStatus, 'diff');
  assert.match(s2.text, /since ds000001: \+0 ~1 -0/);
  assert.match(s2.text, /~ - \[l2:4\] label "Signed in"/);

  // Stale token from rev 1 ('l1:3') must fail after rev 2 snap; fresh token 'l2:3' resolves center (250, 268)
  await assert.rejects(
    () => bridge.actUnlocked(target, { steps: [{ op: 'click', elementToken: 'l1:3' }] }),
    (e) => e.code === 'stale_ref' && e.status === 404,
  );
  const actRes = await bridge.actUnlocked(target, {
    steps: [{ op: 'click', elementToken: 'l2:3' }],
  });
  assert.equal(actRes.ok, true);
  const clickCall = mockCalls.find((c) => c.bin.endsWith('xdotool') && c.args.includes('click'));
  assert.ok(clickCall);
  assert.deepEqual(clickCall.args, ['mousemove', '--sync', '--', '250', '268', 'click', '1']);

  // Graceful degradation when pyatspi is missing
  const enoentLstat = () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };
  const degradedBridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin', UACT_UPLOAD_ROOTS: '/tmp' },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/wmctrl', '/usr/bin/xdotool', '/usr/bin/import', '/usr/bin/python3'].includes(p),
    execFileFn: async (bin, args) => {
      if (bin.endsWith('wmctrl')) return { stdout: '0x04600003  0 4444  10 20 800 500 devbox App\n', stderr: '' };
      if (bin.endsWith('python3')) throw new Error('ModuleNotFoundError: No module named pyatspi');
      if (bin.endsWith('import')) return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    },
    statFn: () => ({ size: 2048 }),
    lstatFn: enoentLstat,
    realpathFn: (p) => p,
    readCommFn: () => 'app',
  });
  await degradedBridge.start();
  const degSnap = await degradedBridge.snapWindowUnlocked(target, {
    screenshotPath: '/tmp/uact-linux-deg-test.png',
  });
  assert.equal(degSnap.ok, true);
  assert.equal(degSnap.degraded, true);
  assert.equal(degSnap.degradedReason, 'pyatspi_unavailable');
  assert.equal(degSnap.mode, 'window_coordinate_fallback');
  assert.match(degSnap.text, /python3-pyatspi/);
  assert.equal(degSnap.screenshotBytes, 2048);
});

test('LinuxBridge X11/Wayland actions, stdin secret isolation (zero argv/echo), and --from-env zero-echo', async () => {
  // 1. X11 backend: text & secrets passed strictly via stdin (--file -), NEVER in argv; --from-env never echoed
  const enoentLstat = () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; };
  const x11Calls = [];
  const x11Spawns = [];
  const x11Bridge = new LinuxBridge({
    env: {
      DISPLAY: ':0',
      XDG_SESSION_TYPE: 'x11',
      PATH: '/usr/bin',
      UACT_UPLOAD_ROOTS: '/tmp',
      MY_API_TOKEN: 'test-secret-token-xyz',
    },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/wmctrl', '/usr/bin/xdotool', '/usr/bin/import'].includes(p),
    execFileFn: async (bin, args) => {
      x11Calls.push({ bin, args });
      return { stdout: '', stderr: '' };
    },
    spawnFn: makeMockStdinSpawn(x11Spawns),
    statFn: () => ({ size: 4096 }),
    lstatFn: enoentLstat,
    realpathFn: (p) => p,
  });
  await x11Bridge.start();
  const target = parseTarget('lin:0x04600003');
  const injectionPayload = '$(touch /tmp/pwned); rm -rf / # && echo hi';
  const x11Res = await x11Bridge.actUnlocked(target, {
    foreground: true,
    steps: [
      { op: 'click', x: 120, y: 240 },
      { op: 'type', text: injectionPayload },
      { op: 'fill', fromEnv: 'MY_API_TOKEN' },
      { op: 'key', key: 'Enter' },
      { op: 'hotkey', keys: ['Control', 'a'] },
      { op: 'scroll', deltaY: 360 },
      { op: 'shot', screenshotPath: '/tmp/uact-x11-shot.png' },
    ],
  });
  assert.equal(x11Res.ok, true);
  assert.equal(x11Res.completedSteps, 7);
  assert.equal(JSON.stringify(x11Res).includes('test-secret-token-xyz'), false, 'Secret must never be echoed in act result');
  assert.equal(x11Res.results[2].redacted, true);

  assert.equal(x11Spawns.length, 2);
  assert.deepEqual(x11Spawns[0].args, ['type', '--clearmodifiers', '--delay', '12', '--file', '-']);
  assert.equal(x11Spawns[0].stdin, injectionPayload);
  assert.deepEqual(x11Spawns[1].args, ['type', '--clearmodifiers', '--delay', '12', '--file', '-']);
  assert.equal(x11Spawns[1].stdin, 'test-secret-token-xyz');
  assert.equal(JSON.stringify(x11Calls).includes('test-secret-token-xyz'), false, 'Secret must never enter execFile argv');
  assert.equal(JSON.stringify(x11Spawns.map((s) => s.args)).includes('test-secret-token-xyz'), false, 'Secret must never enter spawn argv');
  assert.ok(x11Calls.some((c) => c.bin.endsWith('xdotool') && c.args.join(' ') === 'key --clearmodifiers -- Return'));
  assert.ok(x11Calls.some((c) => c.bin.endsWith('xdotool') && c.args.join(' ') === 'key --clearmodifiers -- ctrl+a'));
  assert.ok(x11Calls.some((c) => c.bin.endsWith('import') && c.args[0] === '-window' && c.args[1] === '0x04600003'));

  // 2. Wayland backend: ydotool (stdin --file -) + grim
  const waylandCalls = [];
  const waylandSpawns = [];
  const waylandBridge = new LinuxBridge({
    env: {
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_SESSION_TYPE: 'wayland',
      PATH: '/usr/bin',
      UACT_UPLOAD_ROOTS: '/tmp',
      WL_SECRET: 'wayland-pass-42',
    },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/ydotool', '/usr/bin/grim'].includes(p),
    execFileFn: async (bin, args) => {
      waylandCalls.push({ bin, args });
      return { stdout: '', stderr: '' };
    },
    spawnFn: makeMockStdinSpawn(waylandSpawns),
    statFn: () => ({ size: 8192 }),
    lstatFn: enoentLstat,
    realpathFn: (p) => p,
  });
  await waylandBridge.start();
  const wlRes = await waylandBridge.actUnlocked(target, {
    steps: [
      { op: 'right_click', x: 50, y: 60 },
      { op: 'fill', fromEnv: 'WL_SECRET' },
      { op: 'hotkey', keys: ['Control', 'c'] },
      { op: 'scroll', deltaY: -240 },
      { op: 'shot', screenshotPath: '/tmp/uact-wl-shot.png' },
    ],
  });
  assert.equal(wlRes.ok, true);
  assert.equal(JSON.stringify(wlRes).includes('wayland-pass-42'), false);
  assert.equal(waylandSpawns.length, 1);
  assert.deepEqual(waylandSpawns[0].args, ['type', '--file', '-']);
  assert.equal(waylandSpawns[0].stdin, 'wayland-pass-42');
  assert.equal(JSON.stringify(waylandCalls).includes('wayland-pass-42'), false);
  assert.ok(waylandCalls.some((c) => c.bin.endsWith('ydotool') && c.args[0] === 'click' && c.args[1] === '0xC1'));
  assert.ok(waylandCalls.some((c) => c.bin.endsWith('ydotool') && c.args[0] === 'key' && c.args.includes('29:1') && c.args.includes('46:1')));
  assert.ok(waylandCalls.some((c) => c.bin.endsWith('grim')));

  assert.equal(mapKeyNameToXdotool('Escape'), 'Escape');
  assert.equal(mapKeyNameToYdotool('Enter'), 28);
});

test('HTTP gateway integrates LinuxBridge for headless no_display and active lin: routes', async () => {
  // 1. Headless mode: /health returns desktop: { enabled: false, platform: 'linux', reason: 'no_display' }, /targets ok
  const headlessBridge = new LinuxBridge({
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: () => false,
  });
  await headlessBridge.start();

  const gwHeadless = await startTestGateway({
    cuaBridge: headlessBridge,
    mutex: new KeyedMutex(),
    integrityLevel: 'user',
  });
  try {
    const h = await gwHeadless.req('GET', '/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.desktop.enabled, false);
    assert.equal(h.json.desktop.platform, 'linux');
    assert.equal(h.json.desktop.reason, 'no_display');

    const t = await gwHeadless.req('GET', '/targets?noExt=true');
    assert.equal(t.status, 200);
    assert.deepEqual(t.json.windows, []);

    const snap503 = await gwHeadless.req('POST', '/snap', { target: 'lin:0x1' });
    assert.equal(snap503.status, 503);
    assert.equal(snap503.json.error.code, 'no_display');
  } finally {
    await gwHeadless.close();
  }

  // 2. Active X11 LinuxBridge via HTTP gateway
  const gwSpawns = [];
  const x11Bridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin', GW_SECRET: 'pw-gw-123' },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/wmctrl', '/usr/bin/xdotool', '/usr/bin/python3'].includes(p),
    execFileFn: async (bin, args) => {
      if (bin.endsWith('wmctrl')) return { stdout: '0x04600003  0 777  0 0 800 600 box Notes\n', stderr: '' };
      if (bin.endsWith('python3') && args[1] === 'import pyatspi; print("ok")') return { stdout: 'ok', stderr: '' };
      if (bin.endsWith('python3')) {
        return {
          stdout: JSON.stringify({
            ok: true,
            title: 'Notes',
            nodes: [{ idx: 0, depth: 0, role: 'password-text', name: 'Vault', value: 'pw-gw-123', focusable: true }],
          }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    },
    spawnFn: makeMockStdinSpawn(gwSpawns),
    readCommFn: () => 'notes',
  });
  await x11Bridge.start();

  const gwActive = await startTestGateway({
    cuaBridge: x11Bridge,
    mutex: new KeyedMutex(),
    integrityLevel: 'user',
  });
  try {
    const t = await gwActive.req('GET', '/targets?noExt=true');
    assert.equal(t.status, 200);
    assert.equal(t.json.windows.length, 1);
    assert.equal(t.json.windows[0].target, 'lin:0x04600003');

    const s = await gwActive.req('POST', '/snap', { target: 'lin:0x04600003' });
    assert.equal(s.status, 200);
    assert.match(s.json.text, /\[REDACTED\]/);
    assert.equal(s.json.text.includes('pw-gw-123'), false);

    const a = await gwActive.req('POST', '/act', {
      target: 'lin:0x04600003',
      steps: [{ op: 'fill', fromEnv: 'GW_SECRET' }],
    });
    assert.equal(a.status, 200);
    assert.equal(a.json.results[0].redacted, true);
    assert.equal(JSON.stringify(a.json).includes('pw-gw-123'), false);
    assert.equal(gwSpawns.length, 1);
    assert.equal(gwSpawns[0].stdin, 'pw-gw-123');
    assert.equal(gwSpawns[0].args.includes('pw-gw-123'), false);

    // /eval must reject lin: target with 400
    const ev = await gwActive.req('POST', '/eval', { target: 'lin:0x04600003', expression: '1+1' });
    assert.equal(ev.status, 400);
    assert.equal(ev.json.error.code, 'invalid_target');

    // win: target must be rejected cleanly on LinuxBridge
    const winSnap = await gwActive.req('POST', '/snap', { target: 'win:100:200' });
    assert.equal(winSnap.status, 400);
    assert.equal(winSnap.json.error.code, 'invalid_target');
  } finally {
    await gwActive.close();
  }
});

test('P0-1: _execType rejects NUL bytes and never leaks secret or err.cmd on spawn/execFile failure or timeout', async () => {
  const secret = 'SUPER_SECRET_LEAK_CANARY_998877';
  const target = parseTarget('lin:0x04600003');

  // 1. Rejects NUL bytes before calling any external tool
  const nulBridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: (p) => p === '/usr/bin/xdotool',
    execFileFn: async () => { throw new Error('should not execute'); },
    spawnFn: () => { throw new Error('should not spawn'); },
  });
  await nulBridge.start();
  await assert.rejects(
    () => nulBridge.actUnlocked(target, { steps: [{ op: 'type', text: `abc\0${secret}` }] }),
    (e) => e instanceof LinuxBridgeError && e.code === 'invalid_args' && !e.message.includes(secret),
  );

  // 2. Non-zero spawn exit via HTTP gateway never leaks secret
  const failSpawns = [];
  const spawnFailBridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin', SEC: secret },
    platform: 'linux',
    existsFn: (p) => p === '/usr/bin/xdotool',
    execFileFn: async () => ({ stdout: '', stderr: '' }),
    spawnFn: makeMockStdinSpawn(failSpawns, { exitCode: 1 }),
  });
  await spawnFailBridge.start();
  const gwFail = await startTestGateway({
    cuaBridge: spawnFailBridge,
    mutex: new KeyedMutex(),
    integrityLevel: 'user',
  });
  try {
    const res = await gwFail.req('POST', '/act', {
      target: 'lin:0x04600003',
      steps: [{ op: 'fill', fromEnv: 'SEC' }],
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, 'type_failed');
    const serialized = JSON.stringify(res.json);
    assert.equal(serialized.includes(secret), false, 'HTTP error response must never contain secret');
    assert.equal(serialized.includes('--file'), false, 'HTTP error response must never leak raw command line');
  } finally {
    await gwFail.close();
  }

  // 3. execFile failure carrying err.cmd with secret is scrubbed cleanly
  const cmdFailBridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin', SEC: secret },
    platform: 'linux',
    existsFn: (p) => p === '/usr/bin/xdotool',
    execFileFn: async () => {
      const err = new Error(`Command failed: /usr/bin/xdotool ${secret}`);
      err.cmd = `/usr/bin/xdotool key ${secret}`;
      err.code = 'EIO';
      throw err;
    },
    spawnFn: makeMockStdinSpawn([]),
  });
  await cmdFailBridge.start();
  await assert.rejects(
    () => cmdFailBridge.actUnlocked(target, { steps: [{ op: 'fill', fromEnv: 'SEC' }] }),
    (e) => {
      assert.ok(e instanceof LinuxBridgeError);
      assert.equal(e.code, 'type_failed');
      assert.equal(e.message.includes(secret), false);
      assert.equal('cmd' in e, false);
      return true;
    },
  );

  // 4. Spawn timeout wraps into safe timeout LinuxBridgeError with zero secret echo
  const timeoutBridge = new LinuxBridge({
    env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', PATH: '/usr/bin', SEC: secret },
    platform: 'linux',
    existsFn: (p) => p === '/usr/bin/ydotool',
    execFileFn: async () => ({ stdout: '', stderr: '' }),
    spawnFn: makeMockStdinSpawn([], { hang: true }),
  });
  await timeoutBridge.start();
  await assert.rejects(
    () => timeoutBridge._execType(secret, { replace: false }, { remainingMs: () => 40 }),
    (e) => e instanceof LinuxBridgeError && e.code === 'timeout' && e.status === 504 && !e.message.includes(secret),
  );
});

test('P0-2: readGatewayInfo rejects invalid pid (0/-1/1) and stopGatewayDaemon checks /proc/<pid>/cmdline on Linux', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-p02-'));
  try {
    // 1. Invalid PIDs (0, -1, 1, string) are rejected by readGatewayInfo and never passed to killFn
    for (const badPid of [0, -1, 1, '1234', null]) {
      const gwFile = path.join(tmpDir, 'gateway.json');
      fs.writeFileSync(gwFile, JSON.stringify({ pid: badPid, port: 19470, token: 'tok-abc' }), 'utf8');
      const info = readGatewayInfo({ runtimeDir: tmpDir });
      assert.equal(info.ok, false, `pid=${JSON.stringify(badPid)} must be rejected`);
      assert.equal(info.invalidPid, true);

      let killCalled = false;
      const stopRes = await stopGatewayDaemon({
        runtimeDir: tmpDir,
        platform: 'linux',
        apiCallFn: async () => ({ ok: false, status: 0, data: {} }),
        killFn: () => { killCalled = true; },
        sleepFn: async () => {},
      });
      assert.equal(killCalled, false, `must never signal invalid pid=${JSON.stringify(badPid)}`);
      assert.equal(stopRes.refusedKill, true);
      assert.equal(stopRes.staleCleaned, true);
      assert.equal(fs.existsSync(gwFile), false, 'stale malformed gateway.json should be removed');
    }

    // 2. Linux /proc/<pid>/cmdline mismatch (recycled PID) refuses SIGTERM and removes stale gateway.json
    const gwFile = path.join(tmpDir, 'gateway.json');
    fs.writeFileSync(gwFile, JSON.stringify({ pid: 9876, port: 19470, token: 'tok-stale' }), 'utf8');
    assert.deepEqual(
      isLinuxUactdProcess(9876, { readFileSync: () => '/usr/bin/sleep\x0060\x00' }),
      { match: false, reason: 'cmdline_mismatch' },
    );
    assert.deepEqual(
      isLinuxUactdProcess(9876, { readFileSync: () => '/usr/bin/node\x00/usr/local/lib/node_modules/uact/uactd.mjs\x00--port\x0019470\x00' }),
      { match: true, reason: 'matched' },
    );

    const killCalls = [];
    const mismatchRes = await stopGatewayDaemon({
      runtimeDir: tmpDir,
      platform: 'linux',
      apiCallFn: async () => ({ ok: false, status: 0, data: { ok: false } }),
      killFn: (pid, sig) => { killCalls.push({ pid, sig }); },
      readFileSync: (p, enc) => (p === '/proc/9876/cmdline' ? '/usr/bin/python3\0server.py\0' : fs.readFileSync(p, enc)),
      sleepFn: async () => {},
    });
    assert.equal(killCalls.length, 0, 'must refuse process.kill when /proc/<pid>/cmdline does not match uactd.mjs');
    assert.equal(mismatchRes.refusedKill, true);
    assert.equal(mismatchRes.staleCleaned, true);
    assert.equal(mismatchRes.reason, 'cmdline_mismatch');
    assert.equal(fs.existsSync(gwFile), false, 'stale gateway.json should be cleaned on cmdline mismatch');

    // 3. Matching /proc/<pid>/cmdline allows SIGTERM fallback when /shutdown fails
    fs.writeFileSync(gwFile, JSON.stringify({ pid: 9877, port: 19470, token: 'tok-live' }), 'utf8');
    let alive = true;
    const matchedKills = [];
    const okRes = await stopGatewayDaemon({
      runtimeDir: tmpDir,
      platform: 'linux',
      apiCallFn: async () => ({ ok: false, status: 0, data: { ok: false } }),
      killFn: (pid, sig) => {
        matchedKills.push({ pid, sig });
        if (sig === 'SIGTERM') { alive = false; return; }
        if (!alive) {
          const e = new Error('ESRCH');
          e.code = 'ESRCH';
          throw e;
        }
      },
      readFileSync: (p, enc) => (p === '/proc/9877/cmdline' ? '/usr/bin/node\0/opt/uact/uactd.mjs\0' : fs.readFileSync(p, enc)),
      sleepFn: async () => {},
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.signal, 'SIGTERM');
    assert.equal(matchedKills[0].pid, 9877);
    assert.equal(matchedKills[0].sig, 'SIGTERM');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-3: validateScreenshotOutPath blocks NUL bytes, existing symlinks, and symlinked parent escapes', () => {
  // 1. NUL byte rejected
  const nulRes = validateScreenshotOutPath('/tmp/ok\0.png', {}, { platform: 'linux', cwd: '/home/dev', tmpdir: '/tmp', homedir: '/home/dev' });
  assert.equal(nulRes.ok, false);
  assert.equal(nulRes.code, 'invalid_args');

  // 2. Existing symlink target rejected immediately by lstatSync (even if symlink sits inside /tmp)
  const symFileRes = validateScreenshotOutPath(
    '/tmp/escape.png',
    { UACT_UPLOAD_ROOTS: '/tmp' },
    {
      platform: 'linux',
      cwd: '/home/dev',
      tmpdir: '/tmp',
      homedir: '/home/dev',
      lstatSync: (p) => {
        if (p === '/tmp/escape.png') return { isSymbolicLink: () => true, isDirectory: () => false };
        const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
      },
      realpathSync: (p) => p,
    },
  );
  assert.equal(symFileRes.ok, false);
  assert.equal(symFileRes.code, 'screenshot_path_forbidden');

  // 3. Non-existent file under symlinked parent directory pointing outside allowedRoots is blocked
  const symParentRes = validateScreenshotOutPath(
    '/tmp/link-to-etc/sub/pwn.png',
    { UACT_UPLOAD_ROOTS: '/tmp' },
    {
      platform: 'linux',
      cwd: '/home/dev',
      tmpdir: '/tmp',
      homedir: '/home/dev',
      lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
      realpathSync: (p) => {
        if (p === '/tmp/link-to-etc') return '/etc';
        if (p === '/tmp' || p === '/home/dev' || p === '/home/dev/.uact') return p;
        const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
      },
    },
  );
  assert.equal(symParentRes.ok, false);
  assert.equal(symParentRes.code, 'screenshot_path_forbidden');

  // 4. Relative path resolved cleanly against injected cwd (not leaked process.cwd())
  const relRes = validateScreenshotOutPath(
    'shots/out.png',
    {},
    {
      platform: 'linux',
      cwd: '/home/dev/work',
      tmpdir: '/tmp',
      homedir: '/home/dev',
      lstatSync: () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; },
      realpathSync: (p) => {
        if (p === '/home/dev/work' || p === '/tmp' || p === '/home/dev/.uact') return p;
        const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
      },
    },
  );
  assert.equal(relRes.ok, true);
  assert.equal(relRes.path, '/home/dev/work/shots/out.png');

  // 5. Real filesystem test: junction/symlink parent pointing outside allowed root is blocked by real lstatSync/realpathSync
  const realBase = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-p03-'));
  try {
    const allowedDir = path.join(realBase, 'allowed');
    const outsideDir = path.join(realBase, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const linkDir = path.join(allowedDir, 'escape-dir');
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const env = { UACT_UPLOAD_ROOTS: allowedDir, UACT_RUNTIME_DIR: path.join(realBase, 'runtime') };
    const opts = { platform: process.platform, cwd: allowedDir, tmpdir: allowedDir, homedir: allowedDir };
    const escaped = validateScreenshotOutPath(
      path.join(linkDir, 'nonexistent', 'evil.png'),
      env,
      opts,
    );
    assert.equal(escaped.ok, false);
    assert.equal(escaped.code, 'screenshot_path_forbidden');

    const legit = validateScreenshotOutPath(path.join(allowedDir, 'nested', 'ok.png'), env, opts);
    assert.equal(legit.ok, true);
  } finally {
    fs.rmSync(realBase, { recursive: true, force: true });
  }
});

test('P0-3: Windows screenshot paths respect upload root overrides regardless of host TEMP', () => {
  const opts = {
    platform: 'win32', cwd: 'D:/work', tmpdir: 'D:/temp', homedir: 'D:/home',
    deniedRuntimeDir: 'D:/runtime',
    realpathSync: (p) => p,
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false }),
  };
  const env = { UACT_UPLOAD_ROOTS: 'D:/allowed' };
  assert.equal(validateScreenshotOutPath('D:/allowed/ok.png', env, opts).ok, true);
  const defaults = getUploadRoots({}, { platform: 'win32', realpathSync: opts.realpathSync });
  assert.equal(defaults.length, 2);
  for (const dir of defaults) {
    const target = path.win32.join(dir, 'shot.png');
    assert.equal(validateScreenshotOutPath(target, {}, opts).ok, true, target);
    const denied = validateScreenshotOutPath(target, env, opts);
    assert.equal(denied.ok, false, target);
    assert.equal(denied.code, 'screenshot_path_forbidden', target);
  }
});

test('P0-4: Read-only global install keeps aliases consistent under XDG and degrades ext config without crashing', () => {
  const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-xdg-'));
  try {
    const roAccess = () => { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; };
    const env = { XDG_RUNTIME_DIR: tmpXdg };
    const opts = { platform: 'linux', accessSync: roAccess };

    // writeAliases, readAliases, and resolveInstanceAlias all hit the exact same XDG path
    writeAliases({ work: 'instWork99' }, null, env, opts);
    assert.deepEqual(readAliases(null, env, opts), { work: 'instWork99' });
    assert.deepEqual(resolveInstanceAlias('work', null, env, opts), {
      input: 'work',
      alias: 'work',
      instanceId: 'instWork99',
    });

    // getExtConfigPath degrades to runtimeDir/ext-config.local.json when TOOL_ROOT/ext is read-only
    const extPath = getExtConfigPath(env, opts);
    assert.equal(extPath, path.posix.join(tmpXdg, 'uact', 'ext-config.local.json'));

    // publishExtConfigWithFallback degrades on EACCES/EROFS without fatal throw
    const written = [];
    const logs = [];
    const pub = publishExtConfigWithFallback(
      '/usr/local/lib/node_modules/uact/ext/config.local.json',
      tmpXdg,
      { port: 19470, extToken: 't' },
      {
        writeFn: (targetPath, payload) => {
          if (targetPath.includes('node_modules')) {
            const err = new Error('EACCES: permission denied');
            err.code = 'EACCES';
            throw err;
          }
          written.push({ targetPath, payload });
        },
        logFn: (msg) => logs.push(msg),
      },
    );
    assert.equal(pub.usedFallback, true);
    assert.equal(pub.path, path.join(tmpXdg, 'ext-config.local.json'));
    assert.equal(written.length, 1);
    assert.equal(written[0].targetPath, path.join(tmpXdg, 'ext-config.local.json'));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /UACT_EXT_CONFIG_FILE/);
  } finally {
    fs.rmSync(tmpXdg, { recursive: true, force: true });
  }
});

test('P0-5: WinBridge.health() reports platform win32 and Windows gateway rejects lin: targets with 400 invalid_target', async () => {
  const wb = new WinBridge({ enabled: false });
  assert.equal(wb.health().platform, 'win32');

  const gwWin = await startTestGateway({
    cuaBridge: wb,
    mutex: new KeyedMutex(),
    integrityLevel: 'Medium',
  });
  try {
    const snapLin = await gwWin.req('POST', '/snap', { target: 'lin:0x04600003' });
    assert.equal(snapLin.status, 400);
    assert.equal(snapLin.json.error.code, 'invalid_target');

    const actLin = await gwWin.req('POST', '/act', {
      target: 'lin:launch',
      steps: [{ op: 'launch', app: 'gedit' }],
    });
    assert.equal(actLin.status, 400);
    assert.equal(actLin.json.error.code, 'invalid_target');
  } finally {
    await gwWin.close();
  }
});

test('P0-6 & P1-1: ATSPI_SNAP_SCRIPT AST valid, never falls back to candidates[0], redacts ROLE_PASSWORD_TEXT/attrs & fail-closed on getRoleName error', () => {
  const pyHarness = `
import ast, io, json, sys, types

script_src = sys.stdin.read()
# 1. Verify strict Python AST validity
ast.parse(script_src)

class FakeState:
    def contains(self, s): return s in (1, 2, 3)

class FakeText:
    def __init__(self, text, on_read=None):
        self._text = text
        self._on_read = on_read
        self.characterCount = len(text)
    def getText(self, a, b):
        if self._on_read:
            self._on_read()
        return self._text[a:b]

class FakeAcc:
    def __init__(self, name="", role_enum=0, role_name="text", text="", attrs=None, pid=0, children=None, fail_role_name=False, on_read=None):
        self.name = name
        self._role_enum = role_enum
        self._role_name = role_name
        self._text = text
        self._attrs = attrs or []
        self._pid = pid
        self._children = children or []
        self._fail_role_name = fail_role_name
        self._on_read = on_read
        self.childCount = len(self._children)
    def __iter__(self): return iter(self._children)
    def __getitem__(self, i): return self._children[i]
    def get_process_id(self): return self._pid
    def getRole(self): return self._role_enum
    def getRoleName(self):
        if self._fail_role_name:
            raise RuntimeError("broken role name")
        return self._role_name
    def getAttributes(self): return self._attrs
    def queryText(self): return FakeText(self._text, self._on_read)
    def getState(self): return FakeState()
    def queryComponent(self): raise RuntimeError("no comp")

def run_script(desktop, argv):
    mod = types.ModuleType("pyatspi")
    mod.ROLE_PASSWORD_TEXT = 99
    mod.STATE_ENABLED = 1
    mod.STATE_FOCUSABLE = 2
    mod.STATE_SHOWING = 3
    mod.STATE_CHECKED = 4
    mod.DESKTOP_COORDS = 0
    class Reg:
        @staticmethod
        def getDesktop(i): return desktop
    mod.Registry = Reg
    sys.modules["pyatspi"] = mod
    old_argv, old_stdout = sys.argv, sys.stdout
    buf = io.StringIO()
    sys.argv = ["atspi.py"] + argv
    sys.stdout = buf
    try:
        exec(compile(script_src, "<ATSPI_SNAP_SCRIPT>", "exec"), {})
    except SystemExit:
        pass
    finally:
        sys.argv, sys.stdout = old_argv, old_stdout
    return json.loads(buf.getvalue().strip())

secret_reads = []
other_win = FakeAcc(name="Other Secret App", pid=1111, role_name="frame", children=[
    FakeAcc(name="Bank Balance", role_name="label", text="$999,999"),
])
target_win = FakeAcc(name="Target Login", pid=2222, role_name="frame", children=[
    FakeAcc(name="LocalizedPw", role_enum=99, role_name="mot de passe", text="PW_ENUM_SECRET", on_read=lambda: secret_reads.append("enum")),
    FakeAcc(name="AttrPw", role_enum=5, role_name="entry", text="PW_ATTR_SECRET", attrs=["text-input-type:password"], on_read=lambda: secret_reads.append("attr")),
    FakeAcc(name="BrokenRole", role_enum=5, text="SHOULD_NOT_READ_SECRET", fail_role_name=True, on_read=lambda: secret_reads.append("broken")),
    FakeAcc(name="Username", role_enum=5, role_name="text", text="alice"),
])
desktop = [
    FakeAcc(name="other-app", pid=1111, children=[other_win]),
    FakeAcc(name="target-app", pid=2222, children=[target_win]),
]

# Case A: Unmatched pid + title must return window_not_found, NEVER other_win (candidates[0])
res_miss = run_script(desktop, ["0x999", "NonExistentWindow", "400", "9999"])
# Case B: No pid and no title must also return window_not_found, NEVER candidates[0]
res_empty = run_script(desktop, ["0x999", "", "400", "0"])
# Case C: Matched target_pid + title_hint inspects password enum, attribute, and fail-closed role error
res_hit = run_script(desktop, ["0x222", "Target Login", "400", "2222"])

print(json.dumps({
    "miss": res_miss,
    "empty": res_empty,
    "hit": res_hit,
    "secret_reads": secret_reads,
}))
`;

  const pyCandidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  let pyRes = null;
  for (const pyBin of pyCandidates) {
    pyRes = cp.spawnSync(pyBin, ['-X', 'utf8', '-c', pyHarness], {
      input: ATSPI_SNAP_SCRIPT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    });
    if (pyRes.error?.code !== 'ENOENT') break;
  }
  assert.equal(pyRes.status, 0, `Python ATSPI harness failed: ${pyRes.error?.message || pyRes.stderr}`);
  const out = JSON.parse(pyRes.stdout.trim());

  assert.equal(out.miss.ok, false);
  assert.equal(out.miss.error, 'window_not_found');
  assert.equal(JSON.stringify(out.miss).includes('Bank Balance'), false, 'must never leak candidates[0]');

  assert.equal(out.empty.ok, false);
  assert.equal(out.empty.error, 'window_not_found');

  assert.equal(out.hit.ok, true);
  assert.equal(out.hit.title, 'Target Login');
  assert.deepEqual(out.secret_reads, [], 'queryText() must not be called on password or fail-closed nodes');
  const hitJson = JSON.stringify(out.hit);
  assert.equal(hitJson.includes('PW_ENUM_SECRET'), false);
  assert.equal(hitJson.includes('PW_ATTR_SECRET'), false);
  assert.equal(hitJson.includes('SHOULD_NOT_READ_SECRET'), false);
  const byName = Object.fromEntries(out.hit.nodes.map((n) => [n.name, n]));
  assert.equal(byName.LocalizedPw.value, '[REDACTED]');
  assert.equal(byName.LocalizedPw.isPassword, true);
  assert.equal(byName.AttrPw.value, '[REDACTED]');
  assert.equal(byName.AttrPw.isPassword, true);
  assert.equal(byName.BrokenRole.value, '');
  assert.equal(byName.Username.value, 'alice');

  // JS side redactAtSpiNodes & formatDesktopSnapshot respect isPassword / protected
  const redacted = redactAtSpiNodes([
    { idx: 0, depth: 0, role: 'entry', name: 'A', value: 'sec1', isPassword: true },
    { idx: 1, depth: 0, role: 'Edit', name: 'B', value: 'sec2', protected: true },
  ]);
  assert.equal(redacted[0].value, '[REDACTED]');
  assert.equal(redacted[0].role, 'password-text');
  assert.equal(redacted[1].value, '[REDACTED]');

  const formatted = formatDesktopSnapshot({
    revision: 1,
    nodes: [
      { idx: 0, depth: 0, role: 'Edit', name: 'PIN', value: '987654', protected: true, focusable: true },
      { idx: 1, depth: 0, role: 'entry', name: 'Pass', value: 'qwerty', isPassword: true, focusable: true },
    ],
  });
  assert.equal(formatted.text.includes('987654'), false);
  assert.equal(formatted.text.includes('qwerty'), false);
  assert.match(formatted.text, /\[REDACTED\]/);
});

test('P1-2/3/4/5/6: negative coords --, launch ENOENT safety, no xterm default, whichTool X_OK+abs, renderVideo env, steps fromEnv', async () => {
  // P1-2a: Negative coordinates passed after -- to xdotool mousemove
  const negCalls = [];
  const bridge = new LinuxBridge({
    env: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin' },
    platform: 'linux',
    existsFn: (p) => ['/usr/bin/xdotool', '/usr/bin/gedit'].includes(p),
    execFileFn: async (bin, args) => {
      negCalls.push({ bin, args });
      return { stdout: '', stderr: '' };
    },
    spawnFn: () => {
      const child = new EventEmitter();
      queueMicrotask(() => {
        const err = new Error('spawn ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    },
  });
  await bridge.start();
  await bridge.actUnlocked(parseTarget('lin:0x1'), {
    steps: [{ op: 'click', x: -120, y: -45 }],
  });
  assert.deepEqual(negCalls[0].args, ['mousemove', '--sync', '--', '-120', '-45', 'click', '1']);

  // P1-2b: launch preflight rejects missing exe and catches async ENOENT without crashing
  await assert.rejects(
    () => bridge.actUnlocked(parseTarget('lin:launch'), { steps: [{ op: 'launch', app: 'xcalc' }] }),
    (e) => e instanceof LinuxBridgeError && e.code === 'app_not_found' && e.status === 404,
  );
  await assert.rejects(
    () => bridge.actUnlocked(parseTarget('lin:launch'), { steps: [{ op: 'launch', app: 'gedit' }] }),
    (e) => e instanceof LinuxBridgeError && e.code === 'launch_failed',
  );

  // P1-3: xterm removed from DEFAULT_ALLOWED_APPS_LINUX
  assert.equal('xterm' in DEFAULT_ALLOWED_APPS_LINUX, false);
  assert.equal(resolveAllowedAppPath('xterm', {}, { platform: 'linux' }).ok, false);
  assert.equal(resolveAllowedAppPath('/usr/bin/xterm', {}, { platform: 'linux' }).ok, false);

  // P1-4: whichTool scans absolute paths only, requires X_OK and non-directory
  const probed = [];
  const foundTool = whichTool('xdotool', { PATH: '.:./rel:../bad:/opt/dirbin:/opt/noexec:/opt/goodbin' }, null, {
    accessFn: (p, mode) => {
      probed.push({ p, mode });
      if (p === '/opt/noexec/xdotool') {
        const e = new Error('EACCES'); e.code = 'EACCES'; throw e;
      }
      if (p === '/opt/dirbin/xdotool' || p === '/opt/goodbin/xdotool') return;
      const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
    },
    statFn: (p) => ({ isDirectory: () => p === '/opt/dirbin/xdotool' }),
  });
  assert.equal(foundTool, '/opt/goodbin/xdotool');
  assert.equal(probed.some((x) => !x.p.startsWith('/')), false, 'must never scan relative PATH entries');
  assert.equal(probed.every((x) => x.mode === fs.constants.X_OK), true);

  // P1-5: renderVideo forwards env to buildBrowserLaunchArgs
  const rvSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'render-video.mjs'), 'utf8');
  assert.match(rvSrc, /buildBrowserLaunchArgs\(\{[\s\S]*?\benv\b[\s\S]*?\}\)/);

  // P1-6: resolveStepsFromEnv supports fill, set_value, type, and type_text
  const stepEnv = { S1: 'v1', S2: 'v2', S3: 't1', S4: 't2' };
  const resolved = resolveStepsFromEnv(
    [
      { op: 'fill', ref: 'e1', fromEnv: 'S1' },
      { op: 'set_value', elementToken: 'l1:1', fromEnv: 'S2' },
      { op: 'type', fromEnv: 'S3' },
      { op: 'type_text', elementToken: 'l1:2', fromEnv: 'S4' },
    ],
    stepEnv,
  );
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.steps, [
    { op: 'fill', ref: 'e1', value: 'v1', secret: true },
    { op: 'set_value', elementToken: 'l1:1', value: 'v2', secret: true },
    { op: 'type', text: 't1', secret: true },
    { op: 'type_text', elementToken: 'l1:2', text: 't2', secret: true },
  ]);

  const conflict = resolveStepsFromEnv([{ op: 'type_text', text: 'x', fromEnv: 'S4' }], stepEnv);
  assert.equal(conflict.ok, false);
  assert.match(conflict.message, /cannot specify both text and fromEnv/);
});
