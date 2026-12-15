import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_RESPONSE_BYTES,
  getUploadRoots,
  resolveRuntimeDir,
  truncateText,
} from './config.mjs';

export const OCR_ENGINES = Object.freeze(['rapidocr', 'winrt', 'tesseract']);
export const ALLOWED_OCR_EXTS = Object.freeze(new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']));
export const MAX_OCR_QUERY_LEN = 200;
export const MAX_OCR_REGEX_LEN = 120;
export const DEFAULT_OCR_MIN_SCORE = 0.3;
export const DEFAULT_OCR_MAX_BLOCKS = 200;
export const DEFAULT_OCR_TIMEOUT_MS = 20_000;
export const DEFAULT_HEALTH_CACHE_TTL_MS = 30_000;

export class OcrError extends Error {
  constructor(code, message, { status = 500, retry = 'safe', details = null } = {}) {
    super(message);
    this.name = 'OcrError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.details = details;
  }
}

export const PYTHON_STRIP_CWD_SNIPPET =
  'import sys, os; _cwd = os.path.abspath(os.getcwd()); sys.path = [p for p in sys.path if p not in ("", ".") and os.path.abspath(p) != _cwd]';

export const RAPIDOCR_PROBE_SCRIPT = `${PYTHON_STRIP_CWD_SNIPPET}; import rapidocr_onnxruntime; print("RAPIDOCR_OK")`;

export const RAPIDOCR_PYTHON_SCRIPT = [
  PYTHON_STRIP_CWD_SNIPPET,
  'import json',
  'from rapidocr_onnxruntime import RapidOCR',
  'img_path = sys.argv[1]',
  'engine = RapidOCR()',
  'res, _ = engine(img_path)',
  'blocks = []',
  'if res:',
  '    for item in res:',
  '        if not item or len(item) < 3:',
  '            continue',
  '        pts, text, score = item[0], item[1], item[2]',
  '        if not pts:',
  '            continue',
  '        xs = [float(p[0]) for p in pts]',
  '        ys = [float(p[1]) for p in pts]',
  '        min_x, max_x = min(xs), max(xs)',
  '        min_y, max_y = min(ys), max(ys)',
  '        bx = int(round(min_x))',
  '        by = int(round(min_y))',
  '        bw = max(1, int(round(max_x - min_x)))',
  '        bh = max(1, int(round(max_y - min_y)))',
  '        blocks.append({',
  '            "text": str(text),',
  '            "confidence": float(score),',
  '            "box": [bx, by, bw, bh],',
  '            "cx": int(round(bx + bw / 2.0)),',
  '            "cy": int(round(by + bh / 2.0)),',
  '        })',
  'print(json.dumps({"blocks": blocks}, ensure_ascii=True))',
].join('\n');

export const WINRT_PS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]',
  '[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]',
  '[void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]',
  '[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]',
  '[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]',
  '$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {',
  '  $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like "IAsyncOperation*" -and $_.IsGenericMethod',
  '})[0]',
  'if ($null -eq $asTaskGeneric) { throw "winrt_astask_unavailable" }',
  'function Await-WinRT($op, $resultType) {',
  '  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))',
  '  $task.Wait() | Out-Null',
  '  return $task.Result',
  '}',
  '$imgPath = [System.IO.Path]::GetFullPath($env:UACT_OCR_IMG)',
  '$langTag = $env:UACT_OCR_LANG_ARG',
  '$file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])',
  '$stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
  '$bitmap = $null',
  'try {',
  '  $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
  '  $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
  '  $engine = $null',
  '  if ($langTag -and $langTag.Trim().Length -gt 0) {',
  '    try {',
  '      $langObj = [Windows.Globalization.Language]::new($langTag.Trim())',
  '      if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($langObj)) {',
  '        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)',
  '      }',
  '    } catch {}',
  '  }',
  '  if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }',
  '  if ($null -eq $engine) { throw "winrt_no_language_pack" }',
  '  $ocrRes = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
  '  $blocks = New-Object System.Collections.ArrayList',
  '  foreach ($line in $ocrRes.Lines) {',
  '    $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity; $maxX = 0.0; $maxY = 0.0',
  '    foreach ($w in $line.Words) {',
  '      $r = $w.BoundingRect',
  '      if ($r.X -lt $minX) { $minX = $r.X }',
  '      if ($r.Y -lt $minY) { $minY = $r.Y }',
  '      if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }',
  '      if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }',
  '    }',
  '    if (-not [double]::IsInfinity($minX)) {',
  '      $bx = [int][Math]::Round($minX); $by = [int][Math]::Round($minY)',
  '      $bw = [int][Math]::Max(1, [Math]::Round($maxX - $minX)); $bh = [int][Math]::Max(1, [Math]::Round($maxY - $minY))',
  '      [void]$blocks.Add([ordered]@{ text = $line.Text; confidence = 1.0; box = @($bx, $by, $bw, $bh); cx = [int][Math]::Round($bx + $bw / 2.0); cy = [int][Math]::Round($by + $bh / 2.0) })',
  '    }',
  '  }',
  '  $out = [ordered]@{ imageWidth = [int]$bitmap.PixelWidth; imageHeight = [int]$bitmap.PixelHeight; blocks = @($blocks) }',
  '  Write-Output ($out | ConvertTo-Json -Compress -Depth 5)',
  '} finally {',
  '  if ($null -ne $bitmap) { $bitmap.Dispose() }',
  '  if ($null -ne $stream) { $stream.Dispose() }',
  '}',
].join('\n');

const WINRT_PROBE_PS_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]',
  '$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
  'if ($null -ne $eng) { Write-Output "WINRT_OK" } else { exit 2 }',
].join('\n');

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    cp.execFile(
      file,
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...options,
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout || '';
          err.stderr = stderr || '';
          return reject(err);
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      },
    );
  });
}

