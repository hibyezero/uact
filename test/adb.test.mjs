import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EXIT_CODES, errorCodeToExitCode, parseTarget } from '../lib/config.mjs';
import {
  AdbBridge,
  AdbError,
  clipBoundsToScreen,
  computeAndroidClickPoint,
  computeAndroidSwipeDuration,
  defaultAdbRunner,
  escapeAdbInputText,
  formatAndroidSnapshot,
  parseAdbDevices,
  parseUiAutomatorXml,
  resolveAndroidKeycode,
  validateAndroidLaunchTarget,
} from '../lib/adb-bridge.mjs';
import { KeyedMutex } from '../lib/mutex.mjs';
import { createGatewayServer } from '../uactd.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UACT_ROOT = path.resolve(TEST_DIR, '..');
const UACT_CLI = path.join(UACT_ROOT, 'uact.mjs');

const SAMPLE_XML_1 = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="" class="android.widget.LinearLayout" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
      <node index="0" text="Welcome &amp; Sign In" resource-id="com.example.demo:id/header" class="android.widget.TextView" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,120][1032,200]" />
      <node index="1" text="alice@example.com" resource-id="com.example.demo:id/email" class="androidx.appcompat.widget.AppCompatEditText" package="com.example.demo" content-desc="Email Address" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="true" password="false" selected="false" bounds="[48,260][1032,380]" />
      <node index="2" text="SuperSecretPass123!" resource-id="com.example.demo:id/password" class="android.widget.EditText" package="com.example.demo" content-desc="Password Input" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="true" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[48,420][1032,540]" />
      <node index="3" text="Remember me" resource-id="com.example.demo:id/remember" class="android.widget.CheckBox" package="com.example.demo" content-desc="" checkable="true" checked="true" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,580][500,660]" />
      <node index="4" text="Tiny" resource-id="com.example.demo:id/tiny_btn" class="android.widget.ImageButton" package="com.example.demo" content-desc="Tiny Action" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,700][108,708]" />
      <node index="5" text="Sign In" resource-id="com.example.demo:id/login_btn" class="android.widget.Button" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,800][1032,940]" />
    </node>
  </node>
</hierarchy>`;

const SAMPLE_XML_2 = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Welcome &amp; Sign In" resource-id="com.example.demo:id/header" class="android.widget.TextView" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,120][1032,200]" />
    <node index="1" text="alice@example.com" resource-id="com.example.demo:id/email" class="androidx.appcompat.widget.AppCompatEditText" package="com.example.demo" content-desc="Email Address" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="true" password="false" selected="false" bounds="[48,260][1032,380]" />
    <node index="2" text="SuperSecretPass123!" resource-id="com.example.demo:id/password" class="android.widget.EditText" package="com.example.demo" content-desc="Password Input" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="true" scrollable="false" long-clickable="false" password="true" selected="false" bounds="[48,420][1032,540]" />
    <node index="3" text="Remember me" resource-id="com.example.demo:id/remember" class="android.widget.CheckBox" package="com.example.demo" content-desc="" checkable="true" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,580][500,660]" />
    <node index="4" text="Sign In" resource-id="com.example.demo:id/login_btn" class="android.widget.Button" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,800][1032,940]" />
    <node index="5" text="Invalid credentials" resource-id="com.example.demo:id/error_banner" class="android.widget.TextView" package="com.example.demo" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[48,980][1032,1040]" />
  </node>
</hierarchy>`;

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

// 1. parseTarget & exit code mapping for adb:<serial>
test('parseTarget handles adb:<serial> and blocks injection/malformed serials', () => {
  const usb = parseTarget('adb:emulator-5554');
  assert.equal(usb.ok, true);
  assert.equal(usb.kind, 'adb');
  assert.equal(usb.serial, 'emulator-5554');
  assert.equal(usb.lockKey, 'adb:emulator-5554');

  const wifi = parseTarget('adb:192.0.2.50:5555');
  assert.equal(wifi.ok, true);
  assert.equal(wifi.kind, 'adb');
  assert.equal(wifi.serial, '192.0.2.50:5555');

  const mdns = parseTarget('adb:adb-1234._adb-tls-connect._tcp');
  assert.equal(mdns.ok, true);
  assert.equal(mdns.kind, 'adb');

  for (const bad of ['adb:', 'adb:-s', 'adb:emu;rm', 'adb:emu|id', 'adb:emu foo', 'adb:../evil', 'adb:a..b']) {
    const r = parseTarget(bad);
    assert.equal(r.ok, false, `Expected invalid_target for ${bad}`);
    assert.equal(r.code, 'invalid_target');
  }

  assert.equal(errorCodeToExitCode('adb_not_found', 503), EXIT_CODES.ENV_BLOCKED);
  assert.equal(errorCodeToExitCode('device_offline', 503), EXIT_CODES.ENV_BLOCKED);
  assert.equal(errorCodeToExitCode('device_unauthorized', 503), EXIT_CODES.ENV_BLOCKED);
  assert.equal(errorCodeToExitCode('device_not_found', 404), EXIT_CODES.NOT_FOUND);
  assert.equal(errorCodeToExitCode('package_not_allowed', 403), EXIT_CODES.FORBIDDEN);
});

// 2. adb devices -l parser
test('parseAdbDevices classifies online devices and offline/unauthorized/no_permissions devices', () => {
  const raw = [
    '* daemon not running; starting now at tcp:5037',
    '* daemon started successfully',
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone64 model:Pixel_7_API_34 device:emu64a transport_id:1',
    '192.0.2.88:5555      device product:panther model:Pixel_7 device:panther transport_id:4',
    'R58M40OFFLN            offline transport_id:2',
    'ZY2245UNAUTH           unauthorized usb:1-3 transport_id:3',
    'NOPERM99               no permissions (verify udev rules)',
    '',
  ].join('\n');

  const parsed = parseAdbDevices(raw);
  assert.equal(parsed.online.length, 2);
  assert.equal(parsed.online[0].target, 'adb:emulator-5554');
  assert.equal(parsed.online[0].model, 'Pixel_7_API_34');
  assert.equal(parsed.online[0].product, 'sdk_gphone64');
  assert.equal(parsed.online[0].transportId, 1);
  assert.equal(parsed.online[1].target, 'adb:192.0.2.88:5555');
  assert.equal(parsed.online[1].transportId, 4);

  assert.equal(parsed.unavailable.length, 3);
  assert.equal(parsed.unavailable[0].state, 'offline');
  assert.equal(parsed.unavailable[1].state, 'unauthorized');
  assert.equal(parsed.unavailable[2].state, 'no_permissions');
});

