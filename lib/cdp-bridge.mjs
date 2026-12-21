import fs from 'node:fs';
import path from 'node:path';
import {
  CDP_CMD_TIMEOUT_MS,
  CDP_NAVIGATE_TIMEOUT_MS,
  INTERNAL_ALLOWED_ROOT_SYM,
  MAX_RESPONSE_BYTES,
  isCdpPortAllowed,
  isForbiddenUrl,
  truncateText,
  validateScreenshotOutPath,
  validateUploadFiles,
} from './config.mjs';
import { TargetAxStore } from './ax-diff.mjs';
import {
  ensureHud,
  moveHudCursor,
  pollHudSignal,
  removeHud,
  setHudPillVisible,
  setHudVisible,
} from './hud-overlay.mjs';

export function buildVisibleTextCollectorSource({ maxNodes = 15000 } = {}) {
  const limit = Math.max(100, Number(maxNodes) || 15000);
  return `((rootDoc) => {
    const MAX_NODES = ${limit};
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE']);
    const BLOCK_TAGS = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
      'HGROUP', 'HR', 'LI', 'MAIN', 'MENU', 'NAV', 'OL', 'OPTION', 'P', 'PRE', 'SECTION', 'SUMMARY',
      'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
    ]);
    const fallbackInnerText = (doc, depth = 0, seen = new Set()) => {
      if (!doc || seen.has(doc) || depth > 5) return '';
      seen.add(doc);
      const parts = [];
      try {
        const t = (doc.body && doc.body.innerText) || (doc.documentElement && doc.documentElement.innerText) || '';
        if (t) parts.push(t);
        const frames = doc.querySelectorAll ? doc.querySelectorAll('iframe,frame') : [];
        for (const fr of frames) {
          try { if (fr.contentDocument) parts.push(fallbackInnerText(fr.contentDocument, depth + 1, seen)); } catch {}
        }
      } catch {}
      return parts.join('\\n');
    };
    const isElVisible = (el, cache) => {
      if (!el || el.nodeType !== 1) return true;
      if (cache.has(el)) return cache.get(el);
      let vis = true;
      try {
        const win = el.ownerDocument && el.ownerDocument.defaultView;
        if (typeof el.checkVisibility === 'function') {
          vis = Boolean(el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
          if (!vis && win && typeof win.getComputedStyle === 'function') {
            const cs = win.getComputedStyle(el);
            if (cs && cs.display === 'contents') {
              if (cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity) === 0) {
                vis = false;
              } else {
                const parent = el.parentElement || (el.getRootNode && el.getRootNode().host) || null;
                vis = parent ? isElVisible(parent, cache) : true;
              }
            }
          }
        } else if (win && typeof win.getComputedStyle === 'function') {
          let cur = el;
          while (cur && cur.nodeType === 1) {
            const cs = win.getComputedStyle(cur);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse' || parseFloat(cs.opacity) === 0)) {
              vis = false;
              break;
            }
            cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
          }
        }
      } catch {}
      cache.set(el, vis);
      return vis;
    };
    let visited = 0;
    let overflow = false;
    const seenDocs = new Set();
    const lines = [];
    let curLine = '';
    const flushLine = () => {
      const trimmed = curLine.trim();
      if (trimmed) lines.push(trimmed);
      curLine = '';
    };
    const walkNode = (node, depth, visCache) => {
      if (!node || overflow) return;
      if (++visited > MAX_NODES) {
        overflow = true;
        return;
      }
      const nt = node.nodeType;
      if (nt === 3) {
        const raw = typeof node.nodeValue === 'string' ? node.nodeValue : '';
        if (!raw || !raw.trim()) return;
        const parent = node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
        if (parent && SKIP_TAGS.has(String(parent.tagName || '').toUpperCase())) return;
        if (!isElVisible(parent, visCache)) return;
        const norm = raw.replace(/\\s+/g, ' ');
        if (!curLine) curLine = norm.trimStart();
        else if (curLine.endsWith(' ') && norm.startsWith(' ')) curLine += norm.slice(1);
        else curLine += norm;
        return;
      }
      if (nt === 1) {
        const tag = String(node.tagName || '').toUpperCase();
        if (SKIP_TAGS.has(tag) || node.id === '__uact_hud_root') return;
        const isBlock = BLOCK_TAGS.has(tag);
        if (isBlock) flushLine();
        if (node.shadowRoot && depth <= 8 && isElVisible(node, visCache)) {
          walkChildren(node.shadowRoot, depth + 1, visCache);
        }
        if ((tag === 'IFRAME' || tag === 'FRAME') && depth <= 5 && isElVisible(node, visCache)) {
          try {
            if (node.contentDocument) walkDoc(node.contentDocument, depth + 1);
          } catch {}
        }
        walkChildren(node, depth, visCache);
        if (isBlock) flushLine();
        return;
      }
      if (nt === 9 || nt === 11) {
        walkChildren(node, depth, visCache);
      }
    };
    const walkChildren = (parent, depth, visCache) => {
      const children = parent.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        walkNode(children[i], depth, visCache);
        if (overflow) return;
      }
    };
    const walkDoc = (doc, depth) => {
      if (!doc || seenDocs.has(doc) || depth > 5 || overflow) return;
      seenDocs.add(doc);
      const start = doc.body || doc.documentElement;
      if (!start) return;
      walkNode(start, depth, new Map());
      flushLine();
    };
    walkDoc(rootDoc, 0);
    if (overflow) return fallbackInnerText(rootDoc);
    return lines.join('\\n');
  })`;
}

export class CdpError extends Error {
  constructor(code, message, { status = 500, retry = 'unsafe', details = null } = {}) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.details = details;
  }
}

const KEY_DEFS = {
  enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  end: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
};

const VALID_BROWSER_OPS = new Set([
  'click',
  'drag',
  'fill',
  'type',
  'key',
  'hotkey',
  'scroll',
  'navigate',
  'reload',
  'dialog',
  'wait',
  'wait_text',
  'wait_gone',
  'verify',
]);

// High-confidence passive anti-bot/challenge detector (read-only hint for wait-human handoff; never blocks or auto-solves)
export function detectChallengeHint({ url = '', title = '', frameUrls = [] } = {}) {
  const normTitle = String(title || '').trim();
  const urls = [String(url || ''), ...(Array.isArray(frameUrls) ? frameUrls.map((u) => String(u || '')) : [])];
  for (const u of urls) {
    if (!u) continue;
    if (/challenges\.cloudflare\.com/i.test(u)) return { vendor: 'cloudflare_turnstile', reason: 'cloudflare_challenge_frame' };
    if (/geetest\.com|gcaptcha4/i.test(u)) return { vendor: 'geetest', reason: 'geetest_frame' };
    if (/captcha\.qq\.com|t\.captcha\.qq\.com|captcha\.gtimg\.com/i.test(u)) return { vendor: 'tencent_captcha', reason: 'tencent_captcha_frame' };
    if (/cstaticdun\.126\.net|dun\.163\.com/i.test(u)) return { vendor: 'netease_yidun', reason: 'yidun_frame' };
    if (/(?:google\.com|recaptcha\.net)\/recaptcha/i.test(u)) return { vendor: 'recaptcha', reason: 'recaptcha_frame' };
    if (/hcaptcha\.com\/1\/api|newassets\.hcaptcha\.com/i.test(u)) return { vendor: 'hcaptcha', reason: 'hcaptcha_frame' };
    if (/geo\.captcha-delivery\.com|interstitial\.datadome\.co/i.test(u)) return { vendor: 'datadome', reason: 'datadome_frame' };
  }
  if (/^(Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare)$/i.test(normTitle)) {
    return { vendor: 'cloudflare_turnstile', reason: 'cloudflare_interstitial_title' };
  }
  return null;
}

export const VERIFY_PREDICATES = new Set([
  'url_contains',
  'text_contains',
  'text_absent',
  'selector_exists',
  'selector_absent',
]);

export function validateVerifyChecks(checks, { stepIndex = null } = {}) {
  const prefix = stepIndex !== null ? `Step ${stepIndex} verify` : 'verify';
  if (!Array.isArray(checks) || checks.length === 0 || checks.length > 8) {
    throw new CdpError('invalid_args', `${prefix} requires 1-8 checks`, { status: 400, retry: 'safe' });
  }
  const normalized = [];
  for (let ci = 0; ci < checks.length; ci++) {
    const c = checks[ci];
    if (!c || typeof c !== 'object' || typeof c.type !== 'string' || !VERIFY_PREDICATES.has(c.type)) {
      throw new CdpError(
        'invalid_args',
        `${prefix} check[${ci}] has unsupported type "${c?.type}". Allowed: ${[...VERIFY_PREDICATES].join(', ')}`,
        { status: 400, retry: 'safe' },
      );
    }
    const rawVal =
      typeof c.value === 'string'
        ? c.value
        : c.type === 'url_contains' && typeof c.url === 'string'
          ? c.url
          : (c.type === 'text_contains' || c.type === 'text_absent') && typeof c.text === 'string'
            ? c.text
            : (c.type === 'selector_exists' || c.type === 'selector_absent') && typeof c.selector === 'string'
              ? c.selector
              : '';
    if (!rawVal.trim()) {
      throw new CdpError('invalid_args', `${prefix} check[${ci}] (${c.type}) requires a non-empty string value`, {
        status: 400,
        retry: 'safe',
      });
    }
    normalized.push({ type: c.type, value: rawVal });
  }
  return normalized;
}

export function computeEasedScrollSteps(deltaX = 0, deltaY = 300, { human = false } = {}) {
  const dx = Number(deltaX || 0);
  const dy = Number(deltaY || 0);
  const dist = Math.hypot(dx, dy);
  if (!human || dist <= 120) {
    return [{ deltaX: dx, deltaY: dy, delayMs: 0 }];
  }
  const count = clamp(Math.round(dist / 120) + 3, 4, 12);
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const steps = [];
  let accX = 0;
  let accY = 0;
  for (let i = 1; i <= count; i++) {
    const u = easeInOutCubic(i / count);
    const targetX = i === count ? dx : Math.round(dx * u);
    const targetY = i === count ? dy : Math.round(dy * u);
    const stepX = targetX - accX;
    const stepY = targetY - accY;
    accX = targetX;
    accY = targetY;
    steps.push({
      deltaX: stepX,
      deltaY: stepY,
      delayMs: i === count ? 0 : 18 + Math.round(20 * (1 - Math.abs(i / count - 0.5) * 1.4)),
    });
  }
  return steps;
}

function modifierBitmask(mods) {
  let mask = 0;
  for (const m of mods || []) {
    const k = String(m).toLowerCase();
    if (k === 'alt' || k === 'option') mask |= 1;
    else if (k === 'ctrl' || k === 'control') mask |= 2;
    else if (k === 'meta' || k === 'cmd' || k === 'win') mask |= 4;
    else if (k === 'shift') mask |= 8;
  }
  return mask;
}

// N1 fix: Only map safe alphanumeric/space characters to Windows virtual key codes;
// punctuation ('.'=46=VK_DELETE, '-'=45=VK_INSERT, etc.) NEVER gets charCode as VK code!
export function resolveKeyDef(keyName) {
  const k = String(keyName || '');
  const lower = k.toLowerCase();
  if (KEY_DEFS[lower]) return { ...KEY_DEFS[lower], shift: false };
  if (k === ' ') return { ...KEY_DEFS.space, shift: false };
  if (/^[a-z]$/.test(k)) {
    const upper = k.toUpperCase();
    return { key: k, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: k, shift: false };
  }
  if (/^[A-Z]$/.test(k)) {
    return { key: k, code: `Key${k}`, windowsVirtualKeyCode: k.charCodeAt(0), text: k, shift: true };
  }
  if (/^[0-9]$/.test(k)) {
    return { key: k, code: `Digit${k}`, windowsVirtualKeyCode: k.charCodeAt(0), text: k, shift: false };
  }
  // Safe fallback for punctuation or special single characters: omit VK code so Blink never triggers editing keys
  return { key: k, code: '', windowsVirtualKeyCode: 0, text: k.length === 1 ? k : undefined, shift: false };
}

export function isSafeHumanKeyChar(ch) {
  return /^[A-Za-z0-9 ]$/.test(ch);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// Bell-shaped (sum of 2 uniforms) key press dwell time: [32, 81]ms, avg ~56ms
export function sampleHumanKeyDwellMs() {
  return 32 + Math.floor((Math.random() + Math.random()) * 25);
}

// Bell-shaped inter-key gap after keyUp: [20, 83]ms, avg ~52ms
export function sampleHumanKeyGapMs() {
  return 20 + Math.floor((Math.random() + Math.random()) * 32);
}

// Safe inner-box click offset strictly within middle 30%..70% (clamped to +-14px X / +-10px Y)
export function sampleSafeClickOffset(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 8 || height < 8) {
    return { dx: 0, dy: 0 };
  }
  const maxDx = Math.min(width * 0.2, 14);
  const maxDy = Math.min(height * 0.2, 10);
  const rx = Math.random() + Math.random() - 1; // [-1, 1] triangular centered at 0
  const ry = Math.random() + Math.random() - 1;
  return {
    dx: Math.round(rx * maxDx),
    dy: Math.round(ry * maxDy),
  };
}

export function generateHumanPath(startX, startY, endX, endY, { vw = 1280, vh = 800, steps = null } = {}) {
  const sx = clamp(startX, 1, Math.max(1, vw - 1));
  const sy = clamp(startY, 1, Math.max(1, vh - 1));
  const ex = clamp(endX, 1, Math.max(1, vw - 1));
  const ey = clamp(endY, 1, Math.max(1, vh - 1));
  const dx = ex - sx;
  const dy = ey - sy;
  const dist = Math.hypot(dx, dy);
  const count = Number.isInteger(steps)
    ? Math.max(4, Math.min(24, steps))
    : Math.max(7, Math.min(18, Math.round(6 + Math.log2(Math.max(16, dist)) * 1.4)));

  // Cubic Bezier control points with single-direction hand-sweep arc
  const px = dist > 1 ? -dy / dist : 0;
  const py = dist > 1 ? dx / dist : 1;
  const curvature = Math.min(64, Math.max(8, dist * 0.16));
  const arcSign = Math.random() < 0.5 ? -1 : 1;
  const bias1 = arcSign * (0.35 + Math.random() * 0.65) * curvature;
  const bias2 = (Math.random() < 0.8 ? arcSign : -arcSign) * (0.2 + Math.random() * 0.65) * curvature;
  const c1x = clamp(sx + dx * 0.28 + px * bias1, 1, Math.max(1, vw - 1));
  const c1y = clamp(sy + dy * 0.28 + py * bias1, 1, Math.max(1, vh - 1));
  const c2x = clamp(sx + dx * 0.74 + px * bias2, 1, Math.max(1, vw - 1));
  const c2y = clamp(sy + dy * 0.74 + py * bias2, 1, Math.max(1, vh - 1));

  const points = [];
  for (let i = 1; i < count; i++) {
    const t = i / count;
    // Cubic ease-in-out
    const u = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const inv = 1 - u;
    const bx = inv * inv * inv * sx + 3 * inv * inv * u * c1x + 3 * inv * u * u * c2x + u * u * u * ex;
    const by = inv * inv * inv * sy + 3 * inv * inv * u * c1y + 3 * inv * u * u * c2y + u * u * u * ey;
    const jx = (Math.random() - 0.5) * 3; // +/-1.5px intermediate jitter only
    const jy = (Math.random() - 0.5) * 3;
    points.push({
      x: Math.round(clamp(bx + jx, 1, Math.max(1, vw - 1))),
      y: Math.round(clamp(by + jy, 1, Math.max(1, vh - 1))),
      delayMs: 10 + Math.floor(Math.random() * 14),
    });
  }
  // Final landing point has ZERO jitter
  points.push({ x: Math.round(ex), y: Math.round(ey), delayMs: 12 });
  return points;
}

export function estimateHumanBatchBudgetMs(steps, { human = false } = {}) {
  let total = 0;
  for (const s of steps) {
    if (s.op === 'wait') {
      total += Math.min(10_000, Math.max(0, Number(s.ms || 0)));
    } else if (s.op === 'wait_text' || s.op === 'wait_gone' || s.op === 'verify') {
      total += Math.min(1500, Math.max(200, Number(s.timeoutMs || 1500)));
    } else if (s.op === 'click') {
      const holdMs = Number.isFinite(s.holdMs) ? clamp(Number(s.holdMs), 0, 5000) : 0;
      total += (human ? 600 : 120) + holdMs;
    } else if (s.op === 'drag') {
      total += human ? 850 : 250;
    } else if (s.op === 'scroll') {
      const dist = Math.hypot(Number(s.deltaX || 0), Number(s.deltaY ?? 300));
      total += human && dist > 120 ? 350 : 100;
    } else if (s.op === 'fill' || s.op === 'type') {
      const str = String(s.op === 'fill' ? s.value : s.text);
      if (human) {
        let keyChars = 0;
        for (const ch of str) {
          if (isSafeHumanKeyChar(ch)) keyChars += 1;
        }
        // ~56ms key dwell + ~52ms inter-key gap + headroom per key char + 250ms overhead
        total += 250 + keyChars * 140;
      } else {
        total += 150;
      }
    } else if (s.op === 'navigate' || s.op === 'reload') {
      total += 3000;
    } else {
      total += 100;
    }
  }
  return total;
}

