// Tests for the opt-in bounded post-action snapshot flags (--observe-max/--observe-query/--observe-tail/
// --observe-forms/--observe-frame, --no-observe). Uses a fake gateway so no real browser or uactd is touched.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveObserveOptions } from '../uact.mjs';

const UACT_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'uact.mjs');
const TMP_ROOT = os.tmpdir();

test('resolveObserveOptions: default none, legacy --observe, bounded and forced-none modes', () => {
  assert.deepEqual(resolveObserveOptions({}), { mode: 'none' });
  assert.deepEqual(resolveObserveOptions({ observe: true }), { mode: 'daemon' });
  assert.deepEqual(resolveObserveOptions({ observe: true, 'no-observe': true }), { mode: 'none' });
  assert.deepEqual(resolveObserveOptions({ 'no-observe': true, 'observe-max': '20' }), { mode: 'none' });
  assert.deepEqual(
    resolveObserveOptions({ 'observe-max': '20', 'observe-query': '评论|发送', 'observe-tail': true }),
    { mode: 'limited', snap: { maxElements: 20, query: '评论|发送', tail: true } },
  );
  assert.deepEqual(resolveObserveOptions({ 'observe-forms': true, 'observe-frame': 'main' }), {
    mode: 'limited',
    snap: { forms: true, frame: 'main' },
  });
  assert.equal(resolveObserveOptions({ 'observe-max': '0' }).mode, 'error');
  assert.equal(resolveObserveOptions({ 'observe-max': 'abc' }).mode, 'error');
});

function startFakeGateway() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ route: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/act') {
        const out = { ok: true, target: body.target, completedSteps: body.steps.length, results: [] };
        if (body.observe) out.observe = 'FULL_DAEMON_SNAPSHOT elements=160/251';
        res.end(JSON.stringify(out));
      } else if (req.url === '/snap') {
        res.end(JSON.stringify({ ok: true, text: `BOUNDED_SNAPSHOT max=${body.maxElements ?? '-'} q=${body.query ?? '-'}` }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: req.url } }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, calls, port: server.address().port }));
  });
}

function runCli(args, runtimeDir) {
  return new Promise((resolve) => {
    const child = cp.spawn(process.execPath, [UACT_CLI, ...args], {
      env: { ...process.env, UACT_RUNTIME_DIR: runtimeDir },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('CLI: default stays snapshot-free, --observe unchanged, --observe-max/--observe-query do one bounded /snap, --no-observe forces none', async () => {
  const gw = await startFakeGateway();
  const runtimeDir = fs.mkdtempSync(path.join(TMP_ROOT, 'uact-observe-test-'));
  fs.writeFileSync(path.join(runtimeDir, 'gateway.json'), JSON.stringify({ port: gw.port, token: 'test-token', pid: process.pid }));
  const T = 'ext:abcd1234:42';
  try {
    // 1) Old default: click without flags -> observe:false, no /snap, plain "OK completed=1"
    gw.calls.length = 0;
    let r = await runCli(['click', T, 'b1_1:5'], runtimeDir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'OK completed=1');
    assert.deepEqual(gw.calls.map((c) => c.route), ['/act']);
    assert.equal(gw.calls[0].body.observe, false);

    // 2) Legacy --observe on key: daemon-side full snapshot, still no extra /snap
    gw.calls.length = 0;
    r = await runCli(['key', T, 'ArrowDown', '--observe'], runtimeDir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(gw.calls.map((c) => c.route), ['/act']);
    assert.equal(gw.calls[0].body.observe, true);
    assert.match(r.stdout, /FULL_DAEMON_SNAPSHOT/);

    // 3) Bounded: act with --observe-max/--observe-query -> act(observe:false) then one /snap with limits
    gw.calls.length = 0;
    r = await runCli(['act', T, '--steps', '[{"op":"wait","ms":1}]', '--observe-max', '20', '--observe-query', 'comment|send', '--observe-tail'], runtimeDir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(gw.calls.map((c) => c.route), ['/act', '/snap']);
    assert.equal(gw.calls[0].body.observe, false);
    assert.deepEqual(gw.calls[1].body, { target: T, maxElements: 20, query: 'comment|send', tail: true });
    assert.match(r.stdout, /BOUNDED_SNAPSHOT max=20 q=comment\|send/);
    assert.doesNotMatch(r.stdout, /FULL_DAEMON_SNAPSHOT/);

    // 3b) Bounded on click with --json carries observeLimit metadata
    gw.calls.length = 0;
    r = await runCli(['click', T, 'b1_1:5', '--observe-max', '5', '--json'], runtimeDir);
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.observe, 'BOUNDED_SNAPSHOT max=5 q=-');
    assert.deepEqual(parsed.observeLimit, { maxElements: 5 });

    // 4) --no-observe beats --observe
    gw.calls.length = 0;
    r = await runCli(['click', T, 'b1_1:5', '--observe', '--no-observe'], runtimeDir);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(gw.calls.map((c) => c.route), ['/act']);
    assert.equal(gw.calls[0].body.observe, false);
    assert.equal(r.stdout.trim(), 'OK completed=1');

    // 5) act --no-observe overrides observe:true from stdin body
    gw.calls.length = 0;
    r = await new Promise((resolve) => {
      const child = cp.spawn(process.execPath, [UACT_CLI, 'act', T, '--stdin', '--no-observe'], {
        env: { ...process.env, UACT_RUNTIME_DIR: runtimeDir },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(JSON.stringify({ steps: [{ op: 'wait', ms: 1 }], observe: true }));
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(gw.calls.map((c) => c.route), ['/act']);
    assert.equal(gw.calls[0].body.observe, false);

    // 6) Invalid --observe-max is rejected before any gateway call (exit 2 = invalid_args)
    gw.calls.length = 0;
    r = await runCli(['click', T, 'b1_1:5', '--observe-max', '0'], runtimeDir);
    assert.equal(r.status, 2);
    assert.equal(gw.calls.length, 0);

    // 7) New flags are not accepted on unrelated commands (scroll keeps its old flag set)
    r = await runCli(['scroll', T, '300', '--observe-max', '5'], runtimeDir);
    assert.equal(r.status, 2);
  } finally {
    gw.server.close();
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});
