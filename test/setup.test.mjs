import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import path from 'node:path';
import { runSetup } from '../lib/setup.mjs';
import { parseFlags } from '../uact.mjs';
import { TOOL_ROOT, EXIT_CODES } from '../lib/config.mjs';

const cli = path.join(TOOL_ROOT, 'uact.mjs');
const workspace = path.join(TOOL_ROOT, 'test');
const missing = { ok: false, status: 0, data: { error: { code: 'unreachable',
  message: 'Gateway not running (PRIVATE/gateway.json not found). Run: node uact.mjs daemon start' } } };
const instance = { instanceId: 'chrome01', browser: 'Chrome/159', version: '0.3.0',
  aliases: ['demo'], attachedTabs: ['PRIVATE'], title: 'PRIVATE' };
function live(instances = [instance], status = 'disabled') {
  return { ok: true, status: 200, data: { ok: true, token: 'PRIVATE',
    desktop: { status, detail: 'PRIVATE' },
    ext: { aliases: { demo: 'chrome01', PRIVATE: 'other123' },
      connected: instances.length > 0, instanceCount: instances.length, instances },
  } };
}

test('browser is a switch only for MCP setup and remains a value for render-video', () => {
  for (const cmd of ['mcp','setup','doctor']) {
    assert.equal(parseFlags(['--browser'],cmd).flags.browser,true);
    assert.equal(parseFlags(['--browser=false'],cmd).flags.browser,false);
  }
  const args=parseFlags(['demo.html','--browser','edge'],'render-video');
  assert.deepEqual(args.pos,['demo.html']);
  assert.equal(args.flags.browser,'edge');
  assert.equal(parseFlags(['--browser=chrome'],'render-video').flags.browser,'chrome');
  assert.deepEqual(parseFlags(['--browser'],'render-video').missingValueFlags,['browser']);
});

// Never contact a daemon, create a workspace or execute a subprocess here.
async function check(cmd, flags, replies, startError = null) {
  const calls = [], starts = [], output = [];
  const write = process.stdout.write;
  const execute = childProcess.execFile;
  let code;
  try {
    process.stdout.write = text => { output.push(text); return true; };
    childProcess.execFile = (exe, args, opts, callback) => {
      starts.push({ exe, args, opts });
      callback(startError, 'PRIVATE', 'PRIVATE');
    };
    code = await runSetup(cmd, { json: true, ...flags }, async (...args) => {
      const response = replies[calls.length];
      calls.push(args);
      if (response instanceof Error) throw response;
      return response;
    });
  } finally {
    process.stdout.write = write;
    childProcess.execFile = execute;
  }
  assert.equal(calls.length, replies.length);
  for (const call of calls) assert.deepEqual(call, ['GET', '/health', null, { timeoutMs: 4000 }]);
  assert.equal(output.length, 1);
  assert.doesNotMatch(output[0], /PRIVATE|attachedTabs|token|gateway\.json/);
  const report = flags.json === false ? null : JSON.parse(output[0]);
  if (report) {
    assert.equal(report.exitCode, code);
    assert.equal(report.ok, code === 0);
    assert.equal(report.extensionPath, path.join(TOOL_ROOT, 'ext'));
  }
  return { code, report, starts, text: output[0] };
}

test('doctor only checks health, including when no gateway is installed', async () => {
  const x = await check('doctor', {}, [missing]);
  assert.equal(x.code, EXIT_CODES.UNREACHABLE);
  assert.deepEqual(x.starts, []);
  assert.match(x.text, /chrome:\/\/extensions/);
  const y = await check('doctor', { json: false }, [live([])]);
  assert.equal(y.code, EXIT_CODES.ENV_BLOCKED);
  assert.match(y.text, /extension_disconnected/);
  assert.deepEqual(y.starts, []);
});

test('only confirmed absence allows the official hidden CLI, browser only by default', async () => {
  for (const desktop of [false, true]) {
    const x = await check('setup', { desktop }, [missing, missing, live([instance], desktop ? 'ready' : 'disabled')]);
    assert.equal(x.code, 0);
    assert.equal(x.starts.length, 1);
    const [{ exe, args, opts }] = x.starts;
    assert.equal(exe, process.execPath);
    assert.deepEqual(args, [cli, 'daemon', 'start', ...(desktop ? [] : ['--browser-only'])]);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.shell, false);
    assert.ok(opts.timeout > 0 && opts.timeout <= 30000);
    assert.equal(x.report.start, 'cli_ok');
  }
});