// 3. uiautomator XML parser, password="true" redaction, --forms, --query, --max, --tail, --since latest
test('parseUiAutomatorXml & formatAndroidSnapshot redact password="true", support --forms/--query/--tail/--since latest', () => {
  const tree1 = parseUiAutomatorXml(SAMPLE_XML_1);
  assert.equal(tree1.rotation, 0);
  assert.equal(tree1.roots.length, 1);

  const s1 = formatAndroidSnapshot(tree1, { revision: 1 });
  assert.equal(s1.totalElements, 6);
  assert.equal(s1.sinceStatus, 'full');
  assert.match(s1.text, /\[a1:1\] TextView "Welcome & Sign In"/);
  assert.match(s1.text, /\[a1:2\] EditText "alice@example\.com"/);
  // Password node MUST NEVER contain plaintext password and MUST have [value="[REDACTED]" ... protected]
  assert.equal(s1.text.includes('SuperSecretPass123!'), false);
  assert.match(s1.text, /\[a1:3\] EditText "Password Input" \[value="\[REDACTED\]".*protected\]/);
  assert.match(s1.text, /\[a1:6\] Button "Sign In" \[.*at=540,870 clickable\]/);

  // --forms excludes pure TextView header
  const formsSnap = formatAndroidSnapshot(tree1, { revision: 1, forms: true });
  assert.equal(formsSnap.returnedElements, 5);
  assert.equal(formsSnap.text.includes('Welcome & Sign In'), false);
  assert.match(formsSnap.text, /Sign In/);

  // --query & --max & --tail
  const qSnap = formatAndroidSnapshot(tree1, { revision: 1, query: 'Email Address|Remember me' });
  assert.equal(qSnap.returnedElements, 2);
  const tailSnap = formatAndroidSnapshot(tree1, { revision: 1, maxElements: 2, tail: true });
  assert.equal(tailSnap.returnedElements, 2);
  assert.match(tailSnap.text, /Tiny Action/);
  assert.match(tailSnap.text, /Sign In/);

  // --since latest diff
  const tree2 = parseUiAutomatorXml(SAMPLE_XML_2);
  const s2 = formatAndroidSnapshot(tree2, {
    revision: 2,
    since: 'latest',
    prevSnapshots: [s1.snapRecord],
  });
  assert.equal(s2.sinceStatus, 'diff');
  assert.equal(s2.text.includes('SuperSecretPass123!'), false);
  assert.match(s2.text, /since as000001: \+1 ~1 -1/);
  assert.match(s2.text, /^\+ - \[a2:6\] TextView "Invalid credentials"/m);
  assert.match(s2.text, /^~ - \[a2:4\] CheckBox "Remember me"/m);
  assert.match(s2.text, /^- - \[a1:5\] ImageButton/m);

  // Unchanged snap -> no change
  const s3 = formatAndroidSnapshot(tree2, {
    revision: 3,
    since: 'latest',
    prevSnapshots: [s1.snapRecord, s2.snapRecord],
  });
  assert.equal(s3.sinceStatus, 'diff');
  assert.match(s3.text, /since as000002: no change/);
});

// 4. --human safe inner-box click points & small-control fallback + swipe duration
test('computeAndroidClickPoint uses 30%-70% safe inner box for --human and center fallback for small controls', () => {
  const bigBounds = { x1: 100, y1: 200, x2: 300, y2: 300, w: 200, h: 100, cx: 200, cy: 250 };
  const center = computeAndroidClickPoint(bigBounds, { human: false });
  assert.deepEqual(center, { x: 200, y: 250, strategy: 'center' });

  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    const pt = computeAndroidClickPoint(bigBounds, { human: true, rng: () => r });
    assert.equal(pt.strategy, 'human_inner_box');
    assert.ok(pt.x >= 160 && pt.x <= 240, `x=${pt.x} out of 30%-70% [160, 240]`);
    assert.ok(pt.y >= 230 && pt.y <= 270, `y=${pt.y} out of 30%-70% [230, 270]`);
  }

  // Small 8x8 button falls back to center even with --human
  const tinyBounds = { x1: 100, y1: 700, x2: 108, y2: 708, w: 8, h: 8, cx: 104, cy: 704 };
  const tinyPt = computeAndroidClickPoint(tinyBounds, { human: true, rng: () => 0 });
  assert.deepEqual(tinyPt, { x: 104, y: 704, strategy: 'center' });

  const dShort = computeAndroidSwipeDuration(150, { human: true, rng: () => 0.5 });
  const dLong = computeAndroidSwipeDuration(900, { human: true, rng: () => 0.5 });
  assert.ok(dLong > dShort, `expected longer swipe (${dLong}ms) > shorter swipe (${dShort}ms)`);
});