export function isStrictAbsoluteExecPath(p, platform = process.platform) {
  if (typeof p !== 'string') return false;
  const trimmed = p.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (/^\\\\[.?]\\/.test(trimmed)) return false;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(trimmed)) return false;
    const parts = trimmed.split(/[\\/]+/);
    if (parts.some((seg) => seg === '..')) return false;
    return true;
  }
  if (!path.posix.isAbsolute(trimmed)) return false;
  const parts = trimmed.split('/');
  if (parts.some((seg) => seg === '..')) return false;
  return true;
}

export function resolveExecutableCandidates(
  names,
  {
    env = process.env,
    platform = process.platform,
    extraDirs = [],
    existsFn = null,
    accessFn = fs.accessSync,
    statFn = fs.statSync,
  } = {},
) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = String(env?.PATH || env?.Path || '');
  const rawDirs = [...rawPath.split(pathSep), ...extraDirs];
  const useCustomExists = typeof existsFn === 'function' && existsFn !== fs.existsSync;

  const seenDirs = new Set();
  const seenFiles = new Set();
  const results = [];

  for (const rawDir of rawDirs) {
    const dir = String(rawDir || '').trim().replace(/^"(.*)"$/, '$1');
    // Strictly skip empty or relative PATH segments to prevent CWD hijacking
    if (!dir || !isStrictAbsoluteExecPath(dir, platform)) continue;
    const normDir = pathImpl.normalize(dir);
    const dirKey = platform === 'win32' ? normDir.toLowerCase() : normDir;
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);

    for (const rawName of names) {
      if (typeof rawName !== 'string' || !rawName.trim() || /[\\/\0]/.test(rawName)) continue;
      const full = pathImpl.join(normDir, rawName.trim());
      const fileKey = platform === 'win32' ? full.toLowerCase() : full;
      if (seenFiles.has(fileKey)) continue;

      if (useCustomExists) {
        if (existsFn(full)) {
          seenFiles.add(fileKey);
          results.push(full);
        }
        continue;
      }

      try {
        if (platform !== 'win32') {
          accessFn(full, fs.constants.X_OK);
        }
        const st = statFn(full);
        if (st && typeof st.isFile === 'function' ? st.isFile() : (st && !st.isDirectory?.())) {
          seenFiles.add(fileKey);
          results.push(full);
        }
      } catch {
        // Missing or not executable
      }
    }
  }

  return results;
}

export function validateOcrInputPath(
  rawPath,
  env = process.env,
  {
    platform = process.platform,
    cwd = process.cwd(),
    tmpdir = os.tmpdir(),
    homedir = os.homedir(),
    runtimeDir = null,
    realpathSync = fs.realpathSync,
    lstatSync = fs.lstatSync,
    statSync = fs.statSync,
  } = {},
) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, status: 400, code: 'invalid_args', message: 'imagePath must be a non-empty path string' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, status: 400, code: 'invalid_args', message: 'imagePath must not contain NUL bytes' };
  }
  const trimmed = rawPath.trim();
  if (/^\\\\[.?]\\/.test(trimmed)) {
    return { ok: false, status: 403, code: 'ocr_path_forbidden', message: 'OCR image path is not allowed' };
  }
  if (platform === 'win32' && /^(\\\\|\/\/)/.test(trimmed)) {
    return { ok: false, status: 403, code: 'ocr_path_forbidden', message: 'UNC network paths are forbidden for OCR' };
  }

  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const sep = pathImpl.sep;
  const resolved = pathImpl.resolve(cwd, trimmed);

  const canonicalizeRoot = (r) => {
    const abs = pathImpl.resolve(r);
    let real = abs;
    try {
      real = realpathSync(abs);
    } catch {}
    return platform === 'win32' ? real.toLowerCase() : real;
  };
  const lexicalRoot = (r) => {
    const abs = pathImpl.resolve(r);
    return platform === 'win32' ? abs.toLowerCase() : abs;
  };
  const isUnderRoot = (candidate, root) =>
    candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);

  const rawAllowedRoots = [
    ...getUploadRoots(env, { platform, realpathSync }),
    tmpdir,
    cwd,
    pathImpl.join(homedir, '.uact'),
  ];
  const allowedLexicalRoots = rawAllowedRoots.map(lexicalRoot);
  const allowedRealRoots = rawAllowedRoots.map(canonicalizeRoot);

  const rawRuntimeDir = runtimeDir || resolveRuntimeDir(null, env, { platform, homedirFn: () => homedir });
  const hasMatchingRuntimeDir =
    typeof rawRuntimeDir === 'string' && rawRuntimeDir.trim() && (platform === 'win32' || rawRuntimeDir.startsWith('/'));
  const deniedLexicalRuntime = hasMatchingRuntimeDir ? lexicalRoot(rawRuntimeDir) : null;
  const deniedRealRuntime = hasMatchingRuntimeDir ? canonicalizeRoot(rawRuntimeDir) : null;

  // Lexical allowed-root & denied-runtime pre-check BEFORE any lstat/realpath/stat disk I/O (eliminates 404/403 existence oracle)
  const normLex = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const lexInAllowed =
    allowedLexicalRoots.some((r) => isUnderRoot(normLex, r)) ||
    allowedRealRoots.some((r) => isUnderRoot(normLex, r));
  const lexInRuntime =
    (deniedLexicalRuntime && isUnderRoot(normLex, deniedLexicalRuntime)) ||
    (deniedRealRuntime && isUnderRoot(normLex, deniedRealRuntime));
  if (!lexInAllowed || lexInRuntime) {
    return {
      ok: false,
      status: 403,
      code: 'ocr_path_forbidden',
      message: 'OCR image path is outside allowed directories',
    };
  }

  const ext = pathImpl.extname(resolved).toLowerCase();
  if (!ALLOWED_OCR_EXTS.has(ext)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_args',
      message: `Unsupported OCR image extension "${ext || '(none)'}"; allowed: ${[...ALLOWED_OCR_EXTS].join(', ')}`,
    };
  }

  let lst;
  try {
    lst = lstatSync(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: false, status: 404, code: 'file_not_found', message: 'OCR image file not found' };
    }
    return { ok: false, status: 403, code: 'ocr_path_forbidden', message: 'OCR image path is not allowed' };
  }

  if (lst?.isSymbolicLink?.()) {
    return { ok: false, status: 403, code: 'ocr_path_forbidden', message: 'OCR image path must not be a symbolic link' };
  }

  let realPath;
  try {
    realPath = realpathSync(resolved);
  } catch {
    return { ok: false, status: 403, code: 'ocr_path_forbidden', message: 'OCR image path is not allowed' };
  }

  const normReal = platform === 'win32' ? realPath.toLowerCase() : realPath;
  const realInRuntime =
    (deniedRealRuntime && isUnderRoot(normReal, deniedRealRuntime)) ||
    (deniedLexicalRuntime && isUnderRoot(normReal, deniedLexicalRuntime));
  const realInAllowed = allowedRealRoots.some((root) => isUnderRoot(normReal, root));
  if (!realInAllowed || realInRuntime) {
    return {
      ok: false,
      status: 403,
      code: 'ocr_path_forbidden',
      message: 'OCR image path is outside allowed directories',
    };
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    return { ok: false, status: 404, code: 'file_not_found', message: 'OCR image file not found' };
  }
  if (!st?.isFile?.()) {
    return { ok: false, status: 400, code: 'invalid_args', message: 'OCR image path must be a regular file' };
  }

  return { ok: true, path: realPath, ext };
}

