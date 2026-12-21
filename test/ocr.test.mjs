import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CODES,
  INTERNAL_ALLOWED_ROOT_SYM,
  errorCodeToExitCode,
  validateScreenshotOutPath,
} from '../lib/config.mjs';
import {
  OcrBridge,
  OcrError,
  PYTHON_STRIP_CWD_SNIPPET,
  RAPIDOCR_PROBE_SCRIPT,
  RAPIDOCR_PYTHON_SCRIPT,
  compileSafeQueryMatcher,
  filterOcrBlocks,
  formatOcrResult,
  isSafeRegexPattern,
  isStrictAbsoluteExecPath,
  parseRapidOcrOutput,
  parseTesseractTsv,
  parseWinRtOutput,
  readImageDimensions,
  resolveExecutableCandidates,
  validateOcrInputPath,
} from '../lib/ocr-bridge.mjs';
import { CdpBridge, CdpError } from '../lib/cdp-bridge.mjs';
import { LinuxBridge } from '../lib/linux-bridge.mjs';
import { KeyedMutex } from '../lib/mutex.mjs';
import { cleanupStaleOcrTmpFiles, createGatewayServer } from '../uactd.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UACT_ROOT = path.resolve(TEST_DIR, '..');
const UACT_CLI = path.join(UACT_ROOT, 'uact.mjs');

// Minimal valid 1280x720 PNG header buffer (signature + IHDR) for fast unit tests
function makeFakePng(width = 1280, height = 720) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return buf;
}

async function startTestGateway(opts) {
  const { server, token } = createGatewayServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  server.setBoundPort(port);

  const reqJson = async (method, route, body = null) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  const close = () => new Promise((resolve) => server.close(resolve));
  return { port, token, reqJson, close };
}

test('OCR parsers: RapidOCR JSON, WinRT JSON (including PS 5.1 quirks), and Tesseract TSV line merging', () => {
  // 1. RapidOCR JSON with warning prefix + both object and 4-point quad tuple formats
  const rapidRaw = [
    '2026-01-01 INFO onnxruntime initialized',
    JSON.stringify({
      imageWidth: 1000,
      imageHeight: 500,
      blocks: [
        { text: 'Submit', confidence: 0.9876, box: [100, 200, 80, 30], cx: 140, cy: 215 },
        [[[300.2, 100.4], [380.6, 100.4], [380.6, 130.8], [300.2, 130.8]], '提交订单', 0.952],
        { text: '   ', confidence: 0.99, box: [1, 1, 10, 10] },
      ],
    }),
  ].join('\n');
  const rParsed = parseRapidOcrOutput(rapidRaw);
  assert.equal(rParsed.imageWidth, 1000);
  assert.equal(rParsed.imageHeight, 500);
  assert.equal(rParsed.blocks.length, 2);
  assert.deepEqual(rParsed.blocks[0], {
    text: 'Submit',
    confidence: 0.988,
    box: [100, 200, 80, 30],
    cx: 140,
    cy: 215,
  });
  assert.deepEqual(rParsed.blocks[1], {
    text: '提交订单',
    confidence: 0.952,
    box: [300, 100, 80, 30],
    cx: 340,
    cy: 115,
  });
  assert.throws(() => parseRapidOcrOutput('not-json-at-all'), (err) => err instanceof OcrError && err.code === 'ocr_parse_error');

  // 2. WinRT JSON with UTF-8 BOM and PowerShell 5.1 single-object blocks quirk
  const winrtSingle = '\uFEFF' + JSON.stringify({
    imageWidth: 800,
    imageHeight: 600,
    blocks: { text: 'Sign In', confidence: 1, box: [50, 60, 120, 40], cx: 110, cy: 80 },
  });
  const wParsed = parseWinRtOutput(winrtSingle);
  assert.equal(wParsed.imageWidth, 800);
  assert.equal(wParsed.imageHeight, 600);
  assert.equal(wParsed.blocks.length, 1);
  assert.deepEqual(wParsed.blocks[0], {
    text: 'Sign In',
    confidence: 1,
    box: [50, 60, 120, 40],
    cx: 110,
    cy: 80,
  });
  assert.deepEqual(parseWinRtOutput(JSON.stringify({ imageWidth: 100, imageHeight: 50, blocks: null })).blocks, []);

  // 3. Tesseract TSV multi-word merging (Latin space-joined, CJK tight-joined, bad rows tolerated)
  const tsv = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '1\t1\t0\t0\t0\t0\t0\t0\t1280\t720\t-1\t',
    '4\t1\t1\t1\t1\t0\t10\t20\t200\t30\t-1\t',
    '5\t1\t1\t1\t1\t1\t10\t20\t50\t24\t96.0\tHello',
    '5\t1\t1\t1\t1\t2\t66\t22\t60\t24\t92.0\tWorld',
    '5\t1\t2\t1\t1\t1\t100\t100\t20\t22\t88.0\t确',
    '5\t1\t2\t1\t1\t2\t122\t100\t20\t22\t90.0\t认',
    'corrupted_short_line\t1\t2',
    '5\t1\t3\t1\t1\t1\tNaN\t10\t20\t20\t90\tBadCoord',
    '5\t1\t3\t1\t1\t2\t10\t10\t0\t20\t90\tZeroWidth',
    '5\t1\t4\t1\t1\t1\t200\t300\t80\t20\t-1\t',
  ].join('\n');
  const tParsed = parseTesseractTsv(tsv);
  assert.equal(tParsed.imageWidth, 1280);
  assert.equal(tParsed.imageHeight, 720);
  assert.equal(tParsed.blocks.length, 2);
  assert.deepEqual(tParsed.blocks[0], {
    text: 'Hello World',
    confidence: 0.94,
    box: [10, 20, 116, 26],
    cx: 68,
    cy: 33,
  });
  assert.deepEqual(tParsed.blocks[1], {
    text: '确认',
    confidence: 0.89,
    box: [100, 100, 42, 22],
    cx: 121,
    cy: 111,
  });
});

