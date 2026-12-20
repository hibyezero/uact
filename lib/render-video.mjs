import os from 'node:os';
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { FORBIDDEN_CDP_PORTS, isForbiddenUrl } from './config.mjs';
import { validateWebSocketUrlForPort } from './cdp-bridge.mjs';

export const DEFAULT_RENDER_TMP_ROOT = path.join(os.tmpdir(), 'uact-render');
export const DEFAULT_FFMPEG_FALLBACK = '';
export const VALID_X264_PRESETS = Object.freeze(new Set([
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
  'placebo',
]));

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class RenderVideoError extends Error {
  constructor(code, message, { status = 500, details = null } = {}) {
    super(message);
    this.name = 'RenderVideoError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseStrictInt(raw, name, { min = 1, max = Number.MAX_SAFE_INTEGER, even = false } = {}) {
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) {
    throw new RenderVideoError('invalid_args', `--${name} must be an integer, got "${raw}"`, { status: 400 });
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new RenderVideoError('invalid_args', `--${name} must be between ${min} and ${max}, got ${raw}`, { status: 400 });
  }
  if (even && n % 2 !== 0) {
    throw new RenderVideoError('invalid_args', `--${name} must be an even integer for yuv420p encoding, got ${n}`, { status: 400 });
  }
  return n;
}

function parseStrictPositiveFloat(raw, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const s = String(raw).trim();
  if (!s) {
    throw new RenderVideoError('invalid_args', `--${name} must be a positive number`, { status: 400 });
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n <= min || n > max) {
    throw new RenderVideoError('invalid_args', `--${name} must be in (${min}, ${max}], got "${raw}"`, { status: 400 });
  }
  return n;
}

export function resolveInputTarget(input, env = process.env, statFn = fs.statSync) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new RenderVideoError('invalid_args', 'Usage: uact render-video <htmlPathOrUrl> --out <out.mp4> [options]', { status: 400 });
  }
  const raw = input.trim();

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new RenderVideoError('invalid_args', `Malformed input URL: ${raw}`, { status: 400 });
    }
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:' && proto !== 'file:') {
      throw new RenderVideoError('invalid_args', `Unsupported URL protocol "${proto}"; expected local file path, file://, http://, or https://`, { status: 400 });
    }
    if (proto === 'http:' || proto === 'https:') {
      const forb = isForbiddenUrl(parsed.href, env);
      if (forb.forbidden) {
        throw new RenderVideoError('url_forbidden', forb.message, { status: 403 });
      }
      return { kind: 'url', url: parsed.href, localPath: null };
    }
    // file:// URL
    let fsPath;
    try {
      fsPath = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:/.test(fsPath)) fsPath = fsPath.slice(1);
      fsPath = path.resolve(fsPath);
    } catch {
      throw new RenderVideoError('invalid_args', `Invalid file:// URL: ${raw}`, { status: 400 });
    }
    let st;
    try {
      st = statFn(fsPath);
    } catch {
      throw new RenderVideoError('not_found', `HTML file does not exist: ${fsPath}`, { status: 404 });
    }
    if (!st.isFile()) {
      throw new RenderVideoError('invalid_args', `HTML input is not a regular file: ${fsPath}`, { status: 400 });
    }
    return {
      kind: 'file',
      url: `${pathToFileURL(fsPath).href}${parsed.search || ''}${parsed.hash || ''}`,
      localPath: fsPath,
    };
  }

  // Also reject non-URL forbidden wrapper schemes like blob:/javascript:/data:
  if (/^(blob|filesystem|javascript|data|chrome|edge):/i.test(raw)) {
    const forb = isForbiddenUrl(raw, env);
    if (forb.forbidden) {
      throw new RenderVideoError('url_forbidden', forb.message, { status: 403 });
    }
    throw new RenderVideoError('invalid_args', `Unsupported input scheme: ${raw}`, { status: 400 });
  }

  const absPath = path.resolve(raw);
  let st;
  try {
    st = statFn(absPath);
  } catch {
    throw new RenderVideoError('not_found', `HTML file does not exist: ${absPath}`, { status: 404 });
  }
  if (!st.isFile()) {
    throw new RenderVideoError('invalid_args', `HTML input is not a regular file: ${absPath}`, { status: 400 });
  }
  return { kind: 'file', url: pathToFileURL(absPath).href, localPath: absPath };
}