export function readImageDimensions(filePath, { openSync = fs.openSync, readSync = fs.readSync, closeSync = fs.closeSync } = {}) {
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(65536);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 10) return { width: 0, height: 0 };

    // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
    if (
      bytesRead >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
      };
    }

    // BMP: 42 4D
    if (bytesRead >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
      return {
        width: Math.abs(buf.readInt32LE(18)),
        height: Math.abs(buf.readInt32LE(22)),
      };
    }

    // WebP: RIFF....WEBP
    if (
      bytesRead >= 30 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && bytesRead >= 30) {
        return {
          width: buf.readUInt16LE(26) & 0x3fff,
          height: buf.readUInt16LE(28) & 0x3fff,
        };
      }
      if (chunk === 'VP8L' && bytesRead >= 25) {
        const bits = buf.readUInt32LE(21);
        return {
          width: (bits & 0x3fff) + 1,
          height: ((bits >> 14) & 0x3fff) + 1,
        };
      }
    }

    // JPEG: FF D8
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 8 < bytesRead) {
        if (buf[off] !== 0xff) {
          off++;
          continue;
        }
        while (off < bytesRead && buf[off] === 0xff) off++;
        if (off >= bytesRead) break;
        const marker = buf[off++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (off + 2 > bytesRead) break;
        const segLen = buf.readUInt16BE(off);
        if (segLen < 2 || off + segLen > bytesRead) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segLen >= 7) {
          return {
            height: buf.readUInt16BE(off + 3),
            width: buf.readUInt16BE(off + 5),
          };
        }
        off += segLen;
      }
    }
  } catch {
    return { width: 0, height: 0 };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
  return { width: 0, height: 0 };
}

export function isSafeRegexPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_OCR_REGEX_LEN) {
    return false;
  }
  // Disallow backreferences (\1..\9) and lookahead/lookbehind assertions
  if (/\\[1-9]/.test(pattern) || /\(\?[<=!]/.test(pattern)) {
    return false;
  }
  // Reject nested quantifiers such as (a+)+, ((a+))+$, ((?:a+))+$, (a|aa)+, (a?)+, and polynomial unbounded chains
  let groupDepth = 0;
  const groupHasQuantOrAlt = [];
  let inClass = false;
  let quantCount = 0;
  let unboundedQuantCount = 0;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      groupDepth++;
      if (groupDepth > 4) return false;
      groupHasQuantOrAlt.push(false);
      // Skip benign non-capturing prefix (?: so its '?' is not mistaken for a quantifier
      if (pattern[i + 1] === '?' && pattern[i + 2] === ':') {
        i += 2;
      }
      continue;
    }
    if (ch === ')') {
      if (groupDepth <= 0) return false;
      const hadInner = groupHasQuantOrAlt.pop();
      groupDepth--;
      const next = pattern[i + 1];
      const followedByQuant = next === '+' || next === '*' || next === '?' || next === '{';
      if (hadInner && followedByQuant) return false;
      // Unconditionally propagate inner quantifier/alternation to enclosing group to block ((a+))+$, ((?:a+))+$, ((a|aa))+$
      if (groupDepth > 0 && (hadInner || followedByQuant)) {
        groupHasQuantOrAlt[groupDepth - 1] = true;
      }
      continue;
    }
    if (ch === '|') {
      if (groupDepth > 0) groupHasQuantOrAlt[groupDepth - 1] = true;
      continue;
    }
    if (ch === '?' && pattern[i - 1] !== '(') {
      const prev = pattern[i - 1];
      const isLazyMod = prev === '+' || prev === '*' || prev === '?' || prev === '}';
      if (!isLazyMod) {
        quantCount++;
        if (quantCount > 8) return false;
      }
      if (groupDepth > 0) groupHasQuantOrAlt[groupDepth - 1] = true;
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      quantCount++;
      if (quantCount > 8) return false;
      // Reject directly chained quantifiers like ++, *+, {2}+
      const prev = pattern[i - 1];
      if (prev === '+' || prev === '*' || prev === '}') return false;
      if (groupDepth > 0) groupHasQuantOrAlt[groupDepth - 1] = true;
      if (ch === '+' || ch === '*') {
        unboundedQuantCount++;
        if (unboundedQuantCount > 4) return false;
      }
      if (ch === '{') {
        const close = pattern.indexOf('}', i + 1);
        if (close === -1) return false;
        const body = pattern.slice(i + 1, close);
        if (!/^\d+(,\d*)?$/.test(body.trim())) return false;
        const parts = body.split(',').map((s) => s.trim());
        const nums = parts.filter(Boolean).map((s) => Number.parseInt(s, 10));
        if (nums.some((n) => !Number.isFinite(n) || n > 50)) return false;
        if (parts.length === 2 && parts[1] === '') {
          unboundedQuantCount++;
          if (unboundedQuantCount > 4) return false;
        }
        i = close;
      }
    }
  }
  if (inClass || groupDepth !== 0) return false;
  return true;
}