test('OcrBridge engine fallback chain (rapidocr -> winrt -> tesseract -> ocr_unavailable), explicit override & health TTL cache', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-chain-'));
  const imgFile = path.join(tmpDir, 'sample.png');
  fs.writeFileSync(imgFile, makeFakePng(640, 480));

  try {
    // Verify PNG header reader
    assert.deepEqual(readImageDimensions(imgFile), { width: 640, height: 480 });

    const makeMockBridge = ({ hasRapid = false, hasWinrt = false, hasTess = false, platform = 'win32', envExtra = {} }) => {
      const bins = new Set();
      if (hasRapid) bins.add(platform === 'win32' ? 'C:\\Python311\\python.exe' : '/usr/bin/python3');
      if (hasWinrt && platform === 'win32') bins.add('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
      if (hasTess) bins.add(platform === 'win32' ? 'C:\\Program Files\\Tesseract-OCR\\tesseract.exe' : '/usr/bin/tesseract');

      let probeCalls = 0;
      const calls = [];
      const execFileFn = async (file, args, opts) => {
        calls.push({ file, args, env: opts?.env, cwd: opts?.cwd });
        if (args.includes(RAPIDOCR_PROBE_SCRIPT)) {
          probeCalls++;
          if (!hasRapid) throw new Error('ModuleNotFoundError');
          return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
        }
        if (args.includes('-Command') && String(args[args.length - 1]).includes('WINRT_OK')) {
          probeCalls++;
          if (!hasWinrt) throw new Error('no winrt');
          return { stdout: 'WINRT_OK\n', stderr: '' };
        }
        if (args[0] === '--version') {
          probeCalls++;
          if (!hasTess) throw new Error('no tesseract');
          return { stdout: 'tesseract 5.3.0\n', stderr: '' };
        }
        // OCR execution stubs
        if (file.toLowerCase().includes('python')) {
          return {
            stdout: JSON.stringify({ blocks: [{ text: 'FromRapid', confidence: 0.99, box: [10, 20, 100, 30], cx: 60, cy: 35 }] }),
            stderr: '',
          };
        }
        if (file.toLowerCase().includes('powershell')) {
          return {
            stdout: JSON.stringify({ imageWidth: 640, imageHeight: 480, blocks: [{ text: 'FromWinRT', confidence: 1.0, box: [15, 25, 90, 28], cx: 60, cy: 39 }] }),
            stderr: '',
          };
        }
        if (file.toLowerCase().includes('tesseract')) {
          return {
            stdout: 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n1\t1\t0\t0\t0\t0\t0\t0\t640\t480\t-1\t\n5\t1\t1\t1\t1\t1\t20\t30\t80\t24\t91\tFromTess\n',
            stderr: '',
          };
        }
        throw new Error(`unexpected binary: ${file}`);
      };

      const env = {
        PATH: platform === 'win32'
          ? 'C:\\Python311;C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Program Files\\Tesseract-OCR'
          : '/usr/bin:/usr/local/bin',
        SystemRoot: 'C:\\Windows',
        ...envExtra,
      };
    const bridge = new OcrBridge({
      env,
      platform,
      runtimeDir: path.join(tmpDir, '.runtime'),
      execFileFn,
      existsFn: (p) => bins.has(p),
      healthCacheTtlMs: 60_000,
    });
      return { bridge, calls, getProbeCalls: () => probeCalls };
    };

    // Case 1: All three installed -> auto picks rapidocr, explicit override picks winrt or tesseract
    const all3 = makeMockBridge({ hasRapid: true, hasWinrt: true, hasTess: true });
    const h1 = await all3.bridge.healthAsync();
    assert.deepEqual(h1, { available: true, engines: ['rapidocr', 'winrt', 'tesseract'], defaultEngine: 'rapidocr' });
    const probesAfterFirst = all3.getProbeCalls();
    const h2 = await all3.bridge.healthAsync();
    assert.deepEqual(h2, h1);
    assert.equal(all3.getProbeCalls(), probesAfterFirst, 'healthAsync should use TTL cache');

    const skipWinPath = process.platform !== 'win32';
    const skipLinuxPath = process.platform !== 'linux';

    const rAuto = await all3.bridge.recognizeFile(imgFile, { skipPathValidation: skipWinPath });
    assert.equal(rAuto.engine, 'rapidocr');
    assert.equal(rAuto.blocks[0].text, 'FromRapid');
    assert.equal(rAuto.imageWidth, 640);
    assert.equal(rAuto.imageHeight, 480);

    const rWinrt = await all3.bridge.recognizeFile(imgFile, { engine: 'winrt', skipPathValidation: skipWinPath });
    assert.equal(rWinrt.engine, 'winrt');
    assert.equal(rWinrt.blocks[0].text, 'FromWinRT');

    const rTess = await all3.bridge.recognizeFile(imgFile, { engine: 'tesseract', lang: 'eng+chi_sim', skipPathValidation: skipWinPath });
    assert.equal(rTess.engine, 'tesseract');
    assert.equal(rTess.blocks[0].text, 'FromTess');
    const tessCall = all3.calls.find((c) => c.args.includes('tsv'));
    assert.ok(tessCall.args.includes('-l') && tessCall.args.includes('eng+chi_sim'));

    // Case 2: RapidOCR missing -> auto falls back to winrt on Windows
    const noRapid = makeMockBridge({ hasRapid: false, hasWinrt: true, hasTess: true });
    const rFallback1 = await noRapid.bridge.recognizeFile(imgFile, { skipPathValidation: skipWinPath });
    assert.equal(rFallback1.engine, 'winrt');

    // Case 3: RapidOCR + WinRT missing (or Linux) -> auto falls back to tesseract
    const onlyTess = makeMockBridge({ hasRapid: false, hasWinrt: false, hasTess: true, platform: 'linux' });
    const rFallback2 = await onlyTess.bridge.recognizeFile(imgFile, { skipPathValidation: skipLinuxPath });
    assert.equal(rFallback2.engine, 'tesseract');

    // Case 4: None available -> ocr_unavailable (503) with install hint
    const none = makeMockBridge({ hasRapid: false, hasWinrt: false, hasTess: false, platform: 'linux' });
    const hNone = await none.bridge.healthAsync();
    assert.deepEqual(hNone, { available: false, engines: [], defaultEngine: null });
    await assert.rejects(
      () => none.bridge.recognizeFile(imgFile, { skipPathValidation: skipLinuxPath }),
      (err) => err instanceof OcrError && err.code === 'ocr_unavailable' && err.status === 503 && /rapidocr-onnxruntime/i.test(err.message),
    );
    assert.equal(errorCodeToExitCode('ocr_unavailable', 503), EXIT_CODES.ENV_BLOCKED);
    assert.equal(errorCodeToExitCode('ocr_text_not_found', 404), EXIT_CODES.NOT_FOUND);
    assert.equal(errorCodeToExitCode('ocr_path_forbidden', 403), EXIT_CODES.FORBIDDEN);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OCR security & filtering: ReDoS guard, query/minScore/max, path traversal/symlink escape, CWD hijacking & flag injection', async () => {
  // 1. ReDoS protection & query filtering
  assert.equal(isSafeRegexPattern('Submit|Confirm'), true);
  assert.equal(isSafeRegexPattern('Order #\\d+'), true);
  assert.equal(isSafeRegexPattern('(a+)+$'), false);
  assert.equal(isSafeRegexPattern('([a-z]+)*b'), false);
  assert.equal(isSafeRegexPattern('(a|aa)+'), false);
  assert.equal(isSafeRegexPattern('(foo)\\1'), false);

  // Explicit unsafe regex literal throws invalid_args
  assert.throws(
    () => compileSafeQueryMatcher('/(a+)+$/'),
    (err) => err instanceof OcrError && err.code === 'invalid_args' && err.status === 400,
  );
  // Oversized query (>200 chars) throws invalid_args
  assert.throws(
    () => compileSafeQueryMatcher('a'.repeat(201)),
    (err) => err instanceof OcrError && err.code === 'invalid_args' && err.status === 400,
  );
  // Unwrapped ReDoS pattern falls back to linear substring matching without hanging
  const t0 = Date.now();
  const safeFallback = compileSafeQueryMatcher('(a+)+$');
  assert.equal(safeFallback('a'.repeat(40) + '!'), false);
  assert.equal(safeFallback('literal (a+)+$ here'), true);
  assert.ok(Date.now() - t0 < 200, 'ReDoS fallback must complete near-instantly');

  // Filtering: minScore, query, exact, max, compact formatting
  const sampleBlocks = [
    { text: 'Submit Order', confidence: 0.95, box: [10, 10, 100, 20], cx: 60, cy: 20 },
    { text: 'Submit', confidence: 0.85, box: [10, 40, 60, 20], cx: 40, cy: 50 },
    { text: 'LowConf Submit', confidence: 0.2, box: [10, 70, 90, 20], cx: 55, cy: 80 },
    { text: 'Cancel', confidence: 0.99, box: [10, 100, 60, 20], cx: 40, cy: 110 },
  ];
  const fSub = filterOcrBlocks(sampleBlocks, { query: 'submit', minScore: 0.5, max: 1 });
  assert.equal(fSub.totalBlocks, 4);
  assert.equal(fSub.matchedBlocks, 2);
  assert.equal(fSub.truncated, true);
  assert.equal(fSub.blocks.length, 1);
  assert.equal(fSub.blocks[0].text, 'Submit Order');

  const fExact = filterOcrBlocks(sampleBlocks, { query: 'submit', exact: true, minScore: 0.5 });
  assert.equal(fExact.blocks.length, 1);
  assert.equal(fExact.blocks[0].text, 'Submit');

  const compact = formatOcrResult({
    engine: 'rapidocr',
    imageWidth: 1280,
    imageHeight: 720,
    totalBlocks: 4,
    blocks: fExact.blocks,
    truncated: false,
  });
  assert.match(compact, /^ocr_engine=rapidocr image=1280x720 blocks=1\/4/);
  assert.match(compact, /\[0\] "Submit" @\(40,50\) box=\[10,40,60,20\] conf=0\.85/);

  // 2. CWD hijacking & relative PATH / UACT_PYTHON_PATH rejection
  assert.equal(isStrictAbsoluteExecPath('./python', 'linux'), false);
  assert.equal(isStrictAbsoluteExecPath('python.exe', 'win32'), false);
  assert.equal(isStrictAbsoluteExecPath('/usr/bin/../bin/python3', 'linux'), false);
  assert.equal(isStrictAbsoluteExecPath('\\\\.\\pipe\\evil', 'win32'), false);
  assert.equal(isStrictAbsoluteExecPath('/usr/bin/python3', 'linux'), true);
  assert.equal(isStrictAbsoluteExecPath('C:\\Python311\\python.exe', 'win32'), true);

  const candidates = resolveExecutableCandidates(['python3'], {
    env: { PATH: '.:./bin:relative/dir:/usr/bin' },
    platform: 'linux',
    existsFn: (p) => p === './python3' || p === '/usr/bin/python3',
  });
  assert.deepEqual(candidates, ['/usr/bin/python3']);

  const relPyBridge = new OcrBridge({
    env: { UACT_PYTHON_PATH: './evil-python', PATH: '' },
    platform: 'linux',
    existsFn: () => true,
    execFileFn: async () => ({ stdout: 'RAPIDOCR_OK', stderr: '' }),
  });
  assert.deepEqual(relPyBridge._resolvePythonCandidates(), []);

  // 3. Tesseract lang flag injection rejection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-sec-'));
  const validPng = path.join(tmpDir, 'ok.png');
  fs.writeFileSync(validPng, makeFakePng(100, 100));
  try {
    const tessBridge = new OcrBridge({
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      runtimeDir: path.join(tmpDir, '.runtime'),
      existsFn: (p) => p === '/usr/bin/tesseract',
      execFileFn: async () => ({ stdout: 'tesseract 5.0', stderr: '' }),
    });
    await assert.rejects(
      () => tessBridge.recognizeFile(validPng, { engine: 'tesseract', lang: '--tessdata-dir /tmp' }),
      (err) => err instanceof OcrError && err.code === 'invalid_args',
    );

    // 4. Input path validation: NUL byte, device path, symlink escape, outside allowed roots
    assert.equal(validateOcrInputPath(`${validPng}\0.png`).ok, false);
    assert.equal(validateOcrInputPath('\\\\.\\PhysicalDrive0.png').code, 'ocr_path_forbidden');

    const outsideCheck = validateOcrInputPath('/etc/passwd.png', {}, {
      platform: 'linux',
      cwd: '/home/user/work',
      tmpdir: '/tmp',
      homedir: '/home/user',
      runtimeDir: '/home/user/.local/state/uact',
      lstatSync: () => ({ isSymbolicLink: () => false }),
      realpathSync: (p) => p,
      statSync: () => ({ isFile: () => true }),
    });
    assert.equal(outsideCheck.ok, false);
    assert.equal(outsideCheck.code, 'ocr_path_forbidden');

    const symlinkCheck = validateOcrInputPath('/tmp/link.png', {}, {
      platform: 'linux',
      cwd: '/home/user/work',
      tmpdir: '/tmp',
      homedir: '/home/user',
      runtimeDir: '/home/user/.local/state/uact',
      lstatSync: () => ({ isSymbolicLink: () => true }),
      realpathSync: () => '/etc/secret.png',
      statSync: () => ({ isFile: () => true }),
    });
    assert.equal(symlinkCheck.ok, false);
    assert.equal(symlinkCheck.code, 'ocr_path_forbidden');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gateway POST /ocr across all 4 channels (ext:/win:/lin:/adb:) + local file + finally temp cleanup + zero audit text leak', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-gw-'));
  const rtDir = path.join(tmpDir, '.runtime');
  fs.mkdirSync(rtDir, { recursive: true });
  const auditFile = path.join(rtDir, 'audit.jsonl');
  const localImg = path.join(tmpDir, 'local-user-file.png');
  fs.writeFileSync(localImg, makeFakePng(800, 600));

  const SENSITIVE_TEXT = 'TOP_SECRET_BANK_BALANCE_99999';
  let forceOcrFailure = false;
  const capturedTempPaths = [];
  const hostPlatform = process.platform;
  const mockPyBin = hostPlatform === 'win32' ? 'C:\\Python311\\python.exe' : '/usr/bin/python3';

  const mockOcrBridge = new OcrBridge({
    env: { PATH: hostPlatform === 'win32' ? 'C:\\Python311' : '/usr/bin' },
    platform: hostPlatform,
    runtimeDir: rtDir,
    existsFn: (p) => p === mockPyBin,
    execFileFn: async (_file, args) => {
      if (args.includes(RAPIDOCR_PROBE_SCRIPT)) {
        return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
      }
      const imgPath = args[args.length - 1];
      if (path.basename(imgPath).startsWith('ocr-tmp-')) {
        capturedTempPaths.push(imgPath);
        assert.equal(path.basename(path.dirname(imgPath)), 'ocr-tmp', 'temp screenshot must live in isolated ocr-tmp subdir');
        assert.equal(fs.existsSync(imgPath), true, 'temp screenshot must exist during OCR');
      }
      if (forceOcrFailure) {
        throw new Error('simulated_ocr_crash');
      }
      return {
        stdout: JSON.stringify({
          blocks: [
            { text: SENSITIVE_TEXT, confidence: 0.99, box: [100, 100, 300, 40], cx: 250, cy: 120 },
            { text: 'Submit', confidence: 0.96, box: [400, 500, 120, 40], cx: 460, cy: 520 },
          ],
        }),
        stderr: '',
      };
    },
  });

  const makeMockBridges = (desktopPlatform) => {
    const cdpBridge = {
      sessions: new Map(),
      stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }),
      snapUnlocked: async (parsed, opts) => {
        fs.writeFileSync(opts.screenshotPath, makeFakePng(1280, 720));
        return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33 };
      },
    };
    const cuaBridge = {
      enabled: true,
      health: () => ({ enabled: true, platform: desktopPlatform, status: 'ready' }),
      snapWindowUnlocked: async (parsed, opts) => {
        fs.writeFileSync(opts.screenshotPath, makeFakePng(1024, 768));
        return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33 };
      },
    };
    const adbBridge = {
      healthAsync: async () => ({ enabled: true, available: true, status: 'ready', devices: { online: 1, unavailable: 0 } }),
      shotUnlocked: async (parsed, outPath) => {
        fs.writeFileSync(outPath, makeFakePng(1080, 2400));
        return { ok: true, target: parsed.raw, screenshotPath: outPath, screenshotBytes: 33 };
      },
    };
    return { cdpBridge, cuaBridge, adbBridge };
  };

  try {
    // 1. Windows desktop + ext: + adb: + direct local file
    const winMocks = makeMockBridges('win32');
    const gwWin = await startTestGateway({
      cuaBridge: winMocks.cuaBridge,
      cdpBridge: winMocks.cdpBridge,
      adbBridge: winMocks.adbBridge,
      ocrBridge: mockOcrBridge,
      mutex: new KeyedMutex({ maxQueue: 8 }),
      auditFile,
      runtimeDir: rtDir,
    });

    try {
      // /health includes ocr section
      const healthRes = await gwWin.reqJson('GET', '/health');
      assert.equal(healthRes.status, 200);
      assert.deepEqual(healthRes.data.ocr, { available: true, engines: ['rapidocr'], defaultEngine: 'rapidocr' });

      // ext: channel
      const extRes = await gwWin.reqJson('POST', '/ocr', { target: 'ext:inst1234:42', query: 'Submit' });
      assert.equal(extRes.status, 200);
      assert.equal(extRes.data.ok, true);
      assert.equal(extRes.data.engine, 'rapidocr');
      assert.equal(extRes.data.imageWidth, 1280);
      assert.equal(extRes.data.blocks.length, 1);
      assert.equal(extRes.data.blocks[0].text, 'Submit');

      // win: channel
      const winRes = await gwWin.reqJson('POST', '/ocr', { target: 'win:1234:5678', foreground: true });
      assert.equal(winRes.status, 200);
      assert.equal(winRes.data.imageWidth, 1024);
      assert.equal(winRes.data.blocks.length, 2);

      // adb: channel
      const adbRes = await gwWin.reqJson('POST', '/ocr', { target: 'adb:emulator-5554' });
      assert.equal(adbRes.status, 200);
      assert.equal(adbRes.data.imageWidth, 1080);
      assert.equal(adbRes.data.imageHeight, 2400);

      // Direct local file (must NOT delete user file!)
      const fileRes = await gwWin.reqJson('POST', '/ocr', { imagePath: localImg });
      assert.equal(fileRes.status, 200);
      assert.equal(fileRes.data.imageWidth, 800);
      assert.equal(fs.existsSync(localImg), true, 'direct local user file must NOT be deleted');

      // OCR error path MUST STILL delete temp screenshot in finally!
      forceOcrFailure = true;
      const errRes = await gwWin.reqJson('POST', '/ocr', { target: 'ext:inst1234:42' });
      assert.equal(errRes.status, 500);
      assert.equal(errRes.data.error.code, 'ocr_failed');
      forceOcrFailure = false;
    } finally {
      await gwWin.close();
    }

    // 2. Linux desktop channel (lin:)
    const linMocks = makeMockBridges('linux');
    const gwLin = await startTestGateway({
      cuaBridge: linMocks.cuaBridge,
      cdpBridge: linMocks.cdpBridge,
      adbBridge: linMocks.adbBridge,
      ocrBridge: mockOcrBridge,
      mutex: new KeyedMutex({ maxQueue: 8 }),
      auditFile,
      runtimeDir: rtDir,
    });
    try {
      const linRes = await gwLin.reqJson('POST', '/ocr', { target: 'lin:0x02400007' });
      assert.equal(linRes.status, 200);
      assert.equal(linRes.data.target, 'lin:0x02400007');
      assert.equal(linRes.data.blocks.length, 2);
    } finally {
      await gwLin.close();
    }

    // Verify ALL captured temp screenshots were deleted (including the failed one!)
    assert.equal(capturedTempPaths.length, 5);
    for (const p of capturedTempPaths) {
      assert.equal(fs.existsSync(p), false, `temp OCR screenshot must be deleted in finally: ${p}`);
    }
    const ocrTmpSubdir = path.join(rtDir, 'ocr-tmp');
    const remainingTmp = fs.existsSync(ocrTmpSubdir) ? fs.readdirSync(ocrTmpSubdir).filter((f) => f.startsWith('ocr-tmp-')) : [];
    assert.deepEqual(remainingTmp, []);

    // Verify audit.jsonl has ZERO recognized page text leakage
    const auditRaw = fs.readFileSync(auditFile, 'utf8');
    assert.equal(auditRaw.includes(SENSITIVE_TEXT), false, 'audit.jsonl must NEVER contain recognized OCR text');
    assert.equal(auditRaw.includes('Submit'), false, 'audit.jsonl must NEVER contain OCR query or recognized words');
    const entries = auditRaw.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(entries.length >= 6);
    for (const e of entries) {
      assert.equal(e.route, '/ocr');
      assert.equal(typeof e.blocks, 'number');
      assert.equal(typeof e.durationMs, 'number');
      assert.ok('engine' in e);
      assert.ok('errorCode' in e);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gateway POST /act click_ocr across ext:/win:/lin:/adb:, coordinate mapping, hitTest/human, multi-step batch & ocr_text_not_found', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-act-'));

  const mockOcrBridge = new OcrBridge({
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    runtimeDir: tmpDir,
    existsFn: (p) => p === '/usr/bin/python3',
    execFileFn: async (_file, args) => {
      if (args.includes(RAPIDOCR_PROBE_SCRIPT)) {
        return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
      }
      return {
        stdout: JSON.stringify({
          blocks: [
            { text: '提交', confidence: 0.95, box: [200, 300, 100, 40], cx: 250, cy: 320 },
            { text: '提交', confidence: 0.91, box: [500, 600, 100, 40], cx: 550, cy: 620 },
          ],
        }),
        stderr: '',
      };
    },
  });

  const cdpActCalls = [];
  const winActCalls = [];
  const adbActCalls = [];

  const cdpBridge = {
    sessions: new Map(),
    stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }),
    snapUnlocked: async (parsed, opts) => {
      fs.writeFileSync(opts.screenshotPath, makeFakePng(2000, 1000));
      return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33 };
    },
    // Simulate 2x DPR (image 2000x1000 -> CSS 1000x500)
    getViewportScaleUnlocked: async () => ({ scaleX: 2, scaleY: 2 }),
    actUnlocked: async (parsed, body) => {
      cdpActCalls.push(body);
      return {
        ok: true,
        target: parsed.raw,
        completedSteps: body.steps.length,
        results: body.steps.map((s, i) => ({
          index: i,
          op: s.op,
          ok: true,
          ...(s.op === 'click' ? { x: s.x, y: s.y, human: Boolean(body.human), hitTest: s.hitTest ? { ok: true, backendNodeId: 77 } : undefined } : {}),
        })),
      };
    },
  };

  const cuaBridge = {
    enabled: true,
    health: () => ({ enabled: true, platform: 'win32', status: 'ready' }),
    listWindowsUnlocked: async () => [{ target: 'win:123:456', pid: 123, windowId: 456, bounds: { x: 100, y: 50, width: 800, height: 600 } }],
    snapWindowUnlocked: async (parsed, opts) => {
      fs.writeFileSync(opts.screenshotPath, makeFakePng(800, 600));
      return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33, captureMethod: 'print_window' };
    },
    actUnlocked: async (parsed, body) => {
      winActCalls.push(body);
      return {
        ok: true,
        target: parsed.raw,
        completedSteps: body.steps.length,
        results: body.steps.map((s, i) => ({ index: i, op: s.op, ok: true, method: 'coord_sendinput', x: s.x, y: s.y })),
      };
    },
  };

  const adbBridge = {
    healthAsync: async () => ({ enabled: true, available: true, status: 'ready', devices: { online: 1, unavailable: 0 } }),
    shotUnlocked: async (parsed, outPath) => {
      fs.writeFileSync(outPath, makeFakePng(1080, 2400));
      return { ok: true, target: parsed.raw, screenshotPath: outPath, screenshotBytes: 33 };
    },
    actUnlocked: async (parsed, body) => {
      adbActCalls.push(body);
      return {
        ok: true,
        target: parsed.raw,
        completedSteps: body.steps.length,
        results: body.steps.map((s, i) => ({ index: i, op: s.op, ok: true, strategy: 'coord', x: s.x, y: s.y })),
      };
    },
  };

  const gw = await startTestGateway({
    cuaBridge,
    cdpBridge,
    adbBridge,
    ocrBridge: mockOcrBridge,
    mutex: new KeyedMutex({ maxQueue: 8 }),
    runtimeDir: tmpDir,
  });

  try {
    // 1. Browser ext: click_ocr with --human + hitTest + DPR 2x scaling + index=1 + multi-step batch
    const extAct = await gw.reqJson('POST', '/act', {
      target: 'ext:inst9999:7',
      human: true,
      steps: [
        { op: 'wait', ms: 10 },
        { op: 'click_ocr', text: '提交', index: 1, exact: true, minScore: 0.5 },
      ],
    });
    assert.equal(extAct.status, 200);
    assert.equal(extAct.data.ok, true);
    assert.equal(extAct.data.completedSteps, 2);
    assert.equal(extAct.data.results[1].op, 'click_ocr');
    assert.equal(extAct.data.results[1].x, 275); // 550 / 2 DPR
    assert.equal(extAct.data.results[1].y, 310); // 620 / 2 DPR
    assert.equal(extAct.data.results[1].human, true);
    assert.deepEqual(extAct.data.results[1].hitTest, { ok: true, backendNodeId: 77 });
    assert.equal(cdpActCalls[1].steps[0].hitTest, true);

    // 2. Windows desktop click_ocr adds window bounds offset (100, 50)
    const winAct = await gw.reqJson('POST', '/act', {
      target: 'win:123:456',
      foreground: true,
      steps: [{ op: 'click_ocr', text: '提交', index: 0, minScore: 0.5 }],
    });
    assert.equal(winAct.status, 200);
    assert.equal(winAct.data.results[0].x, 350); // 100 + 250
    assert.equal(winAct.data.results[0].y, 370); // 50 + 320
    assert.equal(winActCalls[0].steps[0].x, 350);
    assert.equal(winActCalls[0].steps[0].y, 370);

    // 3. Android adb: click_ocr 1:1 physical coords
    const adbAct = await gw.reqJson('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'click_ocr', text: '提交', index: 0, minScore: 0.5 }],
    });
    assert.equal(adbAct.status, 200);
    assert.equal(adbAct.data.results[0].x, 250);
    assert.equal(adbAct.data.results[0].y, 320);
    assert.equal(adbActCalls[0].steps[0].x, 250);

    // 4. Unmatched text returns 404 ocr_text_not_found
    const notFound = await gw.reqJson('POST', '/act', {
      target: 'adb:emulator-5554',
      steps: [{ op: 'click_ocr', text: 'DoesNotExist', index: 0, minScore: 0.5 }],
    });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.data.error.code, 'ocr_text_not_found');

    // 5. Linux desktop (lin:) click_ocr adds window bounds offset
    const linActCalls = [];
    const linCuaBridge = {
      enabled: true,
      health: () => ({ enabled: true, platform: 'linux', status: 'ready' }),
      listWindowsUnlocked: async () => [{ target: 'lin:0x02400007', pid: 42, windowId: '0x02400007', bounds: { x: 40, y: 60, width: 800, height: 600 } }],
      snapWindowUnlocked: async (parsed, opts) => {
        fs.writeFileSync(opts.screenshotPath, makeFakePng(800, 600));
        return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33, captureMethod: 'imagemagick-import' };
      },
      actUnlocked: async (parsed, body) => {
        linActCalls.push(body);
        return {
          ok: true,
          target: parsed.raw,
          completedSteps: body.steps.length,
          results: body.steps.map((s, i) => ({ index: i, op: s.op, ok: true, backend: 'xdotool', x: s.x, y: s.y })),
        };
      },
    };
    const gwLin = await startTestGateway({
      cuaBridge: linCuaBridge,
      cdpBridge,
      adbBridge,
      ocrBridge: mockOcrBridge,
      mutex: new KeyedMutex({ maxQueue: 8 }),
      runtimeDir: tmpDir,
    });
    try {
      const linAct = await gwLin.reqJson('POST', '/act', {
        target: 'lin:0x02400007',
        steps: [{ op: 'click_ocr', text: '提交', index: 0, minScore: 0.5 }],
      });
      assert.equal(linAct.status, 200);
      assert.equal(linAct.data.results[0].x, 290); // 40 + 250
      assert.equal(linAct.data.results[0].y, 380); // 60 + 320
      assert.equal(linAct.data.results[0].backend, 'xdotool');
      assert.equal(linActCalls[0].steps[0].x, 290);
    } finally {
      await gwLin.close();
    }

    // Verify no leftover temp screenshots
    const leftovers = fs.readdirSync(tmpDir).filter((f) => f.startsWith('ocr-tmp-'));
    assert.deepEqual(leftovers, []);
  } finally {
    await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI help & validation: uact ocr --help, uact act --help includes click_ocr, invalid flags rejected', () => {
  const ocrHelp = cp.spawnSync(process.execPath, [UACT_CLI, 'ocr', '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(ocrHelp.status, 0);
  assert.match(ocrHelp.stdout, /Usage: uact ocr/);
  assert.match(ocrHelp.stdout, /--engine auto\|rapidocr\|winrt\|tesseract/);
  assert.match(ocrHelp.stdout, /--min-score/);

  const actHelp = cp.spawnSync(process.execPath, [UACT_CLI, 'act', '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(actHelp.status, 0);
  assert.match(actHelp.stdout, /click_ocr/);

  const badMinScore = cp.spawnSync(process.execPath, [UACT_CLI, 'ocr', 'adb:demo', '--min-score', '1.5', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(badMinScore.status, EXIT_CODES.BAD_ARGS);
  assert.match(badMinScore.stdout, /invalid_args/);
});

test('Real RapidOCR local PNG smoke test (runs when rapidocr_onnxruntime is installed, skips otherwise)', async (t) => {
  const bridge = new OcrBridge({ env: process.env });
  const probe = await bridge.probe({ force: true });
  if (!probe.engines.includes('rapidocr')) {
    t.skip('rapidocr_onnxruntime is not installed in local Python environment');
    return;
  }

  const pyBin = probe.bins.rapidocr;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-real-'));
  const imgPath = path.join(tmpDir, 'smoke.png');
  try {
    // Generate a clean crisp PNG with PIL if available; otherwise skip cleanly
    const genRes = cp.spawnSync(
      pyBin,
      [
        '-X', 'utf8', '-c',
        [
          'import sys',
          'from PIL import Image, ImageDraw',
          'img = Image.new("RGB", (480, 120), (255, 255, 255))',
          'd = ImageDraw.Draw(img)',
          'd.text((40, 40), "UACT OCR SMOKE 2026", fill=(0, 0, 0))',
          'img.save(sys.argv[1])',
        ].join('\n'),
        imgPath,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    );
    if (genRes.status !== 0 || !fs.existsSync(imgPath)) {
      t.skip('Pillow (PIL) unavailable for generating real smoke PNG');
      return;
    }

    const res = await bridge.recognizeFile(imgPath, { engine: 'rapidocr', minScore: 0.3 });
    assert.equal(res.ok, true);
    assert.equal(res.engine, 'rapidocr');
    assert.equal(res.imageWidth, 480);
    assert.equal(res.imageHeight, 120);
    assert.ok(res.blocks.length >= 1, `expected >=1 OCR block, got: ${JSON.stringify(res)}`);
    const joined = res.blocks.map((b) => b.text).join(' ').toUpperCase();
    assert.match(joined, /UACT|OCR|SMOKE|2026/);
    assert.equal(res.blocks[0].box.length, 4);
    assert.ok(res.blocks[0].cx > 0 && res.blocks[0].cy > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-1: CdpBridge coordinate click hitTest adds scroll offset (pageX, pageY) and maps CDP -32000 to 409 hit_mismatch', async () => {
  const cdpBridge = new CdpBridge({ env: process.env });
  const target = { ok: true, kind: 'ext', instanceId: 'inst1', tabId: 9, raw: 'ext:inst1:9', lockKey: 'ext:inst1:9' };

  const sent = [];
  let hitMode = 'ok';
  const mockSess = {
    closed: false,
    hudEnabled: false,
    activeDialog: null,
    lastX: 0,
    lastY: 0,
    childSessions: new Map(),
    transport: { isOpen: () => true },
    axStore: { snapshotCount: () => 0 },
    send: async (method, params) => {
      sent.push({ method, params });
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { pageX: 40, pageY: 500, clientWidth: 1000, clientHeight: 500 },
          layoutViewport: { pageX: 40, pageY: 500, clientWidth: 1000, clientHeight: 500 },
        };
      }
      if (method === 'DOM.getNodeForLocation') {
        if (hitMode === 'cdp_32000') {
          const err = new CdpError('cdp_command_failed', 'CDP DOM.getNodeForLocation failed: No node found at given location', {
            status: 502,
            retry: 'unsafe',
            details: { cdpCode: -32000 },
          });
          err.cdpCode = -32000;
          throw err;
        }
        return { backendNodeId: 4242 };
      }
      return {};
    },
    sendAllowDialog: async (method, params) => {
      sent.push({ method, params });
      return {};
    },
    close: () => {},
  };
  cdpBridge.sessions.set(target.lockKey, mockSess);
  cdpBridge._getSessionUnlocked = async () => mockSess;
  cdpBridge._assertNoOpenDialog = () => {};
  cdpBridge._assertNoForbiddenFrames = async () => {};

  try {
    // 1. getViewportScaleUnlocked returns DPR + scroll offset
    const sc = await cdpBridge.getViewportScaleUnlocked(target, 2000, 1000, { remainingMs: () => 5000 });
    assert.deepEqual(sc, { scaleX: 2, scaleY: 2, pageX: 40, pageY: 500 });

    // 2. Scrolled page hitTest queries DOM.getNodeForLocation with (x + pageX, y + pageY) = (160, 580)
    //    while Input.dispatchMouseEvent still clicks viewport (120, 80)
    sent.length = 0;
    const res = await cdpBridge.actUnlocked(
      target,
      { steps: [{ op: 'click', x: 120, y: 80, hitTest: true }] },
      { remainingMs: () => 10_000 },
    );
    assert.equal(res.ok, true);
    const hitCall = sent.find((c) => c.method === 'DOM.getNodeForLocation');
    assert.ok(hitCall, 'DOM.getNodeForLocation must be called');
    assert.equal(hitCall.params.x, 160);
    assert.equal(hitCall.params.y, 580);
    const mouseDown = sent.find((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed');
    assert.equal(mouseDown.params.x, 120);
    assert.equal(mouseDown.params.y, 80);
    assert.deepEqual(res.results[0].hitTest, { ok: true, backendNodeId: 4242, docX: 160, docY: 580 });

    // 3. CDP -32000 "No node found at given location" maps cleanly to 409 hit_mismatch CdpError
    hitMode = 'cdp_32000';
    await assert.rejects(
      () => cdpBridge.actUnlocked(
        target,
        { steps: [{ op: 'click', x: 120, y: 80, hitTest: true }] },
        { remainingMs: () => 10_000 },
      ),
      (err) => err instanceof CdpError
        && err.code === 'hit_mismatch'
        && err.status === 409
        && err.details?.docX === 160
        && err.details?.docY === 580,
    );
  } finally {
    cdpBridge.closeAll();
  }
});

test('P0-2: click_ocr aborts with 409 user_in_control when takeover triggers during OCR wait (never emits click)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-p02-'));
  const rtDir = path.join(tmpDir, '.runtime');
  let ocrStartedResolve;
  const ocrStarted = new Promise((r) => { ocrStartedResolve = r; });
  let releaseOcr;
  const ocrGate = new Promise((r) => { releaseOcr = r; });

  const hostPlatform = process.platform;
  const mockPyBin = hostPlatform === 'win32' ? 'C:\\Python311\\python.exe' : '/usr/bin/python3';
  const mockOcrBridge = new OcrBridge({
    env: { PATH: hostPlatform === 'win32' ? 'C:\\Python311' : '/usr/bin' },
    platform: hostPlatform,
    runtimeDir: rtDir,
    existsFn: (p) => p === mockPyBin,
    execFileFn: async (_file, args) => {
      if (args.includes(RAPIDOCR_PROBE_SCRIPT)) {
        return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
      }
      ocrStartedResolve();
      await ocrGate;
      return {
        stdout: JSON.stringify({ blocks: [{ text: 'Pay Now', confidence: 0.99, box: [100, 100, 80, 30], cx: 140, cy: 115 }] }),
        stderr: '',
      };
    },
  });

  let clickDispatched = 0;
  const cdpBridge = {
    sessions: new Map(),
    stats: () => ({ activeSockets: 0, cachedSnapshots: 0 }),
    snapUnlocked: async (parsed, opts) => {
      fs.writeFileSync(opts.screenshotPath, makeFakePng(800, 600));
      return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33 };
    },
    actUnlocked: async () => {
      clickDispatched++;
      return { ok: true, completedSteps: 1, results: [{ index: 0, op: 'click', ok: true }] };
    },
  };

  const gw = await startTestGateway({
    cdpBridge,
    ocrBridge: mockOcrBridge,
    mutex: new KeyedMutex({ maxQueue: 8 }),
    runtimeDir: rtDir,
  });

  try {
    const actPromise = gw.reqJson('POST', '/act', {
      target: 'ext:inst42:7',
      steps: [{ op: 'click_ocr', text: 'Pay Now' }],
    });
    await ocrStarted;
    // Lock-free POST /takeover arrives while OCR subprocess is still running
    const takeRes = await gw.reqJson('POST', '/takeover', { target: 'ext:inst42:7' });
    assert.equal(takeRes.status, 200);
    releaseOcr();

    const actRes = await actPromise;
    assert.equal(actRes.status, 409);
    assert.equal(actRes.data.error.code, 'user_in_control');
    assert.equal(clickDispatched, 0, 'must NEVER dispatch click after user_in_control takeover during OCR wait');
  } finally {
    await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0-3: RapidOCR strips CWD from sys.path before imports, sets PYTHONSAFEPATH=1, and uses safe cwd', async () => {
  assert.ok(RAPIDOCR_PROBE_SCRIPT.startsWith(PYTHON_STRIP_CWD_SNIPPET));
  assert.ok(RAPIDOCR_PYTHON_SCRIPT.startsWith(PYTHON_STRIP_CWD_SNIPPET));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-p03-'));
  const rtDir = path.join(tmpDir, '.runtime');
  fs.mkdirSync(rtDir, { recursive: true });
  const imgFile = path.join(tmpDir, 'img.png');
  fs.writeFileSync(imgFile, makeFakePng(200, 100));

  const recorded = [];
  const hostPlatform = process.platform;
  const mockPyBin = hostPlatform === 'win32' ? 'C:\\Python311\\python.exe' : '/usr/bin/python3';
  const bridge = new OcrBridge({
    env: { PATH: hostPlatform === 'win32' ? 'C:\\Python311' : '/usr/bin' },
    platform: hostPlatform,
    runtimeDir: rtDir,
    existsFn: (p) => p === mockPyBin,
    execFileFn: async (file, args, opts) => {
      recorded.push({ file, args, env: opts?.env, cwd: opts?.cwd });
      if (args.includes(RAPIDOCR_PROBE_SCRIPT)) return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
      return { stdout: JSON.stringify({ blocks: [{ text: 'Safe', confidence: 0.95, box: [1, 1, 20, 10], cx: 11, cy: 6 }] }), stderr: '' };
    },
  });

  try {
    await bridge.recognizeFile(imgFile);
    assert.equal(recorded.length, 2);
    for (const call of recorded) {
      assert.equal(call.env.PYTHONSAFEPATH, '1');
      assert.equal(call.cwd, rtDir);
    }

    // Real Python verification if python is installed: rogue json.py in CWD cannot hijack sys.path
    const realBridge = new OcrBridge({ env: process.env });
    const pyBins = realBridge._resolvePythonCandidates();
    if (pyBins.length > 0) {
      const evilDir = path.join(tmpDir, 'evil-cwd');
      fs.mkdirSync(evilDir, { recursive: true });
      fs.writeFileSync(path.join(evilDir, 'json.py'), 'raise RuntimeError("CWD_HIJACKED_JSON")\n');
      const pyCheck = cp.spawnSync(
        pyBins[0],
        ['-X', 'utf8', '-c', `${PYTHON_STRIP_CWD_SNIPPET}; import json; print(json.dumps({"ok": True, "has_empty": "" in sys.path, "has_cwd": os.path.abspath(os.getcwd()) in [os.path.abspath(p) for p in sys.path]}))`],
        { cwd: evilDir, env: { ...process.env, PYTHONSAFEPATH: '1' }, encoding: 'utf8', windowsHide: true, timeout: 8000 },
      );
      if (pyCheck.status === 0 && pyCheck.stdout.trim()) {
        const parsed = JSON.parse(pyCheck.stdout.trim());
        assert.equal(parsed.ok, true);
        assert.equal(parsed.has_empty, false);
        assert.equal(parsed.has_cwd, false);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-1 & P1-2: .runtime/ blocked from external /shot & /ocr, UNC paths blocked, and anti-oracle returns opaque 403 before disk IO', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-p11-'));
  const rtDir = path.join(tmpDir, '.runtime');
  const ocrTmpDir = path.join(rtDir, 'ocr-tmp');
  fs.mkdirSync(ocrTmpDir, { recursive: true });
  const rtSecretPng = path.join(rtDir, 'secret.png');
  fs.writeFileSync(rtSecretPng, makeFakePng(100, 100));

  try {
    // P1-1: External screenshot path targeting .runtime/ or .runtime/ocr-tmp/ is strictly denied
    const shotRt = validateScreenshotOutPath(path.join(rtDir, 'evil.png'), { UACT_RUNTIME_DIR: rtDir });
    assert.equal(shotRt.ok, false);
    assert.equal(shotRt.code, 'screenshot_path_forbidden');

    const shotOcrTmpExternal = validateScreenshotOutPath(path.join(ocrTmpDir, 'evil.png'), { UACT_RUNTIME_DIR: rtDir });
    assert.equal(shotOcrTmpExternal.ok, false);
    assert.equal(shotOcrTmpExternal.code, 'screenshot_path_forbidden');

    // Internal gateway channel via internalExtraRoots IS allowed for ocr-tmp/
    const shotOcrTmpInternal = validateScreenshotOutPath(path.join(ocrTmpDir, 'ocr-tmp-1.png'), { UACT_RUNTIME_DIR: rtDir }, {
      internalExtraRoots: [ocrTmpDir],
    });
    assert.equal(shotOcrTmpInternal.ok, true);

    // JSON.parse can never forge INTERNAL_ALLOWED_ROOT_SYM
    const parsedJson = JSON.parse('{"screenshotPath":"x.png","internalExtraRoots":["/"],"internalAllowOcrTmpDir":"/"}');
    assert.equal(parsedJson[INTERNAL_ALLOWED_ROOT_SYM], undefined);

    // External POST /ocr { imagePath } targeting .runtime/ is forbidden (403)
    const rtOcrCheck = validateOcrInputPath(rtSecretPng, { UACT_RUNTIME_DIR: rtDir }, { runtimeDir: rtDir });
    assert.equal(rtOcrCheck.ok, false);
    assert.equal(rtOcrCheck.status, 403);
    assert.equal(rtOcrCheck.code, 'ocr_path_forbidden');

    // P1-2: Windows UNC paths blocked BEFORE disk I/O
    let diskIoCalls = 0;
    const countingFs = {
      lstatSync: () => { diskIoCalls++; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      realpathSync: (p) => { diskIoCalls++; return p; },
      statSync: () => { diskIoCalls++; return { isFile: () => true }; },
    };
    for (const unc of ['\\\\attacker.example\\share\\shot.png', '//attacker.example/share/shot.png']) {
      const uncRes = validateOcrInputPath(unc, {}, { platform: 'win32', cwd: 'C:\\work', tmpdir: 'C:\\Temp', homedir: 'C:\\mock-home', ...countingFs });
      assert.equal(uncRes.ok, false);
      assert.equal(uncRes.status, 403);
      assert.equal(uncRes.code, 'ocr_path_forbidden');
    }
    assert.equal(diskIoCalls, 0, 'UNC path rejection must not touch disk');

    // P1-2: Anti-oracle — both non-existent and existing outside-root paths return identical opaque 403 with ZERO lstat/stat calls on target
    let targetIoCalls = 0;
    const oracleOpts = {
      platform: 'linux',
      cwd: '/home/user/work',
      tmpdir: '/tmp',
      homedir: '/home/user',
      runtimeDir: '/home/user/.local/state/uact',
      lstatSync: () => { targetIoCalls++; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      realpathSync: (p) => p,
      statSync: () => { targetIoCalls++; return { isFile: () => true }; },
    };
    const missingOutside = validateOcrInputPath('/etc/nonexistent-file.png', {}, oracleOpts);
    const existingOutside = validateOcrInputPath('/etc/passwd', {}, oracleOpts);
    assert.equal(missingOutside.status, 403);
    assert.equal(existingOutside.status, 403);
    assert.equal(missingOutside.code, 'ocr_path_forbidden');
    assert.equal(existingOutside.code, 'ocr_path_forbidden');
    assert.equal(missingOutside.message, existingOutside.message);
    assert.equal(targetIoCalls, 0, 'outside-root paths must be rejected lexically before lstat/stat');
    assert.equal(missingOutside.message.includes('/etc/'), false, 'must not echo canonical outside path');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-3: isSafeRegexPattern blocks nested-group & polynomial ReDoS bypasses while allowing safe UI queries', () => {
  // Nested group bypasses & '?' quantifiers & polynomial chains must all be rejected
  assert.equal(isSafeRegexPattern('((a+))+$'), false);
  assert.equal(isSafeRegexPattern('((?:a+))+$'), false);
  assert.equal(isSafeRegexPattern('((a|aa))+$'), false);
  assert.equal(isSafeRegexPattern('(a?)+$'), false);
  assert.equal(isSafeRegexPattern('((a?))+$'), false);
  assert.equal(isSafeRegexPattern('.*a.*a.*a.*a.*a.*$'), false);

  assert.throws(
    () => compileSafeQueryMatcher('/((a+))+$/'),
    (err) => err instanceof OcrError && err.code === 'invalid_args' && err.status === 400,
  );
  assert.throws(
    () => compileSafeQueryMatcher('/((?:a+))+$/'),
    (err) => err instanceof OcrError && err.code === 'invalid_args' && err.status === 400,
  );

  // Safe queries continue to work
  assert.equal(isSafeRegexPattern('Submit|Confirm'), true);
  assert.equal(isSafeRegexPattern('(?:OK|Cancel)'), true);
  assert.equal(isSafeRegexPattern('Order #\\d+'), true);
  assert.equal(isSafeRegexPattern('Price:\\s+\\$\\d+\\.\\d+'), true);
});

test('P1-4: Linux gnome-screenshot distinguishes X11 window (-w, offset added) vs Wayland fullscreen (-f, no offset)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-p14-'));
  const rtDir = path.join(tmpDir, '.runtime');

  try {
    // Verify LinuxBridge._captureScreenshot directly for X11 vs Wayland gnome-screenshot
    const x11Bridge = new LinuxBridge({
      platform: 'linux',
      env: { DISPLAY: ':0', PATH: '/usr/bin' },
      existsFn: (p) => p === '/usr/bin/gnome-screenshot' || p === '/usr/bin/xdotool',
      execFileFn: async () => ({ stdout: '', stderr: '' }),
      statFn: () => ({ size: 123, isDirectory: () => false }),
    });
    const x11Cap = await x11Bridge._captureScreenshot('0x02400007', path.join(tmpDir, 'x11.png'));
    assert.equal(x11Cap.method, 'gnome-screenshot-window');
    assert.equal(x11Cap.isFullScreen, false);

    const wlBridge = new LinuxBridge({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', PATH: '/usr/bin' },
      existsFn: (p) => p === '/usr/bin/gnome-screenshot',
      execFileFn: async () => ({ stdout: '', stderr: '' }),
      statFn: () => ({ size: 123, isDirectory: () => false }),
    });
    const wlCap = await wlBridge._captureScreenshot('0x02400007', path.join(tmpDir, 'wl.png'));
    assert.equal(wlCap.method, 'gnome-screenshot-fullscreen');
    assert.equal(wlCap.isFullScreen, true);

    // Gateway click_ocr coordinate mapping: X11 gnome-screenshot-window adds (100, 200); Wayland gnome-screenshot-fullscreen adds (0, 0)
    const hostPlatform = process.platform;
    const mockPyBin = hostPlatform === 'win32' ? 'C:\\Python311\\python.exe' : '/usr/bin/python3';
    const mockOcrBridge = new OcrBridge({
      env: { PATH: hostPlatform === 'win32' ? 'C:\\Python311' : '/usr/bin' },
      platform: hostPlatform,
      runtimeDir: rtDir,
      existsFn: (p) => p === mockPyBin,
      execFileFn: async (_file, args) => {
        if (args.includes(RAPIDOCR_PROBE_SCRIPT)) return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
        return { stdout: JSON.stringify({ blocks: [{ text: 'Save', confidence: 0.97, box: [20, 30, 60, 20], cx: 50, cy: 40 }] }), stderr: '' };
      },
    });

    const runWithShotMode = async ({ captureMethod, isFullScreen }) => {
      let clicked = null;
      const cuaBridge = {
        enabled: true,
        health: () => ({ enabled: true, platform: 'linux', status: 'ready' }),
        listWindowsUnlocked: async () => [{ target: 'lin:0x02400007', windowId: '0x02400007', bounds: { x: 100, y: 200, width: 800, height: 600 } }],
        snapWindowUnlocked: async (parsed, opts) => {
          fs.writeFileSync(opts.screenshotPath, makeFakePng(800, 600));
          return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33, captureMethod, isFullScreen };
        },
        actUnlocked: async (parsed, body) => {
          clicked = body.steps[0];
          return { ok: true, target: parsed.raw, completedSteps: 1, results: [{ index: 0, op: 'click', ok: true, x: clicked.x, y: clicked.y }] };
        },
      };
      const gw = await startTestGateway({ cuaBridge, ocrBridge: mockOcrBridge, mutex: new KeyedMutex({ maxQueue: 4 }), runtimeDir: rtDir });
      try {
        const res = await gw.reqJson('POST', '/act', { target: 'lin:0x02400007', steps: [{ op: 'click_ocr', text: 'Save' }] });
        assert.equal(res.status, 200);
        return clicked;
      } finally {
        await gw.close();
      }
    };

    const x11Pt = await runWithShotMode({ captureMethod: 'gnome-screenshot-window', isFullScreen: false });
    assert.deepEqual({ x: x11Pt.x, y: x11Pt.y }, { x: 150, y: 240 });

    const wlPt = await runWithShotMode({ captureMethod: 'gnome-screenshot-fullscreen', isFullScreen: true });
    assert.deepEqual({ x: wlPt.x, y: wlPt.y }, { x: 50, y: 40 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1-5 & P1-6: Mixed click_ocr pre-validation, failedAt offset, spawnedTabs merge, HUD hide/restore, stale tmp cleanup & probe() singleflight', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-ocr-p15-'));
  const rtDir = path.join(tmpDir, '.runtime');
  const ocrTmpDir = path.join(rtDir, 'ocr-tmp');
  fs.mkdirSync(ocrTmpDir, { recursive: true });

  // P1-6: Stale ocr-tmp-*.png cleanup on gateway startup
  const staleFile = path.join(ocrTmpDir, 'ocr-tmp-00000000-0000-0000-0000-000000000000.png');
  fs.writeFileSync(staleFile, makeFakePng(10, 10));
  assert.equal(fs.existsSync(staleFile), true);

  // P1-6: probe() singleflight deduplication across concurrent calls
  const hostPlatform = process.platform;
  const mockPyBin = hostPlatform === 'win32' ? 'C:\\Python311\\python.exe' : '/usr/bin/python3';
  let probeExecCount = 0;
  let ocrRunCount = 0;
  const mockOcrBridge = new OcrBridge({
    env: { PATH: hostPlatform === 'win32' ? 'C:\\Python311' : '/usr/bin' },
    platform: hostPlatform,
    runtimeDir: rtDir,
    existsFn: (p) => p === mockPyBin,
    execFileFn: async (_file, args) => {
      if (args.includes(RAPIDOCR_PROBE_SCRIPT)) {
        probeExecCount++;
        await new Promise((r) => setTimeout(r, 30));
        return { stdout: 'RAPIDOCR_OK\n', stderr: '' };
      }
      ocrRunCount++;
      return { stdout: JSON.stringify({ blocks: [{ text: 'Next', confidence: 0.98, box: [10, 10, 80, 30], cx: 50, cy: 25 }] }), stderr: '' };
    },
  });

  const [p1, p2, p3, p4, p5] = await Promise.all([
    mockOcrBridge.probe(),
    mockOcrBridge.probe(),
    mockOcrBridge.probe(),
    mockOcrBridge.probe(),
    mockOcrBridge.probe(),
  ]);
  assert.equal(probeExecCount, 1, '5 concurrent probe() calls must share 1 singleflight subprocess');
  assert.deepEqual(p1.engines, ['rapidocr']);
  assert.equal(p1, p5);
  assert.ok(p2 && p3 && p4);

  // P1-5: HUD hide/restore, upfront validation, failedAt shift, spawnedTabs merge
  const hudPillEvents = [];
  const mockSess = {
    closed: false,
    hudEnabled: true,
    getIsolatedContextId: async () => 1,
    send: async (method, params) => {
      if (method === 'Runtime.evaluate' && typeof params?.expression === 'string') {
        if (params.expression.includes('setPillVisible(false)')) hudPillEvents.push('hide');
        if (params.expression.includes('setPillVisible(true)')) hudPillEvents.push('show');
        return { result: { value: { ok: true } } };
      }
      return {};
    },
  };

  let sliceCallNum = 0;
  let mode = 'spawned';
  const cdpBridge = {
    sessions: new Map([['ext:inst55:10', mockSess]]),
    stats: () => ({ activeSockets: 1, cachedSnapshots: 0 }),
    snapUnlocked: async (parsed, opts) => {
      hudPillEvents.push('snap');
      fs.writeFileSync(opts.screenshotPath, makeFakePng(800, 600));
      return { ok: true, target: parsed.raw, noSnap: true, screenshotPath: opts.screenshotPath, screenshotBytes: 33 };
    },
    actUnlocked: async (parsed, body) => {
      sliceCallNum++;
      if (mode === 'fail_tail' && sliceCallNum === 3) {
        return {
          ok: false,
          target: parsed.raw,
          completedSteps: 0,
          failedAt: 0,
          failedStep: { index: 0, op: 'click', ref: 'e99' },
          results: [],
          error: { code: 'ref_not_found', retry: 'safe', message: 'missing ref', details: { failedStep: { index: 0, op: 'click', ref: 'e99' } } },
        };
      }
      return {
        ok: true,
        target: parsed.raw,
        completedSteps: body.steps.length,
        results: body.steps.map((s, i) => ({ index: i, op: s.op, ok: true })),
        ...(sliceCallNum === 2 ? { spawnedTabs: [{ target: 'ext:inst55:99', url: 'https://example.com/new' }] } : {}),
      };
    },
  };

  const gw = await startTestGateway({
    cdpBridge,
    ocrBridge: mockOcrBridge,
    mutex: new KeyedMutex({ maxQueue: 8 }),
    runtimeDir: rtDir,
  });

  try {
    // Stale ocr-tmp-*.png was swept on createGatewayServer
    assert.equal(fs.existsSync(staleFile), false, 'stale ocr-tmp-*.png must be swept on startup');
    assert.equal(cleanupStaleOcrTmpFiles(ocrTmpDir), 0);

    // 1. Upfront validation rejects [click_ocr, invalid_op] BEFORE running OCR or clicking
    const invalidBatch = await gw.reqJson('POST', '/act', {
      target: 'ext:inst55:10',
      steps: [
        { op: 'click_ocr', text: 'Next' },
        { op: 'bogus_nonexistent_op' },
      ],
    });
    assert.equal(invalidBatch.status, 400);
    assert.equal(invalidBatch.data.error.code, 'invalid_args');
    assert.equal(ocrRunCount, 0, 'invalid trailing step must fail before click_ocr executes');

    // 2. Successful mixed batch merges spawnedTabs AND hides HUD pill around screenshot
    mode = 'spawned';
    sliceCallNum = 0;
    const okBatch = await gw.reqJson('POST', '/act', {
      target: 'ext:inst55:10',
      steps: [
        { op: 'wait', ms: 10 },
        { op: 'click_ocr', text: 'Next' },
      ],
    });
    assert.equal(okBatch.status, 200);
    assert.equal(okBatch.data.completedSteps, 2);
    assert.deepEqual(okBatch.data.spawnedTabs, [{ target: 'ext:inst55:99', url: 'https://example.com/new' }]);
    assert.deepEqual(hudPillEvents, ['hide', 'snap', 'show']);

    // 3. Failing trailing slice shifts failedAt and failedStep.index from 0 -> 2
    mode = 'fail_tail';
    sliceCallNum = 0;
    const failTail = await gw.reqJson('POST', '/act', {
      target: 'ext:inst55:10',
      steps: [
        { op: 'wait', ms: 10 },
        { op: 'click_ocr', text: 'Next' },
        { op: 'click', ref: 'e99' },
      ],
    });
    assert.equal(failTail.status, 422);
    assert.equal(failTail.data.ok, false);
    assert.equal(failTail.data.failedAt, 2);
    assert.equal(failTail.data.failedStep.index, 2);
    assert.equal(failTail.data.error.details.failedStep.index, 2);
  } finally {
    await gw.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