export function parseRenderVideoOptions(pos, flags, env = process.env, { statFn = fs.statSync } = {}) {
  const inputRaw = pos[0];
  const target = resolveInputTarget(inputRaw, env, statFn);

  if (!flags.out || typeof flags.out !== 'string' || !flags.out.trim()) {
    throw new RenderVideoError('invalid_args', '--out <out.mp4> is required', { status: 400 });
  }
  const outPath = path.resolve(flags.out.trim());
  if (/^[Cc]:[\\/]/.test(outPath) && env.UACT_ALLOW_C_DRIVE_OUT !== '1') {
    throw new RenderVideoError('forbidden', `Refusing to write rendered video to C: drive (${outPath}); choose a different drive`, { status: 403 });
  }

  const width = flags.width !== undefined ? parseStrictInt(flags.width, 'width', { min: 16, max: 7680, even: true }) : 1920;
  const height = flags.height !== undefined ? parseStrictInt(flags.height, 'height', { min: 16, max: 4320, even: true }) : 1080;
  const fps = flags.fps !== undefined ? parseStrictPositiveFloat(flags.fps, 'fps', { min: 0, max: 240 }) : 24;
  const duration = flags.duration !== undefined ? parseStrictPositiveFloat(flags.duration, 'duration', { min: 0, max: 36000 }) : null;
  const frames = flags.frames !== undefined ? parseStrictInt(flags.frames, 'frames', { min: 1, max: 1_000_000 }) : null;
  const crf = flags.crf !== undefined ? parseStrictInt(flags.crf, 'crf', { min: 0, max: 51 }) : 17;
  const preset = flags.preset !== undefined ? String(flags.preset).trim().toLowerCase() : 'medium';
  if (!VALID_X264_PRESETS.has(preset)) {
    throw new RenderVideoError('invalid_args', `Invalid --preset "${preset}". Allowed: ${[...VALID_X264_PRESETS].join(', ')}`, { status: 400 });
  }
  const timeoutMs = flags.timeout !== undefined ? parseStrictInt(flags.timeout, 'timeout', { min: 5000, max: 600_000 }) : 60_000;

  return {
    input: inputRaw,
    targetUrl: target.url,
    inputKind: target.kind,
    outPath,
    width,
    height,
    fps,
    duration,
    frames,
    crf,
    preset,
    ffmpegOpt: flags.ffmpeg ? String(flags.ffmpeg).trim() : null,
    browserOpt: flags.browser ? String(flags.browser).trim() : null,
    timeoutMs,
    asJson: Boolean(flags.json),
  };
}

export function computeRenderPlan({ frames = null, duration = null, pageDuration = null, fps = 24 }) {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RenderVideoError('invalid_args', `Invalid fps: ${fps}`, { status: 400 });
  }
  if (frames !== null && frames !== undefined) {
    if (!Number.isInteger(frames) || frames < 1) {
      throw new RenderVideoError('invalid_args', `Invalid frames: ${frames}`, { status: 400 });
    }
    return {
      frames,
      duration_s: Number((frames / fps).toFixed(6)),
      source: 'flag:frames',
    };
  }
  if (duration !== null && duration !== undefined) {
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new RenderVideoError('invalid_args', `Invalid duration: ${duration}`, { status: 400 });
    }
    const computed = Math.max(1, Math.round(duration * fps));
    return {
      frames: computed,
      duration_s: Number(duration),
      source: 'flag:duration',
    };
  }
  if (typeof pageDuration === 'number' && Number.isFinite(pageDuration) && pageDuration > 0) {
    const computed = Math.max(1, Math.round(pageDuration * fps));
    return {
      frames: computed,
      duration_s: Number(pageDuration),
      source: 'page:window.DURATION',
    };
  }
  throw new RenderVideoError(
    'invalid_args',
    'Cannot determine frame count: pass --frames <n> or --duration <sec>, or define positive numeric window.DURATION on the page',
    { status: 400 },
  );
}

export function assertSafeDebugPort(port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RenderVideoError('port_forbidden', `Invalid ephemeral CDP port: ${port}`, { status: 403 });
  }
  if (FORBIDDEN_CDP_PORTS.has(port)) {
    throw new RenderVideoError('port_forbidden', `Refusing to connect to forbidden CDP port ${port}`, { status: 403 });
  }
  return port;
}