export function compileSafeQueryMatcher(query, { exact = false } = {}) {
  if (query === undefined || query === null || query === '') {
    return () => true;
  }
  if (typeof query !== 'string') {
    throw new OcrError('invalid_args', 'OCR query must be a string', { status: 400, retry: 'safe' });
  }
  if (query.length > MAX_OCR_QUERY_LEN) {
    throw new OcrError(
      'invalid_args',
      `OCR query exceeds maximum length of ${MAX_OCR_QUERY_LEN} characters`,
      { status: 400, retry: 'safe' },
    );
  }
  const trimmed = query.trim();
  if (!trimmed) return () => true;

  const lowerNeedle = trimmed.toLowerCase();
  if (exact) {
    return (text) => String(text ?? '').trim().toLowerCase() === lowerNeedle;
  }

  // Explicit /pattern/flags literal
  const slashMatch = /^\/(.+)\/([i]?)$/.exec(trimmed);
  if (slashMatch) {
    const body = slashMatch[1];
    const flags = slashMatch[2] || 'i';
    if (!isSafeRegexPattern(body)) {
      throw new OcrError(
        'invalid_args',
        'Unsafe OCR regex query rejected by ReDoS protection',
        { status: 400, retry: 'safe' },
      );
    }
    try {
      const re = new RegExp(body, flags.includes('i') ? flags : `${flags}i`);
      return (text) => re.test(String(text ?? ''));
    } catch (err) {
      throw new OcrError('invalid_args', `Invalid OCR regex query: ${err.message}`, { status: 400, retry: 'safe' });
    }
  }

  const hasRegexMeta = /[.*+?^${}()|[\]\\]/.test(trimmed);
  if (hasRegexMeta && isSafeRegexPattern(trimmed)) {
    try {
      const re = new RegExp(trimmed, 'i');
      return (text) => {
        const s = String(text ?? '');
        return s.toLowerCase().includes(lowerNeedle) || re.test(s);
      };
    } catch {
      // Fall through to safe literal substring matching
    }
  }

  // Plain substring matching (also safe fallback when regex pattern is rejected as ReDoS-prone)
  return (text) => String(text ?? '').toLowerCase().includes(lowerNeedle);
}

function normalizeBlock(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = String(raw.text ?? '').replace(/\r?\n/g, ' ').trim();
  if (!text) return null;

  let bx = 0;
  let by = 0;
  let bw = 0;
  let bh = 0;

  if (Array.isArray(raw.box) && raw.box.length === 4) {
    if (Array.isArray(raw.box[0])) {
      // 4-point polygon [[x1,y1],[x2,y2],[x3,y3],[x4,y4]]
      const xs = raw.box.map((p) => Number(p?.[0])).filter(Number.isFinite);
      const ys = raw.box.map((p) => Number(p?.[1])).filter(Number.isFinite);
      if (xs.length === 0 || ys.length === 0) return null;
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      bx = Math.round(minX);
      by = Math.round(minY);
      bw = Math.max(1, Math.round(maxX - minX));
      bh = Math.max(1, Math.round(maxY - minY));
    } else {
      const nums = raw.box.map(Number);
      if (nums.some((n) => !Number.isFinite(n))) return null;
      bx = Math.round(nums[0]);
      by = Math.round(nums[1]);
      bw = Math.max(1, Math.round(nums[2]));
      bh = Math.max(1, Math.round(nums[3]));
    }
  } else {
    return null;
  }

  const rawConf = Number(raw.confidence);
  const confidence = Number.isFinite(rawConf)
    ? Math.round(clamp(rawConf > 1 && rawConf <= 100 ? rawConf / 100 : rawConf, 0, 1) * 1000) / 1000
    : 1;
  const cx = Number.isFinite(Number(raw.cx)) ? Math.round(Number(raw.cx)) : Math.round(bx + bw / 2);
  const cy = Number.isFinite(Number(raw.cy)) ? Math.round(Number(raw.cy)) : Math.round(by + bh / 2);

  return {
    text,
    confidence,
    box: [bx, by, bw, bh],
    cx,
    cy,
  };
}

export function parseRapidOcrOutput(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) {
    return { imageWidth: 0, imageHeight: 0, blocks: [] };
  }
  // RapidOCR or ONNX runtime may occasionally print warnings before the final JSON line
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') || lines[i].startsWith('[')) {
      try {
        parsed = JSON.parse(lines[i]);
        break;
      } catch {}
    }
  }
  if (parsed === null) {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new OcrError('ocr_parse_error', `Failed to parse RapidOCR JSON output: ${err.message}`, {
        status: 502,
        retry: 'safe',
      });
    }
  }

  const rawBlocks = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.blocks) ? parsed.blocks : []);
  const blocks = [];
  for (const item of rawBlocks) {
    if (Array.isArray(item) && item.length >= 3) {
      const nb = normalizeBlock({ box: item[0], text: item[1], confidence: item[2] });
      if (nb) blocks.push(nb);
    } else {
      const nb = normalizeBlock(item);
      if (nb) blocks.push(nb);
    }
  }
  return {
    imageWidth: Number.isFinite(Number(parsed?.imageWidth)) ? Math.max(0, Math.round(Number(parsed.imageWidth))) : 0,
    imageHeight: Number.isFinite(Number(parsed?.imageHeight)) ? Math.max(0, Math.round(Number(parsed.imageHeight))) : 0,
    blocks,
  };
}