function quadCentroid(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  if (maxX - minX <= 0 || maxY - minY <= 0) return null;
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, minX, maxX, minY, maxY };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function validateWebSocketUrlForPort(wsUrl, expectedPort) {
  let u;
  try {
    u = new URL(wsUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'ws:') return false;
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  return Number.parseInt(u.port, 10) === expectedPort;
}

export function preValidateBrowserSteps(steps, env) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new CdpError('invalid_args', 'steps must be a non-empty array', { status: 400, retry: 'safe' });
  }
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s.op !== 'string' || !VALID_BROWSER_OPS.has(s.op)) {
      throw new CdpError(
        'invalid_args',
        `Unsupported or missing browser op "${s?.op}" at step ${i}. Valid ops: ${[...VALID_BROWSER_OPS].join(', ')}`,
        { status: 400, retry: 'safe' },
      );
    }
    if (s.op === 'click') {
      const hasCoords = Number.isFinite(s.x) && Number.isFinite(s.y);
      if (!s.ref && !s.selector && !hasCoords) {
        throw new CdpError('invalid_args', `Step ${i} click requires ref, selector, or numeric {x, y}`, { status: 400, retry: 'safe' });
      }
      if (hasCoords && (s.x < 0 || s.y < 0)) {
        throw new CdpError('invalid_args', `Step ${i} click coordinates {x, y} must be >= 0`, { status: 400, retry: 'safe' });
      }
      if (s.holdMs !== undefined) {
        if (!Number.isFinite(s.holdMs) || s.holdMs < 0 || s.holdMs > 5000) {
          throw new CdpError('invalid_args', `Step ${i} click holdMs must be a number in 0..5000`, { status: 400, retry: 'safe' });
        }
      }
    }
    if (s.op === 'drag') {
      const hasStartCoords = Number.isFinite(s.x1) && Number.isFinite(s.y1);
      if (!s.ref && !s.selector && !hasStartCoords) {
        throw new CdpError('invalid_args', `Step ${i} drag requires start ref, selector, or numeric {x1, y1}`, { status: 400, retry: 'safe' });
      }
      if (hasStartCoords && (s.x1 < 0 || s.y1 < 0)) {
        throw new CdpError('invalid_args', `Step ${i} drag start coordinates {x1, y1} must be >= 0`, { status: 400, retry: 'safe' });
      }
      const hasEndCoords = Number.isFinite(s.x2) && Number.isFinite(s.y2);
      const hasDelta = Number.isFinite(s.dx) && Number.isFinite(s.dy);
      if (!s.toRef && !s.toSelector && !hasEndCoords && !hasDelta) {
        throw new CdpError('invalid_args', `Step ${i} drag requires target toRef, toSelector, numeric {x2, y2}, or {dx, dy}`, { status: 400, retry: 'safe' });
      }
      if (hasEndCoords && (s.x2 < 0 || s.y2 < 0)) {
        throw new CdpError('invalid_args', `Step ${i} drag end coordinates {x2, y2} must be >= 0`, { status: 400, retry: 'safe' });
      }
      if (s.steps !== undefined && (!Number.isInteger(s.steps) || s.steps < 2 || s.steps > 30)) {
        throw new CdpError('invalid_args', `Step ${i} drag steps must be an integer in 2..30`, { status: 400, retry: 'safe' });
      }
    }
    if (s.op === 'fill') {
      if (!s.ref && !s.selector) {
        throw new CdpError('invalid_args', `Step ${i} fill requires ref or selector`, { status: 400, retry: 'safe' });
      }
      if (typeof s.value !== 'string') {
        throw new CdpError('invalid_args', `Step ${i} fill requires string value`, { status: 400, retry: 'safe' });
      }
    }
    if (s.op === 'type' && typeof s.text !== 'string') {
      throw new CdpError('invalid_args', `Step ${i} type requires string text`, { status: 400, retry: 'safe' });
    }
    if (s.op === 'key' && (typeof s.key !== 'string' || !s.key)) {
      throw new CdpError('invalid_args', `Step ${i} key requires non-empty key`, { status: 400, retry: 'safe' });
    }
    if (s.op === 'hotkey' && (!Array.isArray(s.keys) || s.keys.length < 2)) {
      throw new CdpError('invalid_args', `Step ${i} hotkey requires keys array (>=2)`, { status: 400, retry: 'safe' });
    }
    if ((s.op === 'wait_text' || s.op === 'wait_gone') && (typeof s.text !== 'string' || !s.text.trim())) {
      throw new CdpError('invalid_args', `Step ${i} ${s.op} requires non-empty text (supports "|" alternatives)`, { status: 400, retry: 'safe' });
    }
    if (s.op === 'verify') {
      validateVerifyChecks(s.checks, { stepIndex: i });
      if (s.stableSamples !== undefined && (!Number.isInteger(s.stableSamples) || s.stableSamples < 1 || s.stableSamples > 5)) {
        throw new CdpError('invalid_args', `Step ${i} verify stableSamples must be an integer in 1..5`, { status: 400, retry: 'safe' });
      }
    }
    if (s.op === 'dialog') {
      const hasBool = typeof s.accept === 'boolean';
      const hasAction = s.action === 'accept' || s.action === 'dismiss';
      if (!hasBool && !hasAction) {
        throw new CdpError('invalid_args', `Step ${i} dialog requires accept: true|false or action: "accept"|"dismiss"`, { status: 400, retry: 'safe' });
      }
      if (hasBool && hasAction && s.accept !== (s.action === 'accept')) {
        throw new CdpError('invalid_args', `Step ${i} dialog has conflicting accept=${s.accept} and action="${s.action}"`, { status: 400, retry: 'safe' });
      }
    }
    if (s.op === 'navigate') {
      if (typeof s.url !== 'string') {
        throw new CdpError('invalid_args', `Step ${i} navigate requires url string`, { status: 400, retry: 'safe' });
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(s.url);
      } catch {
        throw new CdpError('invalid_args', `Step ${i} navigate has malformed URL: ${s.url}`, { status: 400, retry: 'safe' });
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new CdpError('invalid_args', `Step ${i} navigate only allows http(s) URLs`, { status: 400, retry: 'safe' });
      }
      // N2: Block navigation to forbidden domains BEFORE sending Page.navigate
      const forb = isForbiddenUrl(s.url, env);
      if (forb.forbidden) {
        throw new CdpError('url_forbidden', forb.message, { status: 403, retry: 'safe' });
      }
    }
  }
}

// === Transport 1: Raw CDP WebSocket (cdp:<port>:<targetId>) ===
class RawWsTransport {
  constructor(wsUrl, targetLabel) {
    this.kind = 'cdp';
    this.wsUrl = wsUrl;
    this.targetLabel = targetLabel;
    this.ws = null;
    this.reqId = 0;
    this.pending = new Map();
    this.closed = false;
    this.onEventCb = null;
    this.onDisconnectCb = null;
  }

  async connect(timeoutMs = 5000) {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new CdpError('cdp_connect_timeout', `Timed out connecting to ${this.wsUrl}`, { status: 504, retry: 'safe' }));
      }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new CdpError('cdp_connect_error', `WebSocket error connecting to ${this.wsUrl}: ${ev?.message || 'failed'}`, { status: 502, retry: 'safe' }));
      }, { once: true });
    });

    ws.addEventListener('message', (ev) => this._onMessage(ev.data));
    ws.addEventListener('close', () => this._handleClose('WebSocket closed'));
    ws.addEventListener('error', () => this._handleClose('WebSocket error'));
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new CdpError('cdp_error', msg.error.message || JSON.stringify(msg.error), { status: 422, retry: 'unsafe', details: msg.error }));
      } else {
        waiter.resolve(msg.result || {});
      }
      return;
    }
    if (msg.method && this.onEventCb) {
      this.onEventCb(msg.sessionId || null, msg.method, msg.params || {});
    }
  }

  _handleClose(reason) {
    if (this.closed) return;
    this.closed = true;
    const err = new CdpError('cdp_disconnected', `CDP target ${this.targetLabel} disconnected: ${reason}`, { status: 502, retry: 'unsafe' });
    for (const [, waiter] of this.pending.entries()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
    if (this.onDisconnectCb) this.onDisconnectCb(reason);
  }

  sendRaw(method, params, sessionId, timeoutMs, { poisonOnTimeout = true } = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return {
        id: null,
        promise: Promise.reject(new CdpError('cdp_disconnected', `CDP socket not open for ${this.targetLabel}`, { status: 502, retry: 'unsafe' })),
      };
    }
    const id = ++this.reqId;
    const promise = new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          this.pending.delete(id);
          if (poisonOnTimeout) this.close();
          reject(
            new CdpError(
              'outcome_unknown',
              `CDP command ${method} timed out after ${timeoutMs}ms${poisonOnTimeout ? '; socket reset' : ''}`,
              { status: 504, retry: 'unsafe' },
            ),
          );
        }, timeoutMs);
      }
      this.pending.set(id, waiter);
      try {
        const envelope = sessionId ? { id, sessionId, method, params } : { id, method, params };
        this.ws.send(JSON.stringify(envelope));
      } catch (err) {
        if (waiter.timer) clearTimeout(waiter.timer);
        this.pending.delete(id);
        reject(new CdpError('cdp_send_error', err.message, { status: 502, retry: 'unsafe' }));
      }
    });
    return { id, promise };
  }

  disarmPending(id) {
    if (id !== null && this.pending.has(id)) {
      const w = this.pending.get(id);
      if (w.timer) clearTimeout(w.timer);
      this.pending.set(id, { timer: null, resolve: () => {}, reject: () => {} });
    }
  }

  isOpen() {
    return !this.closed && this.ws?.readyState === WebSocket.OPEN;
  }

  close() {
    if (this.closed) return;
    try { this.ws?.close(); } catch {}
    this._handleClose('closed by gateway');
  }
}

// === Transport 2: Extension chrome.debugger Multiplexed Transport (ext:<instanceId>:<tabId>) ===
class ExtDebuggerTransport {
  constructor(extHub, instanceId, tabId) {
    this.kind = 'ext';
    this.extHub = extHub;
    this.instanceId = instanceId;
    this.tabId = tabId;
    this.closed = false;
    this.onEventCb = null;
    this.onDisconnectCb = null;
    this.localReqId = 0;
    this.localPending = new Map();

    this._boundEvent = (ev) => {
      if (ev.instanceId === this.instanceId && ev.tabId === this.tabId && this.onEventCb) {
        this.onEventCb(ev.sessionId || null, ev.method, ev.params || {});
      }
    };
    this._boundDetach = (ev) => {
      if (ev.instanceId === this.instanceId && ev.tabId === this.tabId) {
        this._handleClose(`debugger detached (${ev.reason})`);
      }
    };
    this._boundInstDrop = (instId, reason) => {
      if (instId === this.instanceId) {
        this._handleClose(`extension disconnected (${reason})`);
      }
    };
  }

  async connect(timeoutMs = 5000) {
    this.extHub.on('cdp_event', this._boundEvent);
    this.extHub.on('cdp_detach', this._boundDetach);
    this.extHub.on('disconnected', this._boundInstDrop);
    try {
      await this.extHub.attachTab(this.instanceId, this.tabId, timeoutMs);
    } catch (err) {
      this._removeListeners();
      this.closed = true;
      throw new CdpError(err.code || 'ext_attach_failed', err.message, { status: err.status || 502, retry: 'safe' });
    }
  }

  _removeListeners() {
    this.extHub.off('cdp_event', this._boundEvent);
    this.extHub.off('cdp_detach', this._boundDetach);
    this.extHub.off('disconnected', this._boundInstDrop);
  }

  _handleClose(reason) {
    if (this.closed) return;
    this.closed = true;
    this._removeListeners();
    const err = new CdpError('cdp_disconnected', `Extension tab ${this.instanceId}:${this.tabId} closed: ${reason}`, { status: 502, retry: 'unsafe' });
    for (const [, waiter] of this.localPending.entries()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.localPending.clear();
    if (this.onDisconnectCb) this.onDisconnectCb(reason);
  }

  sendRaw(method, params, sessionId, timeoutMs, { poisonOnTimeout = true } = {}) {
    if (this.closed) {
      return {
        id: null,
        promise: Promise.reject(new CdpError('cdp_disconnected', `Extension tab ${this.tabId} is detached`, { status: 502, retry: 'unsafe' })),
      };
    }
    const id = ++this.localReqId;
    const promise = new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null, disarmed: false };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          this.localPending.delete(id);
          // A6: Single-tab timeout ONLY detaches THIS tab — never closes shared /ext WebSocket!
          if (poisonOnTimeout) this.close();
          reject(
            new CdpError(
              'outcome_unknown',
              `Extension CDP ${method} timed out after ${timeoutMs}ms${poisonOnTimeout ? '; tab detached' : ''}`,
              { status: 504, retry: 'unsafe' },
            ),
          );
        }, timeoutMs);
      }
      this.localPending.set(id, waiter);
      // Pass a generous underlying RPC timeout (60s) when disarmed for dialogs so extHub won't prematurely reject
      this.extHub
        .sendCdpCommand(this.instanceId, this.tabId, method, params, sessionId, Math.max(timeoutMs + 2000, 15_000))
        .then(
          (res) => {
            if (!this.localPending.has(id)) return;
            const w = this.localPending.get(id);
            this.localPending.delete(id);
            if (w.timer) clearTimeout(w.timer);
            if (!w.disarmed) w.resolve(res || {});
          },
          (err) => {
            if (!this.localPending.has(id)) return;
            const w = this.localPending.get(id);
            this.localPending.delete(id);
            if (w.timer) clearTimeout(w.timer);
            if (!w.disarmed) {
              w.reject(new CdpError(err.code || 'cdp_error', err.message, { status: err.status || 422, retry: err.retry || 'unsafe' }));
            }
          },
        );
    });
    return { id, promise };
  }

  disarmPending(id) {
    if (id !== null && this.localPending.has(id)) {
      const w = this.localPending.get(id);
      if (w.timer) clearTimeout(w.timer);
      w.timer = null;
      w.disarmed = true;
    }
  }

  isOpen() {
    return !this.closed && this.extHub.instances.has(this.instanceId);
  }

  close() {
    if (this.closed) return;
    this._handleClose('closed by gateway');
    this.extHub.detachTab(this.instanceId, this.tabId).catch(() => {});
  }
}

class CdpTargetSession {
  constructor(key, transport, env, onCloseCb) {
    this.key = key;
    this.transport = transport;
    this.env = env;
    this.onCloseCb = onCloseCb;
    this.axStore = new TargetAxStore({ maxSnapshots: 5, maxBackendRefs: 10_000 });
    this.activeDialog = null; // { sessionId, type, message, url }
    this.dialogInterruptCb = null;
    this.fileChooserWaiters = new Map(); // sessionKey -> { resolve, reject }
    this.frameLoadWaiters = [];
    this.isolatedWorlds = new Map(); // `${sessionId||'main'}|${frameId}` -> executionContextId
    this.childSessions = new Map(); // childSessionId -> { parentSessionId, frameId, url }
    this.frameMeta = new Map(); // frameId -> { parentFrameId, sessionId, url }
    this.mainFrameId = null;
    this.mainUrl = '';
    this.lastX = 120;
    this.lastY = 120;
    this.lastUsedAt = Date.now();
    this.hudEnabled = false;
    this.closed = false;

    this.transport.onEventCb = (sessionId, method, params) => this._onEvent(sessionId, method, params);
    this.transport.onDisconnectCb = (reason) => this._handleDisconnect(reason);
  }