export function parseDevToolsWsUrl(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = /DevTools listening on (ws:\/\/[^\s]+)/i.exec(text);
  if (!m) return null;
  const wsUrl = m[1].trim();
  let parsed;
  try {
    parsed = new URL(wsUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'ws:' || (host !== '127.0.0.1' && host !== 'localhost')) {
    throw new RenderVideoError('port_forbidden', `Refusing non-loopback DevTools endpoint: ${wsUrl}`, { status: 403 });
  }
  const port = Number.parseInt(parsed.port, 10);
  assertSafeDebugPort(port);
  return { wsUrl, port };
}

export function getBrowserCandidatePaths(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || '';
    const chrome = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ...(localApp ? [path.win32.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    ];
    const edge = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ...(localApp ? [path.win32.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
    ];
    return { chrome, chromium: [], brave: [], edge };
  }

  const pathDirs = String(env.PATH || '').split(':').filter(Boolean);
  const expandFromPath = (names) => {
    const out = [];
    for (const dir of pathDirs) {
      for (const name of names) {
        out.push(path.posix.join(dir, name));
      }
    }
    return out;
  };
  const uniq = (arr) => [...new Set(arr)];

  const chrome = uniq([
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/local/bin/google-chrome',
    '/opt/google/chrome/google-chrome',
    '/snap/bin/google-chrome',
    ...expandFromPath(['google-chrome', 'google-chrome-stable']),
  ]);
  const chromium = uniq([
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/local/bin/chromium',
    '/snap/bin/chromium',
    '/var/lib/snapd/snap/bin/chromium',
    ...expandFromPath(['chromium', 'chromium-browser']),
  ]);
  const brave = uniq([
    '/usr/bin/brave-browser',
    '/usr/bin/brave',
    '/opt/brave.com/brave/brave-browser',
    '/snap/bin/brave',
    ...expandFromPath(['brave-browser', 'brave']),
  ]);
  const edge = uniq([
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/opt/microsoft/msedge/microsoft-edge',
    '/snap/bin/microsoft-edge',
    ...expandFromPath(['microsoft-edge', 'microsoft-edge-stable']),
  ]);
  return { chrome, chromium, brave, edge };
}

export function resolveBrowserExecutable(
  browserOpt = null,
  env = process.env,
  existsFn = fs.existsSync,
  { platform = process.platform } = {},
) {
  const cands = getBrowserCandidatePaths(env, platform);
  const opt = browserOpt ? String(browserOpt).trim() : '';

  const detectKindFromName = (p) => {
    const base = path.basename(p).toLowerCase();
    if (base.includes('edge') || base.includes('msedge')) return 'edge';
    if (base.includes('brave')) return 'brave';
    if (base.includes('chromium')) return 'chromium';
    if (base.includes('chrome')) return 'chrome';
    return 'custom';
  };

  if (opt) {
    const lower = opt.toLowerCase();
    if (lower === 'chrome' || lower === 'google-chrome' || lower === 'google-chrome-stable') {
      for (const p of cands.chrome) {
        if (existsFn(p)) return { kind: 'chrome', executablePath: p };
      }
      throw new RenderVideoError('not_found', `Chrome executable not found in standard ${platform === 'win32' ? 'Windows' : 'Linux'} locations`, { status: 404 });
    }
    if (lower === 'chromium' || lower === 'chromium-browser') {
      for (const p of cands.chromium) {
        if (existsFn(p)) return { kind: 'chromium', executablePath: p };
      }
      throw new RenderVideoError('not_found', `Chromium executable not found in standard locations`, { status: 404 });
    }
    if (lower === 'brave' || lower === 'brave-browser') {
      for (const p of cands.brave) {
        if (existsFn(p)) return { kind: 'brave', executablePath: p };
      }
      throw new RenderVideoError('not_found', `Brave executable not found in standard locations`, { status: 404 });
    }
    if (lower === 'edge' || lower === 'msedge' || lower === 'microsoft-edge') {
      for (const p of cands.edge) {
        if (existsFn(p)) return { kind: 'edge', executablePath: p };
      }
      throw new RenderVideoError('not_found', `Edge executable not found in standard ${platform === 'win32' ? 'Windows' : 'Linux'} locations`, { status: 404 });
    }
    if (!existsFn(opt)) {
      throw new RenderVideoError('not_found', `Specified --browser executable not found: ${opt}`, { status: 404 });
    }
    const resolvedPath = platform === process.platform ? path.resolve(opt) : (platform === 'win32' ? path.win32.resolve(opt) : path.posix.resolve(opt));
    return { kind: detectKindFromName(opt), executablePath: resolvedPath };
  }

  if (env.CHROME_EXE && existsFn(env.CHROME_EXE)) {
    return { kind: detectKindFromName(env.CHROME_EXE), executablePath: env.CHROME_EXE };
  }
  for (const p of cands.chrome) {
    if (existsFn(p)) return { kind: 'chrome', executablePath: p };
  }
  for (const p of cands.chromium) {
    if (existsFn(p)) return { kind: 'chromium', executablePath: p };
  }
  for (const p of cands.brave) {
    if (existsFn(p)) return { kind: 'brave', executablePath: p };
  }
  for (const p of cands.edge) {
    if (existsFn(p)) return { kind: 'edge', executablePath: p };
  }
  throw new RenderVideoError('not_found', 'No local Chrome, Chromium, Brave, or Edge installation found; pass --browser <path>', { status: 404 });
}

export function resolveFfmpegExecutable(
  ffmpegOpt = null,
  env = process.env,
  existsFn = fs.existsSync,
  { platform = process.platform } = {},
) {
  if (ffmpegOpt) {
    const clean = String(ffmpegOpt).trim();
    if (/[\\/]/.test(clean) && !existsFn(clean)) {
      throw new RenderVideoError('not_found', `Specified --ffmpeg binary not found: ${clean}`, { status: 404 });
    }
    return clean;
  }
  if (env.FFMPEG_EXE && existsFn(env.FFMPEG_EXE)) {
    return env.FFMPEG_EXE;
  }
  if (platform === 'win32' && DEFAULT_FFMPEG_FALLBACK && existsFn(DEFAULT_FFMPEG_FALLBACK)) {
    return DEFAULT_FFMPEG_FALLBACK;
  }
  // Search PATH explicitly so we can fail cleanly if absent
  const pathEnv = env.PATH || env.Path || '';
  const delim = platform === 'win32' ? ';' : ':';
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const binName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  for (const dir of pathEnv.split(delim).filter(Boolean)) {
    const candidate = pathImpl.join(dir, binName);
    if (existsFn(candidate)) return candidate;
  }
  if (platform !== 'win32') {
    for (const p of ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/snap/bin/ffmpeg']) {
      if (existsFn(p)) return p;
    }
  }
  return 'ffmpeg';
}

export function buildBrowserLaunchArgs({ userDataDir, width, height, platform = process.platform, env = process.env, geteuid = process.geteuid }) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--disable-gpu-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--mute-audio',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-features=Translate,MediaRouter',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--force-color-profile=srgb',
    '--allow-file-access-from-files',
  ];
  if (platform === 'win32') {
    args.push('--use-angle=d3d11', '--force_high_performance_gpu');
  } else {
    const isRoot = typeof geteuid === 'function' && geteuid() === 0;
    if (isRoot || env?.UACT_NO_SANDBOX === '1') {
      args.push('--no-sandbox');
    }
  }
  args.push(
    `--window-size=${width},${height}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  );
  return args;
}

export function buildDeterministicPrelude() {
  return `(() => {
    if (window.__uactPreludeInstalled) return;
    window.__uactPreludeInstalled = true;

    const realDateNow = Date.now.bind(Date);
    const realPerfNow = performance.now.bind(performance);
    const realMathRandom = Math.random.bind(Math);
    const FIXED_EPOCH_MS = 1767225600000; // 2026-01-01T00:00:00.000Z

    let frozen = false;
    let currentMs = 0;
    let rngState = 0x9e3779b9;

    function mulberry32() {
      let a = (rngState = (rngState + 0x6d2b79f5) | 0);
      a = Math.imul(a ^ (a >>> 15), a | 1);
      a ^= a + Math.imul(a ^ (a >>> 7), a | 61);
      return ((a ^ (a >>> 14)) >>> 0) / 4294967296;
    }

    // 1) SEEK_INSIDE_FRAME: nudge currentTime by +1ms to avoid frame-boundary off-by-one
    try {
      const mediaDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
      if (mediaDesc && mediaDesc.set && mediaDesc.get) {
        Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
          configurable: true,
          get() { return mediaDesc.get.call(this); },
          set(v) {
            const n = Number(v);
            mediaDesc.set.call(this, Number.isFinite(n) ? n + 0.001 : v);
          },
        });
      }
    } catch {}

    // 2) FONT_GRID: quantize 2D Canvas font size (>=1px) to 1/32px grid to defeat Skia float cache drift
    try {
      const fontDesc = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'font');
      if (fontDesc && fontDesc.set && fontDesc.get) {
        Object.defineProperty(CanvasRenderingContext2D.prototype, 'font', {
          configurable: true,
          get() { return fontDesc.get.call(this); },
          set(v) {
            if (typeof v === 'string') {
              const snapped = v.replace(/(^|\\s)(\\d+(?:\\.\\d+)?)px(?=\\s|\\/|$)/g, (m, sp, num) => {
                const n = Number(num);
                if (!Number.isFinite(n) || n < 1) return m;
                return sp + (Math.round(n * 32) / 32) + 'px';
              });
              fontDesc.set.call(this, snapped);
            } else {
              fontDesc.set.call(this, v);
            }
          },
        });
      }
    } catch {}

    // 3) FILM_CLOCK: deterministic time & PRNG activated per frame
    try {
      Date.now = () => (frozen ? FIXED_EPOCH_MS + Math.round(currentMs) : realDateNow());
      performance.now = () => (frozen ? currentMs : realPerfNow());
      Math.random = () => (frozen ? mulberry32() : realMathRandom());
    } catch {}

    function settleAnimations(tSec) {
      if (typeof document.getAnimations !== 'function') return;
      const ms = tSec * 1000;
      for (const anim of document.getAnimations()) {
        try {
          if (typeof CSSTransition !== 'undefined' && anim instanceof CSSTransition) {
            anim.finish();
            continue;
          }
          anim.pause();
          anim.currentTime = ms;
        } catch {}
      }
    }

    async function waitVisibleImages() {
      const imgs = Array.from(document.images || []);
      for (const im of imgs) {
        if (!im.isConnected || !im.currentSrc && !im.getAttribute('src')) continue;
        const style = window.getComputedStyle ? window.getComputedStyle(im) : null;
        if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) continue;
        if (typeof im.decode === 'function') {
          try {
            await im.decode();
          } catch {
            await new Promise((r) => requestAnimationFrame(() => r()));
            try { await im.decode(); } catch {}
          }
        }
      }
    }

    window.__uactRealNow = realDateNow;
    window.__uactRenderClock = {
      setTime(tSec) {
        frozen = true;
        currentMs = tSec * 1000;
        const tick = Math.round(tSec * 1_000_000);
        rngState = (tick ^ 0x9e3779b9) | 0;
        settleAnimations(tSec);
      },
      settleAnimations,
      waitVisibleImages,
    };
  })();`;
}

export function buildFfmpegArgs({ fps, preset, crf, outPath }) {
  return [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'image2pipe',
    '-vcodec', 'png',
    '-r', String(fps),
    '-i', 'pipe:0',
    '-vf', 'scale=in_color_matrix=bt709:in_range=full:out_color_matrix=bt709:out_range=full,format=yuv444p,colorspace=ispace=bt709:irange=pc:iprimaries=bt709:itrc=srgb:space=bt709:range=tv:primaries=bt709:trc=bt709:format=yuv420p',
    '-c:v', 'libx264',
    '-preset', String(preset),
    '-crf', String(crf),
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-movflags', '+faststart',
    outPath,
  ];
}

export function createRenderTempDir(env = process.env) {
  const root = env.UACT_RENDER_TMP_DIR ? path.resolve(env.UACT_RENDER_TMP_DIR) : DEFAULT_RENDER_TMP_ROOT;
  if (/^[Cc]:[\\/]/.test(root) && env.UACT_ALLOW_C_DRIVE_TMP !== '1') {
    throw new RenderVideoError('forbidden', `Refusing C: drive temp dir (${root}); must stay off C: drive`, { status: 403 });
  }
  fs.mkdirSync(root, { recursive: true });
  const suffix = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(root, `uact-render-${suffix}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

class MinimalCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.reqId = 0;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 10_000) {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new RenderVideoError('timeout', `Timed out connecting to headless CDP at ${this.wsUrl}`, { status: 504 }));
      }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new RenderVideoError('cdp_connect_error', `CDP WebSocket connect error: ${ev?.message || 'failed'}`, { status: 502 }));
      }, { once: true });
    });

    ws.addEventListener('message', (ev) => this._onMessage(ev.data));
    ws.addEventListener('close', () => this._onClose('WebSocket closed'));
    ws.addEventListener('error', () => this._onClose('WebSocket error'));
  }

  on(method, fn) {
    let set = this.eventHandlers.get(method);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  waitForEvent(method, timeoutMs = 30_000, predicate = null) {
    return new Promise((resolve, reject) => {
      let done = false;
      const off = this.on(method, (params) => {
        if (done) return;
        if (predicate && !predicate(params)) return;
        done = true;
        clearTimeout(timer);
        off();
        resolve(params);
      });
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        off();
        reject(new RenderVideoError('timeout', `Timed out waiting for CDP event ${method} (${timeoutMs}ms)`, { status: 504 }));
      }, timeoutMs);
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const w = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (w.timer) clearTimeout(w.timer);
      if (msg.error) {
        w.reject(new RenderVideoError('cdp_error', msg.error.message || JSON.stringify(msg.error), { status: 422, details: msg.error }));
      } else {
        w.resolve(msg.result || {});
      }
      return;
    }
    if (msg.method) {
      const set = this.eventHandlers.get(msg.method);
      if (set) {
        for (const fn of [...set]) {
          try { fn(msg.params || {}); } catch {}
        }
      }
    }
  }

  _onClose(reason) {
    if (this.closed) return;
    this.closed = true;
    const err = new RenderVideoError('cdp_disconnected', `Headless CDP closed: ${reason}`, { status: 502 });
    for (const [, w] of this.pending.entries()) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(err);
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = 30_000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new RenderVideoError('cdp_disconnected', `CDP socket not open when calling ${method}`, { status: 502 }));
    }
    const id = ++this.reqId;
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        w.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new RenderVideoError('timeout', `CDP command ${method} timed out after ${timeoutMs}ms`, { status: 504 }));
        }, timeoutMs);
      }
      this.pending.set(id, w);
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        if (w.timer) clearTimeout(w.timer);
        this.pending.delete(id);
        reject(new RenderVideoError('cdp_send_error', err.message, { status: 502 }));
      }
    });
  }

  close() {
    if (this.closed) return;
    try { this.ws?.close(); } catch {}
    this._onClose('closed');
  }
}