export function parseWinRtOutput(stdout) {
  const raw = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return { imageWidth: 0, imageHeight: 0, blocks: [] };
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let parsed = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{')) {
      try {
        parsed = JSON.parse(lines[i]);
        break;
      } catch {}
    }
  }
  if (parsed === null) {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new OcrError('ocr_parse_error', `Failed to parse WinRT OCR JSON output: ${err.message}`, {
        status: 502,
        retry: 'safe',
      });
    }
  }

  // PowerShell 5.1 ConvertTo-Json can serialize a 1-element array as a single object or empty as null
  let rawBlocks = [];
  if (Array.isArray(parsed?.blocks)) {
    rawBlocks = parsed.blocks;
  } else if (parsed?.blocks && typeof parsed.blocks === 'object') {
    rawBlocks = [parsed.blocks];
  }

  const blocks = [];
  for (const item of rawBlocks) {
    const nb = normalizeBlock(item);
    if (nb) blocks.push(nb);
  }
  return {
    imageWidth: Number.isFinite(Number(parsed?.imageWidth)) ? Math.max(0, Math.round(Number(parsed.imageWidth))) : 0,
    imageHeight: Number.isFinite(Number(parsed?.imageHeight)) ? Math.max(0, Math.round(Number(parsed.imageHeight))) : 0,
    blocks,
  };
}

function isCjkChar(ch) {
  if (!ch) return false;
  const code = ch.codePointAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

function joinLineWords(words) {
  let out = '';
  for (const w of words) {
    const tok = String(w || '').trim();
    if (!tok) continue;
    if (!out) {
      out = tok;
    } else {
      const prevEnd = out[out.length - 1];
      const nextStart = tok[0];
      out += isCjkChar(prevEnd) && isCjkChar(nextStart) ? tok : ` ${tok}`;
    }
  }
  return out;
}

export function parseTesseractTsv(tsvText) {
  const raw = String(tsvText ?? '');
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0) {
    return { imageWidth: 0, imageHeight: 0, blocks: [] };
  }

  let imageWidth = 0;
  let imageHeight = 0;
  const lineGroups = new Map();
  const groupOrder = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length < 12) continue;
    if (i === 0 && cols[0].trim().toLowerCase() === 'level') continue;

    const level = Number.parseInt(cols[0], 10);
    const pageNum = Number.parseInt(cols[1], 10);
    const blockNum = Number.parseInt(cols[2], 10);
    const parNum = Number.parseInt(cols[3], 10);
    const lineNum = Number.parseInt(cols[4], 10);
    const left = Number.parseFloat(cols[6]);
    const top = Number.parseFloat(cols[7]);
    const width = Number.parseFloat(cols[8]);
    const height = Number.parseFloat(cols[9]);
    const conf = Number.parseFloat(cols[10]);
    const text = cols.slice(11).join('\t').trim();

    if (!Number.isFinite(level)) continue;
    if (level === 1 && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      imageWidth = Math.max(imageWidth, Math.round(width));
      imageHeight = Math.max(imageHeight, Math.round(height));
      continue;
    }
    if (level !== 5) continue;
    if (!text) continue;
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) {
      continue;
    }
    if (width <= 0 || height <= 0) continue;

    const key = `${pageNum}:${blockNum}:${parNum}:${lineNum}`;
    let grp = lineGroups.get(key);
    if (!grp) {
      grp = {
        words: [],
        confs: [],
        minX: Infinity,
        minY: Infinity,
        maxX: -Infinity,
        maxY: -Infinity,
      };
      lineGroups.set(key, grp);
      groupOrder.push(key);
    }
    grp.words.push(text);
    if (Number.isFinite(conf) && conf >= 0) {
      grp.confs.push(clamp(conf / 100, 0, 1));
    }
    grp.minX = Math.min(grp.minX, left);
    grp.minY = Math.min(grp.minY, top);
    grp.maxX = Math.max(grp.maxX, left + width);
    grp.maxY = Math.max(grp.maxY, top + height);
  }

  const blocks = [];
  for (const key of groupOrder) {
    const grp = lineGroups.get(key);
    const mergedText = joinLineWords(grp.words);
    if (!mergedText || !Number.isFinite(grp.minX)) continue;
    const bx = Math.max(0, Math.round(grp.minX));
    const by = Math.max(0, Math.round(grp.minY));
    const bw = Math.max(1, Math.round(grp.maxX - grp.minX));
    const bh = Math.max(1, Math.round(grp.maxY - grp.minY));
    const avgConf = grp.confs.length > 0
      ? grp.confs.reduce((a, b) => a + b, 0) / grp.confs.length
      : 0;
    blocks.push({
      text: mergedText,
      confidence: Math.round(clamp(avgConf, 0, 1) * 1000) / 1000,
      box: [bx, by, bw, bh],
      cx: Math.round(bx + bw / 2),
      cy: Math.round(by + bh / 2),
    });
  }

  return { imageWidth, imageHeight, blocks };
}

export function filterOcrBlocks(
  rawBlocks,
  {
    query = null,
    exact = false,
    minScore = DEFAULT_OCR_MIN_SCORE,
    max = DEFAULT_OCR_MAX_BLOCKS,
  } = {},
) {
  const list = Array.isArray(rawBlocks) ? rawBlocks : [];
  const scoreFloor = Number.isFinite(Number(minScore)) ? clamp(Number(minScore), 0, 1) : DEFAULT_OCR_MIN_SCORE;
  const maxCap = Number.isInteger(Number(max)) ? clamp(Number(max), 1, 1000) : DEFAULT_OCR_MAX_BLOCKS;
  const matcher = compileSafeQueryMatcher(query, { exact: Boolean(exact) });

  const matched = [];
  for (const b of list) {
    if (!b || typeof b.text !== 'string') continue;
    if (Number(b.confidence) < scoreFloor) continue;
    if (!matcher(b.text)) continue;
    matched.push(b);
  }

  const kept = matched.slice(0, maxCap).map((b, idx) => ({
    index: idx,
    text: b.text,
    confidence: b.confidence,
    box: b.box,
    cx: b.cx,
    cy: b.cy,
  }));

  return {
    totalBlocks: list.length,
    matchedBlocks: matched.length,
    truncated: matched.length > kept.length,
    blocks: kept,
  };
}