  async connect(timeoutMs = 5000) {
    await this.transport.connect(timeoutMs);
    try {
      // Initialize required CDP domains — deliberately omit Runtime.enable (anti-bot hygiene)
      await this.send('Page.enable', {}, 4000);
      await this.send('DOM.enable', {}, 4000);
      await this.send('Accessibility.enable', {}, 4000);
      await this.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 3000, { poisonOnTimeout: false }).catch(() => {});
      // Auto-attach OOPIF iframes only (exclude workers)
      await this.send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] },
        3000,
        { poisonOnTimeout: false },
      ).catch(() => {});
      // Hydrate main frame id & url
      const ft = await this.send('Page.getFrameTree', {}, 2500, { poisonOnTimeout: false }).catch(() => null);
      if (ft?.frameTree) {
        this._recordFrameTree(ft.frameTree, null);
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  _recordFrameTree(treeNode, sessionId) {
    if (!treeNode || !treeNode.frame) return;
    const f = treeNode.frame;
    if (!sessionId && !f.parentId) {
      this.mainFrameId = f.id;
      this.mainUrl = f.url || '';
    }
    // Preserve OOPIF sessionId if this frame was already attached as an OOPIF
    const existing = this.frameMeta.get(f.id);
    const effectiveSessionId = sessionId || existing?.sessionId || null;
    this.frameMeta.set(f.id, {
      parentFrameId: f.parentId || existing?.parentFrameId || null,
      sessionId: effectiveSessionId,
      url: f.url || '',
    });
    for (const ch of treeNode.childFrames || []) {
      this._recordFrameTree(ch, sessionId);
    }
  }

  _handleDisconnect(reason) {
    if (this.closed) return;
    this.closed = true;
    const err = new CdpError('cdp_disconnected', `Session ${this.key} disconnected: ${reason}`, { status: 502, retry: 'unsafe' });
    for (const [, w] of this.fileChooserWaiters.entries()) w.reject(err);
    this.fileChooserWaiters.clear();
    for (const fw of this.frameLoadWaiters.splice(0)) fw.reject(err);
    this.isolatedWorlds.clear();
    this.childSessions.clear();
    if (this.onCloseCb) this.onCloseCb();
  }

  _onEvent(eventSessionId, method, params) {
    if (method === 'Target.attachedToTarget') {
      // Grok #2: Child sessionId is in params.sessionId, NOT source.sessionId!
      const childSid = params?.sessionId;
      const tInfo = params?.targetInfo || {};
      if (!childSid) return;
      if (tInfo.type && tInfo.type !== 'iframe') return;
      if (isForbiddenUrl(tInfo.url, this.env).forbidden) {
        // Immediately detach forbidden OOPIF iframe
        this.send('Target.detachFromTarget', { sessionId: childSid }, 2000, { poisonOnTimeout: false, sessionId: eventSessionId }).catch(() => {});
        return;
      }
      const frameId = tInfo.targetId || childSid;
      this.childSessions.set(childSid, {
        parentSessionId: eventSessionId || null,
        frameId,
        url: tInfo.url || '',
      });
      const existingMeta = this.frameMeta.get(frameId);
      this.frameMeta.set(frameId, {
        parentFrameId: existingMeta?.parentFrameId || this.mainFrameId,
        sessionId: childSid,
        url: tInfo.url || '',
      });
      // Recursive auto-attach for grandchild OOPIFs + enable core domains (non-poisoning)
      this._initChildSession(childSid);
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      const childSid = params?.sessionId;
      if (childSid) {
        this.childSessions.delete(childSid);
        this.axStore.invalidateSession(childSid);
        for (const k of [...this.isolatedWorlds.keys()]) {
          if (k.startsWith(`${childSid}|`)) this.isolatedWorlds.delete(k);
        }
      }
      return;
    }

    if (method === 'Page.javascriptDialogOpening') {
      this.activeDialog = {
        sessionId: eventSessionId || null,
        type: params.type || 'alert',
        message: params.message || '',
        url: params.url || '',
        defaultPrompt: params.defaultPrompt || '',
      };
      if (this.dialogInterruptCb) {
        const cb = this.dialogInterruptCb;
        this.dialogInterruptCb = null;
        cb(this.activeDialog);
      }
      // Wake ALL pending navigate/reload lifecycle waiters (even when a child OOPIF opens an alert blocking main load)
      for (let i = this.frameLoadWaiters.length - 1; i >= 0; i--) {
        const fw = this.frameLoadWaiters[i];
        this.frameLoadWaiters.splice(i, 1);
        fw.resolve({ _dialogOpened: this.activeDialog });
      }
      return;
    }

    if (method === 'Page.javascriptDialogClosed') {
      if (!this.activeDialog || (this.activeDialog.sessionId || null) === (eventSessionId || null)) {
        this.activeDialog = null;
      }
      return;
    }

    if (method === 'Page.frameNavigated') {
      const frame = params?.frame;
      if (!frame) return;
      const isTopMain = !eventSessionId && !frame.parentId;
      if (isForbiddenUrl(frame.url, this.env).forbidden) {
        if (isTopMain) {
          this.close();
        } else if (eventSessionId) {
          this.childSessions.delete(eventSessionId);
          this.axStore.invalidateSession(eventSessionId);
          this.send('Target.detachFromTarget', { sessionId: eventSessionId }, 2000, { poisonOnTimeout: false }).catch(() => {});
        }
        return;
      }
      if (isTopMain) {
        this.mainFrameId = frame.id;
        this.mainUrl = frame.url || '';
        this.axStore.resetDocument();
        this.isolatedWorlds.clear();
      } else {
        // Invalidate ONLY the navigated child frame + its isolated world
        this.axStore.invalidateFrame(eventSessionId || null, frame.id);
        this.isolatedWorlds.delete(`${eventSessionId || 'main'}|${frame.id}`);
        const prev = this.frameMeta.get(frame.id);
        this.frameMeta.set(frame.id, {
          parentFrameId: frame.parentId || prev?.parentFrameId || this.mainFrameId,
          sessionId: eventSessionId || prev?.sessionId || null,
          url: frame.url || '',
        });
        if (eventSessionId && this.childSessions.has(eventSessionId)) {
          this.childSessions.get(eventSessionId).url = frame.url || '';
        }
      }
      return;
    }

    if (method === 'DOM.documentUpdated') {
      // Grok #2: Only invalidate frames owned by THIS sessionId (never wipe main frame on child update!)
      if (!eventSessionId) {
        this.axStore.invalidateSession(null);
      } else {
        this.axStore.invalidateSession(eventSessionId);
      }
      return;
    }

    if (method === 'Page.fileChooserOpened') {
      const skey = eventSessionId || 'main';
      const w = this.fileChooserWaiters.get(skey) || this.fileChooserWaiters.get('main');
      if (w) {
        this.fileChooserWaiters.delete(skey);
        w.resolve({ ...params, _sessionId: eventSessionId || null });
      }
      return;
    }

    if (method === 'Page.loadEventFired' || method === 'Page.domContentEventFired') {
      const evType = method === 'Page.loadEventFired' ? 'load' : 'domcontentloaded';
      for (let i = this.frameLoadWaiters.length - 1; i >= 0; i--) {
        const fw = this.frameLoadWaiters[i];
        if ((fw.sessionId || null) !== (eventSessionId || null)) continue;
        if (fw.waitUntil === evType || (fw.waitUntil === 'domcontentloaded' && evType === 'load')) {
          this.frameLoadWaiters.splice(i, 1);
          fw.resolve();
        }
      }
    }
  }

  _initChildSession(childSid) {
    (async () => {
      try {
        await this.send('Page.enable', {}, 3000, { sessionId: childSid, poisonOnTimeout: false });
        await this.send('DOM.enable', {}, 3000, { sessionId: childSid, poisonOnTimeout: false });
        await this.send('Accessibility.enable', {}, 3000, { sessionId: childSid, poisonOnTimeout: false });
        await this.send(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] },
          3000,
          { sessionId: childSid, poisonOnTimeout: false },
        );
        const ft = await this.send('Page.getFrameTree', {}, 2500, { sessionId: childSid, poisonOnTimeout: false });
        if (ft?.frameTree) {
          this._recordFrameTree(ft.frameTree, childSid);
        }
      } catch {
        // Non-fatal: child frame may have detached or been a non-page target
      }
    })();
  }

  send(method, params = {}, timeoutMs = CDP_CMD_TIMEOUT_MS, { sessionId = null, poisonOnTimeout = true } = {}) {
    this.lastUsedAt = Date.now();
    return this.transport.sendRaw(method, params, sessionId, timeoutMs, { poisonOnTimeout }).promise;
  }

  sendAllowDialog(method, params = {}, timeoutMs = CDP_CMD_TIMEOUT_MS, { sessionId = null } = {}) {
    this.lastUsedAt = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false;
      const { id, promise } = this.transport.sendRaw(method, params, sessionId, timeoutMs, { poisonOnTimeout: true });

      this.dialogInterruptCb = (dialog) => {
        if (settled) return;
        settled = true;
        this.transport.disarmPending(id);
        resolve({ _dialogOpened: dialog });
      };

      promise.then(
        (res) => {
          if (settled) return;
          settled = true;
          this.dialogInterruptCb = null;
          resolve({ _result: res });
        },
        (err) => {
          if (settled) return;
          settled = true;
          this.dialogInterruptCb = null;
          reject(err);
        },
      );
    });
  }

  createLifecycleWaiter(waitUntil, timeoutMs, sessionId = null) {
    let fw = null;
    let timer = null;
    let settled = false;

    const promise = new Promise((resolve, reject) => {
      fw = {
        sessionId,
        waitUntil,
        resolve: (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        },
        reject: (e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(e);
        },
      };
      timer = setTimeout(() => {
        const idx = this.frameLoadWaiters.indexOf(fw);
        if (idx >= 0) this.frameLoadWaiters.splice(idx, 1);
        fw.reject(new CdpError('outcome_unknown', `Navigation wait (${waitUntil}) timed out after ${timeoutMs}ms`, { status: 504, retry: 'unsafe' }));
      }, timeoutMs);
      this.frameLoadWaiters.push(fw);
    });
    promise.catch(() => {});

    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = this.frameLoadWaiters.indexOf(fw);
      if (idx >= 0) this.frameLoadWaiters.splice(idx, 1);
    };

    return { promise, cancel };
  }

  async getIsolatedContextId(sessionId, frameId, timeoutMs = 3000) {
    const resolvedFrameId = frameId && frameId !== 'root' ? frameId : this.mainFrameId;
    if (!resolvedFrameId) {
      const ft = await this.send('Page.getFrameTree', {}, 2500, { sessionId, poisonOnTimeout: false });
      if (ft?.frameTree?.frame?.id) {
        this._recordFrameTree(ft.frameTree, sessionId);
      }
    }
    const fid = frameId && frameId !== 'root' ? frameId : this.mainFrameId;
    if (!fid) return null;

    const key = `${sessionId || 'main'}|${fid}`;
    if (this.isolatedWorlds.has(key)) {
      return this.isolatedWorlds.get(key);
    }
    // Deliberately omit grantUniveralAccess (uses safe default false)
    const res = await this.send(
      'Page.createIsolatedWorld',
      { frameId: fid, worldName: 'uact_iso' },
      timeoutMs,
      { sessionId, poisonOnTimeout: false },
    );
    if (Number.isInteger(res?.executionContextId)) {
      this.isolatedWorlds.set(key, res.executionContextId);
      return res.executionContextId;
    }
    return null;
  }

  invalidateIsolatedContext(sessionId, frameId) {
    const fid = frameId && frameId !== 'root' ? frameId : this.mainFrameId;
    if (!fid) return;
    this.isolatedWorlds.delete(`${sessionId || 'main'}|${fid}`);
  }

  releaseObjectSafe(objectId, sessionId = null) {
    if (!objectId) return;
    this.send('Runtime.releaseObject', { objectId }, 1500, { sessionId, poisonOnTimeout: false }).catch(() => {});
  }

  close() {
    if (this.closed) return;
    this.transport.close();
    this._handleDisconnect('closed by gateway');
  }
}

export class CdpBridge {
  constructor({ env = process.env, extHub = null, idleTtlMs = 120_000 } = {}) {
    this.env = env;
    this.extHub = extHub;
    this.idleTtlMs = idleTtlMs;
    this.sessions = new Map(); // lockKey -> CdpTargetSession
    this.connectLocks = new Map();
    this.sweepTimer = setInterval(() => this._sweepIdle(), 30_000);
    this.sweepTimer.unref();
  }

  _sweepIdle() {
    const now = Date.now();
    for (const [k, sess] of this.sessions.entries()) {
      if (now - sess.lastUsedAt > this.idleTtlMs) {
        sess.close();
        this.sessions.delete(k);
      }
    }
  }

  _assertPortAllowed(port) {
    const check = isCdpPortAllowed(port, this.env);
    if (!check.allowed) {
      throw new CdpError(check.code, check.message, { status: 403, retry: 'safe' });
    }
  }