async function waitForDevToolsPort(child, userDataDir, stderrChunks, timeoutMs) {
  const activePortFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const tail = stderrChunks.join('').trim().slice(-600);
      throw new RenderVideoError('browser_exited', `Headless browser exited early (code=${child.exitCode}): ${tail}`, { status: 502 });
    }

    const joined = stderrChunks.join('');
    const parsed = parseDevToolsWsUrl(joined);
    if (parsed) return parsed;

    if (fs.existsSync(activePortFile)) {
      try {
        const lines = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
        const port = Number.parseInt(lines[0], 10);
        const wsPath = (lines[1] || '').trim();
        if (Number.isInteger(port) && port > 0 && wsPath.startsWith('/')) {
          assertSafeDebugPort(port);
          return { port, wsUrl: `ws://127.0.0.1:${port}${wsPath}` };
        }
      } catch (err) {
        if (err instanceof RenderVideoError) throw err;
      }
    }
    await sleep(60);
  }
  const tail = stderrChunks.join('').trim().slice(-600);
  throw new RenderVideoError('timeout', `Timed out waiting for headless browser DevTools endpoint (${timeoutMs}ms). ${tail}`, { status: 504 });
}

async function resolvePageWebSocketUrl(port, timeoutMs = 10_000) {
  assertSafeDebugPort(port);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list)) {
          const pageTarget = list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
          if (pageTarget) {
            if (!validateWebSocketUrlForPort(pageTarget.webSocketDebuggerUrl, port)) {
              throw new RenderVideoError('port_forbidden', `Unexpected DevTools WS URL: ${pageTarget.webSocketDebuggerUrl}`, { status: 403 });
            }
            return pageTarget.webSocketDebuggerUrl;
          }
        }
      }
      // If no page target yet, request one explicitly
      const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (created && created.ok) {
        const t = await created.json();
        if (t?.webSocketDebuggerUrl) {
          if (!validateWebSocketUrlForPort(t.webSocketDebuggerUrl, port)) {
            throw new RenderVideoError('port_forbidden', `Unexpected DevTools WS URL: ${t.webSocketDebuggerUrl}`, { status: 403 });
          }
          return t.webSocketDebuggerUrl;
        }
      }
    } catch (err) {
      if (err instanceof RenderVideoError) throw err;
    }
    await sleep(80);
  }
  throw new RenderVideoError('timeout', `Timed out waiting for headless page target on port ${port}`, { status: 504 });
}