// 5. Security: shell escaping, package/key injection guards, screenshot path guard
test('ADB input escaping, package launch whitelist, keycode & screenshot guards block injection', async () => {
  // ASCII escaping uses %s + POSIX single quotes so Android sh cannot interpret ; $ ` etc.
  const esc = escapeAdbInputText("hello world; rm -rf /; $(id) 'ok'");
  assert.equal(esc.mode, 'ascii');
  assert.equal(esc.escaped, "'hello%sworld;%srm%s-rf%s/;%s$(id)%s'\\''ok'\\'''");

  // Non-ASCII detection provides base64 payload for ADBKeyboard compatibility
  const cjk = escapeAdbInputText('你好世界');
  assert.equal(cjk.mode, 'non_ascii');
  assert.equal(cjk.base64, Buffer.from('你好世界', 'utf8').toString('base64'));

  // Package & component validation
  assert.equal(validateAndroidLaunchTarget('com.android.settings').ok, true);
  assert.equal(validateAndroidLaunchTarget('com.android.settings/.Settings').component, 'com.android.settings/.Settings');
  for (const badPkg of ['settings', '-n com.evil', 'com.a;rm -rf /', 'com.a|id', 'com.a/$(id)', 'com.a..b']) {
    assert.equal(validateAndroidLaunchTarget(badPkg).ok, false, `Expected rejection for ${badPkg}`);
  }
  assert.equal(
    validateAndroidLaunchTarget('com.other.app', { UACT_ADB_ALLOWED_PACKAGES: 'com.android.settings,com.example.demo' }).code,
    'package_not_allowed',
  );
  assert.equal(
    validateAndroidLaunchTarget('com.android.settings', { UACT_ADB_ALLOWED_PACKAGES: 'com.android.settings,com.example.demo' }).ok,
    true,
  );

  // Keycode validation
  assert.equal(resolveAndroidKeycode('Back'), 'KEYCODE_BACK');
  assert.equal(resolveAndroidKeycode('KEYCODE_CAMERA'), 'KEYCODE_CAMERA');
  assert.throws(() => resolveAndroidKeycode('BACK; id'), (e) => e instanceof AdbError && e.code === 'invalid_args');

  // Non-PNG screenshot rejected on adb:
  const bridge = new AdbBridge({
    env: { UACT_ADB_PATH: '/mock/adb' },
    runner: async () => ({ exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' }),
  });
  await bridge.probe();
  await assert.rejects(
    () => bridge.shotUnlocked(parseTarget('adb:emulator-5554'), path.join(os.tmpdir(), 'bad.jpg')),
    (e) => e instanceof AdbError && e.code === 'invalid_args',
  );
  const forbiddenShotPath = process.platform === 'win32' ? 'C:\\Windows\\System32\\evil.png' : '/etc/evil.png';
  await assert.rejects(
    () => bridge.shotUnlocked(parseTarget('adb:emulator-5554'), forbiddenShotPath),
    (e) => e instanceof AdbError && e.code === 'screenshot_path_forbidden',
  );
});

// 6. Graceful degradation when adb is missing + /dev/tty fallback to /sdcard/window_dump.xml
test('AdbBridge degrades gracefully without adb and falls back to /sdcard/window_dump.xml when /dev/tty fails', async () => {
  // Missing adb
  const missingBridge = new AdbBridge({
    env: { UACT_ADB_PATH: '/nonexistent/adb', PATH: '' },
    runner: async () => {
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  const hMissing = await missingBridge.healthAsync();
  assert.equal(hMissing.enabled, false);
  assert.equal(hMissing.available, false);
  assert.equal(hMissing.reason, 'adb_not_found');
  assert.deepEqual(await missingBridge.listDevices(), { online: [], unavailable: [] });

  // Gateway still works cleanly with missing adb
  const gwMissing = await startTempGateway({
    cuaBridge: { enabled: false, health: () => ({ enabled: false, status: 'disabled' }) },
    cdpBridge: { stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }), listPagesOnPorts: async () => [] },
    adbBridge: missingBridge,
  });
  try {
    const rHealth = await gwMissing.req('GET', '/health');
    assert.equal(rHealth.status, 200);
    assert.equal(rHealth.data.ok, true);
    assert.equal(rHealth.data.adb.enabled, false);
    assert.equal(rHealth.data.adb.reason, 'adb_not_found');

    const rTargets = await gwMissing.req('GET', '/targets');
    assert.equal(rTargets.status, 200);
    assert.deepEqual(rTargets.data.android, []);
  } finally {
    await gwMissing.close();
  }

  // Fallback to /sdcard/window_dump.xml + rm -f cleanup
  const commands = [];
  const fallbackBridge = new AdbBridge({
    env: { UACT_ADB_PATH: '/mock/adb' },
    runner: async (_bin, args) => {
      commands.push(args);
      if (args[0] === 'version') return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
      if (args[2] === 'exec-out' && args[3] === 'uiautomator') {
        return { exitCode: 1, stdout: '', stderr: 'exec-out unsupported' };
      }
      if (args[2] === 'shell' && args[3] === 'uiautomator') {
        return { exitCode: 0, stdout: 'UI hierchary dumped to: /sdcard/window_dump.xml', stderr: '' };
      }
      if (args[2] === 'exec-out' && args[3] === 'cat' && args[4] === '/sdcard/window_dump.xml') {
        return { exitCode: 0, stdout: SAMPLE_XML_1, stderr: '' };
      }
      if (args[2] === 'shell' && args[3] === 'rm') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    },
  });

  const snap = await fallbackBridge.snapUnlocked(parseTarget('adb:emulator-5554'), {});
  assert.equal(snap.ok, true);
  assert.equal(snap.totalElements, 6);
  assert.equal(
    commands.some((a) => a.join(' ') === '-s emulator-5554 shell rm -f /sdcard/window_dump.xml'),
    true,
    'temp dump file must be cleaned up',
  );
});

// 7. Full HTTP Gateway E2E with mock adb runner, --from-env redaction, --human, shot, launch, scroll, drag & KeyedMutex
test('HTTP gateway E2E: /health, /targets, /snap, /act (fromEnv/human/key/scroll/drag/launch), /shot & mutex serialization', async () => {
  const adbCalls = [];
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('FAKEPNGDATA')]);
  let currentXml = SAMPLE_XML_1;
  let activeForSerial = 0;
  let maxConcurrentForSerial = 0;

  const mockRunner = async (bin, args) => {
    adbCalls.push({ bin, args });
    if (args[0] === 'version') {
      return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
    }
    if (args[0] === 'devices' && args[1] === '-l') {
      return {
        exitCode: 0,
        stdout: [
          'List of devices attached',
          'emulator-5554          device product:sdk_gphone64 model:Pixel_7 device:emu64a transport_id:1',
          'OFFLINE_01             offline transport_id:2',
        ].join('\n'),
        stderr: '',
      };
    }
    if (args[0] === '-s' && args[1] === 'emulator-5554') {
      activeForSerial += 1;
      maxConcurrentForSerial = Math.max(maxConcurrentForSerial, activeForSerial);
      try {
        if (args[2] === 'exec-out' && args[3] === 'uiautomator') {
          await new Promise((r) => setTimeout(r, 25));
          return { exitCode: 0, stdout: `UI hierchary dumped to: /dev/tty\n${currentXml}`, stderr: '' };
        }
        if (args[2] === 'exec-out' && args[3] === 'screencap' && args[4] === '-p') {
          return { exitCode: 0, stdout: fakePng, stderr: '' };
        }
        if (args[2] === 'shell') {
          return { exitCode: 0, stdout: 'Events injected: 1', stderr: '' };
        }
      } finally {
        activeForSerial -= 1;
      }
    }
    return { exitCode: 1, stdout: '', stderr: `error: device '${args[1] || '?'}' not found` };
  };

  const env = {
    UACT_ADB_PATH: '/mock/adb',
    DEMO_ADB_SECRET: 'MyS3cret!Pass$',
    UACT_ADB_IME: '',
  };
  const adbBridge = new AdbBridge({ env, runner: mockRunner, rng: () => 0.5 });
  await adbBridge.probe();

  const gw = await startTempGateway({
    env,
    cuaBridge: { enabled: false, health: () => ({ enabled: false, status: 'disabled' }) },
    cdpBridge: { stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }), listPagesOnPorts: async () => [] },
    adbBridge,
    mutex: new KeyedMutex({ maxQueue: 16 }),
  });

  const tmpShot = path.join(os.tmpdir(), `uact-adb-test-${Date.now()}.png`);
  try {
    // 1. /health reports adb enabled=true with 1 online device
    const rHealth = await gw.req('GET', '/health');
    assert.equal(rHealth.status, 200);
    assert.equal(rHealth.data.adb.enabled, true);
    assert.equal(rHealth.data.adb.devices.online, 1);
    assert.equal(rHealth.data.adb.devices.unavailable, 1);

    // 2. /targets lists online and unavailable Android devices
    const rTargets = await gw.req('GET', '/targets');
    assert.equal(rTargets.status, 200);
    assert.equal(rTargets.data.android.length, 1);
    assert.equal(rTargets.data.android[0].target, 'adb:emulator-5554');
    assert.equal(rTargets.data.androidUnavailable.length, 1);
    assert.equal(rTargets.data.androidUnavailable[0].state, 'offline');

    // 3. Concurrent /snap calls serialize via KeyedMutex
    const [rSnap1, rSnap2] = await Promise.all([
      gw.req('POST', '/snap', { target: 'adb:emulator-5554', forms: true }),
      gw.req('POST', '/snap', { target: 'adb:emulator-5554', since: 'latest', forms: true }),
    ]);
    assert.equal(rSnap1.status, 200);
    assert.equal(rSnap2.status, 200);
    assert.equal(maxConcurrentForSerial, 1, 'KeyedMutex must serialize same adb:<serial> device');
    assert.equal(rSnap1.data.text.includes('SuperSecretPass123!'), false);
    assert.match(rSnap1.data.text, /\[value="\[REDACTED\]".*protected\]/);

    // 4. /act with click --human, fill --from-env, key, scroll, drag, launch, observe
    currentXml = SAMPLE_XML_2;
    const rAct = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      human: true,
      observe: true,
      steps: [
        { op: 'click', ref: 'a1:6' }, // Sign In button [48,800][1032,940] -> center 540,870
        { op: 'fill', ref: 'a1:3', fromEnv: 'DEMO_ADB_SECRET' },
        { op: 'key', key: 'Enter' },
        { op: 'scroll', deltaY: 450 },
        { op: 'drag', ref: 'a1:2', toRef: 'a1:6' },
        { op: 'launch', package: 'com.android.settings' },
      ],
    });
    assert.equal(rAct.status, 200, JSON.stringify(rAct.data));
    assert.equal(rAct.data.completedSteps, 6);
    assert.equal(rAct.data.results[0].strategy, 'human_inner_box');
    assert.equal(rAct.data.results[1].redacted, true);
    assert.equal(JSON.stringify(rAct.data).includes('MyS3cret!Pass$'), false, 'secret must NEVER appear in response');
    assert.equal(rAct.data.results[2].keycode, 'KEYCODE_ENTER');
    assert.ok(rAct.data.results[3].durationMs >= 220);
    assert.ok(rAct.data.results[4].durationMs >= 220);
    assert.equal(rAct.data.results[5].package, 'com.android.settings');
    assert.ok(typeof rAct.data.observe === 'string' && rAct.data.observe.includes('android_rev='));

    // Verify adb input text command escaped the secret safely without raw $ expansion
    const inputTextCall = adbCalls.find((c) => c.args.includes('input') && c.args.includes('text'));
    assert.ok(inputTextCall);
    assert.equal(inputTextCall.args.at(-1), "'MyS3cret!Pass$'");

    // 5. Non-ASCII fill rejected with actionable ADBKeyboard hint unless UACT_ADB_IME=adbkeyboard
    const rNonAscii = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'fill', ref: 'a1:2', value: '测试中文' }],
    });
    assert.equal(rNonAscii.status, 422);
    assert.equal(rNonAscii.data.error.code, 'unsupported_non_ascii');
    assert.match(rNonAscii.data.error.message, /ADB_INPUT_B64/);

    // 6. POST /shot saves PNG via screencap -p
    const rShot = await gw.req('POST', '/shot', {
      target: 'adb:emulator-5554',
      screenshotPath: tmpShot,
    });
    assert.equal(rShot.status, 200);
    assert.equal(rShot.data.screenshotPath, tmpShot);
    assert.equal(rShot.data.screenshotBytes, fakePng.length);
    assert.equal(fs.readFileSync(tmpShot).equals(fakePng), true);

    // 7. /eval on adb: is cleanly rejected as invalid_target
    const rEval = await gw.req('POST', '/eval', { target: 'adb:emulator-5554', expression: '1+1' });
    assert.equal(rEval.status, 400);
    assert.equal(rEval.data.error.code, 'invalid_target');
  } finally {
    try { fs.unlinkSync(tmpShot); } catch {}
    await gw.close();
  }
});