export function formatOcrResult({ engine, imageWidth, imageHeight, totalBlocks, blocks, truncated = false }) {
  const headerParts = [
    `ocr_engine=${engine || 'unknown'}`,
    `image=${imageWidth || 0}x${imageHeight || 0}`,
    `blocks=${blocks.length}/${totalBlocks}`,
  ];
  if (truncated) headerParts.push('truncated=true');

  const lines = [headerParts.join(' ')];
  for (const b of blocks) {
    const cleanText = String(b.text).replace(/\r?\n/g, ' ').trim();
    const boxStr = Array.isArray(b.box) ? `[${b.box.join(',')}]` : '[]';
    lines.push(`[${b.index}] ${JSON.stringify(cleanText)} @(${b.cx},${b.cy}) box=${boxStr} conf=${Number(b.confidence).toFixed(2)}`);
  }
  const { text } = truncateText(lines.join('\n'), MAX_RESPONSE_BYTES);
  return text;
}

function validateLangParam(lang) {
  if (lang === undefined || lang === null || lang === '') return '';
  const clean = String(lang).trim();
  if (!clean) return '';
  if (!/^[A-Za-z0-9_+-]{1,48}$/.test(clean) || clean.startsWith('-')) {
    throw new OcrError('invalid_args', `Invalid OCR language parameter: ${JSON.stringify(clean)}`, {
      status: 400,
      retry: 'safe',
    });
  }
  return clean;
}

export class OcrBridge {
  constructor({
    env = process.env,
    platform = process.platform,
    runtimeDir = null,
    execFileFn = defaultExecFile,
    existsFn = null,
    accessFn = fs.accessSync,
    statFn = fs.statSync,
    lstatFn = fs.lstatSync,
    realpathFn = fs.realpathSync,
    readDimensionsFn = readImageDimensions,
    healthCacheTtlMs = DEFAULT_HEALTH_CACHE_TTL_MS,
  } = {}) {
    this.env = env;
    this.platform = platform;
    this.runtimeDir = runtimeDir;
    this.execFile = execFileFn;
    this.existsFn = existsFn;
    this.accessFn = accessFn;
    this.statFn = statFn;
    this.lstatFn = lstatFn;
    this.realpathFn = realpathFn;
    this.readDimensions = readDimensionsFn;
    this.healthCacheTtlMs = Math.max(0, Number(healthCacheTtlMs) || 0);

    this._probeCache = null;
    this._probeCacheAt = 0;
    this._probeInFlight = null;
  }

  _getSafeExecCwd() {
    if (typeof this.runtimeDir === 'string' && this.runtimeDir.trim()) {
      try {
        if (this.statFn(this.runtimeDir)?.isDirectory?.()) {
          return this.runtimeDir;
        }
      } catch {}
    }
    return os.tmpdir();
  }

  _resolvePythonCandidates() {
    const override = typeof this.env?.UACT_PYTHON_PATH === 'string' ? this.env.UACT_PYTHON_PATH.trim() : '';
    if (override) {
      if (!isStrictAbsoluteExecPath(override, this.platform)) {
        return [];
      }
      const useCustomExists = typeof this.existsFn === 'function' && this.existsFn !== fs.existsSync;
      if (useCustomExists) {
        return this.existsFn(override) ? [override] : [];
      }
      try {
        if (this.platform !== 'win32') this.accessFn(override, fs.constants.X_OK);
        const st = this.statFn(override);
        if (st && (typeof st.isFile === 'function' ? st.isFile() : !st.isDirectory?.())) {
          return [override];
        }
      } catch {}
      return [];
    }

    const names = this.platform === 'win32'
      ? ['python.exe', 'python3.exe']
      : ['python3', 'python'];
    const extraDirs = this.platform === 'win32'
      ? []
      : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];

    const found = resolveExecutableCandidates(names, {
      env: this.env,
      platform: this.platform,
      extraDirs,
      existsFn: this.existsFn,
      accessFn: this.accessFn,
      statFn: this.statFn,
    });