function killProcessTreeWin(pid) {
  if (!pid || !Number.isInteger(pid)) return;
  try {
    cp.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

async function terminateBrowserCleanly(child, cdp) {
  if (!child) return;
  try {
    if (cdp && !cdp.closed) {
      await cdp.send('Browser.close', {}, 2000).catch(() => {});
    }
  } catch {}
  try { cdp?.close(); } catch {}

  const deadline = Date.now() + 2500;
  while (child.exitCode === null && Date.now() < deadline) {
    await sleep(60);
  }
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      killProcessTreeWin(child.pid);
    } else {
      try { child.kill('SIGKILL'); } catch {}
    }
    const afterKill = Date.now() + 1500;
    while (child.exitCode === null && Date.now() < afterKill) {
      await sleep(50);
    }
  }
}

function removeDirWithRetries(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch {
    // Best-effort cleanup; ignore transient lock after process kill
  }
}

function launchFfmpegPipe(ffmpegExe, args) {
  const proc = cp.spawn(ffmpegExe, args, {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  let exited = false;
  let exitError = null;

  proc.stderr.on('data', (chunk) => {
    if (stderr.length < 4000) stderr += chunk.toString('utf8');
  });
  proc.stdin.on('error', (err) => {
    // Prevent unhandled EPIPE if ffmpeg exits early; real failure surfaces via done promise
    if (!exitError) exitError = err;
  });

  const done = new Promise((resolve, reject) => {
    proc.on('error', (err) => {
      exited = true;
      const wrapped = new RenderVideoError(
        err.code === 'ENOENT' ? 'not_found' : 'ffmpeg_error',
        `Failed to start ffmpeg (${ffmpegExe}): ${err.message}`,
        { status: err.code === 'ENOENT' ? 404 : 500 },
      );
      exitError = wrapped;
      reject(wrapped);
    });
    proc.on('close', (code) => {
      exited = true;
      if (code === 0) {
        resolve();
      } else {
        const wrapped = new RenderVideoError(
          'ffmpeg_error',
          `ffmpeg exited with code ${code}: ${stderr.trim().slice(0, 800) || '(no stderr)'}`,
          { status: 500 },
        );
        exitError = wrapped;
        reject(wrapped);
      }
    });
  });

  return {
    proc,
    stdin: proc.stdin,
    done,
    isExited: () => exited,
    getError: () => exitError,
  };
}

function writeBufferAsync(stream, buf, ff) {
  if (ff.isExited()) {
    return Promise.reject(ff.getError() || new RenderVideoError('ffmpeg_error', 'ffmpeg exited unexpectedly while writing frames', { status: 500 }));
  }
  return new Promise((resolve, reject) => {
    const onErr = (err) => {
      cleanup();
      reject(ff.getError() || new RenderVideoError('ffmpeg_error', `ffmpeg stdin write failed: ${err.message}`, { status: 500 }));
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      stream.off('error', onErr);
      stream.off('drain', onDrain);
    };
    stream.once('error', onErr);
    if (stream.write(buf)) {
      cleanup();
      resolve();
    } else {
      stream.once('drain', onDrain);
    }
  });
}

async function evalJson(cdp, expression, timeoutMs = 30_000) {
  const res = await cdp.send(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise: true,
      returnByValue: true,
    },
    timeoutMs,
  );
  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ||
      res.exceptionDetails.text ||
      JSON.stringify(res.exceptionDetails);
    throw new RenderVideoError('page_eval_error', `Page JS exception: ${desc}`, { status: 422 });
  }
  return res.result?.value;
}