// 8. CLI help & flag validation smoke for Android commands
test('CLI help exposes adb: target format and scroll/drag/launch subcommands', () => {
  const rootHelp = cp.spawnSync(process.execPath, [UACT_CLI, '--help'], { encoding: 'utf8' });
  assert.equal(rootHelp.status, 0);
  assert.match(rootHelp.stdout, /adb:<serial>/);

  for (const sub of ['scroll', 'drag', 'act', 'snap', 'shot', 'click', 'fill']) {
    const out = cp.spawnSync(process.execPath, [UACT_CLI, sub, '--help'], { encoding: 'utf8' });
    assert.equal(out.status, 0, `${sub} --help failed: ${out.stderr}`);
  }
});

// 9. P0-1: Quote-aware XML tag matching preserves '>' inside attributes, trailing password="true", and self-closing siblings
test('P0-1: parseUiAutomatorXml preserves ">" inside double/single-quoted attributes, password="true" and sibling hierarchy', () => {
  const xmlWithGt = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.sec" content-desc="" enabled="true" password="false" bounds="[0,0][1080,2400]">
    <node index="0" text="Settings > Wi-Fi" resource-id="com.example.sec:id/nav" class="android.widget.TextView" package="com.example.sec" content-desc='Enter >' clickable="true" enabled="true" password="false" bounds="[20,100][1060,200]" />
    <node index="1" text="My>Secret>Pass" resource-id="com.example.sec:id/pwd" class="android.widget.EditText" package="com.example.sec" content-desc="Enter >" clickable="true" enabled="true" password="true" bounds="[20,240][1060,360]" />
    <node index="2" text="Next Step" resource-id="com.example.sec:id/next_btn" class="android.widget.Button" package="com.example.sec" content-desc="" clickable="true" enabled="true" password="false" bounds="[20,400][1060,520]" />
  </node>
</hierarchy>`;

  const parsed = parseUiAutomatorXml(xmlWithGt);
  assert.equal(parsed.roots.length, 1);
  // All three nodes MUST remain direct siblings of FrameLayout (self-closing '/>' after '>' must not be lost)
  const siblings = parsed.roots[0].children;
  assert.equal(siblings.length, 3);
  assert.equal(siblings[0].text, 'Settings > Wi-Fi');
  assert.equal(siblings[0].contentDesc, 'Enter >');
  assert.equal(siblings[0].children.length, 0);
  assert.equal(siblings[1].password, true);
  assert.equal(siblings[1].bounds.cx, 540);
  assert.equal(siblings[1].children.length, 0);
  assert.equal(siblings[2].text, 'Next Step');

  const snap = formatAndroidSnapshot(parsed, { revision: 1 });
  assert.match(snap.text, /TextView "Settings > Wi-Fi"/);
  assert.equal(snap.text.includes('My>Secret>Pass'), false, 'password after ">" attribute MUST be redacted');
  assert.match(snap.text, /EditText "Enter >" \[value="\[REDACTED\]".*protected\]/);
  assert.match(snap.text, /Button "Next Step"/);
});

// 10. P0-2: Nested password="true" inheritance and strict content-desc redaction (substring, empty text, masked text)
test('P0-2: password="true" inherits into descendants and strips leaking/empty-text/masked-text content-desc', () => {
  const xmlNestedPwd = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" package="com.example.pin" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="com.example.pin:id/pin_container" class="android.view.ViewGroup" package="com.example.pin" content-desc="PIN Container" password="true" bounds="[40,100][1040,300]">
      <node index="0" text="9" resource-id="com.example.pin:id/digit1" class="android.widget.TextView" package="com.example.pin" content-desc="Digit 9" password="false" bounds="[40,100][240,300]" />
      <node index="1" text="" class="android.widget.LinearLayout" package="com.example.pin" password="false" bounds="[260,100][460,300]">
        <node index="0" text="WebViewDeepSecret" class="android.view.View" package="com.example.pin" content-desc="DeepDescSecret" password="false" bounds="[260,100][460,300]" />
      </node>
    </node>
    <node index="1" text="MyPin9876" resource-id="com.example.pin:id/pwd_sub" class="android.widget.EditText" package="com.example.pin" content-desc="Password: MyPin9876" password="true" bounds="[40,340][1040,460]" />
    <node index="2" text="" resource-id="com.example.pin:id/pwd_empty" class="android.widget.EditText" package="com.example.pin" content-desc="HiddenPin4321" password="true" bounds="[40,500][1040,620]" />
    <node index="3" text="••••••" resource-id="com.example.pin:id/pwd_masked" class="android.widget.EditText" package="com.example.pin" content-desc="MaskEcho999" password="true" bounds="[40,660][1040,780]" />
    <node index="4" text="Public Footer" resource-id="com.example.pin:id/footer" class="android.widget.TextView" package="com.example.pin" content-desc="" password="false" bounds="[40,820][1040,900]" />
  </node>
</hierarchy>`;

  const snap = formatAndroidSnapshot(parseUiAutomatorXml(xmlNestedPwd), { revision: 1 });
  for (const leaked of ['Digit 9', 'WebViewDeepSecret', 'DeepDescSecret', 'MyPin9876', 'HiddenPin4321', 'MaskEcho999', 'PIN Container']) {
    assert.equal(snap.text.includes(leaked), false, `Snapshot leaked protected text/desc: ${leaked}`);
  }
  assert.equal(snap.text.includes('"9"'), false, 'PIN digit child text must be redacted');
  assert.match(snap.text, /TextView "Public Footer"/);

  // Verify descendant refs also inherit password: true in refMap
  const digitEntry = [...snap.refMap.values()].find((r) => r.resourceId === 'com.example.pin:id/digit1');
  assert.ok(digitEntry);
  assert.equal(digitEntry.password, true);
});