  async listPagesOnPorts(ports, timeoutMs = 3000) {
    const pages = [];
    for (const port of ports) {
      this._assertPortAllowed(port);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
        if (!res.ok) continue;
        const arr = await res.json();
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (item && item.type === 'page' && item.id && item.webSocketDebuggerUrl) {
            if (!validateWebSocketUrlForPort(item.webSocketDebuggerUrl, port)) continue;
            if (isForbiddenUrl(item.url, this.env).forbidden) continue;
            pages.push({
              target: `cdp:${port}:${item.id}`,
              port,
              targetId: item.id,
              title: item.title || '',
              url: item.url || '',
            });
          }
        }
      } catch {
        // Port not listening — skip cleanly
      } finally {
        clearTimeout(timer);
      }
    }
    return pages;
  }

  async _getSessionUnlocked(target, ctx) {
    const key = target.lockKey;
    const existing = this.sessions.get(key);
    if (existing && !existing.closed && existing.transport.isOpen()) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    if (this.connectLocks.has(key)) {
      return this.connectLocks.get(key);
    }

    const p = (async () => {
      let transport;
      if (target.kind === 'cdp') {
        this._assertPortAllowed(target.port);
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), Math.min(3000, Math.max(500, ctx.remainingMs())));
        let list;
        try {
          const res = await fetch(`http://127.0.0.1:${target.port}/json/list`, { signal: ctrl.signal });
          if (!res.ok) throw new CdpError('target_not_found', `CDP /json/list on port ${target.port} returned ${res.status}`, { status: 502, retry: 'safe' });
          list = await res.json();
        } catch (err) {
          if (err instanceof CdpError) throw err;
          throw new CdpError('target_not_found', `Cannot reach Chrome CDP on 127.0.0.1:${target.port}: ${err.message}`, { status: 502, retry: 'safe' });
        } finally {
          clearTimeout(t);
        }
        const match = Array.isArray(list) ? list.find((item) => item && item.id === target.targetId) : null;
        if (!match || !match.webSocketDebuggerUrl) {
          throw new CdpError('target_not_found', `CDP target ${target.targetId} not found on port ${target.port}`, { status: 404, retry: 'safe' });
        }
        if (!validateWebSocketUrlForPort(match.webSocketDebuggerUrl, target.port)) {
          throw new CdpError('port_forbidden', `CDP webSocketDebuggerUrl does not match 127.0.0.1:${target.port}`, { status: 403, retry: 'safe' });
        }
        const forb = isForbiddenUrl(match.url, this.env);
        if (forb.forbidden) {
          throw new CdpError('url_forbidden', forb.message, { status: 403, retry: 'safe' });
        }
        transport = new RawWsTransport(match.webSocketDebuggerUrl, target.raw);
      } else if (target.kind === 'ext') {
        if (!this.extHub) {
          throw new CdpError('ext_not_connected', 'Extension bridge is not enabled', { status: 503, retry: 'safe' });
        }
        transport = new ExtDebuggerTransport(this.extHub, target.instanceId, target.tabId);
      } else {
        throw new CdpError('invalid_target', `Unsupported browser target: ${target.raw}`, { status: 400, retry: 'safe' });
      }

      const sess = new CdpTargetSession(key, transport, this.env, () => {
        if (this.sessions.get(key) === sess) this.sessions.delete(key);
      });
      await sess.connect(Math.min(5000, Math.max(1000, ctx.remainingMs())));
      this.sessions.set(key, sess);
      return sess;
    })();

    this.connectLocks.set(key, p);
    try {
      return await p;
    } finally {
      this.connectLocks.delete(key);
    }
  }

  async detachUnlocked(target) {
    const sess = this.sessions.get(target.lockKey);
    if (sess) {
      if (sess.hudEnabled && !sess.closed) {
        await removeHud(sess, { timeoutMs: 350 }).catch(() => {});
      }
      sess.close();
      this.sessions.delete(target.lockKey);
    }
    if (target.kind === 'ext' && this.extHub) {
      await this.extHub.detachTab(target.instanceId, target.tabId).catch(() => {});
    }
    return { ok: true, target: target.raw, detached: true };
  }

  _assertNoOpenDialog(sess) {
    if (sess.activeDialog) {
      throw new CdpError(
        'dialog_open',
        `Page has an open ${sess.activeDialog.type} dialog: "${sess.activeDialog.message}". Handle it with op:"dialog" first.`,
        { status: 409, retry: 'unsafe', details: sess.activeDialog },
      );
    }
  }

  // B3 + A8: Check live main URL + ALL tracked frames & child sessions before every step
  async _assertNoForbiddenFrames(sess, { targetFrameId = null, targetSessionId = null } = {}) {
    const ft = await sess.send('Page.getFrameTree', {}, 2000, { poisonOnTimeout: false }).catch(() => null);
    if (ft?.frameTree) {
      sess._recordFrameTree(ft.frameTree, null);
    }
    const mainCheck = isForbiddenUrl(sess.mainUrl, this.env);
    if (mainCheck.forbidden) {
      sess.close();
      throw new CdpError('url_forbidden', mainCheck.message, { status: 403, retry: 'safe' });
    }
    for (const [childSid, info] of [...sess.childSessions.entries()]) {
      const cCheck = isForbiddenUrl(info.url, this.env);
      if (cCheck.forbidden) {
        sess.childSessions.delete(childSid);
        sess.axStore.invalidateSession(childSid);
        sess.send('Target.detachFromTarget', { sessionId: childSid }, 2000, { poisonOnTimeout: false }).catch(() => {});
        if (childSid === targetSessionId) {
          throw new CdpError('url_forbidden', cCheck.message, { status: 403, retry: 'safe' });
        }
      }
    }
    for (const [fid, meta] of sess.frameMeta.entries()) {
      const fCheck = isForbiddenUrl(meta.url, this.env);
      if (fCheck.forbidden && fid === targetFrameId) {
        throw new CdpError('url_forbidden', fCheck.message, { status: 403, retry: 'safe' });
      }
    }
  }

  async _resolveTargetNode(sess, { ref, selector }, ctx) {
    if (ref) {
      const r = sess.axStore.resolveRef(ref);
      if (!r.ok) {
        throw new CdpError(r.code, r.message, { status: 404, retry: 'safe' });
      }
      return { sessionId: r.sessionId, frameId: r.frameId, backendDOMNodeId: r.backendDOMNodeId };
    }
    if (selector) {
      const bid = await this._pierceQuerySelector(sess, selector, null, ctx);
      if (!bid) {
        throw new CdpError('ref_not_found', `Selector "${selector}" matched no element (including shadow roots)`, { status: 404, retry: 'safe' });
      }
      return { sessionId: null, frameId: sess.mainFrameId || 'root', backendDOMNodeId: bid };
    }
    throw new CdpError('invalid_args', 'Either ref or selector must be provided', { status: 400, retry: 'safe' });
  }

  async _pierceQuerySelector(sess, selector, sessionId, ctx) {
    const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const { root } = await sess.send('DOM.getDocument', { depth: -1, pierce: true }, cmdBudget, { sessionId });
    if (!root) return null;

    try {
      const q = await sess.send('DOM.querySelector', { nodeId: root.nodeId, selector }, cmdBudget, { sessionId });
      if (q && q.nodeId > 0) {
        const desc = await sess.send('DOM.describeNode', { nodeId: q.nodeId }, cmdBudget, { sessionId });
        if (desc?.node?.backendNodeId) return desc.node.backendNodeId;
      }
    } catch {}

    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (Array.isArray(node.shadowRoots)) {
        for (const sr of node.shadowRoots) {
          if (sr.nodeId) {
            try {
              const q = await sess.send('DOM.querySelector', { nodeId: sr.nodeId, selector }, cmdBudget, { sessionId });
              if (q && q.nodeId > 0) {
                const desc = await sess.send('DOM.describeNode', { nodeId: q.nodeId }, cmdBudget, { sessionId });
                if (desc?.node?.backendNodeId) return desc.node.backendNodeId;
              }
            } catch {}
          }
          stack.push(sr);
        }
      }
      if (Array.isArray(node.children)) {
        for (const ch of node.children) stack.push(ch);
      }
    }
    return null;
  }

  async _getLocalStablePoint(sess, backendNodeId, sessionId, ctx) {
    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));

    const readVisiblePoint = async () => {
      let quadsRes;
      try {
        quadsRes = await sess.send('DOM.getContentQuads', { backendNodeId }, cmdBudget(), { sessionId });
      } catch {
        return null;
      }
      const metrics = await sess.send('Page.getLayoutMetrics', {}, cmdBudget(), { sessionId });
      const vp = metrics?.cssVisualViewport || metrics?.visualViewport || { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 };
      const vw = vp.clientWidth || 1280;
      const vh = vp.clientHeight || 800;
      const pageX = vp.pageX || 0;
      const pageY = vp.pageY || 0;

      for (const quad of quadsRes?.quads || []) {
        const c = quadCentroid(quad);
        if (!c) continue;
        if (c.x >= 0 && c.x <= vw && c.y >= 0 && c.y <= vh) {
          return { x: c.x, y: c.y, docX: c.x + pageX, docY: c.y + pageY, vw, vh, width: c.maxX - c.minX, height: c.maxY - c.minY };
        }
      }
      return { offscreen: true, vw, vh };
    };

    let pt = await readVisiblePoint();
    if (!pt || pt.offscreen) {
      try {
        await sess.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, cmdBudget(), { sessionId });
      } catch {}
      let prev = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await sleep(50);
        const cur = await readVisiblePoint();
        if (cur && !cur.offscreen) {
          if (prev && Math.abs(cur.x - prev.x) < 1 && Math.abs(cur.y - prev.y) < 1) {
            pt = cur;
            break;
          }
          prev = cur;
          pt = cur;
        }
      }
    }

    if (!pt || pt.offscreen) {
      throw new CdpError('hit_mismatch', `Target node ${backendNodeId} has no visible content quad inside viewport`, { status: 409, retry: 'safe' });
    }
    return pt;
  }

  // B5 / Grok #1: Translate OOPIF child coords up through every parent iframe content box & collect per-level hit checks
  async _resolveClickGeometry(sess, node, ctx) {
    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const innerPt = await this._getLocalStablePoint(sess, node.backendDOMNodeId, node.sessionId, ctx);

    // Same-process (main frame or same-origin iframe in main session): Chromium's DOM.getContentQuads is already top-level viewport!
    if (!node.sessionId) {
      return {
        topX: innerPt.x,
        topY: innerPt.y,
        topVw: innerPt.vw,
        topVh: innerPt.vh,
        width: innerPt.width || 0,
        height: innerPt.height || 0,
        innerSessionId: null,
        innerFrameId: node.frameId,
        innerDocX: innerPt.docX,
        innerDocY: innerPt.docY,
        parentChecks: [],
      };
    }

    // OOPIF chain: walk up childSessions -> parentSessionId summing owner DOM.getBoxModel.content offsets
    let curX = innerPt.x;
    let curY = innerPt.y;
    let curSid = node.sessionId;
    let topVw = innerPt.vw;
    let topVh = innerPt.vh;
    const parentChecks = [];
    const seen = new Set();

    while (curSid && !seen.has(curSid)) {
      seen.add(curSid);
      const childInfo = sess.childSessions.get(curSid);
      if (!childInfo) break;
      const parentSid = childInfo.parentSessionId || null;
      const childFrameId = childInfo.frameId;

      const ownerRes = await sess.send('DOM.getFrameOwner', { frameId: childFrameId }, cmdBudget(), { sessionId: parentSid });
      const ownerBid = ownerRes?.backendNodeId;
      if (!ownerBid) {
        throw new CdpError('unsupported_frame', `Cannot resolve owner element for OOPIF frame ${childFrameId}`, { status: 409, retry: 'safe' });
      }
      // Ensure iframe owner itself is scrolled into parent viewport
      await sess.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: ownerBid }, cmdBudget(), { sessionId: parentSid }).catch(() => {});
      const boxRes = await sess.send('DOM.getBoxModel', { backendNodeId: ownerBid }, cmdBudget(), { sessionId: parentSid });
      const content = boxRes?.model?.content;
      if (!Array.isArray(content) || content.length < 8) {
        throw new CdpError('hit_mismatch', `OOPIF owner ${ownerBid} has no content box`, { status: 409, retry: 'safe' });
      }
      // Reject rotated/skewed iframe transforms
      const [x0, y0, x1, y1, x2, y2, x3, y3] = content;
      if (Math.abs(y0 - y1) > 1.5 || Math.abs(x0 - x3) > 1.5 || Math.abs(x1 - x2) > 1.5 || Math.abs(y2 - y3) > 1.5) {
        throw new CdpError('unsupported_frame_transform', 'Rotated or skewed iframe transform is not supported', { status: 422, retry: 'safe' });
      }
      const boxW = x1 - x0;
      const boxH = y2 - y0;
      if (curX < 0 || curX > boxW || curY < 0 || curY > boxH) {
        throw new CdpError('hit_mismatch', `Target inside OOPIF falls outside owner content bounds (${Math.round(curX)},${Math.round(curY)} vs ${Math.round(boxW)}x${Math.round(boxH)})`, { status: 409, retry: 'safe' });
      }

      curX += x0;
      curY += y0;

      const pMetrics = await sess.send('Page.getLayoutMetrics', {}, cmdBudget(), { sessionId: parentSid });
      const pVp = pMetrics?.cssVisualViewport || pMetrics?.visualViewport || { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 };
      topVw = pVp.clientWidth || topVw;
      topVh = pVp.clientHeight || topVh;

      const parentFrameId = parentSid ? (sess.childSessions.get(parentSid)?.frameId || 'root') : (sess.mainFrameId || 'root');
      parentChecks.unshift({
        sessionId: parentSid,
        frameId: parentFrameId,
        ownerBackendNodeId: ownerBid,
        docX: curX + (pVp.pageX || 0),
        docY: curY + (pVp.pageY || 0),
      });

      curSid = parentSid;
    }

    return {
      topX: curX,
      topY: curY,
      topVw,
      topVh,
      width: innerPt.width || 0,
      height: innerPt.height || 0,
      innerSessionId: node.sessionId,
      innerFrameId: node.frameId,
      innerDocX: innerPt.docX,
      innerDocY: innerPt.docY,
      parentChecks,
    };
  }

  _applyGeomOffset(geom, dx = 0, dy = 0) {
    if (!dx && !dy) return geom;
    return {
      ...geom,
      topX: clamp(geom.topX + dx, 1, Math.max(1, geom.topVw - 1)),
      topY: clamp(geom.topY + dy, 1, Math.max(1, geom.topVh - 1)),
      innerDocX: geom.innerDocX + dx,
      innerDocY: geom.innerDocY + dy,
      parentChecks: Array.isArray(geom.parentChecks)
        ? geom.parentChecks.map((pc) => ({ ...pc, docX: pc.docX + dx, docY: pc.docY + dy }))
        : [],
    };
  }

  async _callIsolatedAncestorCheck(sess, sessionId, frameId, hitBid, targetBid, cmdBudget) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctxId = await sess.getIsolatedContextId(sessionId, frameId, cmdBudget).catch(() => null);
      const resolveParams = (bid) => (ctxId ? { backendNodeId: bid, executionContextId: ctxId } : { backendNodeId: bid });
      let tId = null;
      let hId = null;
      try {
        const targetObj = await sess.send('DOM.resolveNode', resolveParams(targetBid), cmdBudget, { sessionId });
        tId = targetObj?.object?.objectId || null;
        const hitObj = await sess.send('DOM.resolveNode', resolveParams(hitBid), cmdBudget, { sessionId });
        hId = hitObj?.object?.objectId || null;
        if (!tId || !hId) return false;

        const checkRes = await sess.send(
          'Runtime.callFunctionOn',
          {
            objectId: hId,
            arguments: [{ objectId: tId }],
            functionDeclaration: `function(target) {
              if (!target) return false;
              // Text nodes receive clicks via their parent Element, and pointer-events:none elements
              // delegate clicks to a nearby non-root ancestor with pointer-events !== 'none' (max 4 hops).
              // B1 guard: NEVER climb into body/documentElement and NEVER bypass body-level pointer locks (e.g. Radix/shadcn modals).
              let eff = target.nodeType === 3 ? target.parentElement : target;
              const doc = eff && eff.ownerDocument;
              const hasGcs = typeof getComputedStyle === 'function';
              let up = 0;
              while (eff && eff.nodeType === 1 && up < 4) {
                const pe = hasGcs ? getComputedStyle(eff).pointerEvents : 'auto';
                if (pe !== 'none') break;
                const next = eff.parentElement || (typeof eff.getRootNode === 'function' ? eff.getRootNode()?.host : null);
                if (!next || next === eff) break;
                eff = next;
                up++;
              }
              if (
                !eff ||
                !doc ||
                eff === doc.body ||
                eff === doc.documentElement ||
                (hasGcs && eff.nodeType === 1 && getComputedStyle(eff).pointerEvents === 'none') ||
                (hasGcs && doc.body && getComputedStyle(doc.body).pointerEvents === 'none')
              ) {
                eff = null;
              }
              let cur = this;
              let steps = 0;
              while (cur && steps < 64) {
                if (cur === target || (eff && cur === eff)) return true;
                if (cur.parentNode) { cur = cur.parentNode; }
                else if (cur.host) { cur = cur.host; }
                else {
                  const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
                  if (root && root !== cur && root.host) cur = root.host;
                  else break;
                }
                steps++;
              }
              return false;
            }`,
            returnByValue: true,
          },
          cmdBudget,
          { sessionId },
        );
        return checkRes?.result?.value === true;
      } catch (err) {
        if (attempt === 0 && /cannot find context/i.test(err?.message || '')) {
          sess.invalidateIsolatedContext(sessionId, frameId);
          continue;
        }
        throw err;
      } finally {
        sess.releaseObjectSafe(tId, sessionId);
        sess.releaseObjectSafe(hId, sessionId);
      }
    }
    return false;
  }

  _subtreeContainsBackendId(node, targetBid) {
    if (!node || typeof node !== 'object') return false;
    if (node.backendNodeId === targetBid) return true;
    if (Array.isArray(node.pseudoElements)) {
      for (const pe of node.pseudoElements) {
        if (this._subtreeContainsBackendId(pe, targetBid)) return true;
      }
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) {
        if (this._subtreeContainsBackendId(ch, targetBid)) return true;
      }
    }
    if (Array.isArray(node.shadowRoots)) {
      for (const sr of node.shadowRoots) {
        if (this._subtreeContainsBackendId(sr, targetBid)) return true;
      }
    }
    if (node.contentDocument && this._subtreeContainsBackendId(node.contentDocument, targetBid)) return true;
    return false;
  }

  async _verifySingleLevelHit(sess, sessionId, frameId, expectedBid, docX, docY, ctx) {
    const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const hit = await sess.send(
      'DOM.getNodeForLocation',
      { x: Math.round(docX), y: Math.round(docY), includeUserAgentShadowDOM: false },
      cmdBudget,
      { sessionId },
    );
    if (!hit || !hit.backendNodeId) {
      throw new CdpError('hit_mismatch', `No DOM node found at document point (${Math.round(docX)}, ${Math.round(docY)})`, { status: 409, retry: 'safe' });
    }
    if (hit.backendNodeId === expectedBid) return;

    let ok = await this._callIsolatedAncestorCheck(sess, sessionId, frameId, hit.backendNodeId, expectedBid, cmdBudget).catch(() => false);

    // Pseudo-elements (::before / ::after, ubiquitous in WeUI/AntD/Material buttons) cannot be resolved via DOM.resolveNode.
    // Check via CDP DOM.describeNode whether the hit pseudo-element belongs to expectedBid or its subtree.
    let hitDescribe = null;
    if (!ok) {
      hitDescribe = await sess.send('DOM.describeNode', { backendNodeId: hit.backendNodeId }, Math.min(cmdBudget, 1500), { sessionId, poisonOnTimeout: false }).catch(() => null);
      if (hitDescribe?.node?.pseudoType) {
        const expSubtree = await sess
          .send('DOM.describeNode', { backendNodeId: expectedBid, depth: 4, pierce: true }, Math.min(cmdBudget, 1500), { sessionId, poisonOnTimeout: false })
          .catch(() => null);
        if (expSubtree?.node && this._subtreeContainsBackendId(expSubtree.node, hit.backendNodeId)) {
          ok = true;
        }
      }
    }

    if (!ok) {
      const fmtNode = (n, bid) => {
        if (!n) return String(bid);
        const attrs = Array.isArray(n.attributes) ? n.attributes : [];
        const ci = attrs.indexOf('class');
        const cls = ci >= 0 && attrs[ci + 1] ? `.${String(attrs[ci + 1]).trim().split(/\s+/).slice(0, 2).join('.')}` : '';
        return `${n.nodeName || '?'}${cls}(#${bid})`;
      };
      const expDescribe = await sess.send('DOM.describeNode', { backendNodeId: expectedBid }, 1000, { sessionId, poisonOnTimeout: false }).catch(() => null);
      const hitDesc = fmtNode(hitDescribe?.node, hit.backendNodeId);
      const expectedDesc = fmtNode(expDescribe?.node, expectedBid);
      const blockerInfo = sess.axStore?.lookupBackendNode?.(hit.backendNodeId, { sessionId, frameId }) || null;
      const blockerLabel = blockerInfo?.ref
        ? `[${blockerInfo.ref}]${blockerInfo.role ? ` ${blockerInfo.role}` : ''}${blockerInfo.name ? ` ${JSON.stringify(blockerInfo.name)}` : ''}`
        : null;
      throw new CdpError(
        'hit_mismatch',
        `Click point (${Math.round(docX)}, ${Math.round(docY)}) is obscured or misaligned (hit ${hitDesc}${blockerLabel ? ` ${blockerLabel}` : ''}, expected ${expectedDesc})`,
        {
          status: 409,
          retry: 'safe',
          details: {
            expectedBackendNodeId: expectedBid,
            hitBackendNodeId: hit.backendNodeId,
            hitDesc,
            expectedDesc,
            ...(blockerInfo?.ref ? { blockerRef: blockerInfo.ref, blockerRole: blockerInfo.role, blockerName: blockerInfo.name } : {}),
            x: Math.round(docX),
            y: Math.round(docY),
          },
        },
      );
    }
  }

  async _scrollBackendNodeToCenter(sess, sessionId, frameId, backendNodeId, ctx) {
    const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(800, ctx.remainingMs()));
    let objId = null;
    try {
      const isoCtx = await sess.getIsolatedContextId(sessionId, frameId, Math.min(cmdBudget, 1500)).catch(() => null);
      const rParams = isoCtx ? { backendNodeId, executionContextId: isoCtx } : { backendNodeId };
      const obj = await sess.send('DOM.resolveNode', rParams, Math.min(cmdBudget, 1500), {
        sessionId,
        poisonOnTimeout: false,
      });
      objId = obj?.object?.objectId || null;
      if (!objId) return false;
      const res = await sess.send(
        'Runtime.callFunctionOn',
        {
          objectId: objId,
          functionDeclaration: `function() {
            if (typeof this.scrollIntoView === 'function') {
              this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              return true;
            }
            return false;
          }`,
          returnByValue: true,
        },
        Math.min(cmdBudget, 1500),
        { sessionId, poisonOnTimeout: false },
      );
      return res?.result?.value === true;
    } catch {
      return false;
    } finally {
      sess.releaseObjectSafe(objId, sessionId);
    }
  }

  async _tryCenterHealHitMismatch(sess, node, prevGeom, ctx) {
    let scrolled = false;
    if (Array.isArray(prevGeom?.parentChecks) && prevGeom.parentChecks.length > 0) {
      const outer = prevGeom.parentChecks[0];
      const outerScrolled = await this._scrollBackendNodeToCenter(sess, outer.sessionId, outer.frameId, outer.ownerBackendNodeId, ctx);
      if (outerScrolled) scrolled = true;
    }
    const innerScrolled = await this._scrollBackendNodeToCenter(sess, node.sessionId, node.frameId, node.backendDOMNodeId, ctx);
    if (innerScrolled) scrolled = true;
    if (!scrolled) return null;

    await sleep(60);
    const centeredGeom = await this._resolveClickGeometry(sess, node, ctx);
    const movedPx = Math.hypot(centeredGeom.topX - prevGeom.topX, centeredGeom.topY - prevGeom.topY);
    if (movedPx < 1) return null;

    await this._verifyMultiLevelHit(sess, node, centeredGeom, ctx);
    return centeredGeom;
  }

  async _verifyMultiLevelHit(sess, node, geom, ctx) {
    // 1. Verify every outer parent level hits the next nested iframe owner (catches parent overlays/banners)
    for (const pc of geom.parentChecks) {
      await this._verifySingleLevelHit(sess, pc.sessionId, pc.frameId, pc.ownerBackendNodeId, pc.docX, pc.docY, ctx);
    }
    // 2. Verify innermost target session hits target node or shadow-piercing descendant
    await this._verifySingleLevelHit(sess, geom.innerSessionId, geom.innerFrameId, node.backendDOMNodeId, geom.innerDocX, geom.innerDocY, ctx);
  }

  async _assertTargetNotDisabled(sess, node, ctx) {
    const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(800, ctx.remainingMs()));
    let objId = null;
    try {
      const isoCtx = await sess.getIsolatedContextId(node.sessionId, node.frameId, Math.min(cmdBudget, 1500)).catch(() => null);
      const rParams = isoCtx
        ? { backendNodeId: node.backendDOMNodeId, executionContextId: isoCtx }
        : { backendNodeId: node.backendDOMNodeId };
      const obj = await sess.send('DOM.resolveNode', rParams, Math.min(cmdBudget, 1500), {
        sessionId: node.sessionId,
        poisonOnTimeout: false,
      });
      objId = obj?.object?.objectId || null;
      if (!objId) return;
      const res = await sess.send(
        'Runtime.callFunctionOn',
        {
          objectId: objId,
          functionDeclaration: `function() {
            const tag = String(this.tagName || '').toLowerCase() || 'element';
            let nativeDisabled = false;
            try {
              if (typeof this.matches === 'function' && this.matches(':disabled')) nativeDisabled = true;
            } catch {}
            if (!nativeDisabled && this.disabled === true) nativeDisabled = true;
            const ariaDisabled = String(this.getAttribute ? (this.getAttribute('aria-disabled') || '') : '').toLowerCase() === 'true';
            if (nativeDisabled) return { disabled: true, reason: 'native_disabled', tag };
            if (ariaDisabled) return { disabled: true, reason: 'aria_disabled', tag };
            return { disabled: false, tag };
          }`,
          returnByValue: true,
        },
        Math.min(cmdBudget, 1500),
        { sessionId: node.sessionId, poisonOnTimeout: false },
      );
      const v = res?.result?.value;
      if (v?.disabled) {
        throw new CdpError(
          'target_disabled',
          `Target element <${v.tag || 'element'}> is disabled (${v.reason})`,
          { status: 422, retry: 'safe', details: { tag: v.tag || 'element', reason: v.reason } },
        );
      }
    } catch (err) {
      if (err instanceof CdpError && err.code === 'target_disabled') throw err;
      // Non-fatal: let geometry/hit checks handle non-element or detached nodes
    } finally {
      sess.releaseObjectSafe(objId, node.sessionId);
    }
  }

  async _waitHoldWithTakeover(holdMs, ctx, checkTakeover) {
    const total = clamp(Number(holdMs || 0), 0, 5000);
    if (total <= 0) return { takenOver: false };
    const endAt = Date.now() + total;
    while (Date.now() < endAt) {
      if (typeof checkTakeover === 'function' && (await checkTakeover())) {
        return { takenOver: true };
      }
      const rem = Math.min(80, endAt - Date.now(), Math.max(0, ctx.remainingMs()));
      if (rem <= 0) break;
      await sleep(rem);
    }
    if (typeof checkTakeover === 'function' && (await checkTakeover())) {
      return { takenOver: true };
    }
    return { takenOver: false };
  }

  async _clickTargetNode(sess, node, { clickCount = 1, button = 'left', human = false, holdMs = 0, checkTakeover = null }, ctx) {
    let geom = await this._resolveClickGeometry(sess, node, ctx);
    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const hidePill = Boolean(sess.hudEnabled);
    let throttled = false;
    let throttleWarning = null;

    if (hidePill) await setHudPillVisible(sess, false);
    try {
      let clickGeom = geom;
      if (human) {
        const off = sampleSafeClickOffset(geom.width, geom.height);
        const aimedGeom = this._applyGeomOffset(geom, off.dx, off.dy);
        // B6: Move along distance-adaptive Cubic Bezier path with bounded travel deadline
        const pts = generateHumanPath(sess.lastX, sess.lastY, aimedGeom.topX, aimedGeom.topY, { vw: aimedGeom.topVw, vh: aimedGeom.topVh });
        const moveDeadline = Date.now() + Math.max(450, pts.length * 32 + 200);
        let sentMovePoints = 0;
        let skippedMovePoints = 0;
        let maxSingleMoveMs = 0;
        for (let pi = 0; pi < pts.length; pi++) {
          const p = pts[pi];
          const isLast = pi === pts.length - 1;
          // If background tab 1Hz compositor throttling burned our travel budget, skip remaining intermediate points cleanly
          if (!isLast && pi > 0 && Date.now() > moveDeadline) {
            skippedMovePoints += 1;
            continue;
          }
          const tMove0 = Date.now();
          const rMove = await sess.sendAllowDialog('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' }, cmdBudget());
          const moveElapsed = Date.now() - tMove0;
          if (moveElapsed > maxSingleMoveMs) maxSingleMoveMs = moveElapsed;
          sentMovePoints += 1;
          sess.lastX = p.x;
          sess.lastY = p.y;
          if (sess.hudEnabled && (isLast || pi % 2 === 0)) {
            await moveHudCursor(sess, p.x, p.y);
          }
          if (rMove._dialogOpened) {
            return { x: p.x, y: p.y, delivered: false, dialogOpened: rMove._dialogOpened };
          }
          if (!isLast && Date.now() <= moveDeadline) await sleep(p.delayMs);
        }
        if (skippedMovePoints > 0 || maxSingleMoveMs >= 300) {
          throttled = true;
          throttleWarning = `Background tab 1Hz compositor throttling degraded human mouse path (${sentMovePoints}/${pts.length} pts, maxStep=${maxSingleMoveMs}ms); pass --activate or open-tab --active on anti-bot pages for full 60Hz trajectory.`;
        }
        // A5: Pause 25-60ms, THEN re-read quads + re-verify multi-level hit-test RIGHT BEFORE mousePressed
        await sleep(25 + Math.floor(Math.random() * 35));
        const freshGeom = await this._resolveClickGeometry(sess, node, ctx);
        if (Math.hypot(freshGeom.topX - geom.topX, freshGeom.topY - geom.topY) > 2.5) {
          throw new CdpError('hit_mismatch', 'Target moved during human pointer travel; aborting click safely', { status: 409, retry: 'safe' });
        }
        geom = freshGeom;
        clickGeom = this._applyGeomOffset(freshGeom, off.dx, off.dy);
        try {
          await this._verifyMultiLevelHit(sess, node, clickGeom, ctx);
        } catch (hitErr) {
          let healed = false;
          // If safe inner offset missed an irregular/clipped target, gracefully fall back to exact center
          if ((off.dx !== 0 || off.dy !== 0) && hitErr?.code === 'hit_mismatch') {
            clickGeom = freshGeom;
            try {
              await this._verifyMultiLevelHit(sess, node, clickGeom, ctx);
              healed = true;
            } catch (centerErr) {
              if (centerErr?.code === 'hit_mismatch') {
                const reCentered = await this._tryCenterHealHitMismatch(sess, node, clickGeom, ctx);
                if (reCentered) {
                  clickGeom = reCentered;
                  healed = true;
                } else {
                  throw centerErr;
                }
              } else {
                throw centerErr;
              }
            }
          } else if (hitErr?.code === 'hit_mismatch') {
            const reCentered = await this._tryCenterHealHitMismatch(sess, node, clickGeom, ctx);
            if (reCentered) {
              clickGeom = reCentered;
              healed = true;
            }
          }
          if (!healed) throw hitErr;
          const cx = Math.round(clickGeom.topX);
          const cy = Math.round(clickGeom.topY);
          await sess.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none' }, cmdBudget());
          sess.lastX = cx;
          sess.lastY = cy;
          if (sess.hudEnabled) await moveHudCursor(sess, cx, cy);
        }
      } else {
        try {
          await this._verifyMultiLevelHit(sess, node, clickGeom, ctx);
        } catch (hitErr) {
          if (hitErr?.code === 'hit_mismatch') {
            const reCentered = await this._tryCenterHealHitMismatch(sess, node, clickGeom, ctx);
            if (reCentered) {
              clickGeom = reCentered;
            } else {
              throw hitErr;
            }
          } else {
            throw hitErr;
          }
        }
      }

      const x = Math.round(clickGeom.topX);
      const y = Math.round(clickGeom.topY);
      if (!human) {
        await sess.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, cmdBudget());
        sess.lastX = x;
        sess.lastY = y;
        if (sess.hudEnabled) await moveHudCursor(sess, x, y);
      }

      const rDown = await sess.sendAllowDialog(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x, y, button, clickCount },
        cmdBudget(),
      );
      if (rDown._dialogOpened) return { x, y, delivered: true, dialogOpened: rDown._dialogOpened };

      // Grok #4: Once mousePressed succeeded without dialog, guarantee mouseReleased in finally
      let released = false;
      let takenOverDuringHold = false;
      try {
        if (holdMs > 0) {
          const holdRes = await this._waitHoldWithTakeover(holdMs, ctx, checkTakeover);
          takenOverDuringHold = holdRes.takenOver;
        } else if (human) {
          await sleep(35 + Math.floor(Math.random() * 50));
        }
        const rUp = await sess.sendAllowDialog(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x, y, button, clickCount },
          cmdBudget(),
        );
        released = true;
        if (takenOverDuringHold) {
          throw new CdpError('user_in_control', 'User took over control during click hold; mouse released safely', { status: 409, retry: 'safe' });
        }
        if (rUp._dialogOpened) return { x, y, delivered: true, dialogOpened: rUp._dialogOpened };
        return { x, y, delivered: true, dialogOpened: null, ...(throttled ? { throttled: true, warning: throttleWarning } : {}) };
      } finally {
        if (!released && !sess.closed && !sess.activeDialog) {
          await sess.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, 1500, { poisonOnTimeout: false }).catch(() => {});
        }
      }
    } finally {
      if (hidePill) await setHudPillVisible(sess, true);
    }
  }

  async _clickPoint(sess, rawX, rawY, { clickCount = 1, button = 'left', human = false, holdMs = 0, checkTakeover = null }, ctx) {
    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const x = Math.round(rawX);
    const y = Math.round(rawY);
    const hidePill = Boolean(sess.hudEnabled);
    let throttled = false;
    let throttleWarning = null;
    if (hidePill) await setHudPillVisible(sess, false);
    try {
      if (human) {
        const pts = generateHumanPath(sess.lastX, sess.lastY, x, y, { vw: Math.max(1280, x + 20), vh: Math.max(720, y + 20) });
        const moveDeadline = Date.now() + Math.max(450, pts.length * 32 + 200);
        let sentMovePoints = 0;
        let skippedMovePoints = 0;
        let maxSingleMoveMs = 0;
        for (let pi = 0; pi < pts.length; pi++) {
          const p = pts[pi];
          const isLast = pi === pts.length - 1;
          if (!isLast && pi > 0 && Date.now() > moveDeadline) {
            skippedMovePoints += 1;
            continue;
          }
          const tMove0 = Date.now();
          const rMove = await sess.sendAllowDialog('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' }, cmdBudget());
          const moveElapsed = Date.now() - tMove0;
          if (moveElapsed > maxSingleMoveMs) maxSingleMoveMs = moveElapsed;
          sentMovePoints += 1;
          sess.lastX = p.x;
          sess.lastY = p.y;
          if (sess.hudEnabled && (isLast || pi % 2 === 0)) {
            await moveHudCursor(sess, p.x, p.y);
          }
          if (rMove._dialogOpened) return { x: p.x, y: p.y, delivered: false, dialogOpened: rMove._dialogOpened };
          if (!isLast && Date.now() <= moveDeadline) await sleep(p.delayMs);
        }
        if (skippedMovePoints > 0 || maxSingleMoveMs >= 300) {
          throttled = true;
          throttleWarning = `Background tab 1Hz compositor throttling degraded human mouse path (${sentMovePoints}/${pts.length} pts, maxStep=${maxSingleMoveMs}ms); pass --activate or open-tab --active on anti-bot pages for full 60Hz trajectory.`;
        }
        await sleep(25 + Math.floor(Math.random() * 35));
      } else {
        await sess.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, cmdBudget());
        sess.lastX = x;
        sess.lastY = y;
        if (sess.hudEnabled) await moveHudCursor(sess, x, y);
      }
      const rDown = await sess.sendAllowDialog('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount }, cmdBudget());
      if (rDown._dialogOpened) return { x, y, delivered: true, dialogOpened: rDown._dialogOpened };
      let released = false;
      let takenOverDuringHold = false;
      try {
        if (holdMs > 0) {
          const holdRes = await this._waitHoldWithTakeover(holdMs, ctx, checkTakeover);
          takenOverDuringHold = holdRes.takenOver;
        } else if (human) {
          await sleep(35 + Math.floor(Math.random() * 50));
        }
        const rUp = await sess.sendAllowDialog('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, cmdBudget());
        released = true;
        if (takenOverDuringHold) {
          throw new CdpError('user_in_control', 'User took over control during click hold; mouse released safely', { status: 409, retry: 'safe' });
        }
        if (rUp._dialogOpened) return { x, y, delivered: true, dialogOpened: rUp._dialogOpened };
        return { x, y, delivered: true, dialogOpened: null, ...(throttled ? { throttled: true, warning: throttleWarning } : {}) };
      } finally {
        if (!released && !sess.closed && !sess.activeDialog) {
          await sess.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount }, 1500, { poisonOnTimeout: false }).catch(() => {});
        }
      }
    } finally {
      if (hidePill) await setHudPillVisible(sess, true);
    }
  }

  async _dragBetweenPoints(sess, startX, startY, endX, endY, { button = 'left', human = false, steps = null, vw = 1280, vh = 800, checkTakeover = null }, ctx) {
    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const sx = Math.round(clamp(startX, 1, Math.max(1, vw - 1)));
    const sy = Math.round(clamp(startY, 1, Math.max(1, vh - 1)));
    const ex = Math.round(clamp(endX, 1, Math.max(1, vw - 1)));
    const ey = Math.round(clamp(endY, 1, Math.max(1, vh - 1)));
    const btnMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
    const hidePill = Boolean(sess.hudEnabled);
    let throttled = false;
    let throttleWarning = null;
    if (hidePill) await setHudPillVisible(sess, false);
    try {
      // Approach start point
      if (human) {
        const approachPts = generateHumanPath(sess.lastX, sess.lastY, sx, sy, { vw, vh });
        const approachDeadline = Date.now() + Math.max(400, approachPts.length * 28 + 150);
        for (let pi = 0; pi < approachPts.length; pi++) {
          const p = approachPts[pi];
          const isLast = pi === approachPts.length - 1;
          if (!isLast && pi > 0 && Date.now() > approachDeadline) continue;
          const rMove = await sess.sendAllowDialog('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' }, cmdBudget());
          sess.lastX = p.x;
          sess.lastY = p.y;
          if (sess.hudEnabled && (isLast || pi % 2 === 0)) await moveHudCursor(sess, p.x, p.y);
          if (rMove._dialogOpened) return { startX: sx, startY: sy, endX: ex, endY: ey, delivered: false, dialogOpened: rMove._dialogOpened };
          if (!isLast && Date.now() <= approachDeadline) await sleep(p.delayMs);
        }
        await sleep(25 + Math.floor(Math.random() * 35));
      } else {
        await sess.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none' }, cmdBudget());
        sess.lastX = sx;
        sess.lastY = sy;
        if (sess.hudEnabled) await moveHudCursor(sess, sx, sy);
      }

      const rDown = await sess.sendAllowDialog(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: sx, y: sy, button, buttons: btnMask, clickCount: 1 },
        cmdBudget(),
      );
      if (rDown._dialogOpened) return { startX: sx, startY: sy, endX: ex, endY: ey, delivered: true, dialogOpened: rDown._dialogOpened };

      let released = false;
      let curX = sx;
      let curY = sy;
      let takenOverDuringDrag = false;
      try {
        await sleep(human ? (35 + Math.floor(Math.random() * 40)) : 20);
        const dragPts = human
          ? generateHumanPath(sx, sy, ex, ey, { vw, vh, steps })
          : Array.from({ length: Number.isInteger(steps) ? steps : 6 }, (_, idx, arr) => {
              const t = (idx + 1) / arr.length;
              return { x: Math.round(sx + (ex - sx) * t), y: Math.round(sy + (ey - sy) * t), delayMs: 12 };
            });
        const dragDeadline = Date.now() + Math.max(600, dragPts.length * 36 + 250);
        let sentPoints = 0;
        let skippedPoints = 0;
        let maxSingleMoveMs = 0;

        for (let pi = 0; pi < dragPts.length; pi++) {
          if (typeof checkTakeover === 'function' && (await checkTakeover())) {
            takenOverDuringDrag = true;
            break;
          }
          const p = dragPts[pi];
          const isLast = pi === dragPts.length - 1;
          if (!isLast && pi > 0 && Date.now() > dragDeadline) {
            skippedPoints += 1;
            continue;
          }
          const t0 = Date.now();
          const rMove = await sess.sendAllowDialog(
            'Input.dispatchMouseEvent',
            { type: 'mouseMoved', x: p.x, y: p.y, button, buttons: btnMask },
            cmdBudget(),
          );
          const dt = Date.now() - t0;
          if (dt > maxSingleMoveMs) maxSingleMoveMs = dt;
          sentPoints += 1;
          curX = p.x;
          curY = p.y;
          sess.lastX = p.x;
          sess.lastY = p.y;
          if (sess.hudEnabled && (isLast || pi % 2 === 0)) await moveHudCursor(sess, p.x, p.y);
          if (rMove._dialogOpened) return { startX: sx, startY: sy, endX: curX, endY: curY, delivered: true, dialogOpened: rMove._dialogOpened };
          if (!isLast && Date.now() <= dragDeadline) await sleep(p.delayMs);
        }
        if (human && (skippedPoints > 0 || maxSingleMoveMs >= 300)) {
          throttled = true;
          throttleWarning = `Background tab 1Hz compositor throttling degraded human drag path (${sentPoints}/${dragPts.length} pts, maxStep=${maxSingleMoveMs}ms); pass --activate or open-tab --active for full 60Hz trajectory.`;
        }
        await sleep(human ? (25 + Math.floor(Math.random() * 35)) : 15);
        const rUp = await sess.sendAllowDialog(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: curX, y: curY, button, buttons: 0, clickCount: 1 },
          cmdBudget(),
        );
        released = true;
        if (takenOverDuringDrag) {
          throw new CdpError('user_in_control', 'User took over control during drag; mouse released safely', { status: 409, retry: 'safe' });
        }
        if (rUp._dialogOpened) return { startX: sx, startY: sy, endX: curX, endY: curY, delivered: true, dialogOpened: rUp._dialogOpened };
        return {
          startX: sx,
          startY: sy,
          endX: curX,
          endY: curY,
          delivered: true,
          dialogOpened: null,
          ...(throttled ? { throttled: true, warning: throttleWarning } : {}),
        };
      } finally {
        if (!released && !sess.closed && !sess.activeDialog) {
          await sess.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: curX, y: curY, button, buttons: 0, clickCount: 1 }, 1500, { poisonOnTimeout: false }).catch(() => {});
        }
      }
    } finally {
      if (hidePill) await setHudPillVisible(sess, true);
    }
  }

  async _typeTextHumanAware(sess, text, { human = false }, ctx) {
    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    if (!human) {
      if (text.length > 0) await sess.send('Input.insertText', { text }, cmdBudget());
      return;
    }
    // N1 + A9: Only [A-Za-z0-9 ] use dispatchKeyEvent; punctuation and CJK use insertText cleanly!
    let cjkOrPunctBuf = '';
    const flushBuf = async () => {
      if (!cjkOrPunctBuf) return;
      await sess.send('Input.insertText', { text: cjkOrPunctBuf }, cmdBudget());
      cjkOrPunctBuf = '';
      await sleep(25 + Math.floor(Math.random() * 35));
    };

    for (const ch of text) {
      if (isSafeHumanKeyChar(ch)) {
        await flushBuf();
        const def = resolveKeyDef(ch);
        const modifiers = def.shift ? 8 : 0;
        await sess.send('Input.dispatchKeyEvent', { type: 'keyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, text: def.text, modifiers }, cmdBudget());
        await sleep(sampleHumanKeyDwellMs());
        await sess.send('Input.dispatchKeyEvent', { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, modifiers }, cmdBudget());
        await sleep(sampleHumanKeyGapMs());
      } else {
        cjkOrPunctBuf += ch;
      }
    }
    await flushBuf();
  }

  async _collectAllFramesText(sess, cmdBudget) {
    const chunks = [];
    const expr = `(${buildVisibleTextCollectorSource()})(document)`;
    try {
      const ctxId = await sess.getIsolatedContextId(null, sess.mainFrameId, Math.min(cmdBudget, 2000)).catch(() => null);
      const r = await sess.send('Runtime.evaluate', { expression: expr, returnByValue: true, ...(ctxId ? { contextId: ctxId } : {}) }, Math.min(cmdBudget, 2500), { poisonOnTimeout: false });
      if (typeof r?.result?.value === 'string') chunks.push(r.result.value);
    } catch {}
    for (const [childSid, info] of sess.childSessions.entries()) {
      if (isForbiddenUrl(info.url, this.env).forbidden) continue;
      try {
        const ctxId = await sess.getIsolatedContextId(childSid, info.frameId, 1500).catch(() => null);
        const r = await sess.send(
          'Runtime.evaluate',
          { expression: expr, returnByValue: true, ...(ctxId ? { contextId: ctxId } : {}) },
          1500,
          { sessionId: childSid, poisonOnTimeout: false },
        );
        if (typeof r?.result?.value === 'string') chunks.push(r.result.value);
      } catch {}
    }
    return chunks.join('\n');
  }

  async snapUnlocked(target, opts, ctx) {
    const sess = await this._getSessionUnlocked(target, ctx);
    this._assertNoOpenDialog(sess);
    await this._assertNoForbiddenFrames(sess);

    const captureScreenshot = async () => {
      const internalRoot = opts?.[INTERNAL_ALLOWED_ROOT_SYM];
      const check = validateScreenshotOutPath(opts.screenshotPath, this.env, {
        ...(internalRoot ? { internalExtraRoots: [internalRoot] } : {}),
      });
      if (!check.ok) {
        throw new CdpError(check.code, check.message, { status: check.code === 'screenshot_path_forbidden' ? 403 : 400, retry: 'safe' });
      }
      const shotParams = check.ext === '.jpg' || check.ext === '.jpeg'
        ? { format: 'jpeg', quality: 82 }
        : check.ext === '.webp'
          ? { format: 'webp', quality: 82 }
          : { format: 'png' };
      const hideHud = Boolean(sess.hudEnabled);
      if (hideHud) await setHudVisible(sess, false);
      try {
        const shot = await sess.send('Page.captureScreenshot', shotParams, Math.min(8000, Math.max(2000, ctx?.remainingMs?.() ?? 8000)), {
          poisonOnTimeout: false,
        });
        if (!shot?.data) {
          throw new CdpError('screenshot_failed', 'Page.captureScreenshot returned empty image data', { status: 500, retry: 'safe' });
        }
        const buf = Buffer.from(shot.data, 'base64');
        fs.mkdirSync(path.dirname(check.path), { recursive: true });
        fs.writeFileSync(check.path, buf);
        return { screenshotPath: check.path, screenshotBytes: buf.length };
      } finally {
        if (hideHud) await setHudVisible(sess, true);
      }
    };

    if (opts?.noSnap && opts?.screenshotPath) {
      const screenshotInfo = await captureScreenshot();
      return { ok: true, target: target.raw, noSnap: true, ...screenshotInfo };
    }

    const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const ft = await sess.send('Page.getFrameTree', {}, 2500, { poisonOnTimeout: false }).catch(() => null);
    if (ft?.frameTree) {
      sess._recordFrameTree(ft.frameTree, null);
    }

    const mainFrame = ft?.frameTree?.frame || {};
    const mainFrameId = mainFrame.id || sess.mainFrameId || 'root';
    const mainAx = await sess.send('Accessibility.getFullAXTree', {}, cmdBudget());
    const rootAx = (mainAx?.nodes || []).find((n) => n?.role?.value === 'RootWebArea');
    const docTitle = rootAx?.name?.value || mainFrame.name || '';

    const frameTrees = [
      { sessionId: null, frameId: mainFrameId, label: null, nodes: mainAx?.nodes || [] },
    ];

    const oopifFrameIds = new Set();
    for (const info of sess.childSessions.values()) oopifFrameIds.add(info.frameId);

    const allFrameUrls = [];
    const collectSameProcess = async (treeNode) => {
      for (const ch of treeNode?.childFrames || []) {
        const cf = ch.frame;
        if (cf?.url) allFrameUrls.push(cf.url);
        if (cf && cf.id && !oopifFrameIds.has(cf.id) && !isForbiddenUrl(cf.url, this.env).forbidden) {
          const ax = await sess.send('Accessibility.getFullAXTree', { frameId: cf.id }, 2500, { poisonOnTimeout: false }).catch(() => null);
          if (ax?.nodes?.length) {
            frameTrees.push({
              sessionId: null,
              frameId: cf.id,
              label: cf.name || cf.url || cf.id,
              nodes: ax.nodes,
            });
          }
        }
        await collectSameProcess(ch);
      }
    };
    if (ft?.frameTree) await collectSameProcess(ft.frameTree);

    for (const [childSid, info] of sess.childSessions.entries()) {
      if (info?.url) allFrameUrls.push(info.url);
      if (isForbiddenUrl(info.url, this.env).forbidden) continue;
      const ax = await sess.send('Accessibility.getFullAXTree', {}, 2500, { sessionId: childSid, poisonOnTimeout: false }).catch(() => null);
      if (ax?.nodes?.length) {
        frameTrees.push({
          sessionId: childSid,
          frameId: info.frameId,
          label: `oopif:${info.url || childSid}`,
          nodes: ax.nodes,
        });
      }
    }

    const pageUrl = mainFrame.url || sess.mainUrl || '';
    const challengeHint = detectChallengeHint({ url: pageUrl, title: docTitle, frameUrls: allFrameUrls });

    const built = sess.axStore.buildMultiFrameSnapshot(frameTrees, {
      since: opts?.since || null,
      query: opts?.query || null,
      maxElements: Number.isInteger(opts?.maxElements) ? opts.maxElements : 250,
      tail: Boolean(opts?.tail),
      forms: Boolean(opts?.forms),
      frame: opts?.frame ? String(opts.frame) : null,
      url: pageUrl,
      title: docTitle,
    });

    if (challengeHint && typeof built.text === 'string') {
      const nl = built.text.indexOf('\n');
      built.text = nl >= 0
        ? `${built.text.slice(0, nl)} challenge_hint=${challengeHint.vendor}${built.text.slice(nl)}`
        : `${built.text} challenge_hint=${challengeHint.vendor}`;
    }

    const screenshotInfo = opts?.screenshotPath ? await captureScreenshot() : {};

    return {
      ok: true,
      target: target.raw,
      frameCount: frameTrees.length,
      ...(challengeHint ? { challengeHint } : {}),
      ...built,
      ...screenshotInfo,
    };
  }

  async _evaluateVerifyOnce(sess, checks, cmdBudget) {
    const checksJson = JSON.stringify(checks);
    const expr = `(() => {
      const checks = ${checksJson};
      if (typeof document === 'undefined' || !document.documentElement) {
        return { definitive: false, reason: 'document_not_ready' };
      }
      const url = String(location && location.href ? location.href : '');
      const collectText = ${buildVisibleTextCollectorSource()};
      const pierceMatch = (selector) => {
        const visit = (root, depth = 0) => {
          if (!root || depth > 8) return false;
          try { if (root.querySelector && root.querySelector(selector)) return true; } catch { return false; }
          const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const el of all) {
            if (el.shadowRoot && visit(el.shadowRoot, depth + 1)) return true;
            if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
              try { if (el.contentDocument && visit(el.contentDocument, depth + 1)) return true; } catch {}
            }
          }
          return false;
        };
        return visit(document, 0);
      };
      const needsText = checks.some((c) => c.type === 'text_contains' || c.type === 'text_absent');
      const fullText = needsText ? collectText(document) : '';
      const out = [];
      let allPass = true;
      for (const c of checks) {
        let passed = false;
        if (c.type === 'url_contains') passed = url.includes(c.value);
        else if (c.type === 'text_contains') passed = fullText.includes(c.value);
        else if (c.type === 'text_absent') passed = !fullText.includes(c.value);
        else if (c.type === 'selector_exists') passed = pierceMatch(c.value);
        else if (c.type === 'selector_absent') passed = !pierceMatch(c.value);
        if (!passed) allPass = false;
        out.push({ type: c.type, value: c.value, passed });
      }
      return {
        definitive: true,
        readyState: document.readyState || '',
        url,
        allPass,
        checks: out,
      };
    })()`;

    let ctxId;
    try {
      ctxId = await sess.getIsolatedContextId(null, sess.mainFrameId, Math.min(cmdBudget, 1500));
    } catch (err) {
      sess.invalidateIsolatedContext(null, sess.mainFrameId);
      return { definitive: false, error: err?.message || String(err) };
    }
    if (!ctxId) {
      return { definitive: false, error: 'no_isolated_context' };
    }
    let res;
    try {
      res = await sess.send(
        'Runtime.evaluate',
        { expression: expr, contextId: ctxId, returnByValue: true, awaitPromise: false },
        Math.min(cmdBudget, 2000),
        { poisonOnTimeout: false },
      );
    } catch (err) {
      sess.invalidateIsolatedContext(null, sess.mainFrameId);
      return { definitive: false, error: err?.message || String(err) };
    }
    if (res?.exceptionDetails) {
      sess.invalidateIsolatedContext(null, sess.mainFrameId);
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'verify_eval_exception';
      return { definitive: false, error: msg };
    }
    const val = res?.result?.value;
    if (!val || typeof val !== 'object' || !val.definitive) {
      return { definitive: false, error: val?.reason || 'indeterminate_result' };
    }
    // If page is still actively loading and predicates did not pass yet, treat as indeterminate so transitions don't false-fail
    if (val.readyState === 'loading' && !val.allPass) {
      return { definitive: false, error: 'page_loading' };
    }
    return val;
  }

  async _runVerifyLoop(sess, { checks, stableSamples = 2, timeoutMs = 5000, pollIntervalMs = 150 } = {}, ctx) {
    const normalizedChecks = validateVerifyChecks(checks);
    const reqStable = Number.isInteger(stableSamples) ? clamp(stableSamples, 1, 5) : 2;
    const maxBudget = Math.min(30_000, Math.max(200, Number(timeoutMs || 5000)), Math.max(200, ctx.remainingMs() - 150));
    const interval = clamp(Number(pollIntervalMs || 150), 40, 500);
    const tStart = Date.now();
    let consecutivePass = 0;
    let samples = 0;
    let hadDefinitiveSample = false;
    let lastDefinitive = null;
    let lastError = null;

    while (true) {
      samples += 1;
      const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(400, ctx.remainingMs()));
      const evalRes = await this._evaluateVerifyOnce(sess, normalizedChecks, cmdBudget);
      if (!evalRes.definitive) {
        consecutivePass = 0;
        lastError = evalRes.error || 'navigation_or_context_reset';
      } else {
        hadDefinitiveSample = true;
        lastDefinitive = evalRes;
        if (evalRes.allPass) {
          consecutivePass += 1;
          if (consecutivePass >= reqStable) {
            return {
              ok: true,
              state: 'satisfied',
              stableSamples: consecutivePass,
              samples,
              elapsedMs: Date.now() - tStart,
              url: evalRes.url,
              checks: evalRes.checks,
            };
          }
        } else {
          consecutivePass = 0;
        }
      }

      const elapsed = Date.now() - tStart;
      if (elapsed >= maxBudget) break;
      await sleep(Math.min(interval, Math.max(30, maxBudget - elapsed)));
    }

    const elapsedMs = Date.now() - tStart;
    if (hadDefinitiveSample && lastDefinitive) {
      const failed = lastDefinitive.checks.filter((c) => !c.passed).map((c) => `${c.type}(${JSON.stringify(c.value)})`);
      throw new CdpError(
        'verify_unsatisfied',
        `verify unsatisfied after ${elapsedMs}ms (${samples} samples); failed: ${failed.join(', ') || 'stability not reached'}`,
        {
          status: 422,
          retry: 'safe',
          details: {
            state: 'unsatisfied',
            samples,
            stableSamples: consecutivePass,
            requiredStableSamples: reqStable,
            elapsedMs,
            url: lastDefinitive.url,
            checks: lastDefinitive.checks,
          },
        },
      );
    }

    throw new CdpError(
      'verify_unknown',
      `verify outcome unknown after ${elapsedMs}ms (${samples} samples, zero definitive evaluations; lastError=${lastError || 'unknown'})`,
      {
        status: 504,
        retry: 'unsafe',
        details: {
          state: 'unknown',
          samples,
          elapsedMs,
          lastError: lastError || 'no_definitive_sample',
        },
      },
    );
  }

  async verifyUnlocked(target, body, ctx) {
    validateVerifyChecks(body?.checks);
    if (body?.stableSamples !== undefined && (!Number.isInteger(body.stableSamples) || body.stableSamples < 1 || body.stableSamples > 5)) {
      throw new CdpError('invalid_args', 'verify stableSamples must be an integer in 1..5', { status: 400, retry: 'safe' });
    }
    const sess = await this._getSessionUnlocked(target, ctx);
    this._assertNoOpenDialog(sess);
    await this._assertNoForbiddenFrames(sess);
    const out = await this._runVerifyLoop(
      sess,
      {
        checks: body.checks,
        stableSamples: body.stableSamples ?? 2,
        timeoutMs: body.timeoutMs ?? 5000,
        pollIntervalMs: body.pollIntervalMs ?? 150,
      },
      ctx,
    );
    return { target: target.raw, ...out };
  }

  async actUnlocked(target, body, ctx) {
    const steps = body.steps;
    const human = Boolean(body.human);
    const enableHud = Boolean(body.hud);
    const keepHud = Boolean(body.keepHud);
    const checkTakeover = typeof body.checkTakeover === 'function' ? body.checkTakeover : null;
    preValidateBrowserSteps(steps, this.env);

    const estMs = estimateHumanBatchBudgetMs(steps, { human });
    if (estMs > ctx.remainingMs()) {
      throw new CdpError(
        'budget_exceeded',
        `Estimated browser batch duration (${estMs}ms, human=${human}) exceeds remaining budget (${ctx.remainingMs()}ms)`,
        { status: 400, retry: 'safe' },
      );
    }

    let beforeTabIds = null;
    if (target.kind === 'ext' && this.extHub && typeof this.extHub.listInstanceTabs === 'function') {
      const beforeTabs = await this.extHub.listInstanceTabs(target.instanceId, 1500).catch(() => null);
      if (Array.isArray(beforeTabs)) {
        beforeTabIds = new Set(beforeTabs.map((t) => t.tabId));
      }
    }

    const collectSpawnedTabs = async () => {
      if (!beforeTabIds || target.kind !== 'ext' || !this.extHub) return null;
      const afterTabs = await this.extHub.listInstanceTabs(target.instanceId, 1500).catch(() => null);
      if (!Array.isArray(afterTabs)) return null;
      const diff = afterTabs
        .filter((t) => !beforeTabIds.has(t.tabId))
        .map((t) => ({ target: t.target, url: t.url || '', title: t.title || '' }));
      return diff.length > 0 ? diff : null;
    };

    let sess;
    const results = [];
    let completedSteps = 0;
    let currentStepIndex = 0;
    let startIdx = 0;

    try {
      sess = await this._getSessionUnlocked(target, ctx);
    } catch (connectErr) {
      // Rescue a tab that was detached while a JS/beforeunload dialog is still open (blocks Page.enable)
      if (steps[0]?.op === 'dialog' && target.kind === 'ext' && this.extHub && connectErr?.code === 'outcome_unknown') {
        const accept = typeof steps[0].accept === 'boolean' ? steps[0].accept : steps[0].action === 'accept';
        const params = { accept };
        if (typeof steps[0].promptText === 'string') params.promptText = steps[0].promptText;
        const rescueBudget = () => Math.min(4000, Math.max(800, ctx.remainingMs()));
        // Await any in-flight detach before re-attaching so attachedTabs state never races
        await this.extHub.detachTab(target.instanceId, target.tabId, Math.min(2000, rescueBudget())).catch(() => {});
        await this.extHub.attachTab(target.instanceId, target.tabId, rescueBudget());
        try {
          await this.extHub.sendCdpCommand(target.instanceId, target.tabId, 'Page.handleJavaScriptDialog', params, null, rescueBudget());
        } finally {
          await this.extHub.detachTab(target.instanceId, target.tabId, Math.min(2000, rescueBudget())).catch(() => {});
        }
        completedSteps = 1;
        results.push({ index: 0, op: 'dialog', ok: true, accept, rescued: true });
        if (steps.length === 1) {
          return { ok: true, target: target.raw, completedSteps, results, observe: null };
        }
        startIdx = 1;
        try {
          sess = await this._getSessionUnlocked(target, ctx);
        } catch (reconnectErr) {
          return {
            ok: false,
            target: target.raw,
            completedSteps,
            failedAt: 1,
            results,
            error: {
              code: reconnectErr?.code || 'internal_error',
              retry: 'unsafe',
              message: reconnectErr?.message || String(reconnectErr),
            },
          };
        }
      } else {
        throw connectErr;
      }
    }

    let hudMountedForAct = false;
    let tookOverByUser = false;
    const isTakenOver = async () => {
      if (checkTakeover && (await checkTakeover())) {
        tookOverByUser = true;
        return true;
      }
      if (sess.hudEnabled) {
        const probe = await pollHudSignal(sess, { consume: true, reattachOnMissing: false, timeoutMs: 180 });
        if (probe?.signal?.action === 'takeover') {
          tookOverByUser = true;
          if (typeof body.onHudTakeover === 'function') body.onHudTakeover();
          return true;
        }
      }
      return false;
    };

    if (enableHud) {
      const m = await ensureHud(sess, { mode: 'agent', label: `UACT · ${steps[0]?.op || 'act'}`, x: sess.lastX, y: sess.lastY });
      hudMountedForAct = Boolean(m?.mounted);
    }

    try {
      for (let i = startIdx; i < steps.length; i++) {
        currentStepIndex = i;
        const s = steps[i];

        if (i > startIdx && (await isTakenOver())) {
          throw new CdpError('user_in_control', 'User took over control of this tab', { status: 409, retry: 'safe' });
        }

        if (sess.hudEnabled) {
          await ensureHud(sess, { mode: 'agent', label: `UACT [${i + 1}/${steps.length}] ${s.op}`, timeoutMs: 300 });
        }

        if (s.op !== 'dialog') {
          this._assertNoOpenDialog(sess);
          await this._assertNoForbiddenFrames(sess);
        }

        const cmdBudget = () => Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));

        if (s.op === 'dialog') {
          const accept = typeof s.accept === 'boolean' ? s.accept : s.action === 'accept';
          const params = { accept };
          if (typeof s.promptText === 'string') params.promptText = s.promptText;
          const dialogSid = sess.activeDialog?.sessionId || null;
          await sess.send('Page.handleJavaScriptDialog', params, cmdBudget(), { sessionId: dialogSid });
          sess.activeDialog = null;
          completedSteps += 1;
          results.push({ index: i, op: 'dialog', ok: true, accept });
          continue;
        }

        if (s.op === 'wait') {
          const ms = Math.min(10_000, Math.max(0, Number(s.ms || 0)));
          if (ms > ctx.remainingMs()) {
            throw new CdpError('budget_exceeded', `wait ${ms}ms exceeds remaining budget`, { status: 400, retry: 'safe' });
          }
          await sleep(ms);
          completedSteps += 1;
          results.push({ index: i, op: 'wait', ok: true, ms });
          continue;
        }

        if (s.op === 'wait_text' || s.op === 'wait_gone') {
          const terms = String(s.text).split('|').map((t) => t.trim()).filter(Boolean);
          const lowerTerms = terms.map((t) => t.toLowerCase());
          const failTerms = s.op === 'wait_text' && typeof s.failText === 'string' && s.failText.trim()
            ? s.failText.split('|').map((t) => t.trim()).filter(Boolean)
            : [];
          const lowerFailTerms = failTerms.map((t) => t.toLowerCase());
          const waitTimeout = Math.min(30_000, Math.max(200, Number(s.timeoutMs || 8000)), Math.max(200, ctx.remainingMs() - 300));
          const tStart = Date.now();
          let matchedTerm = null;
          let matchedFailTerm = null;
          let satisfied = false;
          while (Date.now() - tStart <= waitTimeout) {
            const pageText = (await this._collectAllFramesText(sess, cmdBudget())).toLowerCase();
            const hitIdx = lowerTerms.findIndex((t) => pageText.includes(t));
            if (s.op === 'wait_text' && hitIdx >= 0) {
              matchedTerm = terms[hitIdx];
              satisfied = true;
              break;
            }
            if (s.op === 'wait_text' && lowerFailTerms.length > 0) {
              const failIdx = lowerFailTerms.findIndex((t) => pageText.includes(t));
              if (failIdx >= 0) {
                matchedFailTerm = failTerms[failIdx];
                break;
              }
            }
            if (s.op === 'wait_gone' && hitIdx < 0) {
              satisfied = true;
              break;
            }
            if (Date.now() - tStart >= waitTimeout) break;
            await sleep(Math.min(200, Math.max(50, waitTimeout - (Date.now() - tStart))));
          }
          const elapsedMs = Date.now() - tStart;
          if (matchedFailTerm) {
            throw new CdpError(
              'wait_failed_text',
              `wait_text aborted early after ${elapsedMs}ms: matched failText ${JSON.stringify(matchedFailTerm)}`,
              { status: 422, retry: 'safe', details: { matchedFailText: matchedFailTerm, elapsedMs } },
            );
          }
          if (!satisfied) {
            throw new CdpError(
              'wait_timeout',
              `${s.op} timed out after ${elapsedMs}ms for ${JSON.stringify(s.text)}`,
              { status: 422, retry: 'safe' },
            );
          }
          completedSteps += 1;
          results.push({ index: i, op: s.op, ok: true, ...(matchedTerm ? { matched: matchedTerm } : {}), elapsedMs });
          continue;
        }

        if (s.op === 'navigate') {
          const navBudget = Math.min(CDP_NAVIGATE_TIMEOUT_MS, Math.max(2000, ctx.remainingMs()));
          const waitUntil = s.waitUntil === 'domcontentloaded' ? 'domcontentloaded' : 'load';
          const waiter = sess.createLifecycleWaiter(waitUntil, navBudget, null);
          try {
            const navRes = await sess.sendAllowDialog('Page.navigate', { url: s.url }, navBudget);
            if (navRes._dialogOpened) {
              waiter.cancel();
              completedSteps += 1;
              results.push({ index: i, op: 'navigate', ok: true, delivered: true, pendingDialog: navRes._dialogOpened });
              return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: navRes._dialogOpened, results };
            }
            if (navRes._result?.errorText) {
              waiter.cancel();
              throw new CdpError('navigation_error', `Page.navigate failed: ${navRes._result.errorText}`, { status: 422, retry: 'unsafe' });
            }
            if (navRes._result?.loaderId) {
              const wRes = await waiter.promise;
              if (wRes?._dialogOpened) {
                completedSteps += 1;
                results.push({ index: i, op: 'navigate', ok: true, delivered: true, pendingDialog: wRes._dialogOpened });
                return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: wRes._dialogOpened, results };
              }
            } else {
              waiter.cancel();
            }
          } catch (err) {
            waiter.cancel();
            throw err;
          }
          // Check post-redirect landing URL against forbidden list
          await this._assertNoForbiddenFrames(sess);
          completedSteps += 1;
          results.push({ index: i, op: 'navigate', ok: true, url: s.url });
          continue;
        }

        if (s.op === 'reload') {
          const navBudget = Math.min(CDP_NAVIGATE_TIMEOUT_MS, Math.max(2000, ctx.remainingMs()));
          const waiter = sess.createLifecycleWaiter('load', navBudget, null);
          try {
            const rRes = await sess.sendAllowDialog('Page.reload', {}, navBudget);
            if (rRes._dialogOpened) {
              waiter.cancel();
              completedSteps += 1;
              results.push({ index: i, op: 'reload', ok: true, delivered: true, pendingDialog: rRes._dialogOpened });
              return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: rRes._dialogOpened, results };
            }
            const wRes = await waiter.promise;
            if (wRes?._dialogOpened) {
              completedSteps += 1;
              results.push({ index: i, op: 'reload', ok: true, delivered: true, pendingDialog: wRes._dialogOpened });
              return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: wRes._dialogOpened, results };
            }
          } catch (err) {
            waiter.cancel();
            throw err;
          }
          await this._assertNoForbiddenFrames(sess);
          completedSteps += 1;
          results.push({ index: i, op: 'reload', ok: true });
          continue;
        }

        if (s.op === 'verify') {
          const vRes = await this._runVerifyLoop(
            sess,
            {
              checks: s.checks,
              stableSamples: s.stableSamples ?? 2,
              timeoutMs: s.timeoutMs ?? 5000,
              pollIntervalMs: s.pollIntervalMs ?? 150,
            },
            ctx,
          );
          completedSteps += 1;
          results.push({ index: i, op: 'verify', ...vRes });
          continue;
        }

        if (s.op === 'click') {
          const clickCount = [1, 2, 3].includes(s.clickCount) ? s.clickCount : 1;
          const button = ['left', 'right', 'middle'].includes(s.button) ? s.button : 'left';
          const holdMs = Number.isFinite(s.holdMs) ? clamp(Number(s.holdMs), 0, 5000) : 0;
          let out;
          let hitTestInfo = null;
          if (!s.ref && !s.selector && Number.isFinite(s.x) && Number.isFinite(s.y)) {
            if (s.hitTest) {
              const hitBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
              let pageX = Number.isFinite(s.pageX) ? Number(s.pageX) : null;
              let pageY = Number.isFinite(s.pageY) ? Number(s.pageY) : null;
              if (pageX === null || pageY === null) {
                const metrics = await sess
                  .send('Page.getLayoutMetrics', {}, Math.min(2000, hitBudget), { poisonOnTimeout: false })
                  .catch(() => null);
                pageX = Number(metrics?.cssVisualViewport?.pageX ?? metrics?.visualViewport?.pageX ?? metrics?.layoutViewport?.pageX ?? 0) || 0;
                pageY = Number(metrics?.cssVisualViewport?.pageY ?? metrics?.visualViewport?.pageY ?? metrics?.layoutViewport?.pageY ?? 0) || 0;
              }
              const docX = Math.round(s.x + pageX);
              const docY = Math.round(s.y + pageY);
              let hit;
              try {
                hit = await sess.send(
                  'DOM.getNodeForLocation',
                  { x: docX, y: docY, includeUserAgentShadowDOM: false },
                  hitBudget,
                  { poisonOnTimeout: false },
                );
              } catch (hitErr) {
                const errMsg = String(hitErr?.message || '');
                const cdpCode = hitErr?.cdpCode ?? hitErr?.details?.cdpCode;
                if (cdpCode === -32000 || /No node found at given location/i.test(errMsg)) {
                  throw new CdpError(
                    'hit_mismatch',
                    `OCR click point (${docX}, ${docY}) hit no DOM node`,
                    { status: 409, retry: 'safe', details: { x: Math.round(s.x), y: Math.round(s.y), docX, docY, pageX, pageY } },
                  );
                }
                throw hitErr;
              }
              if (!hit || !hit.backendNodeId) {
                throw new CdpError(
                  'hit_mismatch',
                  `OCR click point (${docX}, ${docY}) hit no DOM node`,
                  { status: 409, retry: 'safe', details: { x: Math.round(s.x), y: Math.round(s.y), docX, docY, pageX, pageY } },
                );
              }
              hitTestInfo = { ok: true, backendNodeId: hit.backendNodeId, docX, docY };
            }
            out = await this._clickPoint(sess, s.x, s.y, { clickCount, button, human, holdMs, checkTakeover: isTakenOver }, ctx);
          } else {
            const node = await this._resolveTargetNode(sess, { ref: s.ref, selector: s.selector }, ctx);
            await this._assertNoForbiddenFrames(sess, { targetFrameId: node.frameId, targetSessionId: node.sessionId });
            await this._assertTargetNotDisabled(sess, node, ctx);
            out = await this._clickTargetNode(sess, node, { clickCount, button, human, holdMs, checkTakeover: isTakenOver }, ctx);
          }
          if (out.dialogOpened) {
            if (out.delivered) completedSteps += 1;
            results.push({ index: i, op: 'click', ok: true, delivered: out.delivered, x: out.x, y: out.y, pendingDialog: out.dialogOpened });
            const spawnedTabs = await collectSpawnedTabs();
            return {
              ok: true,
              delivered: out.delivered,
              target: target.raw,
              completedSteps,
              stoppedAt: i,
              pendingDialog: out.dialogOpened,
              results,
              ...(spawnedTabs ? { spawnedTabs } : {}),
            };
          }
          completedSteps += 1;
          results.push({
            index: i,
            op: 'click',
            ok: true,
            x: out.x,
            y: out.y,
            human,
            ...(holdMs > 0 ? { holdMs } : {}),
            ...(!s.ref && !s.selector ? { mode: 'coord' } : {}),
            ...(hitTestInfo ? { hitTest: hitTestInfo } : {}),
            ...(out.throttled ? { throttled: true } : {}),
            ...(out.warning ? { warning: out.warning } : {}),
          });
          continue;
        }

        if (s.op === 'drag') {
          const button = ['left', 'right', 'middle'].includes(s.button) ? s.button : 'left';
          const dragSteps = Number.isInteger(s.steps) ? s.steps : null;
          let startX;
          let startY;
          let vw = 1280;
          let vh = 800;
          if (s.ref || s.selector) {
            const startNode = await this._resolveTargetNode(sess, { ref: s.ref, selector: s.selector }, ctx);
            await this._assertNoForbiddenFrames(sess, { targetFrameId: startNode.frameId, targetSessionId: startNode.sessionId });
            await this._assertTargetNotDisabled(sess, startNode, ctx);
            const g1 = await this._resolveClickGeometry(sess, startNode, ctx);
            await this._verifyMultiLevelHit(sess, startNode, g1, ctx);
            startX = g1.topX;
            startY = g1.topY;
            vw = g1.topVw;
            vh = g1.topVh;
          } else {
            startX = s.x1;
            startY = s.y1;
            vw = Math.max(1280, startX + 20);
            vh = Math.max(720, startY + 20);
          }

          let endX;
          let endY;
          if (s.toRef || s.toSelector) {
            const endNode = await this._resolveTargetNode(sess, { ref: s.toRef, selector: s.toSelector }, ctx);
            await this._assertNoForbiddenFrames(sess, { targetFrameId: endNode.frameId, targetSessionId: endNode.sessionId });
            const g2 = await this._resolveClickGeometry(sess, endNode, ctx);
            endX = g2.topX;
            endY = g2.topY;
            vw = Math.max(vw, g2.topVw);
            vh = Math.max(vh, g2.topVh);
          } else if (Number.isFinite(s.x2) && Number.isFinite(s.y2)) {
            endX = s.x2;
            endY = s.y2;
            vw = Math.max(vw, endX + 20);
            vh = Math.max(vh, endY + 20);
          } else {
            endX = startX + s.dx;
            endY = startY + s.dy;
            vw = Math.max(vw, endX + 20);
            vh = Math.max(vh, endY + 20);
          }

          const out = await this._dragBetweenPoints(
            sess,
            startX,
            startY,
            endX,
            endY,
            { button, human, steps: dragSteps, vw, vh, checkTakeover: isTakenOver },
            ctx,
          );
          if (out.dialogOpened) {
            if (out.delivered) completedSteps += 1;
            results.push({ index: i, op: 'drag', ok: true, delivered: out.delivered, startX: out.startX, startY: out.startY, endX: out.endX, endY: out.endY, pendingDialog: out.dialogOpened });
            const spawnedTabs = await collectSpawnedTabs();
            return {
              ok: true,
              delivered: out.delivered,
              target: target.raw,
              completedSteps,
              stoppedAt: i,
              pendingDialog: out.dialogOpened,
              results,
              ...(spawnedTabs ? { spawnedTabs } : {}),
            };
          }
          completedSteps += 1;
          results.push({
            index: i,
            op: 'drag',
            ok: true,
            startX: out.startX,
            startY: out.startY,
            endX: out.endX,
            endY: out.endY,
            human,
            ...(out.throttled ? { throttled: true } : {}),
            ...(out.warning ? { warning: out.warning } : {}),
          });
          continue;
        }

        if (s.op === 'fill') {
          const node = await this._resolveTargetNode(sess, { ref: s.ref, selector: s.selector }, ctx);
          await this._assertNoForbiddenFrames(sess, { targetFrameId: node.frameId, targetSessionId: node.sessionId });
          await this._assertTargetNotDisabled(sess, node, ctx);
          await sess.send('DOM.focus', { backendNodeId: node.backendDOMNodeId }, cmdBudget(), { sessionId: node.sessionId });
          await sess.send(
            'Input.dispatchKeyEvent',
            { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2, commands: ['selectAll'] },
            cmdBudget(),
          );
          if (human) await sleep(sampleHumanKeyDwellMs());
          await sess.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 }, cmdBudget());
          if (human) await sleep(sampleHumanKeyGapMs());
          await sess.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, cmdBudget());
          if (human) await sleep(sampleHumanKeyDwellMs());
          await sess.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, cmdBudget());
          await sleep(human ? sampleHumanKeyGapMs() : 20);

          const desc = await sess.send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId }, cmdBudget(), { sessionId: node.sessionId }).catch(() => null);
          const isSingleLineInput = String(desc?.node?.nodeName || '').toUpperCase() === 'INPUT';
          const lines = isSingleLineInput ? [s.value.replace(/\r?\n/g, ' ')] : s.value.split('\n');

          for (let li = 0; li < lines.length; li++) {
            await this._typeTextHumanAware(sess, lines[li], { human }, ctx);
            if (li < lines.length - 1) {
              await sess.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, cmdBudget());
              if (human) await sleep(sampleHumanKeyDwellMs());
              await sess.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, cmdBudget());
              if (human) await sleep(sampleHumanKeyGapMs());
            }
          }

          // Verify <input>/<textarea>/<select>/combobox in isolated world (zero main-world pollution)
          let method = human ? 'human_trusted_input' : 'trusted_insert_text';
          let warning = null;
          let objId = null;
          try {
            const isoCtx = await sess.getIsolatedContextId(node.sessionId, node.frameId, cmdBudget()).catch(() => null);
            const rParams = isoCtx
              ? { backendNodeId: node.backendDOMNodeId, executionContextId: isoCtx }
              : { backendNodeId: node.backendDOMNodeId };
            const obj = await sess.send('DOM.resolveNode', rParams, cmdBudget(), { sessionId: node.sessionId, poisonOnTimeout: false });
            objId = obj?.object?.objectId || null;
            if (objId) {
              const check = await sess.send(
                'Runtime.callFunctionOn',
                {
                  objectId: objId,
                  arguments: [{ value: s.value }, { value: human }],
                  functionDeclaration: `function(expected, isHuman) {
                    const tag = (this.tagName || '').toUpperCase();
                    const role = String(this.getAttribute ? (this.getAttribute('role') || '') : '').toLowerCase();
                    const ariaExpanded = this.getAttribute ? this.getAttribute('aria-expanded') : null;
                    const ariaHasPopup = String(this.getAttribute ? (this.getAttribute('aria-haspopup') || '') : '').toLowerCase();
                    const isCombobox = role === 'combobox' || ariaHasPopup === 'listbox';
                    if (tag === 'SELECT') {
                      const needle = String(expected || '').trim().toLowerCase();
                      const opts = Array.from(this.options || []);
                      const hit = opts.find((o) => !o.disabled && (o.value.toLowerCase() === needle || o.text.trim().toLowerCase() === needle))
                        || opts.find((o) => !o.disabled && o.text.trim().toLowerCase().startsWith(needle))
                        || opts.find((o) => o.value.toLowerCase() === needle || o.text.trim().toLowerCase() === needle)
                        || opts.find((o) => o.text.trim().toLowerCase().startsWith(needle));
                      if (hit) {
                        this.value = hit.value;
                        this.dispatchEvent(new Event('input', { bubbles: true }));
                        this.dispatchEvent(new Event('change', { bubbles: true }));
                        return { checked: true, match: true, selectMatched: hit.text.trim() };
                      }
                      const enabledOpts = opts.filter((o) => !o.disabled);
                      const availableOptions = enabledOpts
                        .slice(0, 15)
                        .map((o) => String(o.text || o.value || '').trim().replace(/\\s+/g, ' ').slice(0, 60))
                        .filter(Boolean);
                      return {
                        checked: true,
                        match: false,
                        notMatchedSelect: true,
                        availableOptions,
                        totalOptions: enabledOpts.length,
                      };
                    }
                    if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
                      if (this.isContentEditable) return { checked: false, isCombobox, ariaExpanded };
                      return { checked: false, notEditable: true, isCombobox, tag, role, ariaExpanded };
                    }
                    if (this.readOnly) {
                      return { checked: true, match: this.value === expected, readOnly: true, actual: this.value, isCombobox, ariaExpanded };
                    }
                    if (this.value === expected) return { checked: true, match: true, isCombobox, ariaExpanded };
                    const norm = (x) => String(x || '').replace(/[^0-9A-Za-z]/g, '').toLowerCase();
                    if (isHuman && norm(expected) && norm(this.value) === norm(expected)) {
                      return { checked: true, match: true, formatted: true, actual: this.value, isCombobox, ariaExpanded };
                    }
                    const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const d = Object.getOwnPropertyDescriptor(proto, 'value');
                    if (d && d.set) d.set.call(this, expected);
                    else this.value = expected;
                    this.dispatchEvent(new Event('input', { bubbles: true }));
                    this.dispatchEvent(new Event('change', { bubbles: true }));
                    return { checked: true, match: false, fallbackApplied: true, isCombobox, ariaExpanded };
                  }`,
                  returnByValue: true,
                },
                cmdBudget(),
                { sessionId: node.sessionId, poisonOnTimeout: false },
              );
              const v = check?.result?.value;
              if (v?.selectMatched) method = 'select_option';
              else if (v?.readOnly) method = 'readonly_skipped';
              else if (v?.formatted) method = human ? 'human_trusted_formatted' : 'trusted_formatted';
              else if (v?.fallbackApplied) method = 'js_setter_fallback';
              if (v?.readOnly && !v?.match) {
                warning = 'Target input is readonly (likely a date/custom picker trigger); click it and pick from popup instead of fill.';
              } else if (v?.isCombobox && (v?.notEditable || v?.ariaExpanded === 'true')) {
                warning = 'Target is a custom combobox; click a matching [option] ref to commit selection instead of relying on fill alone.';
              } else if (v?.notEditable) {
                warning = `Target <${v.tag || '?'}> (role=${v.role || 'none'}) is not an editable input; use click or pick a child input ref.`;
              } else if (v?.notMatchedSelect) {
                const avail = Array.isArray(v.availableOptions) && v.availableOptions.length > 0
                  ? ` Available options (${v.availableOptions.length}/${v.totalOptions ?? v.availableOptions.length}): ${v.availableOptions.map((o) => JSON.stringify(o)).join(', ')}.`
                  : '';
                warning = `No <option> matched ${s.secret ? '"[REDACTED]"' : JSON.stringify(s.value)} in <select>.${avail}`;
              }
            }
          } catch {} finally {
            sess.releaseObjectSafe(objId, node.sessionId);
          }

          completedSteps += 1;
          results.push({ index: i, op: 'fill', ok: true, method, ...(s.secret ? { redacted: true } : {}), ...(warning ? { warning } : {}) });
          continue;
        }

        if (s.op === 'type') {
          if (s.ref || s.selector) {
            const node = await this._resolveTargetNode(sess, { ref: s.ref, selector: s.selector }, ctx);
            await this._assertNoForbiddenFrames(sess, { targetFrameId: node.frameId, targetSessionId: node.sessionId });
            await sess.send('DOM.focus', { backendNodeId: node.backendDOMNodeId }, cmdBudget(), { sessionId: node.sessionId });
          }
          await this._typeTextHumanAware(sess, s.text, { human }, ctx);
          completedSteps += 1;
          results.push({ index: i, op: 'type', ok: true, human });
          continue;
        }

        if (s.op === 'key') {
          const def = resolveKeyDef(s.key);
          const modifiers = modifierBitmask(s.modifiers) | (def.shift ? 8 : 0);
          if (def.windowsVirtualKeyCode === 0 && def.text) {
            await sess.send('Input.insertText', { text: def.text }, cmdBudget());
            completedSteps += 1;
            results.push({ index: i, op: 'key', ok: true, key: def.key });
            continue;
          }
          const rDown = await sess.sendAllowDialog('Input.dispatchKeyEvent', { type: def.text ? 'keyDown' : 'rawKeyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, text: def.text, modifiers }, cmdBudget());
          if (rDown._dialogOpened) {
            completedSteps += 1;
            results.push({ index: i, op: 'key', ok: true, delivered: true, key: def.key, pendingDialog: rDown._dialogOpened });
            return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: rDown._dialogOpened, results };
          }
          const rUp = await sess.sendAllowDialog('Input.dispatchKeyEvent', { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.windowsVirtualKeyCode, modifiers }, cmdBudget());
          completedSteps += 1;
          if (rUp._dialogOpened) {
            results.push({ index: i, op: 'key', ok: true, delivered: true, key: def.key, pendingDialog: rUp._dialogOpened });
            return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: rUp._dialogOpened, results };
          }
          results.push({ index: i, op: 'key', ok: true, key: def.key });
          continue;
        }

        if (s.op === 'hotkey') {
          const mods = s.keys.slice(0, -1);
          const mainKey = resolveKeyDef(s.keys[s.keys.length - 1]);
          const modifiers = modifierBitmask(mods);
          const rDown = await sess.sendAllowDialog('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: mainKey.key, code: mainKey.code, windowsVirtualKeyCode: mainKey.windowsVirtualKeyCode, modifiers }, cmdBudget());
          if (rDown._dialogOpened) {
            completedSteps += 1;
            results.push({ index: i, op: 'hotkey', ok: true, delivered: true, keys: s.keys, pendingDialog: rDown._dialogOpened });
            return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: rDown._dialogOpened, results };
          }
          const rUp = await sess.sendAllowDialog('Input.dispatchKeyEvent', { type: 'keyUp', key: mainKey.key, code: mainKey.code, windowsVirtualKeyCode: mainKey.windowsVirtualKeyCode, modifiers }, cmdBudget());
          completedSteps += 1;
          if (rUp._dialogOpened) {
            results.push({ index: i, op: 'hotkey', ok: true, delivered: true, keys: s.keys, pendingDialog: rUp._dialogOpened });
            return { ok: true, delivered: true, target: target.raw, completedSteps, stoppedAt: i, pendingDialog: rUp._dialogOpened, results };
          }
          results.push({ index: i, op: 'hotkey', ok: true, keys: s.keys });
          continue;
        }

        if (s.op === 'scroll') {
          let x = 200;
          let y = 200;
          if (s.ref || s.selector) {
            const node = await this._resolveTargetNode(sess, { ref: s.ref, selector: s.selector }, ctx);
            const geom = await this._resolveClickGeometry(sess, node, ctx);
            x = Math.round(geom.topX);
            y = Math.round(geom.topY);
          }
          const deltaX = Number(s.deltaX || 0);
          const deltaY = s.deltaY !== undefined ? Number(s.deltaY) : 300;
          const wheelSteps = computeEasedScrollSteps(deltaX, deltaY, { human });
          for (let wi = 0; wi < wheelSteps.length; wi++) {
            if (wi > 0 && (await isTakenOver())) {
              throw new CdpError('user_in_control', 'User took over control during eased scroll', { status: 409, retry: 'safe' });
            }
            if (ctx.remainingMs() < 200) {
              throw new CdpError('budget_exceeded', 'Scroll budget expired before all wheel events were sent', {
                status: 408, retry: wi ? 'unsafe' : 'safe',
                details: { dispatched: wi, planned: wheelSteps.length },
              });
            }
            const wsStep = wheelSteps[wi];
            await sess.send(
              'Input.dispatchMouseEvent',
              { type: 'mouseWheel', x, y, deltaX: wsStep.deltaX, deltaY: wsStep.deltaY },
              cmdBudget(),
            );
            if (wsStep.delayMs > 0 && wi < wheelSteps.length - 1) {
              const waitMs = Math.min(wsStep.delayMs, Math.max(0, ctx.remainingMs() - 150));
              if (waitMs > 0) await sleep(waitMs);
            }
          }
          completedSteps += 1;
          // Dispatch is not proof of movement (nested scrollers, slow feeds, end of list).
          results.push({ index: i, op: 'scroll', ok: true, dispatched: wheelSteps.length,
            movement: 'unverified', ...(wheelSteps.length > 1 ? { steps: wheelSteps.length } : {}) });
          continue;
        }
      }

      let observe = null;
      if (body.observe && !sess.activeDialog) {
        const prevProj = sess.axStore.getLastProjection() || {};
        const snap = await this.snapUnlocked(target, { ...prevProj, since: 'latest' }, ctx);
        observe = snap.text;
      }

      const spawnedTabs = await collectSpawnedTabs();
      return {
        ok: true,
        target: target.raw,
        completedSteps,
        results,
        observe,
        ...(spawnedTabs ? { spawnedTabs } : {}),
      };
    } catch (err) {
      const failSrc = steps[currentStepIndex] || {};
      const failedStep = {
        index: currentStepIndex,
        op: failSrc.op || 'unknown',
        ...(failSrc.ref ? { ref: failSrc.ref } : {}),
        ...(failSrc.selector ? { selector: failSrc.selector } : {}),
      };
      if (completedSteps > 0) {
        return {
          ok: false,
          target: target.raw,
          completedSteps,
          failedAt: currentStepIndex,
          failedStep,
          results,
          error: {
            code: err?.code || 'internal_error',
            retry: err?.code === 'user_in_control' ? 'safe' : 'unsafe',
            message: err?.message || String(err),
            details: { ...(err?.details || {}), failedAt: currentStepIndex, failedStep },
          },
        };
      }
      if (err && typeof err === 'object') {
        err.details = { ...(err.details || {}), failedAt: currentStepIndex, failedStep };
      }
      throw err;
    } finally {
      if (hudMountedForAct && !keepHud && !tookOverByUser) {
        await removeHud(sess, { timeoutMs: 400 }).catch(() => {});
      }
    }
  }

  async evalUnlocked(target, body, ctx) {
    if (typeof body.expression !== 'string' || !body.expression.trim()) {
      throw new CdpError('invalid_args', 'expression is required', { status: 400, retry: 'safe' });
    }
    const sess = await this._getSessionUnlocked(target, ctx);
    this._assertNoOpenDialog(sess);
    await this._assertNoForbiddenFrames(sess);
    const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));

    // B2: For ext: targets, default to isolated world; main-world eval requires BOTH env opt-in AND request flag
    let useIsolated = Boolean(body.isolated);
    if (target.kind === 'ext') {
      const allowMain = this.env.UACT_ALLOW_EXT_MAIN_EVAL === '1' && Boolean(body.allowMainWorld);
      if (body.allowMainWorld && this.env.UACT_ALLOW_EXT_MAIN_EVAL !== '1') {
        throw new CdpError('main_eval_disabled', 'Main-world eval on ext: targets is disabled (set UACT_ALLOW_EXT_MAIN_EVAL=1 to opt in)', { status: 403, retry: 'safe' });
      }
      useIsolated = !allowMain;
    }

    const evalParams = {
      expression: body.expression,
      returnByValue: true,
      awaitPromise: body.awaitPromise !== false,
    };
    if (useIsolated) {
      const ctxId = await sess.getIsolatedContextId(null, sess.mainFrameId, cmdBudget);
      if (!ctxId) throw new CdpError('isolation_unavailable', 'Cannot evaluate without an isolated context', {
        status: 409, retry: 'safe',
      });
      evalParams.contextId = ctxId;
    }

    let res;
    try {
      res = await sess.send('Runtime.evaluate', evalParams, cmdBudget);
    } catch (err) {
      if (err instanceof CdpError && /Object reference chain is too long|circular/i.test(err.message)) {
        throw new CdpError('eval_unserializable', `Result cannot be JSON serialized: ${err.message}`, { status: 422, retry: 'unsafe' });
      }
      throw err;
    }

    if (res.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation threw an exception';
      throw new CdpError('eval_exception', msg, { status: 422, retry: 'unsafe' });
    }

    const r = res.result || {};
    let value;
    if (r.type === 'undefined') value = null;
    else if (r.unserializableValue !== undefined) value = r.unserializableValue;
    else value = r.value;

    const serialized = JSON.stringify(value ?? null);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RESPONSE_BYTES) {
      const { text } = truncateText(serialized, MAX_RESPONSE_BYTES);
      return { ok: true, target: target.raw, isolated: useIsolated, type: r.type, truncated: true, valuePreview: text };
    }
    return { ok: true, target: target.raw, isolated: useIsolated, type: r.type, truncated: false, value };
  }

  async uploadUnlocked(target, body, ctx) {
    const fileCheck = validateUploadFiles(body.files, this.env);
    if (!fileCheck.ok) {
      throw new CdpError(fileCheck.code, fileCheck.message, { status: fileCheck.status, retry: 'safe' });
    }
    const sess = await this._getSessionUnlocked(target, ctx);
    this._assertNoOpenDialog(sess);
    await this._assertNoForbiddenFrames(sess);
    const cmdBudget = Math.min(CDP_CMD_TIMEOUT_MS, Math.max(1000, ctx.remainingMs()));
    const human = Boolean(body.human);

    if (body.triggerRef || body.triggerSelector) {
      const triggerNode = await this._resolveTargetNode(
        sess,
        { ref: body.triggerRef, selector: body.triggerSelector },
        ctx,
      );
      await this._assertNoForbiddenFrames(sess, { targetFrameId: triggerNode.frameId, targetSessionId: triggerNode.sessionId });

      // Graceful downgrade: if triggerRef already points to <input type="file"> (often covered by a dropzone <label>), bind directly
      const trigDesc = await sess
        .send('DOM.describeNode', { backendNodeId: triggerNode.backendDOMNodeId }, Math.min(cmdBudget, 2000), { sessionId: triggerNode.sessionId, poisonOnTimeout: false })
        .catch(() => null);
      const trigNodeName = String(trigDesc?.node?.nodeName || '').toUpperCase();
      const trigAttrs = Array.isArray(trigDesc?.node?.attributes) ? trigDesc.node.attributes : [];
      const typeIdx = trigAttrs.indexOf('type');
      const trigInputType = typeIdx >= 0 ? String(trigAttrs[typeIdx + 1] || '').toLowerCase() : '';
      if (trigNodeName === 'INPUT' && trigInputType === 'file') {
        await sess.send('DOM.setFileInputFiles', { backendNodeId: triggerNode.backendDOMNodeId, files: fileCheck.files }, cmdBudget, { sessionId: triggerNode.sessionId });
        return {
          ok: true,
          target: target.raw,
          mode: 'direct_input_from_trigger',
          files: fileCheck.files,
        };
      }

      const skey = triggerNode.sessionId || 'main';
      await sess.send('Page.setInterceptFileChooserDialog', { enabled: true }, cmdBudget, { sessionId: triggerNode.sessionId });
      let chooserTimer = null;
      let waiterRef = null;
      try {
        const chooserPromise = new Promise((resolve, reject) => {
          chooserTimer = setTimeout(() => {
            if (sess.fileChooserWaiters.get(skey) === waiterRef) sess.fileChooserWaiters.delete(skey);
            reject(new CdpError('file_chooser_timeout', 'Clicked trigger element but no file chooser opened', { status: 422, retry: 'unsafe' }));
          }, cmdBudget);
          waiterRef = {
            resolve: (p) => { clearTimeout(chooserTimer); resolve(p); },
            reject: (e) => { clearTimeout(chooserTimer); reject(e); },
          };
          sess.fileChooserWaiters.set(skey, waiterRef);
        });
        chooserPromise.catch(() => {});

        try {
          await this._clickTargetNode(sess, triggerNode, { clickCount: 1, button: 'left', human }, ctx);
        } catch (clickErr) {
          if (clickErr?.code === 'hit_mismatch') {
            let assocInputBid = null;
            let objId = null;
            try {
              const isoCtx = await sess.getIsolatedContextId(triggerNode.sessionId, triggerNode.frameId, 1500).catch(() => null);
              const rParams = isoCtx
                ? { backendNodeId: triggerNode.backendDOMNodeId, executionContextId: isoCtx }
                : { backendNodeId: triggerNode.backendDOMNodeId };
              const obj = await sess.send('DOM.resolveNode', rParams, 1500, { sessionId: triggerNode.sessionId, poisonOnTimeout: false });
              objId = obj?.object?.objectId || null;
              if (objId) {
                const found = await sess.send(
                  'Runtime.callFunctionOn',
                  {
                    objectId: objId,
                    functionDeclaration: `function() {
                      if (this.tagName === 'INPUT' && this.type === 'file') return this;
                      if (this.tagName === 'LABEL' && this.control && this.control.tagName === 'INPUT' && this.control.type === 'file') return this.control;
                      const inside = this.querySelector && this.querySelector('input[type="file"]');
                      if (inside) return inside;
                      const lbl = this.closest && this.closest('label');
                      if (lbl && lbl.control && lbl.control.type === 'file') return lbl.control;
                      return null;
                    }`,
                    returnByValue: false,
                  },
                  1500,
                  { sessionId: triggerNode.sessionId, poisonOnTimeout: false },
                );
                const foundObjId = found?.result?.objectId || null;
                if (foundObjId) {
                  try {
                    const desc = await sess.send('DOM.describeNode', { objectId: foundObjId }, 1500, { sessionId: triggerNode.sessionId, poisonOnTimeout: false });
                    if (Number.isInteger(desc?.node?.backendNodeId)) assocInputBid = desc.node.backendNodeId;
                  } finally {
                    sess.releaseObjectSafe(foundObjId, triggerNode.sessionId);
                  }
                }
              }
            } catch {} finally {
              sess.releaseObjectSafe(objId, triggerNode.sessionId);
            }
            if (assocInputBid) {
              await sess.send('DOM.setFileInputFiles', { backendNodeId: assocInputBid, files: fileCheck.files }, cmdBudget, { sessionId: triggerNode.sessionId });
              return {
                ok: true,
                target: target.raw,
                mode: 'label_fallback_input',
                files: fileCheck.files,
              };
            }
          }
          throw clickErr;
        }
        const ev = await chooserPromise;
        if (!ev || !ev.backendNodeId) {
          throw new CdpError('file_chooser_failed', 'fileChooserOpened event missing backendNodeId', { status: 422, retry: 'unsafe' });
        }
        await sess.send('DOM.setFileInputFiles', { backendNodeId: ev.backendNodeId, files: fileCheck.files }, cmdBudget, { sessionId: ev._sessionId ?? triggerNode.sessionId });
        return {
          ok: true,
          target: target.raw,
          mode: 'file_chooser_intercept',
          files: fileCheck.files,
        };
      } finally {
        if (chooserTimer) clearTimeout(chooserTimer);
        if (sess.fileChooserWaiters.get(skey) === waiterRef) sess.fileChooserWaiters.delete(skey);
        await sess.send('Page.setInterceptFileChooserDialog', { enabled: false }, 2000, { sessionId: triggerNode.sessionId, poisonOnTimeout: false }).catch(() => {});
      }
    }

    const inputNode = await this._resolveTargetNode(sess, { ref: body.ref, selector: body.selector }, ctx);
    await this._assertNoForbiddenFrames(sess, { targetFrameId: inputNode.frameId, targetSessionId: inputNode.sessionId });
    const desc = await sess.send('DOM.describeNode', { backendNodeId: inputNode.backendDOMNodeId }, cmdBudget, { sessionId: inputNode.sessionId });
    const nodeName = String(desc?.node?.nodeName || '').toUpperCase();
    if (nodeName !== 'INPUT') {
      throw new CdpError(
        'invalid_upload_target',
        `Target node is <${nodeName || 'unknown'}>, not <INPUT>. For custom upload buttons, pass triggerRef/triggerSelector.`,
        { status: 400, retry: 'safe' },
      );
    }
    await sess.send('DOM.setFileInputFiles', { backendNodeId: inputNode.backendDOMNodeId, files: fileCheck.files }, cmdBudget, { sessionId: inputNode.sessionId });
    return {
      ok: true,
      target: target.raw,
      mode: 'direct_input',
      files: fileCheck.files,
    };
  }

  async getViewportScaleUnlocked(target, imageWidth, imageHeight, ctx) {
    let scaleX = 1;
    let scaleY = 1;
    let pageX = 0;
    let pageY = 0;
    try {
      const sess = this.sessions.get(target.lockKey) || await this._getSessionUnlocked(target, ctx);
      const metrics = await sess.send(
        'Page.getLayoutMetrics',
        {},
        Math.min(2000, Math.max(500, ctx?.remainingMs?.() ?? 2000)),
        { poisonOnTimeout: false },
      );
      pageX = Number(metrics?.cssVisualViewport?.pageX ?? metrics?.visualViewport?.pageX ?? metrics?.layoutViewport?.pageX ?? 0) || 0;
      pageY = Number(metrics?.cssVisualViewport?.pageY ?? metrics?.visualViewport?.pageY ?? metrics?.layoutViewport?.pageY ?? 0) || 0;
      if (Number.isFinite(imageWidth) && imageWidth > 0 && Number.isFinite(imageHeight) && imageHeight > 0) {
        const cssW = Number(metrics?.cssVisualViewport?.clientWidth || metrics?.layoutViewport?.clientWidth || 0);
        const cssH = Number(metrics?.cssVisualViewport?.clientHeight || metrics?.layoutViewport?.clientHeight || 0);
        if (cssW > 0 && cssH > 0) {
          const sx = imageWidth / cssW;
          const sy = imageHeight / cssH;
          if (sx >= 0.5 && sx <= 4.5 && sy >= 0.5 && sy <= 4.5) {
            scaleX = sx;
            scaleY = sy;
          }
        }
      }
    } catch {
      // Fallback to 1:1 scale and (0, 0) scroll offset when layout metrics are unavailable
    }
    return { scaleX, scaleY, pageX, pageY };
  }

  stats() {
    let snapshots = 0;
    for (const s of this.sessions.values()) snapshots += s.axStore.snapshotCount();
    return { activeSockets: this.sessions.size, cachedSnapshots: snapshots };
  }

  closeAll() {
    clearInterval(this.sweepTimer);
    for (const sess of this.sessions.values()) sess.close();
    this.sessions.clear();
  }
}