export async function renderVideo(opts, { env = process.env, logProgress = null } = {}) {
  const wallStart = performance.now();
  const browserInfo = resolveBrowserExecutable(opts.browserOpt, env);
  const ffmpegExe = resolveFfmpegExecutable(opts.ffmpegOpt, env);
  const userDataDir = createRenderTempDir(env);
  const tmpSubDir = path.join(userDataDir, '_tmp');
  fs.mkdirSync(tmpSubDir, { recursive: true });

  const emitProgress = typeof logProgress === 'function'
    ? logProgress
    : (line) => {
        process.stderr.write(line + '\n');
      };

  let browserProc = null;
  let cdp = null;
  let ff = null;
  const pageErrors = [];
  const warnings = [];
  let forbiddenNavError = null;

  try {
    const launchArgs = buildBrowserLaunchArgs({
      userDataDir,
      width: opts.width,
      height: opts.height,
      env,
    });

    const stderrChunks = [];
    browserProc = cp.spawn(browserInfo.executablePath, launchArgs, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...env,
        TEMP: tmpSubDir,
        TMP: tmpSubDir,
      },
    });
    browserProc.stderr.on('data', (chunk) => {
      if (stderrChunks.length < 200) stderrChunks.push(chunk.toString('utf8'));
    });

    const { port } = await waitForDevToolsPort(browserProc, userDataDir, stderrChunks, Math.min(opts.timeoutMs, 20_000));
    const pageWsUrl = await resolvePageWebSocketUrl(port, Math.min(opts.timeoutMs, 15_000));

    cdp = new MinimalCdpClient(pageWsUrl);
    await cdp.connect(10_000);

    cdp.on('Page.frameNavigated', (params) => {
      const url = params?.frame?.url;
      const forb = isForbiddenUrl(url, env);
      if (forb.forbidden) {
        forbiddenNavError = new RenderVideoError('url_forbidden', forb.message, { status: 403 });
        cdp.close();
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'uncaught exception';
      pageErrors.push(desc);
    });
    cdp.on('Page.javascriptDialogOpening', () => {
      cdp.send('Page.handleJavaScriptDialog', { accept: false }, 2000).catch(() => {});
    });

    await cdp.send('Page.enable', {}, 10_000);
    await cdp.send('Runtime.enable', {}, 10_000);
    await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: buildDeterministicPrelude() },
      10_000,
    );
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: opts.width,
        screenHeight: opts.height,
      },
      10_000,
    );

    const loadPromise = cdp.waitForEvent('Page.loadEventFired', opts.timeoutMs);
    const navRes = await cdp.send('Page.navigate', { url: opts.targetUrl }, opts.timeoutMs);
    if (navRes.errorText) {
      throw new RenderVideoError('navigation_failed', `Page.navigate failed: ${navRes.errorText}`, { status: 502 });
    }
    await loadPromise;
    if (forbiddenNavError) throw forbiddenNavError;

    // Wait for fonts + microtask/rAF settle + optional window.__renderReady / window.__ready / window.film.ready
    const readyRes = await evalJson(
      cdp,
      `(async () => {
        const nowFn = typeof window.__uactRealNow === 'function' ? window.__uactRealNow : Date.now;
        const deadline = nowFn() + ${Math.max(5000, opts.timeoutMs)};
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => requestAnimationFrame(() => r()));
        if (window.__bootError) {
          return { ok: false, bootError: String(window.__bootError) };
        }
        if (window.__renderReady && typeof window.__renderReady.then === 'function') {
          await window.__renderReady;
        }
        if (window.__ready && typeof window.__ready.then === 'function') {
          await window.__ready;
        }
        if (window.film && window.film.ready) {
          const fr = typeof window.film.ready === 'function' ? window.film.ready() : window.film.ready;
          if (fr && typeof fr.then === 'function') await fr;
        }
        while ((window.__renderReady === false || window.__ready === false) && !window.__bootError) {
          if (nowFn() >= deadline) {
            return { ok: false, timedOut: true };
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        if (window.__bootError) {
          return { ok: false, bootError: String(window.__bootError) };
        }
        const rawDur = (typeof window.DURATION === 'number' && Number.isFinite(window.DURATION))
          ? window.DURATION
          : (window.film && typeof window.film.duration === 'number' && Number.isFinite(window.film.duration))
            ? window.film.duration
            : null;
        return {
          ok: true,
          hasRenderFrame: typeof window.renderFrame === 'function' || Boolean(window.film && typeof window.film.frame === 'function'),
          duration: rawDur,
        };
      })()`,
      opts.timeoutMs + 5000,
    );

    if (!readyRes?.ok) {
      if (readyRes?.bootError) {
        throw new RenderVideoError('page_boot_error', `Page reported __bootError: ${readyRes.bootError}`, { status: 422 });
      }
      throw new RenderVideoError('timeout', `Timed out waiting for page ready flag (window.__renderReady / window.__ready)`, { status: 504 });
    }

    const plan = computeRenderPlan({
      frames: opts.frames,
      duration: opts.duration,
      pageDuration: readyRes.duration,
      fps: opts.fps,
    });

    if (!readyRes.hasRenderFrame) {
      const msg = 'Page does not define window.renderFrame(t); rendering static/CSS frames via rAF';
      warnings.push(msg);
      emitProgress(`[uact:render-video] WARN: ${msg}`);
    }

    fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
    const ffArgs = buildFfmpegArgs({
      fps: opts.fps,
      preset: opts.preset,
      crf: opts.crf,
      outPath: opts.outPath,
    });
    ff = launchFfmpegPipe(ffmpegExe, ffArgs);

    emitProgress(
      `[uact:render-video] start browser=${browserInfo.kind} ${opts.width}x${opts.height}@${opts.fps}fps frames=${plan.frames} (${plan.duration_s}s via ${plan.source})`,
    );

    const renderStart = performance.now();
    const progressStep = Math.max(1, Math.round(opts.fps));

    for (let f = 0; f < plan.frames; f++) {
      const t = f / opts.fps;
      if (readyRes.hasRenderFrame) {
        await evalJson(
          cdp,
          `(async () => {
            const clk = window.__uactRenderClock;
            if (clk) clk.setTime(${t});
            const ret = typeof window.renderFrame === 'function'
              ? window.renderFrame(${t})
              : window.film.frame(${t});
            if (ret && typeof ret.then === 'function') await ret;
            if (clk) {
              clk.settleAnimations(${t});
              await clk.waitVisibleImages();
            }
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
            return true;
          })()`,
          opts.timeoutMs,
        );
      } else {
        await evalJson(
          cdp,
          `(async () => {
            const clk = window.__uactRenderClock;
            if (clk) {
              clk.setTime(${t});
              await clk.waitVisibleImages();
            }
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
            return true;
          })()`,
          opts.timeoutMs,
        );
      }

      const shot = await cdp.send(
        'Page.captureScreenshot',
        { format: 'png', fromSurface: true, optimizeForSpeed: true },
        opts.timeoutMs,
      );
      if (!shot?.data) {
        throw new RenderVideoError('capture_failed', `Empty screenshot returned at frame ${f}`, { status: 500 });
      }
      const pngBuf = Buffer.from(shot.data, 'base64');
      if (pngBuf.length < 64 || !pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
        throw new RenderVideoError('capture_failed', `Invalid PNG frame data at frame ${f} (${pngBuf.length} bytes)`, { status: 500 });
      }
      await writeBufferAsync(ff.stdin, pngBuf, ff);

      if (f === 0 || (f + 1) % progressStep === 0 || f === plan.frames - 1) {
        const el = ((performance.now() - renderStart) / 1000).toFixed(2);
        emitProgress(`[uact:render-video] frame ${f + 1}/${plan.frames} t=${t.toFixed(3)}s elapsed=${el}s`);
      }
    }

    ff.stdin.end();
    await ff.done;

    const st = fs.statSync(opts.outPath);
    if (!st.isFile() || st.size === 0) {
      throw new RenderVideoError('ffmpeg_error', `Output MP4 is missing or empty: ${opts.outPath}`, { status: 500 });
    }

    const wallSec = Number(((performance.now() - wallStart) / 1000).toFixed(2));
    if (pageErrors.length > 0) {
      warnings.push(`Captured ${pageErrors.length} page exception(s): ${pageErrors[0]}`);
    }

    return {
      ok: true,
      out: opts.outPath,
      width: opts.width,
      height: opts.height,
      fps: opts.fps,
      frames: plan.frames,
      duration_s: plan.duration_s,
      wall_sec: wallSec,
      browser: browserInfo.kind,
      browserPath: browserInfo.executablePath,
      ffmpeg: ffmpegExe,
      bytes: st.size,
      hasRenderFrame: readyRes.hasRenderFrame,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    if (forbiddenNavError) throw forbiddenNavError;
    throw err;
  } finally {
    if (ff && !ff.isExited()) {
      try { ff.stdin.destroy(); } catch {}
      try {
        if (process.platform === 'win32') killProcessTreeWin(ff.proc.pid);
        else ff.proc.kill('SIGKILL');
      } catch {}
    }
    await terminateBrowserCleanly(browserProc, cdp);
    removeDirWithRetries(userDataDir);
  }
}