test('existing or concurrently started gateway is never restarted, even for desktop', async () => {
  for (const replies of [[live()], [missing, live()]]) {
    const x = await check('setup', { desktop: true }, replies);
    assert.equal(x.report.reason, 'desktop_unavailable');
    assert.deepEqual(x.starts, []);
  }
  const y = await check('setup', {}, [live([instance], 'ready')]);
  assert.equal(y.report.desktop, 'ready');
  assert.deepEqual(y.starts, []);
});

test('unknown outcomes and unhealthy or unauthenticated gateways never trigger start', async () => {
  for (const bad of [
    new Error('PRIVATE'), undefined, { ok: true, data: {} },
    { ok: false, status: 403, data: missing.data },
    ...['unreachable', 'outcome_unknown', 'token_unreadable'].map(code =>
      ({ ok: false, status: 0, data: { error: { code, retry: 'safe', message: 'PRIVATE' } } })),
  ]) {
    const x = await check('setup', {}, [bad]);
    assert.equal(x.code, EXIT_CODES.OUTCOME_UNKNOWN);
    assert.deepEqual(x.starts, []);
  }
  const y = await check('setup', {}, [missing, new Error('PRIVATE')]);
  assert.deepEqual(y.starts, []);
});

test('startup error or missing post-start health never reports success or retries', async () => {
  for (const error of [null, new Error('PRIVATE')]) {
    const x = await check('setup', {}, [missing, missing, missing], error);
    assert.equal(x.starts.length, 1);
    assert.equal(x.report.reason, error ? 'start_failed' : 'gateway_unconfirmed');
    assert.notEqual(x.code, 0);
  }
});

test('no default selection across multiple browsers, no alias fallback, no private fields', async () => {
  const two = live([instance, { instanceId: 'other123', browser: 'PRIVATE', version: 'PRIVATE' }]);
  for (const flags of [{ workspace }, { workspace, instance: 'absent' }]) {
    const x = await check('setup', flags, [two]);
    assert.equal(x.code, EXIT_CODES.ENV_BLOCKED);
    assert.equal(x.report.mcp, null);
    assert.deepEqual(x.starts, []);
  }
  const conflict = live([instance, { instanceId: 'demo' }]);
  assert.equal((await check('doctor', { instance: 'demo' }, [conflict])).report.reason, 'instance_unavailable');
  for (const name of ['demo', 'chrome01']) {
    const x = await check('doctor', { instance: name, workspace }, [two]);
    assert.equal(x.code, 0);
    assert.equal(x.report.instanceId, 'chrome01');
    assert.deepEqual(x.report.mcp, {
      command: process.execPath, args: [cli, 'mcp', '--instance', 'chrome01', '--pin-instance', '--workspace', workspace],
    });
  }
});

test('a pinned ID shadowed by another alias cannot be registered', async () => {
  const health = live();
  health.data.ext.aliases.chrome01 = 'other123';
  for (const name of [undefined, 'demo', 'chrome01']) {
    const x = await check('doctor', { instance: name, workspace }, [health]);
    assert.equal(x.report.reason, 'instance_unavailable');
    assert.equal(x.report.mcp, null);
  }
});

test('workspace is optional, no implicit current directory or registration', async () => {
  const x = await check('doctor', {}, [live()]);
  assert.equal(x.code, 0);
  assert.equal(x.report.mcp, null);
  const y = await check('setup', { json: false, workspace }, [live()]);
  assert.match(y.text, /MCP stdio/);
  assert.match(y.text, /chrome01/);
  assert.deepEqual(y.starts, []);
});

test('browser tools require explicit opt-in and a separate upload directory', async () => {
  const dir = path.join(TOOL_ROOT,'lib');
  const x = await check('doctor',{workspace,instance:'demo',browser:true,'upload-dir':dir},[live()]);
  assert.equal(x.code,0);
  assert.deepEqual(x.report.mcp.args.slice(-3),['--browser','--upload-dir',dir]);
  assert.ok(x.report.mcp.args.includes('--pin-instance'));
  for (const flags of [{workspace,'upload-dir':dir},{browser:true},{browser:true,workspace,'upload-dir':workspace}]) {
    const y = await check('setup',flags,[]);
    assert.notEqual(y.code,0);
    assert.equal(y.starts.length,0);
  }
});

test('reject invalid flags, non-directory and UNC workspace before any side effects', async () => {
  for (const flags of [{ instance: '--port' }, { instance: '' }, { desktop: '1' },
    { restart: true }, { workspace: cli }, { workspace: '' }, { workspace: '//remote/share' }]) {
    const x = await check('setup', flags, []);
    assert.notEqual(x.code, 0);
    assert.deepEqual(x.starts, []);
  }
  const y = await check('doctor', { desktop: true }, []);
  assert.equal(y.code, EXIT_CODES.BAD_ARGS);
  assert.deepEqual(y.starts, []);
});