    // Prefer real Python installs ahead of Microsoft Store WindowsApps shim stubs
    if (this.platform === 'win32' && found.length > 1) {
      const nonStubs = found.filter((p) => !/[\\/]WindowsApps[\\/]/i.test(p));
      const stubs = found.filter((p) => /[\\/]WindowsApps[\\/]/i.test(p));
      return [...nonStubs, ...stubs];
    }
    return found;
  }

  _resolvePowerShellBinary() {
    if (this.platform !== 'win32') return null;
    const sysRoot = typeof this.env?.SystemRoot === 'string' && isStrictAbsoluteExecPath(this.env.SystemRoot, 'win32')
      ? this.env.SystemRoot
      : 'C:\\Windows';
    const canonical = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const candidates = resolveExecutableCandidates(['powershell.exe'], {
      env: this.env,
      platform: 'win32',
      extraDirs: [path.win32.dirname(canonical)],
      existsFn: this.existsFn,
      accessFn: this.accessFn,
      statFn: this.statFn,
    });
    const exact = candidates.find((c) => c.toLowerCase() === canonical.toLowerCase());
    return exact || candidates[0] || null;
  }

  _resolveTesseractBinary() {
    const override = typeof this.env?.UACT_TESSERACT_PATH === 'string' ? this.env.UACT_TESSERACT_PATH.trim() : '';
    if (override) {
      if (!isStrictAbsoluteExecPath(override, this.platform)) {
        return null;
      }
      const useCustomExists = typeof this.existsFn === 'function' && this.existsFn !== fs.existsSync;
      if (useCustomExists) {
        return this.existsFn(override) ? override : null;
      }
      try {
        if (this.platform !== 'win32') this.accessFn(override, fs.constants.X_OK);
        const st = this.statFn(override);
        if (st && (typeof st.isFile === 'function' ? st.isFile() : !st.isDirectory?.())) {
          return override;
        }
      } catch {}
      return null;
    }

    const names = this.platform === 'win32' ? ['tesseract.exe'] : ['tesseract'];
    const extraDirs = this.platform === 'win32'
      ? ['C:\\Program Files\\Tesseract-OCR', 'C:\\Program Files (x86)\\Tesseract-OCR']
      : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/snap/bin'];

    const found = resolveExecutableCandidates(names, {
      env: this.env,
      platform: this.platform,
      extraDirs,
      existsFn: this.existsFn,
      accessFn: this.accessFn,
      statFn: this.statFn,
    });
    return found[0] || null;
  }

  async _probeRapidOcr() {
    const candidates = this._resolvePythonCandidates();
    const safeCwd = this._getSafeExecCwd();
    const pyEnv = { ...this.env, PYTHONSAFEPATH: '1' };
    for (const pyBin of candidates) {
      try {
        const res = await this.execFile(
          pyBin,
          ['-X', 'utf8', '-c', RAPIDOCR_PROBE_SCRIPT],
          { timeout: 5000, windowsHide: true, env: pyEnv, cwd: safeCwd },
        );
        if (String(res?.stdout || '').includes('RAPIDOCR_OK')) {
          return pyBin;
        }
      } catch {
        // Try next candidate
      }
    }
    return null;
  }

  async _probeWinRt() {
    if (this.platform !== 'win32') return null;
    const psBin = this._resolvePowerShellBinary();
    if (!psBin) return null;
    try {
      const res = await this.execFile(
        psBin,
        ['-NoProfile', '-NonInteractive', '-Command', WINRT_PROBE_PS_SCRIPT],
        { timeout: 6000, windowsHide: true, env: this.env, cwd: this._getSafeExecCwd() },
      );
      if (String(res?.stdout || '').includes('WINRT_OK')) {
        return psBin;
      }
    } catch {
      // WinRT OCR not available or no OCR language pack installed
    }
    return null;
  }

  async _probeTesseract() {
    const tessBin = this._resolveTesseractBinary();
    if (!tessBin) return null;
    try {
      const res = await this.execFile(tessBin, ['--version'], {
        timeout: 4000,
        windowsHide: true,
        env: this.env,
        cwd: this._getSafeExecCwd(),
      });
      const out = `${res?.stdout || ''}\n${res?.stderr || ''}`;
      if (/tesseract/i.test(out)) {
        return tessBin;
      }
    } catch {
      // Failed to run tesseract
    }
    return null;
  }

  async probe({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._probeCache && now - this._probeCacheAt < this.healthCacheTtlMs) {
      return this._probeCache;
    }
    if (!force && this._probeInFlight) {
      return this._probeInFlight;
    }

    const run = (async () => {
      const [rapidocrBin, winrtBin, tesseractBin] = await Promise.all([
        this._probeRapidOcr(),
        this._probeWinRt(),
        this._probeTesseract(),
      ]);

      const bins = {};
      const engines = [];
      if (rapidocrBin) {
        engines.push('rapidocr');
        bins.rapidocr = rapidocrBin;
      }
      if (winrtBin) {
        engines.push('winrt');
        bins.winrt = winrtBin;
      }
      if (tesseractBin) {
        engines.push('tesseract');
        bins.tesseract = tesseractBin;
      }

      const prefRaw = String(this.env?.UACT_OCR_ENGINE || 'auto').trim().toLowerCase();
      let defaultEngine = engines[0] || null;
      if (prefRaw !== 'auto' && engines.includes(prefRaw)) {
        defaultEngine = prefRaw;
      }

      this._probeCache = {
        available: engines.length > 0,
        engines,
        defaultEngine,
        bins,
      };
      this._probeCacheAt = Date.now();
      return this._probeCache;
    })().finally(() => {
      if (this._probeInFlight === run) {
        this._probeInFlight = null;
      }
    });

    this._probeInFlight = run;
    return run;
  }

  async healthAsync({ force = false } = {}) {
    const p = await this.probe({ force });
    return {
      available: p.available,
      engines: [...p.engines],
      defaultEngine: p.defaultEngine,
    };
  }

  _selectEngine(probeResult, requestedEngine) {
    const req = String(requestedEngine || this.env?.UACT_OCR_ENGINE || 'auto').trim().toLowerCase();
    if (req !== 'auto' && !OCR_ENGINES.includes(req)) {
      throw new OcrError(
        'invalid_args',
        `Unsupported OCR engine "${req}". Allowed: auto, ${OCR_ENGINES.join(', ')}`,
        { status: 400, retry: 'safe' },
      );
    }

    if (req === 'auto') {
      if (probeResult.engines.length === 0) {
        throw new OcrError(
          'ocr_unavailable',
          'No local OCR engine available. Install RapidOCR (pip install rapidocr-onnxruntime) or Tesseract (apt/brew install tesseract-ocr).',
          {
            status: 503,
            retry: 'safe',
            details: { requestedEngine: 'auto', availableEngines: [] },
          },
        );
      }
      return probeResult.engines[0];
    }

    if (!probeResult.engines.includes(req)) {
      const hint = req === 'rapidocr'
        ? 'Install with: pip install rapidocr-onnxruntime (or set UACT_PYTHON_PATH)'
        : req === 'winrt'
          ? 'WinRT OCR requires Windows 10/11 with an installed OS language pack'
          : 'Install with: apt/brew install tesseract-ocr (or set UACT_TESSERACT_PATH)';
      throw new OcrError(
        'ocr_unavailable',
        `Requested OCR engine "${req}" is unavailable. ${hint}.`,
        {
          status: 503,
          retry: 'safe',
          details: { requestedEngine: req, availableEngines: [...probeResult.engines] },
        },
      );
    }
    return req;
  }

  async _runRapidOcr(pyBin, imagePath, timeoutMs) {
    try {
      const res = await this.execFile(
        pyBin,
        ['-X', 'utf8', '-c', RAPIDOCR_PYTHON_SCRIPT, imagePath],
        {
          timeout: timeoutMs,
          windowsHide: true,
          env: { ...this.env, PYTHONSAFEPATH: '1' },
          cwd: this._getSafeExecCwd(),
        },
      );
      return parseRapidOcrOutput(res?.stdout);
    } catch (err) {
      if (err instanceof OcrError) throw err;
      throw new OcrError(
        err?.killed || err?.code === 'ETIMEDOUT' ? 'timeout' : 'ocr_failed',
        `RapidOCR execution failed: ${err?.stderr?.trim() || err?.message || err}`,
        { status: err?.killed || err?.code === 'ETIMEDOUT' ? 504 : 500, retry: 'safe' },
      );
    }
  }

  async _runWinRt(psBin, imagePath, lang, timeoutMs) {
    try {
      const childEnv = {
        ...this.env,
        UACT_OCR_IMG: imagePath,
        UACT_OCR_LANG_ARG: lang || '',
      };
      const res = await this.execFile(
        psBin,
        ['-NoProfile', '-NonInteractive', '-Command', WINRT_PS_SCRIPT],
        { timeout: timeoutMs, windowsHide: true, env: childEnv, cwd: this._getSafeExecCwd() },
      );
      return parseWinRtOutput(res?.stdout);
    } catch (err) {
      if (err instanceof OcrError) throw err;
      throw new OcrError(
        err?.killed || err?.code === 'ETIMEDOUT' ? 'timeout' : 'ocr_failed',
        `WinRT OCR execution failed: ${err?.stderr?.trim() || err?.message || err}`,
        { status: err?.killed || err?.code === 'ETIMEDOUT' ? 504 : 500, retry: 'safe' },
      );
    }
  }

  async _runTesseract(tessBin, imagePath, lang, timeoutMs) {
    const args = [imagePath, 'stdout', '--oem', '1', '--psm', '6'];
    if (lang) {
      args.push('-l', lang);
    }
    args.push('tsv');
    try {
      const res = await this.execFile(tessBin, args, {
        timeout: timeoutMs,
        windowsHide: true,
        env: this.env,
        cwd: this._getSafeExecCwd(),
      });
      return parseTesseractTsv(res?.stdout);
    } catch (err) {
      if (err instanceof OcrError) throw err;
      throw new OcrError(
        err?.killed || err?.code === 'ETIMEDOUT' ? 'timeout' : 'ocr_failed',
        `Tesseract OCR execution failed: ${err?.stderr?.trim() || err?.message || err}`,
        { status: err?.killed || err?.code === 'ETIMEDOUT' ? 504 : 500, retry: 'safe' },
      );
    }
  }

  async recognizeFile(
    rawImagePath,
    {
      query = null,
      exact = false,
      minScore = DEFAULT_OCR_MIN_SCORE,
      max = DEFAULT_OCR_MAX_BLOCKS,
      engine = null,
      lang = null,
      timeoutMs = DEFAULT_OCR_TIMEOUT_MS,
      skipPathValidation = false,
    } = {},
  ) {
    // Validate query & lang before invoking any subprocess
    compileSafeQueryMatcher(query, { exact: Boolean(exact) });
    const safeLang = validateLangParam(lang ?? this.env?.UACT_OCR_LANG ?? '');

    let imagePath = rawImagePath;
    if (!skipPathValidation) {
      const check = validateOcrInputPath(rawImagePath, this.env, {
        platform: this.platform,
        runtimeDir: this.runtimeDir,
        realpathSync: this.realpathFn,
        lstatSync: this.lstatFn,
        statSync: this.statFn,
      });
      if (!check.ok) {
        throw new OcrError(check.code, check.message, { status: check.status, retry: 'safe' });
      }
      imagePath = check.path;
    }

    const probeResult = await this.probe();
    const chosenEngine = this._selectEngine(probeResult, engine);
    const bin = probeResult.bins[chosenEngine];
    const budget = Math.min(60_000, Math.max(1000, Number(timeoutMs) || DEFAULT_OCR_TIMEOUT_MS));

    let rawResult;
    if (chosenEngine === 'rapidocr') {
      rawResult = await this._runRapidOcr(bin, imagePath, budget);
    } else if (chosenEngine === 'winrt') {
      rawResult = await this._runWinRt(bin, imagePath, safeLang, budget);
    } else {
      rawResult = await this._runTesseract(bin, imagePath, safeLang, budget);
    }

    let imageWidth = rawResult.imageWidth || 0;
    let imageHeight = rawResult.imageHeight || 0;
    if (imageWidth <= 0 || imageHeight <= 0) {
      const dims = this.readDimensions(imagePath);
      if (dims?.width > 0) imageWidth = dims.width;
      if (dims?.height > 0) imageHeight = dims.height;
    }

    const filtered = filterOcrBlocks(rawResult.blocks, {
      query,
      exact,
      minScore,
      max,
    });

    const text = formatOcrResult({
      engine: chosenEngine,
      imageWidth,
      imageHeight,
      totalBlocks: filtered.totalBlocks,
      blocks: filtered.blocks,
      truncated: filtered.truncated,
    });

    return {
      ok: true,
      engine: chosenEngine,
      imageWidth,
      imageHeight,
      totalBlocks: filtered.totalBlocks,
      matchedBlocks: filtered.matchedBlocks,
      truncated: filtered.truncated,
      blocks: filtered.blocks,
      text,
    };
  }
}