// 11. P0-3 + P1-5: --from-env / secret:true failure redacts plaintext & base64, preserves diagnostics, supports ADBKeyboard & op=type
test('P0-3 & P1-5: secret fill/type errors redact plaintext & base64 across input text and ADB_INPUT_B64 while keeping diagnostics', async () => {
  const asciiSecret = 'Top Secret!#99$';
  const asciiEsc = escapeAdbInputText(asciiSecret);
  const nonAsciiSecret = '绝密口令2026';
  const nonAsciiB64 = Buffer.from(nonAsciiSecret, 'utf8').toString('base64');

  let failMode = 'none';
  const recordedCalls = [];
  const mockRunner = async (_bin, args) => {
    recordedCalls.push(args);
    if (args[0] === 'version') return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
    if (args[2] === 'exec-out' && args[3] === 'uiautomator') return { exitCode: 0, stdout: SAMPLE_XML_1, stderr: '' };
    if (args[2] === 'shell' && args[3] === 'input' && args[4] === 'tap') return { exitCode: 0, stdout: '', stderr: '' };
    if (args[2] === 'shell' && (args[3] === 'input' || args[3] === 'am')) {
      if (failMode === 'echo_ascii') {
        return {
          exitCode: 1,
          stdout: `failed running input text ${asciiEsc.escaped}`,
          stderr: `sh: error near ${asciiSecret} / ${asciiSecret.replace(/ /g, '%s')}`,
        };
      }
      if (failMode === 'echo_b64') {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Broadcast failed for msg=${nonAsciiB64} (${nonAsciiSecret})`,
        };
      }
      if (failMode === 'offline_with_secret') {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `error: device offline while sending ${asciiEsc.escaped} ${nonAsciiB64}`,
        };
      }
      if (failMode === 'timeout_with_secret') {
        const err = new Error(`adb timed out running ${asciiSecret} ${nonAsciiB64}`);
        err.code = 'ETIMEDOUT';
        throw err;
      }
      return { exitCode: 0, stdout: 'Broadcast completed: result=0', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  const env = {
    UACT_ADB_PATH: '/mock/adb',
    UACT_ADB_IME: 'adbkeyboard',
    ASCII_SEC: asciiSecret,
    CJK_SEC: nonAsciiSecret,
  };
  const adbBridge = new AdbBridge({ env, runner: mockRunner, rng: () => 0.5 });
  await adbBridge.probe();

  const gw = await startTempGateway({
    env,
    cuaBridge: { enabled: false, health: () => ({ enabled: false, status: 'disabled' }) },
    cdpBridge: { stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }), listPagesOnPorts: async () => [] },
    adbBridge,
  });

  try {
    const snapRes = await gw.req('POST', '/snap', { target: 'adb:emulator-5554' });
    assert.equal(snapRes.status, 200);

    // A. UACT_ADB_IME=adbkeyboard success branch with non-ASCII secret via op='type' + fromEnv (P1-5)
    failMode = 'none';
    const rOkB64 = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'type', ref: 'a1:3', fromEnv: 'CJK_SEC' }],
    });
    assert.equal(rOkB64.status, 200, JSON.stringify(rOkB64.data));
    assert.equal(rOkB64.data.results[0].redacted, true);
    assert.equal(JSON.stringify(rOkB64.data).includes(nonAsciiSecret), false);
    assert.equal(JSON.stringify(rOkB64.data).includes(nonAsciiB64), false);
    const b64Call = recordedCalls.find((a) => a.includes('ADB_INPUT_B64'));
    assert.ok(b64Call, 'Expected ADB_INPUT_B64 broadcast when UACT_ADB_IME=adbkeyboard');
    assert.equal(b64Call.at(-1), nonAsciiB64);

    // B. ASCII input text failure echoing raw & escaped secret -> fully redacted
    failMode = 'echo_ascii';
    const rFailAscii = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'fill', ref: 'a1:3', fromEnv: 'ASCII_SEC' }],
    });
    assert.equal(rFailAscii.status, 502);
    const asciiBody = JSON.stringify(rFailAscii.data);
    assert.equal(asciiBody.includes(asciiSecret), false);
    assert.equal(asciiBody.includes(asciiEsc.escaped), false);
    assert.equal(asciiBody.includes(asciiSecret.replace(/ /g, '%s')), false);
    assert.match(rFailAscii.data.error.message, /\[REDACTED\]/);

    // C. ADB_INPUT_B64 failure echoing base64 & plaintext -> fully redacted
    failMode = 'echo_b64';
    const rFailB64 = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'fill', ref: 'a1:3', fromEnv: 'CJK_SEC' }],
    });
    assert.equal(rFailB64.status, 502);
    const b64Body = JSON.stringify(rFailB64.data);
    assert.equal(b64Body.includes(nonAsciiSecret), false);
    assert.equal(b64Body.includes(nonAsciiB64), false);
    assert.match(rFailB64.data.error.message, /\[REDACTED\]/);

    // D. device_offline diagnostic preserved & zero leakage
    failMode = 'offline_with_secret';
    const rOffline = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'fill', ref: 'a1:3', fromEnv: 'ASCII_SEC' }],
    });
    assert.equal(rOffline.status, 503);
    assert.equal(rOffline.data.error.code, 'device_offline');
    assert.equal(JSON.stringify(rOffline.data).includes(asciiSecret), false);

    // E. timeout diagnostic preserved & zero leakage
    failMode = 'timeout_with_secret';
    const rTimeout = await gw.req('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'type', ref: 'a1:3', fromEnv: 'ASCII_SEC' }],
    });
    assert.equal(rTimeout.status, 504);
    assert.equal(rTimeout.data.error.code, 'timeout');
    assert.equal(JSON.stringify(rTimeout.data).includes(asciiSecret), false);
    assert.match(rTimeout.data.error.message, /\[REDACTED\]/);
  } finally {
    await gw.close();
  }
});

// 12. P1-1: Reject bare/relative adb fallback (Windows CWD hijacking) & forward this.env to runner/cp.spawn
test('P1-1: AdbBridge never falls back to bare adb.exe/relative paths and forwards this.env through defaultAdbRunner', async () => {
  let invoked = false;
  const emptyBridge = new AdbBridge({
    env: { UACT_ADB_PATH: 'adb.exe', PATH: '. ; ./bin ; relative/dir' },
    runner: async () => {
      invoked = true;
      return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
    },
  });
  assert.deepEqual(emptyBridge._getCandidateAdbBins(), []);
  const h = await emptyBridge.probe();
  assert.equal(h.available, false);
  assert.equal(invoked, false, 'Runner must NEVER be called for bare/relative adb paths');

  // Verify this.env is forwarded to custom runner on probe and exec
  const seenEnvs = [];
  const customEnv = { UACT_ADB_PATH: '/mock/adb', ANDROID_ADB_SERVER_PORT: '5038', PATH: '' };
  const envBridge = new AdbBridge({
    env: customEnv,
    runner: async (_bin, args, opts) => {
      seenEnvs.push({ cmd: args[0], env: opts?.env });
      if (args[0] === 'version') return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
      return { exitCode: 0, stdout: 'List of devices attached\n', stderr: '' };
    },
  });
  await envBridge.probe();
  await envBridge.listDevices();
  assert.equal(seenEnvs.length, 2);
  assert.equal(seenEnvs[0].env, customEnv);
  assert.equal(seenEnvs[1].env, customEnv);

  // Verify defaultAdbRunner actually passes custom env into spawned child process
  const childRes = await defaultAdbRunner(
    process.execPath,
    ['-e', 'process.stdout.write(process.env.UACT_ENV_PASSTHROUGH_CHECK || "")'],
    { env: { ...process.env, UACT_ENV_PASSTHROUGH_CHECK: 'PASSED_OK_123' }, timeoutMs: 5000 },
  );
  assert.equal(childRes.exitCode, 0);
  assert.equal(childRes.stdout, 'PASSED_OK_123');
});

// 13. P1-2: Negative/off-screen bounds clipping & rejection + zero-width/height drag/click/fill/scroll guards
test('P1-2: click/fill/drag/scroll reject zero-size and completely off-screen/negative bounds, clip partially off-screen bounds', async () => {
  const xmlBoundsEdge = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" class="android.widget.FrameLayout" package="com.example.bounds" bounds="[0,0][1080,2400]">
    <node index="0" text="NegOffscreen" resource-id="com.example.bounds:id/neg" class="android.widget.Button" clickable="true" enabled="true" bounds="[-200,100][-54,200]" />
    <node index="1" text="RightOffscreen" resource-id="com.example.bounds:id/right" class="android.widget.Button" clickable="true" enabled="true" bounds="[1200,100][1400,200]" />
    <node index="2" text="ZeroWidth" resource-id="com.example.bounds:id/zerow" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,200][100,300]" />
    <node index="3" text="ZeroBox" resource-id="com.example.bounds:id/zerobox" class="android.widget.EditText" clickable="true" enabled="true" bounds="[300,400][300,400]" />
    <node index="4" text="PartialLeft" resource-id="com.example.bounds:id/partial" class="android.widget.Button" clickable="true" enabled="true" bounds="[-100,100][200,200]" />
    <node index="5" text="ValidTarget" resource-id="com.example.bounds:id/valid" class="android.widget.Button" clickable="true" enabled="true" bounds="[400,500][600,600]" />
  </node>
</hierarchy>`;

  const tapSwipeCmds = [];
  const bridge = new AdbBridge({
    env: { UACT_ADB_PATH: '/mock/adb' },
    runner: async (_bin, args) => {
      if (args[0] === 'version') return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
      if (args[2] === 'exec-out' && args[3] === 'uiautomator') return { exitCode: 0, stdout: xmlBoundsEdge, stderr: '' };
      if (args[2] === 'shell') {
        tapSwipeCmds.push(args);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    rng: () => 0.5,
  });

  const target = parseTarget('adb:emulator-5554');
  await bridge.snapUnlocked(target, {});

  // Unit check clipBoundsToScreen
  assert.equal(clipBoundsToScreen({ x1: -200, y1: 100, x2: -54, y2: 200, w: 146, h: 100 }, { x1: 0, y1: 0, x2: 1080, y2: 2400, w: 1080, h: 2400 }), null);
  assert.throws(
    () => computeAndroidClickPoint({ x1: 100, y1: 100, x2: 100, y2: 200 }),
    (e) => e instanceof AdbError && e.code === 'invalid_args',
  );

  // Completely negative ref (a1:1) MUST fail on click/fill/drag/scroll without emitting negative tap/swipe
  for (const step of [
    { op: 'click', ref: 'a1:1' },
    { op: 'fill', ref: 'a1:1', value: 'abc' },
    { op: 'drag', ref: 'a1:1', toRef: 'a1:6' },
    { op: 'drag', ref: 'a1:6', toRef: 'a1:1' },
    { op: 'scroll', ref: 'a1:1', deltaY: 200 },
  ]) {
    await assert.rejects(
      () => bridge.actUnlocked(target, { steps: [step] }),
      (e) => e instanceof AdbError && e.code === 'invalid_args',
      `Expected invalid_args for negative off-screen ref on ${step.op}`,
    );
  }

  // Right off-screen (a1:2), zero-width (a1:3), zero-box (a1:4) MUST fail
  for (const step of [
    { op: 'click', ref: 'a1:2' },
    { op: 'click', ref: 'a1:3' },
    { op: 'drag', ref: 'a1:3', toRef: 'a1:6' },
    { op: 'drag', ref: 'a1:6', toRef: 'a1:3' },
    { op: 'drag', ref: 'a1:4', dx: 50, dy: 50 },
    { op: 'fill', ref: 'a1:4', value: 'hello' },
    { op: 'scroll', ref: 'a1:3', deltaY: 100 },
  ]) {
    await assert.rejects(
      () => bridge.actUnlocked(target, { steps: [step] }),
      (e) => e instanceof AdbError && e.code === 'invalid_args',
      `Expected invalid_args for invalid bounds step ${JSON.stringify(step)}`,
    );
  }
  assert.equal(tapSwipeCmds.length, 0, 'No adb shell input tap/swipe should be emitted for rejected bounds');

  // Partially off-screen [-100,100][200,200] clips to [0,100][200,200] -> center (100, 150)
  const partialRes = await bridge.actUnlocked(target, { steps: [{ op: 'click', ref: 'a1:5' }] });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.results[0].x, 100);
  assert.equal(partialRes.results[0].y, 150);
});

// 14. P1-3: decodeXmlEntities guards against out-of-range and surrogate numeric entities
test('P1-3: parseUiAutomatorXml does not crash on out-of-range &#x110000; or surrogate entities', () => {
  const xmlBadEntities = `<hierarchy rotation="0">
  <node index="0" text="Out &#x110000; &#1114112; &#xD800; &#0; &amp; Emoji &#x1F600;" class="android.widget.TextView" bounds="[0,0][1080,200]" />
</hierarchy>`;
  const parsed = parseUiAutomatorXml(xmlBadEntities);
  assert.equal(parsed.roots.length, 1);
  assert.equal(parsed.roots[0].text, 'Out &#x110000; &#1114112; &#xD800; &#0; & Emoji \u{1F600}');
});

// 15. P1-4 & P1-5: POST /shot audit on failure + outPath support + ext:/win: regression + healthAsync cache + ACTIVITY_RE $ rejection + ext op=type fromEnv
test('P1-4 & P1-5: POST /shot logs audit on failure & supports outPath/ext:/win:; ACTIVITY_RE aligns with $ block; ext op=type fromEnv', async () => {
  // P1-5: ACTIVITY_RE consistent with $ rejection
  assert.equal(validateAndroidLaunchTarget('com.example.app/.MainActivity$Inner').ok, false);
  assert.equal(validateAndroidLaunchTarget('com.example.app/.MainActivity').ok, true);
  assert.equal(validateAndroidLaunchTarget('com.example.app/com.example.app.MainActivity').ok, true);

  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('SHOTOK')]);
  let devicesCalls = 0;
  let failShot = false;
  const adbBridge = new AdbBridge({
    env: { UACT_ADB_PATH: '/mock/adb' },
    healthCacheTtlMs: 60_000,
    runner: async (_bin, args) => {
      if (args[0] === 'version') return { exitCode: 0, stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
      if (args[0] === 'devices') {
        devicesCalls += 1;
        return { exitCode: 0, stdout: 'List of devices attached\nemulator-5554\tdevice\n', stderr: '' };
      }
      if (args[2] === 'exec-out' && args[3] === 'screencap') {
        if (failShot) return { exitCode: 1, stdout: '', stderr: 'error: device offline' };
        return { exitCode: 0, stdout: fakePng, stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  // healthAsync lightweight cache avoids repeated adb devices spawns
  await adbBridge.healthAsync();
  await adbBridge.healthAsync();
  assert.equal(devicesCalls, 1, 'healthAsync should reuse cached device status within TTL');
  await adbBridge.healthAsync({ force: true });
  assert.equal(devicesCalls, 2, 'healthAsync({ force: true }) should refresh devices');

  const extRecorded = [];
  const winRecorded = [];
  const auditFile = path.join(os.tmpdir(), `uact-adb-audit-${Date.now()}.jsonl`);
  const tmpOutPath = path.join(os.tmpdir(), `uact-adb-outpath-${Date.now()}.png`);

  const gw = await startTempGateway({
    env: { UACT_ADB_PATH: '/mock/adb', EXT_TYPE_SECRET: 'BrowserTypeSecret!42' },
    auditFile,
    cuaBridge: {
      enabled: true,
      health: () => ({ enabled: true, status: 'ready' }),
      snapWindowUnlocked: async (target, opts) => {
        winRecorded.push({ target: target.raw, screenshotPath: opts.screenshotPath });
        return { ok: true, target: target.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 12 };
      },
    },
    cdpBridge: {
      stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }),
      listPagesOnPorts: async () => [],
      snapUnlocked: async (target, opts) => {
        extRecorded.push({ op: 'shot', target: target.raw, screenshotPath: opts.screenshotPath });
        return { ok: true, target: target.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 34 };
      },
      actUnlocked: async (target, body) => {
        extRecorded.push({ op: 'act', target: target.raw, steps: body.steps });
        return { ok: true, target: target.raw, completedSteps: body.steps.length, results: [{ index: 0, op: 'type', ok: true, redacted: true }] };
      },
    },
    adbBridge,
  });

  try {
    // 1. POST /shot with outPath (instead of screenshotPath) succeeds on adb:
    const rOutPath = await gw.req('POST', '/shot', { target: 'adb:emulator-5554', outPath: tmpOutPath });
    assert.equal(rOutPath.status, 200, JSON.stringify(rOutPath.data));
    assert.equal(rOutPath.data.screenshotPath, tmpOutPath);
    assert.equal(fs.readFileSync(tmpOutPath).equals(fakePng), true);

    // 2. POST /shot failure on adb: records ok=false audit entry
    failShot = true;
    const rFailShot = await gw.req('POST', '/shot', { target: 'adb:emulator-5554', outPath: tmpOutPath });
    assert.equal(rFailShot.status, 503);
    assert.equal(rFailShot.data.error.code, 'device_offline');

    // 3. POST /shot regression on win: and ext:
    const rWinShot = await gw.req('POST', '/shot', { target: 'win:1234:5678', outPath: tmpOutPath });
    assert.equal(rWinShot.status, 200);
    assert.equal(winRecorded[0].target, 'win:1234:5678');
    assert.equal(winRecorded[0].screenshotPath, tmpOutPath);

    const rExtShot = await gw.req('POST', '/shot', { target: 'ext:inst1234:9', outPath: tmpOutPath });
    assert.equal(rExtShot.status, 200);
    assert.equal(extRecorded[0].target, 'ext:inst1234:9');
    assert.equal(extRecorded[0].screenshotPath, tmpOutPath);

    // 4. P1-5: resolveFromEnvSteps supports op='type' on ext: (injects text + secret:true)
    const rExtType = await gw.req('POST', '/act', {
      target: 'ext:inst1234:9',
      steps: [{ op: 'type', ref: 'e1:1', fromEnv: 'EXT_TYPE_SECRET' }],
    });
    assert.equal(rExtType.status, 200, JSON.stringify(rExtType.data));
    const actRec = extRecorded.find((e) => e.op === 'act');
    assert.ok(actRec);
    assert.equal(actRec.steps[0].text, 'BrowserTypeSecret!42');
    assert.equal(actRec.steps[0].secret, true);
    assert.equal(actRec.steps[0].fromEnv, undefined);

    // Verify audit.jsonl recorded both ok:true and ok:false for POST /shot
    const auditLines = fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const shotFailedAudit = auditLines.find((e) => e.route === '/shot' && e.ok === false && e.errorCode === 'device_offline');
    assert.ok(shotFailedAudit, `Expected failed /shot audit entry, got: ${JSON.stringify(auditLines)}`);
    assert.deepEqual(shotFailedAudit.ops, ['shot']);
    assert.equal(shotFailedAudit.target, 'adb:emulator-5554');
  } finally {
    try { fs.unlinkSync(tmpOutPath); } catch {}
    try { fs.unlinkSync(auditFile); } catch {}
    await gw.close();
  }
});
