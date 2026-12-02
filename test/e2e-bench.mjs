import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const UACT = path.join(ROOT, 'uact.mjs');
const BENCH_HTML = path.join(__dirname, 'bench6.html');
const CHROME_EXE = process.env.UACT_CHROME_EXE || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const TEST_PORT = 19471;
const CDP_PORT = 9446;
const TMP_ROOT = path.join(os.tmpdir(), 'uact-e2e');
const CHROME_PROFILE = path.join(TMP_ROOT, 'chrome-profile');
const UPLOAD_FILE = path.join(TMP_ROOT, 'uact-sample.txt');
const RUNTIME_DIR = path.join(TMP_ROOT, 'runtime');

fs.mkdirSync(TMP_ROOT, { recursive: true });
fs.mkdirSync(RUNTIME_DIR, { recursive: true });
fs.writeFileSync(UPLOAD_FILE, 'UACT 6-Challenge Upload Payload 2026-12-02\n', 'utf8');

const env = {
  ...process.env,
  UACT_PORT: String(TEST_PORT),
  UACT_RUNTIME_DIR: RUNTIME_DIR,
  UACT_UPLOAD_ROOTS: TMP_ROOT,
};

function runUact(args, { stdinText = null, timeout = 30_000 } = {}) {
  const t0 = performance.now();
  const r = cp.spawnSync(process.execPath, [UACT, ...args], {
    env,
    input: stdinText ?? undefined,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  let json = null;
  try { json = JSON.parse((r.stdout || '').trim()); } catch {}
  return { rc: r.status, ms, out: (r.stdout || '').trim(), err: (r.stderr || '').trim(), json };
}

function getForegroundHwnd() {
  const r = cp.spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -MemberDefinition "[DllImport(\\"user32.dll\\")] public static extern IntPtr GetForegroundWindow();" -Name W -Namespace U; [U.W]::GetForegroundWindow().ToInt64()'],
    { encoding: 'utf8', windowsHide: true },
  );
  return (r.stdout || '').trim();
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

const report = { desktop: {}, browser: {}, security: {} };
let httpd = null;
let chromeProc = null;
let launchedNotepadPid = null;

try {
  // 0. Restart daemon cleanly so latest code is loaded (silent, zero console window)
  runUact(['daemon', 'stop', '--json']);
  const rStart = runUact(['daemon', 'start', '--port', String(TEST_PORT), '--json']);
  assert.equal(rStart.rc, 0, `daemon start failed: ${rStart.out} ${rStart.err}`);
  report.daemonStart = { ms: rStart.ms, pid: rStart.json.pid, cua: rStart.json.cua, integrity: rStart.json.integrityLevel };

  // ========================================================
  // PART 1: Desktop (Notepad) — 0 focus steal, Chinese set_value, since diff, kill guard
  // ========================================================
  const fg0 = getForegroundHwnd();
  const rLaunch = runUact(['launch', 'notepad', '--json']);
  assert.equal(rLaunch.rc, 0, `launch notepad failed: ${rLaunch.out} ${rLaunch.err}`);
  const winTarget = rLaunch.json.results[0].target;
  launchedNotepadPid = rLaunch.json.results[0].pid;
  await sleep(600);
  const fg1 = getForegroundHwnd();

  const rSnap1 = runUact(['snap', winTarget, '--json']);
  assert.equal(rSnap1.rc, 0, `desktop snap1 failed: ${rSnap1.out}`);
  const snapId1 = rSnap1.json.snapshotId;
  const editMatch = /\[(\d+)\]\s+Edit\s+"文本编辑器"/.exec(rSnap1.json.text);
  assert.ok(editMatch, `Could not find Edit element in Notepad snap:\n${rSnap1.json.text}`);
  const editToken = `${snapId1}:${editMatch[1]}`;

  const rSetVal = runUact(['fill', winTarget, editToken, 'UACT_桌面_中文测试_2026', '--json']);
  assert.equal(rSetVal.rc, 0, `desktop set_value failed: ${rSetVal.out}`);
  await sleep(150);
  const fg2 = getForegroundHwnd();

  const rSnapDiff = runUact(['snap', winTarget, '--since', 'latest', '--json']);
  assert.equal(rSnapDiff.rc, 0, `desktop snap diff failed: ${rSnapDiff.out}`);
  assert.match(rSnapDiff.json.text, /UACT_桌面_中文测试_2026/);
  assert.ok(rSnapDiff.json.text.length < rSnap1.json.text.length, 'Expected desktop since diff to be smaller than full snap');

  // Security check: refusing kill of non-owned PID (current node process)
  const rKillBad = runUact(['kill', String(process.pid), '--json']);
  assert.equal(rKillBad.rc, 4, `Expected exit 4 for non-owned PID kill, got ${rKillBad.rc}: ${rKillBad.out}`);
  assert.equal(rKillBad.json.error.code, 'pid_not_owned');

  // Kill owned Notepad cleanly
  const rKillOk = runUact(['kill', String(launchedNotepadPid), '--json']);
  assert.equal(rKillOk.rc, 0, `kill owned notepad failed: ${rKillOk.out}`);
  launchedNotepadPid = null;

  report.desktop = {
    launchMs: rLaunch.ms,
    snap1Ms: rSnap1.ms,
    snap1Bytes: Buffer.byteLength(rSnap1.json.text, 'utf8'),
    setValMs: rSetVal.ms,
    diffMs: rSnapDiff.ms,
    diffBytes: Buffer.byteLength(rSnapDiff.json.text, 'utf8'),
    stoleFocus: fg0 !== fg1 || fg0 !== fg2,
    killNonOwnedBlocked: rKillBad.rc === 4,
  };

  // ========================================================
  // PART 2: Browser 6-Challenge Benchmark (Closed Shadow DOM, Hidden Upload, Dialog N1, Hit Mismatch, Background Tab)
  // ========================================================
  httpd = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(BENCH_HTML, 'utf8'));
  });
  await new Promise((r) => httpd.listen(0, '127.0.0.1', r));
  const httpPort = httpd.address().port;
  const benchUrl = `http://127.0.0.1:${httpPort}/bench6.html`;

  fs.rmSync(CHROME_PROFILE, { recursive: true, force: true });
  fs.mkdirSync(CHROME_PROFILE, { recursive: true });
  chromeProc = cp.spawn(
    CHROME_EXE,
    [
      `--user-data-dir=${CHROME_PROFILE}`,
      `--remote-debugging-port=${CDP_PORT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1100,820',
      benchUrl,
      'about:blank', // Open a 2nd foreground tab so bench6 stays in a BACKGROUND tab!
    ],
    { windowsHide: true, stdio: 'ignore' },
  );

  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      if (r.ok) {
        const list = await r.json();
        if (list.some((p) => p.url && p.url.includes('bench6.html'))) { ready = true; break; }
      }
    } catch {}
    await sleep(300);
  }
  assert.ok(ready, 'Test Chrome did not expose bench6.html on CDP port');
  await sleep(600);

  const rTargets = runUact(['targets', '--ports', String(CDP_PORT), '--json']);
  assert.equal(rTargets.rc, 0, `targets failed: ${rTargets.out}`);
  const page = rTargets.json.pages.find((p) => p.url.includes('bench6.html'));
  assert.ok(page, 'bench6.html page not found in targets');
  const cdpTarget = page.target;

  const fgB0 = getForegroundHwnd();
  const rBSnap1 = runUact(['snap', cdpTarget, '--json']);
  assert.equal(rBSnap1.rc, 0, `browser snap1 failed: ${rBSnap1.out}`);
  const snapText = rBSnap1.json.text;

  const findRef = (pattern) => {
    for (const ln of snapText.split('\n')) {
      if (pattern.test(ln)) {
        const m = /\[(b[0-9a-f]+_\d+:\d+)\]/.exec(ln);
        if (m) return m[1];
      }
    }
    return null;
  };

  const refInput = findRef(/textbox.*输入测试标题/);
  const refNormalBtn = findRef(/button "普通提交"/);
  const refShadowSave = findRef(/button "暂存离开"/);
  const refFile = findRef(/button "选择文件"|input.*file/i);
  const refRich = findRef(/旧草稿残留内容/);
  const refHiddenUploadBtn = findRef(/button "上传隐藏图"/);
  const refConfirmBtn = findRef(/button "触发确认框"/);
  const refCoveredBtn = findRef(/button "被遮挡按钮"/);

  assert.ok(refInput && refNormalBtn && refShadowSave && refHiddenUploadBtn && refConfirmBtn && refCoveredBtn,
    `Missing refs in AX snap:\n${snapText}`);

  // Run batch via --stdin (Challenges 1, 2, 4 in one atomic HTTP call) and measure hot-connection latency
  const gwInfo = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, 'gateway.json'), 'utf8'));
  const postGw = async (route, body) => {
    const t0 = performance.now();
    const res = await fetch(`http://127.0.0.1:${gwInfo.port}${route}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gwInfo.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, ms: Math.round((performance.now() - t0) * 10) / 10, data };
  };

  const batchSteps = [
    { op: 'fill', ref: refInput, value: 'UACT_WEB_中文' },
    { op: 'click', ref: refNormalBtn },
    { op: 'click', ref: refShadowSave },
    { op: 'fill', selector: '#rich-editor', value: 'UACT第一行中文\nUACT第二行OK' },
  ];
  const rBatch = await postGw('/act', { target: cdpTarget, steps: batchSteps });
  assert.equal(rBatch.status, 200, `batch act failed: ${JSON.stringify(rBatch.data)}`);
  assert.equal(rBatch.data.completedSteps, 4);

  // Measure 5 hot-connection batches for P50/P95
  const hotLatencies = [rBatch.ms];
  for (let i = 0; i < 4; i++) {
    const r = await postGw('/act', { target: cdpTarget, steps: batchSteps });
    assert.equal(r.status, 200);
    hotLatencies.push(r.ms);
  }

  // Challenge 3: direct visible <input type=file> upload
  const rUplVisible = runUact(['upload', cdpTarget, ...(refFile ? ['--ref', refFile] : ['--selector', '#file-input']), '--files', UPLOAD_FILE, '--json']);
  assert.equal(rUplVisible.rc, 0, `visible upload failed: ${rUplVisible.out}`);

  // Challenge 5A (B1 regression): obscured trigger button during upload --trigger-ref must NOT crash daemon or poison next upload
  const rUplBlocked = runUact(['upload', cdpTarget, '--trigger-ref', refCoveredBtn, '--files', UPLOAD_FILE, '--json']);
  assert.equal(rUplBlocked.rc, 5, `Expected hit_mismatch (exit 5) on obscured upload trigger, got ${rUplBlocked.rc}`);
  assert.equal(rUplBlocked.json.error.code, 'hit_mismatch');

  // Challenge 5B: hidden display:none <input type=file> via triggerRef (fileChooserOpened)
  const rUplHidden = runUact(['upload', cdpTarget, '--trigger-ref', refHiddenUploadBtn, '--files', UPLOAD_FILE, '--json']);
  assert.equal(rUplHidden.rc, 0, `hidden fileChooser upload failed: ${rUplHidden.out}`);
  assert.equal(rUplHidden.json.mode, 'file_chooser_intercept');

  // B1 regression: invalid navigate URL 'http://' rejected cleanly with exit 2 (no daemon crash)
  const rBadNav = runUact(['act', cdpTarget, '--stdin', '--json'], {
    stdinText: JSON.stringify({ steps: [{ op: 'navigate', url: 'http://' }] }),
  });
  assert.equal(rBadNav.rc, 2, `Expected exit 2 for malformed navigate URL, got ${rBadNav.rc}: ${rBadNav.out}`);

  // B4 regression: mid-batch failure preserves completedSteps=1 and marks retry:'unsafe'
  const rPartial = runUact(['act', cdpTarget, '--stdin', '--json'], {
    stdinText: JSON.stringify({
      steps: [
        { op: 'click', ref: refNormalBtn },
        { op: 'click', ref: refCoveredBtn },
      ],
    }),
  });
  assert.equal(rPartial.rc, 5, `Expected exit 5 on mid-batch hit_mismatch, got ${rPartial.rc}: ${rPartial.out}`);
  assert.equal(rPartial.json.completedSteps, 1);
  assert.equal(rPartial.json.failedAt, 1);
  assert.equal(rPartial.json.error.retry, 'unsafe');

  // Challenge 6A: hit_mismatch guard on obscured button
  const rCovered = runUact(['click', cdpTarget, refCoveredBtn, '--json']);
  assert.equal(rCovered.rc, 5, `Expected exit 5 (hit_mismatch) on covered button, got ${rCovered.rc}: ${rCovered.out}`);
  assert.equal(rCovered.json.error.code, 'hit_mismatch');

  // Challenge 6B (N1 + B2 regression): trigger confirm, WAIT 6 SECONDS (> 5s CDP cmd timeout!), verify session still healthy!
  const rConfirmClick = runUact(['act', cdpTarget, '--stdin', '--json'], {
    stdinText: JSON.stringify({
      steps: [
        { op: 'click', ref: refConfirmBtn },
        { op: 'click', ref: refNormalBtn }, // Must NOT run because confirm stopped batch after step 0
      ],
    }),
  });
  assert.equal(rConfirmClick.rc, 0, `Confirm-triggering click should return ok:true delivered:true, got ${rConfirmClick.rc}: ${rConfirmClick.out}`);
  assert.equal(rConfirmClick.json.delivered, true);
  assert.equal(rConfirmClick.json.completedSteps, 1);
  assert.equal(rConfirmClick.json.stoppedAt, 0);
  assert.equal(rConfirmClick.json.pendingDialog.type, 'confirm');

  // B2 regression: Wait 6 seconds (exceeds 5s CDP_CMD_TIMEOUT_MS) — WS must NOT poison!
  await sleep(6000);

  // While dialog is still open after 6s, snap MUST still fail cleanly with exit code 8 (dialog_open)
  const rWhileDialog = runUact(['snap', cdpTarget, '--json']);
  assert.equal(rWhileDialog.rc, 8, `Expected exit 8 (dialog_open) after 6s wait, got ${rWhileDialog.rc}: ${rWhileDialog.out}`);
  assert.equal(rWhileDialog.json.error.code, 'dialog_open');
  assert.equal(rWhileDialog.json.error.retry, 'unsafe');

  // Handle dialog with op:'dialog' accept:true after 6s wait
  const rDialogHandle = runUact(['act', cdpTarget, '--stdin', '--json'], {
    stdinText: JSON.stringify({ steps: [{ op: 'dialog', accept: true }] }),
  });
  assert.equal(rDialogHandle.rc, 0, `dialog accept after 6s wait failed: ${rDialogHandle.out}`);

  // Browser since incremental diff after state changes
  const rBDiff = runUact(['snap', cdpTarget, '--since', 'latest', '--json']);
  assert.equal(rBDiff.rc, 0, `browser since diff failed: ${rBDiff.out}`);
  assert.equal(rBDiff.json.sinceStatus, 'diff');
  assert.ok(rBDiff.json.text.length < snapText.length, 'Browser since diff should be smaller than full snapshot');

  // Eval readback of all 6 challenges
  const rEval = runUact(['eval', cdpTarget, '--stdin', '--json'], {
    stdinText: `({
      normal: document.getElementById('normal-status').textContent,
      shadow: document.getElementById('shadow-status').textContent,
      file: document.getElementById('file-status').textContent,
      rich: document.getElementById('rich-editor').innerText,
      hiddenFile: document.getElementById('hidden-file-status').textContent,
      confirm: document.getElementById('confirm-status').textContent,
      covered: document.getElementById('covered-status').textContent,
    })`,
  });
  assert.equal(rEval.rc, 0, `eval failed: ${rEval.out}`);
  const st = rEval.json.value;
  assert.equal(st.normal, 'CLICKED(trusted=true,val=UACT_WEB_中文)');
  assert.equal(st.shadow, 'SHADOW_SAVED(trusted=true)');
  assert.match(st.file, /uact-sample\.txt/);
  assert.match(st.rich, /UACT第一行中文/);
  assert.match(st.rich, /UACT第二行OK/);
  assert.doesNotMatch(st.rich, /旧草稿残留内容/);
  assert.match(st.hiddenFile, /uact-sample\.txt/);
  assert.equal(st.confirm, 'CONFIRM(trusted=true,accepted=true)');
  assert.equal(st.covered, 'UNTOUCHED');

  const fgB1 = getForegroundHwnd();

  // Security check: port 9223 blocked via CLI
  const r9223 = runUact(['snap', 'cdp:9223:FAKE', '--json']);
  assert.equal(r9223.rc, 4);
  assert.equal(r9223.json.error.code, 'port_forbidden');

  report.browser = {
    snap1Bytes: Buffer.byteLength(snapText, 'utf8'),
    diffBytes: Buffer.byteLength(rBDiff.json.text, 'utf8'),
    diffReductionPct: Math.round((1 - Buffer.byteLength(rBDiff.json.text, 'utf8') / Buffer.byteLength(snapText, 'utf8')) * 100),
    hotBatchLatenciesMs: hotLatencies,
    hotBatchP50Ms: percentile(hotLatencies, 50),
    hotBatchP95Ms: percentile(hotLatencies, 95),
    stoleFocus: fgB0 !== fgB1,
    allSixChallenges: st,
    coveredBlockedCode: rCovered.json.error.code,
    dialogN1Delivered: rConfirmClick.json.delivered && rConfirmClick.json.completedSteps === 1,
    dialogOpenExitCode: rWhileDialog.rc,
  };
  report.security = { port9223ExitCode: r9223.rc };

  // Write report before stopping daemon (or stop after cross-exebox test if --keep-daemon passed)
  if (!process.argv.includes('--keep-daemon')) {
    const rStop = runUact(['daemon', 'stop', '--json']);
    assert.equal(rStop.rc, 0);
    report.daemonStopped = true;
  }

  fs.writeFileSync(path.join(TMP_ROOT, 'e2e_report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({ ok: true, report }, null, 2));
} finally {
  if (launchedNotepadPid) {
    try { cp.spawnSync('taskkill', ['/F', '/PID', String(launchedNotepadPid)], { windowsHide: true }); } catch {}
  }
  if (chromeProc) {
    try { cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(chromeProc.pid)], { windowsHide: true }); } catch {}
  }
  if (httpd) httpd.close();
  await sleep(300);
  try { fs.rmSync(CHROME_PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
}
