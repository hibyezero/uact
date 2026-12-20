import os from 'node:os';
// Windows: node test/e2e-collection.mjs. No daemon, extension or existing browser needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const cli = fileURLToPath(new URL('../uact.mjs', import.meta.url));
const instance = 'offline29';
const note = '测'.repeat(900); // 100 rows exceed the gateway's 256 KiB response budget.

// Only a real scroll event replaces the DOM. Each window overlaps the previous 25 IDs.
const html = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>
#list { height:160px; overflow:auto; overflow-anchor:none }
#track { position:relative; height:400px }
#rows { position:absolute; inset:0; overflow:hidden }
#footer { position:absolute; bottom:0 }
article { height:4px; line-height:4px; font-size:4px }
</style>
<article data-id="outside"></article>
<div id="list"><div id="track"><div id="rows"></div>
<div id="footer">共 250 条，已到底</div></div></div>
<div id="loading" hidden>loading</div><div id="end" hidden>end</div>
<script>
const list = document.querySelector('#list'), rows = document.querySelector('#rows');
const busy = document.querySelector('#loading');
list.dataset.initial = document.visibilityState;
document.addEventListener('visibilitychange', () => list.dataset.changed = 'yes');
function show(page) {
  rows.innerHTML = '<article hidden data-id="hidden"></article>';
  for (let i = 1 + page * 75; i <= 100 + page * 75; i++) {
    const a = document.createElement('article');
    a.dataset.id = String(i);
    a.dataset.note = '测'.repeat(900);
    a.innerHTML = '<span>  标题 ' + i + '  </span><input value="ignored">';
    rows.append(a);
  }
  document.querySelector('#end').hidden = page !== 2;
  busy.hidden = true;
}
show(0);
list.addEventListener('scroll', () => {
  list.dataset.events = String(Number(list.dataset.events || 0) + 1);
  busy.hidden = false;
  setTimeout(() => show(list.scrollTop / 120), 400);
});
</script>`;

async function bounded(work, ms, label) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + ' timed out')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Chrome's pipe protocol uses NUL-delimited UTF-8 on child descriptors 3 and 4.
function connect(child) {
  const [, , , input, output] = child.stdio;
  let seq = 0, buffer = '';
  const pending = new Map();
  function fail(error) {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }
  child.on('error', fail);
  input.on('error', fail);
  output.on('error', fail);
  output.on('close', () => fail(new Error('Chrome debugging pipe closed')));
  output.setEncoding('utf8').on('data', chunk => {
    const messages = (buffer + chunk).split('\0');
    buffer = messages.pop();
    for (const raw of messages) {
      let msg;
      try { msg = JSON.parse(raw); } catch (error) { return fail(error); }
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(entry.method + ': ' + msg.error.message));
      else entry.resolve(msg.result);
    }
  });
  return async (method, params = {}, sessionId) => {
    const id = ++seq;
    try {
      return await bounded(new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      }), 8000, method);
    } finally { pending.delete(id); }
  };
}

function gateway(url, send) {
  let tab, opened = 0, closed = 0, truncated = 0;
  const observations = [];
  // Only the control uses a visible target, still entirely inside headless Chrome.
  const mock = { background: true, invoke, observations, stats: () => ({ opened, closed, truncated }) };
  async function invoke(route, body) {
    if (route === '/open-tab') {
      assert.deepEqual(body, { instanceId: instance, active: false, requireInstanceId: true, url });
      assert.equal(tab, undefined);
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', background: mock.background });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const call = (method, params) => send(method, params, sessionId);
      const nav = await call('Page.navigate', { url });
      assert.equal(nav.errorText, undefined);
      for (let i = 0; i < 100; i++) {
        const { frameTree: { frame } } = await call('Page.getFrameTree');
        if (frame.url === url && frame.loaderId === nav.loaderId) {
          const { executionContextId: contextId } = await call('Page.createIsolatedWorld',
            { frameId: frame.id, worldName: 'offline-collection' });
          assert.ok(Number.isInteger(contextId));
          const target = 'ext:' + instance + ':' + ++opened;
          tab = { targetId, target, call, contextId, tops: [] };
          return { target };
        }
        await delay(25);
      }
      throw new Error('Local fixture navigation failed');
    }
    assert.ok(tab && body.target === tab.target, 'foreign or closed target');
    if (route === '/snap') return {};
    if (route === '/close-tab') {
      const { result: { value } } = await tab.call('Runtime.evaluate', {
        contextId: tab.contextId, returnByValue: true, expression: `(() => {
          const list = document.querySelector('#list');
          return { visibility: document.visibilityState, initial: list.dataset.initial,
            changed: !!list.dataset.changed, events: Number(list.dataset.events || 0),
            firstId: list.querySelector('[data-note]').dataset.id };
        })()`,
      });
      assert.equal(value.visibility, mock.background ? 'hidden' : 'visible');
      assert.equal(value.initial, value.visibility);
      assert.equal(value.changed, false);
      observations.push({ ...value, tops: [...new Set(tab.tops)] });
      const result = await send('Target.closeTarget', { targetId: tab.targetId });
      assert.equal(result.success, true);
      tab = undefined;
      closed++;
      return { closed: true };
    }
    assert.equal(route, '/eval');
    assert.equal(body.isolated, true);
    const { result, exceptionDetails } = await tab.call('Runtime.evaluate', {
      expression: body.expression, contextId: tab.contextId, returnByValue: true, timeout: 3000,
    });
    assert.equal(exceptionDetails, undefined, exceptionDetails?.exception?.description);
    if (result.value?.total) tab.tops.push(result.value.top);
    if (Buffer.byteLength(JSON.stringify(result.value)) > 256 * 1024) {
      truncated++;
      return { isolated: true, truncated: true };
    }
    return { isolated: true, value: result.value };
  }
  return mock;
}

async function exercise(run, workspace, url, mock) {
  const recipe = { url, item: 'article', container: '#list', key: 'id', mode: 'scroll',
    limit: 500, loading: '#loading', end: '#footer', fields: {
      id: { attr: 'data-id' }, title: { selector: 'span' },
      note: { attr: 'data-note' }, private: { selector: 'input' },
    } };
  const writeRecipe = (job, maxSteps, end = recipe.end) => fs.writeFileSync(path.join(workspace, job + '.json'),
    JSON.stringify({ ...recipe, maxSteps, end }));
  async function collect(job) {
    const child = run('collect', '--job', job, '--json');
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    const exit = await child.done;
    const report = JSON.parse(stdout);
    assert.equal(report.closed, true);
    assert.equal(exit, report.ok ? 0 : 1);
    return { ...report, exit };
  }

  // A virtual list can have a permanent footer even when its last rows haven't rendered.
  // Compare this with a marker inserted only after the last lazy load.
  const failures = [];
  for (const [job, end, background] of [
    ['lazy', '#end', true], ['fixed', '#footer', true], ['control', '#footer', false],
  ]) {
    mock.background = background;
    writeRecipe(job, 6, end);
    const { exit, ok, reason, complete, unique, batches } = await collect(job);
    const ids = [];
    for (let n = 1; n <= batches; n++) {
      const file = path.join(workspace, job + '.data', String(n).padStart(6, '0') + '.json');
      ids.push(...JSON.parse(fs.readFileSync(file, 'utf8')).rows.map(row => row.id));
    }
    assert.equal(ids.length, unique);
    const seen = new Set(ids);
    const missing = Array.from({ length: 250 }, (_, i) => String(i + 1)).filter(id => !seen.has(id));
    const observation = mock.observations.at(-1);
    assert.equal(observation.visibility, background ? 'hidden' : 'visible');
    console.log(job, JSON.stringify({ ...observation, exit, ok, reason, complete, unique,
      missing: missing.length, firstMissing: missing[0], lastMissing: missing.at(-1) }));
    assert.equal(seen.size, unique);
    if (!background) {
      assert.equal(observation.events, 2);
      assert.deepEqual(observation.tops, [0, 120, 240]);
    }
    // Keep both hidden cases in the report even if the first stops safely but early.
    if (unique !== 250 || missing.length !== 0 || exit !== 0 ||
        ok !== true || complete !== true || reason !== 'end') {
      failures.push({ job, unique, missing: missing.length, exit, ok, complete, reason });
    }
  }

  // Intentional non-success: stop after one window, keeping the checkpoint.
  mock.background = false;
  writeRecipe('demo', 1);
  const report = await collect('demo');
  assert.equal(report.reason, 'step_limit');
  assert.equal(report.ok, false);
  assert.equal(report.unique, 100);
  assert.equal(report.batches, 1);

  writeRecipe('demo', 6);
  const mcp = run('mcp');
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(method, params, id = ++seq) {
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: id || undefined, method, params }) + '\n');
    if (!id) return;
    const line = await bounded(lines.next(), 12000, params?.name || method);
    assert.ok(!line.done, 'unexpected MCP EOF');
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  async function call(name, args) {
    const result = await rpc('tools/call', { name, arguments: args });
    assert.ok(!result.isError, name + ': ' + result.content[0].text.slice(0, 150));
    return result.structuredContent;
  }
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'offline-test', version: '1' } });
  assert.equal(init.serverInfo.name, 'uact-collect');
  await rpc('notifications/initialized', {}, 0);
  const resumed = await call('uact_start', { job: 'demo', resume: true });
  const { task } = resumed;
  assert.notEqual(task, report.task);
  assert.equal(resumed.unique, 100);
  assert.equal(resumed.batches, 1);
  for (const [index, added] of [0, 75, 75].entries()) {
    const step = await call('uact_step', { task });
    assert.equal(step.added, added, JSON.stringify(step));
    assert.equal(step.unique, 100 + index * 75);
    assert.equal(step.batches, index + 1);
    assert.equal(step.reason, index === 2 ? 'end' : 'ready');
    assert.equal(step.complete, index === 2);
    if (index) assert.deepEqual(step.movement, { before: (index - 1) * 120, after: index * 120 });
  }
  const status = await call('uact_status', { task });
  assert.deepEqual(await call('uact_step', { task }), status, 'end must be stable');
  let id = 0, slices = 0;
  for (let batch = 1; batch <= 3; batch++) {
    let offset = 0;
    do {
      const page = await call('uact_rows', { task, batch, offset });
      assert.ok(page.rows.length > 0 && page.rows.length <= 50);
      slices++;
      for (const row of page.rows) {
        id++;
        assert.deepEqual(row, { id: String(id), title: '标题 ' + id, note, private: null });
      }
      offset += page.rows.length;
      assert.ok(offset <= 100);
      assert.equal(page.next, offset === (batch === 1 ? 100 : 75) ? null : offset);
    } while (offset < (batch === 1 ? 100 : 75));
  }
  assert.equal(id, 250);
  assert.equal((await call('uact_finish', { task })).closed, true);
  mcp.stdin.end();
  assert.equal(await mcp.done, 0);
  const control = mock.observations.at(-1);
  assert.equal(control.events, 2);
  assert.deepEqual(control.tops, [0, 120, 240]);
  console.log('fixed/resume', JSON.stringify({ ...control, exit: 0, reason: status.reason,
    complete: status.complete, unique: id, batches: status.batches, slices }));
  return failures;
}

async function main() {
  assert.equal(process.platform, 'win32', 'requires Windows and a writable temp directory');
  const chrome = ['C:/Program Files', 'C:/Program Files (x86)']
    .map(base => path.join(base, 'Google/Chrome/Application/chrome.exe')).find(p => fs.existsSync(p));
  assert.ok(chrome, 'machine-wide Chrome installation required');
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'uact-collection-'));
  const token = randomUUID();
  const children = new Set();
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
    ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramW6432: 'C:\\Program Files', TEMP: root, TMP: root, HOME: root,
    USERPROFILE: path.join(root, 'home'), LOCALAPPDATA: path.join(root, 'home', 'AppData', 'Local'),
    APPDATA: path.join(root, 'home', 'AppData', 'Roaming'), UACT_RUNTIME_DIR: root,
    UACT_EXT_CONFIG_FILE: path.join(root, 'unused.json') };
  function launch(exe, args, stdio) {
    const child = spawn(exe, args, { cwd: root, windowsHide: true, stdio, env, timeout: 60000 });
    children.add(child);
    child.on('error', error => console.error(error.message));
    child.stdin?.on('error', error => console.error(error.message));
    child.done = new Promise(resolve => child.once('close', code => {
      children.delete(child);
      resolve(code);
    }));
    return child;
  }
  let send, mock, failure;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/list') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:" });
      return res.end(html);
    }
    if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) {
      return res.writeHead(403).end();
    }
    try {
      let data = '';
      for await (const chunk of req.setEncoding('utf8')) data += chunk;
      const result = await mock.invoke(req.url, JSON.parse(data));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      failure ??= error;
      res.writeHead(500).end('{"ok":false}');
    }
  });
  // Reject proxy tunnels locally. Only the fixture has a direct route.
  server.on('connect', (_, socket) => socket.destroy());
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const origin = 'http://127.0.0.1:' + port;
    const url = origin + '/list';
    // Chrome must be able to distinguish the fake default directory from the pipe profile.
    fs.mkdirSync(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data'), { recursive: true });
    fs.mkdirSync(env.APPDATA, { recursive: true });
    fs.mkdirSync(path.join(root, 'profile'));
    fs.writeFileSync(path.join(root, 'gateway.json'), JSON.stringify({ pid: process.pid, port, token }));
    const browser = launch(chrome, [
      '--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + path.join(root, 'profile'),
      '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
      '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
      '--disable-breakpad', '--disable-crash-reporter', '--disable-gpu', '--disable-quic',
      '--proxy-server=' + origin, '--proxy-bypass-list=<-loopback>;127.0.0.1:' + port,
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank',
    ], ['ignore', 'ignore', 'inherit', 'pipe', 'pipe']);
    send = connect(browser);
    const { product } = await send('Browser.getVersion');
    assert.match(product, /Chrome\//);
    mock = gateway(url, send);
    const run = (...args) => {
      const child = launch(process.execPath,
        [cli, ...args, '--workspace', root, '--instance', instance], ['pipe', 'pipe', 'pipe']);
      // Suppress routine per-step progress while retaining CLI diagnostics.
      createInterface({ input: child.stderr }).on('line', line => {
        if (!line.startsWith('{"task":')) console.error(line);
      });
      return child;
    };
    console.log(product);
    const failures = await bounded(exercise(run, root, url, mock), 40000, 'collection test');
    if (failure) throw failure;
    const stats = mock.stats();
    assert.equal(stats.opened, 5);
    assert.equal(stats.closed, 5);
    assert.ok(stats.truncated > 0, 'expected adaptive chunk retries');
    await send('Browser.close');
    assert.equal(await bounded(browser.done, 5000, 'Chrome exit'), 0);
    console.log(stats);
    assert.deepEqual(failures, [], 'Each case must finish successfully with exactly IDs 1–250');
  } catch (error) {
    throw failure || error;
  } finally {
    for (const child of children) child.kill();
    server.close();
    server.closeAllConnections();
    await bounded(Promise.all([...children].map(c => c.done)), 5000, 'child cleanup');
    assert.equal(path.dirname(root), parent);
    assert.match(path.basename(root), /^uact-collection-[a-zA-Z0-9]{6}$/);
    assert.equal(fs.realpathSync(root), root);
    await fs.promises.rm(root, { recursive: true, maxRetries: 8, retryDelay: 100 });
    assert.ok(!fs.existsSync(root), 'temporary directory survived cleanup');
  }
}

try {
  await main();
  console.log('PASS uact collection');
} catch (error) {
  console.error('FAIL uact collection', error);
  process.exitCode = 1;
}
