import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  INTERNAL_ALLOWED_ROOT_SYM,
  MAX_RESPONSE_BYTES,
  truncateText,
  validateScreenshotOutPath,
} from './config.mjs';

export class AdbError extends Error {
  constructor(code, message, { status = 500, retry = 'unsafe', details = null } = {}) {
    super(message);
    this.name = 'AdbError';
    this.code = code;
    this.status = status;
    this.retry = retry;
    this.details = details;
  }
}

const INTERACTIVE_ANDROID_ROLES = new Set([
  'Button',
  'ImageButton',
  'EditText',
  'AutoCompleteTextView',
  'MultiAutoCompleteTextView',
  'CheckBox',
  'CheckedTextView',
  'RadioButton',
  'Switch',
  'ToggleButton',
  'SeekBar',
  'RatingBar',
  'Spinner',
  'NumberPicker',
  'DatePicker',
  'TimePicker',
]);

const CONTAINER_NOISE_ROLES = new Set([
  'FrameLayout',
  'LinearLayout',
  'RelativeLayout',
  'ConstraintLayout',
  'CoordinatorLayout',
  'DrawerLayout',
  'ViewGroup',
  'View',
  'ScrollView',
  'HorizontalScrollView',
  'NestedScrollView',
  'RecyclerView',
  'ListView',
  'GridLayout',
  'TableLayout',
  'TableRow',
  'CardView',
  'Toolbar',
  'ActionBarOverlayLayout',
  'ContentFrameLayout',
  'FitWindowsLinearLayout',
]);

const CLASS_ROLE_ALIASES = new Map([
  ['AppCompatButton', 'Button'],
  ['MaterialButton', 'Button'],
  ['AppCompatImageButton', 'ImageButton'],
  ['AppCompatEditText', 'EditText'],
  ['TextInputEditText', 'EditText'],
  ['AppCompatTextView', 'TextView'],
  ['MaterialTextView', 'TextView'],
  ['AppCompatCheckBox', 'CheckBox'],
  ['MaterialCheckBox', 'CheckBox'],
  ['AppCompatCheckedTextView', 'CheckedTextView'],
  ['AppCompatRadioButton', 'RadioButton'],
  ['MaterialRadioButton', 'RadioButton'],
  ['SwitchCompat', 'Switch'],
  ['SwitchMaterial', 'Switch'],
  ['MaterialSwitch', 'Switch'],
  ['AppCompatSeekBar', 'SeekBar'],
  ['AppCompatSpinner', 'Spinner'],
  ['AppCompatImageView', 'ImageView'],
  ['AppCompatToggleButton', 'ToggleButton'],
]);

export const ANDROID_KEY_MAP = Object.freeze({
  enter: 'KEYCODE_ENTER',
  return: 'KEYCODE_ENTER',
  back: 'KEYCODE_BACK',
  home: 'KEYCODE_HOME',
  recents: 'KEYCODE_APP_SWITCH',
  app_switch: 'KEYCODE_APP_SWITCH',
  overview: 'KEYCODE_APP_SWITCH',
  menu: 'KEYCODE_MENU',
  tab: 'KEYCODE_TAB',
  escape: 'KEYCODE_ESCAPE',
  esc: 'KEYCODE_ESCAPE',
  backspace: 'KEYCODE_DEL',
  del: 'KEYCODE_DEL',
  delete: 'KEYCODE_FORWARD_DEL',
  forward_del: 'KEYCODE_FORWARD_DEL',
  space: 'KEYCODE_SPACE',
  up: 'KEYCODE_DPAD_UP',
  arrowup: 'KEYCODE_DPAD_UP',
  down: 'KEYCODE_DPAD_DOWN',
  arrowdown: 'KEYCODE_DPAD_DOWN',
  left: 'KEYCODE_DPAD_LEFT',
  arrowleft: 'KEYCODE_DPAD_LEFT',
  right: 'KEYCODE_DPAD_RIGHT',
  arrowright: 'KEYCODE_DPAD_RIGHT',
  center: 'KEYCODE_DPAD_CENTER',
  volume_up: 'KEYCODE_VOLUME_UP',
  volumeup: 'KEYCODE_VOLUME_UP',
  volume_down: 'KEYCODE_VOLUME_DOWN',
  volumedown: 'KEYCODE_VOLUME_DOWN',
  mute: 'KEYCODE_VOLUME_MUTE',
  power: 'KEYCODE_POWER',
  search: 'KEYCODE_SEARCH',
  camera: 'KEYCODE_CAMERA',
  wakeup: 'KEYCODE_WAKEUP',
  sleep: 'KEYCODE_SLEEP',
  page_up: 'KEYCODE_PAGE_UP',
  pageup: 'KEYCODE_PAGE_UP',
  page_down: 'KEYCODE_PAGE_DOWN',
  pagedown: 'KEYCODE_PAGE_DOWN',
  move_home: 'KEYCODE_MOVE_HOME',
  move_end: 'KEYCODE_MOVE_END',
});

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function escapeOneLine(str, maxLen = 140) {
  const clean = String(str ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen) + '…';
}

export function simplifyAndroidClass(cls) {
  const raw = String(cls || '').trim();
  if (!raw) return 'View';
  const dot = raw.lastIndexOf('.');
  const shortName = dot >= 0 ? raw.slice(dot + 1) : raw;
  return CLASS_ROLE_ALIASES.get(shortName) || shortName || 'View';
}

export function parseAdbDevices(stdout) {
  const text = String(stdout || '');
  const lines = text.split(/\r?\n/);
  const online = [];
  const unavailable = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('List of devices attached')) continue;
    if (line.startsWith('* ')) continue;

    // Handle "no permissions" state which contains a space
    const noPermMatch = /^([^\s]+)\s+(no permissions.*)$/i.exec(line);
    if (noPermMatch) {
      unavailable.push({
        target: `adb:${noPermMatch[1]}`,
        serial: noPermMatch[1],
        state: 'no_permissions',
        online: false,
        detail: noPermMatch[2].trim(),
        model: null,
        product: null,
        device: null,
        transportId: null,
      });
      continue;
    }

    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const meta = {
      model: null,
      product: null,
      device: null,
      transportId: null,
      usb: null,
    };

    for (let i = 2; i < parts.length; i++) {
      const tok = parts[i];
      const colon = tok.indexOf(':');
      if (colon <= 0) continue;
      const k = tok.slice(0, colon);
      const v = tok.slice(colon + 1);
      if (k === 'model') meta.model = v;
      else if (k === 'product') meta.product = v;
      else if (k === 'device') meta.device = v;
      else if (k === 'usb') meta.usb = v;
      else if (k === 'transport_id') {
        meta.transportId = /^\d+$/.test(v) ? Number.parseInt(v, 10) : v;
      }
    }

    const entry = {
      target: `adb:${serial}`,
      serial,
      state,
      online: state === 'device',
      model: meta.model,
      product: meta.product,
      device: meta.device,
      transportId: meta.transportId,
      ...(meta.usb ? { usb: meta.usb } : {}),
    };

    if (entry.online) {
      online.push(entry);
    } else {
      unavailable.push(entry);
    }
  }

  return { online, unavailable };
}

function isValidXmlCodePoint(cpVal) {
  return Number.isFinite(cpVal) && cpVal > 0 && cpVal <= 0x10ffff && (cpVal < 0xd800 || cpVal > 0xdfff);
}

function decodeXmlEntities(str) {
  if (!str || !str.includes('&')) return str;
  return str.replace(/&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cpVal = Number.parseInt(entity.slice(2), 16);
      return isValidXmlCodePoint(cpVal) ? String.fromCodePoint(cpVal) : full;
    }
    if (entity.startsWith('#')) {
      const cpVal = Number.parseInt(entity.slice(1), 10);
      return isValidXmlCodePoint(cpVal) ? String.fromCodePoint(cpVal) : full;
    }
    return full;
  });
}

function parseTagAttributes(attrStr) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : '');
    attrs[m[1]] = decodeXmlEntities(val);
  }
  return attrs;
}

export function parseBoundsString(boundsStr) {
  const m = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]$/.exec(String(boundsStr || ''));
  if (!m) return null;
  const x1 = Number.parseInt(m[1], 10);
  const y1 = Number.parseInt(m[2], 10);
  const x2 = Number.parseInt(m[3], 10);
  const y2 = Number.parseInt(m[4], 10);
  const w = Math.max(0, x2 - x1);
  const h = Math.max(0, y2 - y1);
  return {
    x1,
    y1,
    x2,
    y2,
    w,
    h,
    cx: Math.round((x1 + x2) / 2),
    cy: Math.round((y1 + y2) / 2),
  };
}

export function parseUiAutomatorXml(xmlText) {
  const raw = String(xmlText || '');
  const startIdx = raw.indexOf('<hierarchy');
  if (startIdx < 0) {
    throw new AdbError('uiautomator_failed', 'UI Automator output does not contain <hierarchy> XML', {
      status: 502,
      retry: 'safe',
    });
  }
  const endIdx = raw.lastIndexOf('</hierarchy>');
  const slice = endIdx > startIdx ? raw.slice(startIdx, endIdx + '</hierarchy>'.length) : raw.slice(startIdx);

  // Strip XML comments cleanly
  const clean = slice.replace(/<!--[\s\S]*?-->/g, '');

  const roots = [];
  const stack = [];
  let rotation = 0;

  const tagRe = /<(\/?)(hierarchy|node)\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
  let match;
  while ((match = tagRe.exec(clean)) !== null) {
    const isClosing = match[1] === '/';
    const tagName = match[2];
    const attrPart = match[3] || '';
    const isSelfClosing = match[4] === '/';

    if (tagName === 'hierarchy') {
      if (!isClosing) {
        const attrs = parseTagAttributes(attrPart);
        if (attrs.rotation !== undefined && /^\d+$/.test(attrs.rotation)) {
          rotation = Number.parseInt(attrs.rotation, 10);
        }
      }
      continue;
    }

    if (isClosing) {
      if (stack.length > 0) stack.pop();
      continue;
    }

    const attrs = parseTagAttributes(attrPart);
    const bounds = parseBoundsString(attrs.bounds);
    const node = {
      index: attrs.index !== undefined ? Number.parseInt(attrs.index, 10) : 0,
      text: attrs.text || '',
      resourceId: attrs['resource-id'] || '',
      className: attrs.class || '',
      packageName: attrs.package || '',
      contentDesc: attrs['content-desc'] || '',
      checkable: attrs.checkable === 'true',
      checked: attrs.checked === 'true',
      clickable: attrs.clickable === 'true',
      enabled: attrs.enabled !== 'false',
      focusable: attrs.focusable === 'true',
      focused: attrs.focused === 'true',
      scrollable: attrs.scrollable === 'true',
      longClickable: attrs['long-clickable'] === 'true',
      password: attrs.password === 'true',
      selected: attrs.selected === 'true',
      boundsStr: attrs.bounds || '',
      bounds,
      children: [],
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      roots.push(node);
    }

    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return { rotation, roots };
}

export function clipBoundsToScreen(bounds, screenBounds = null) {
  if (
    !bounds ||
    !Number.isFinite(bounds.x1) ||
    !Number.isFinite(bounds.x2) ||
    !Number.isFinite(bounds.y1) ||
    !Number.isFinite(bounds.y2)
  ) {
    return null;
  }
  if (bounds.x2 <= bounds.x1 || bounds.y2 <= bounds.y1) {
    return null;
  }
  const hasScreen =
    screenBounds &&
    Number.isFinite(screenBounds.x1) &&
    Number.isFinite(screenBounds.x2) &&
    Number.isFinite(screenBounds.y1) &&
    Number.isFinite(screenBounds.y2) &&
    screenBounds.x2 > screenBounds.x1 &&
    screenBounds.y2 > screenBounds.y1;

  const minX = hasScreen ? Math.max(0, screenBounds.x1) : 0;
  const minY = hasScreen ? Math.max(0, screenBounds.y1) : 0;
  const maxX = hasScreen ? screenBounds.x2 : Infinity;
  const maxY = hasScreen ? screenBounds.y2 : Infinity;

  const x1 = Math.max(minX, bounds.x1);
  const y1 = Math.max(minY, bounds.y1);
  const x2 = Math.min(maxX, bounds.x2);
  const y2 = Math.min(maxY, bounds.y2);
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0) {
    return null;
  }
  return {
    x1,
    y1,
    x2,
    y2,
    w,
    h,
    cx: Math.round((x1 + x2) / 2),
    cy: Math.round((y1 + y2) / 2),
  };
}

export function computeAndroidClickPoint(bounds, { human = false, rng = Math.random, screenBounds = null } = {}) {
  if (!bounds || !Number.isFinite(bounds.x1) || !Number.isFinite(bounds.x2) || !Number.isFinite(bounds.y1) || !Number.isFinite(bounds.y2)) {
    throw new AdbError('invalid_args', 'Cannot compute click point without valid bounds', { status: 400, retry: 'safe' });
  }
  if (bounds.x2 <= bounds.x1 || bounds.y2 <= bounds.y1) {
    throw new AdbError('invalid_args', 'Cannot compute click point for zero-width or zero-height bounds', { status: 400, retry: 'safe' });
  }
  const clipped = clipBoundsToScreen(bounds, screenBounds);
  if (!clipped) {
    throw new AdbError('invalid_args', 'Target bounds are negative or completely off-screen', { status: 400, retry: 'safe' });
  }
  const { x1, y1, w, h, cx, cy } = clipped;

  if (!human || w < 12 || h < 12) {
    return { x: cx, y: cy, strategy: 'center' };
  }

  const r1 = clamp(Number(rng()), 0, 1);
  const r2 = clamp(Number(rng()), 0, 1);
  const minX = Math.ceil(x1 + w * 0.3);
  const maxX = Math.floor(x1 + w * 0.7);
  const minY = Math.ceil(y1 + h * 0.3);
  const maxY = Math.floor(y1 + h * 0.7);

  const x = clamp(Math.round(x1 + (0.3 + 0.4 * r1) * w), minX, Math.max(minX, maxX));
  const y = clamp(Math.round(y1 + (0.3 + 0.4 * r2) * h), minY, Math.max(minY, maxY));

  return { x, y, strategy: 'human_inner_box' };
}

export function computeAndroidSwipeDuration(distPx, { human = false, rng = Math.random, durationMs = null } = {}) {
  if (Number.isInteger(durationMs) && durationMs > 0) {
    return clamp(durationMs, 50, 10_000);
  }
  const dist = Math.max(1, Number(distPx || 0));
  if (human) {
    // Non-linear ease-like Fitts curve: brisk on short swipes, naturally decelerating on long swipes
    const base = 180 + Math.pow(dist, 0.78) * 3.1;
    const jitter = (clamp(Number(rng()), 0, 1) - 0.5) * 90;
    return Math.round(clamp(base + jitter, 220, 1800));
  }
  return Math.round(clamp(140 + Math.pow(dist, 0.72) * 2.1, 150, 1200));
}

export function escapeAdbInputText(rawText) {
  const text = String(rawText ?? '');
  if (!text) {
    return { mode: 'empty', escaped: '' };
  }
  // Reject raw control characters except standard space; check printable ASCII range 0x20..0x7E
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return {
        mode: 'non_ascii',
        escaped: null,
        base64: Buffer.from(text, 'utf8').toString('base64'),
      };
    }
  }
  // Android `input text` interprets `%s` as space; wrapping in POSIX single quotes (`'` -> `'\''`)
  // guarantees Android `/system/bin/sh -c` performs zero variable/command/glob expansion.
  const withSpaces = text.replace(/ /g, '%s');
  const posixSingleQuoted = "'" + withSpaces.replace(/'/g, "'\\''") + "'";
  return { mode: 'ascii', escaped: posixSingleQuoted };
}

const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const ACTIVITY_RE = /^(?:\.[a-zA-Z0-9_]+|[a-zA-Z][a-zA-Z0-9_.]*)$/;

export function validateAndroidLaunchTarget(pkgOrComponent, env = process.env) {
  if (typeof pkgOrComponent !== 'string' || !pkgOrComponent.trim()) {
    return { ok: false, status: 400, code: 'invalid_args', message: 'launch requires a non-empty Android package or component name' };
  }
  const trimmed = pkgOrComponent.trim();
  if (trimmed.startsWith('-') || trimmed.includes('..') || /[\s;&|`$<>\\'"\n\r]/.test(trimmed)) {
    return { ok: false, status: 400, code: 'invalid_args', message: `Unsafe Android package/component name rejected: ${trimmed}` };
  }

  const slashIdx = trimmed.indexOf('/');
  let pkg = trimmed;
  let activity = null;
  if (slashIdx >= 0) {
    if (trimmed.indexOf('/', slashIdx + 1) >= 0) {
      return { ok: false, status: 400, code: 'invalid_args', message: `Invalid Android component format: ${trimmed}` };
    }
    pkg = trimmed.slice(0, slashIdx);
    activity = trimmed.slice(slashIdx + 1);
    if (!ACTIVITY_RE.test(activity)) {
      return { ok: false, status: 400, code: 'invalid_args', message: `Invalid Android activity name in component: ${trimmed}` };
    }
  }

  if (!PACKAGE_RE.test(pkg)) {
    return { ok: false, status: 400, code: 'invalid_args', message: `Invalid Android package format (expected e.g. com.example.app): ${pkg}` };
  }

  const rawAllow = String(env?.UACT_ADB_ALLOWED_PACKAGES || '').trim();
  if (rawAllow) {
    const allowed = new Set(
      rawAllow
        .split(/[,;]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (!allowed.has(trimmed) && !allowed.has(pkg)) {
      return {
        ok: false,
        status: 403,
        code: 'package_not_allowed',
        message: `Package "${pkg}" is not in UACT_ADB_ALLOWED_PACKAGES whitelist`,
      };
    }
  }

  return {
    ok: true,
    kind: activity ? 'component' : 'package',
    packageName: pkg,
    component: activity ? `${pkg}/${activity}` : null,
  };
}

export function resolveAndroidKeycode(keyInput) {
  const raw = String(keyInput ?? '').trim();
  if (!raw) {
    throw new AdbError('invalid_args', 'key requires a non-empty key name or KEYCODE_*', { status: 400, retry: 'safe' });
  }
  const low = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ANDROID_KEY_MAP, low)) {
    return ANDROID_KEY_MAP[low];
  }
  if (/^KEYCODE_[A-Z0-9_]{1,40}$/.test(raw)) {
    return raw;
  }
  if (/^\d{1,3}$/.test(raw)) {
    const num = Number.parseInt(raw, 10);
    if (num >= 0 && num <= 999) return String(num);
  }
  throw new AdbError(
    'invalid_args',
    `Unsupported Android key "${raw}". Use key names (enter, back, home, tab, escape, backspace, up/down/left/right, ...) or KEYCODE_*`,
    { status: 400, retry: 'safe' },
  );
}

export function formatAndroidSnapshot(
  parsedTree,
  {
    revision = 1,
    since = null,
    query = null,
    maxElements = 250,
    tail = false,
    forms = false,
    prevSnapshots = [],
    packageName = '',
  } = {},
) {
  const roots = Array.isArray(parsedTree?.roots) ? parsedTree.roots : [];
  const allItems = [];
  const refMap = new Map();
  let nextIdx = 1;
  let screenBounds = null;
  let activePackage = packageName || '';

  const walk = (node, depth, inProtected = false) => {
    if (!node) return;
    if (!activePackage && node.packageName) activePackage = node.packageName;
    if (!screenBounds && node.bounds && node.bounds.w > 0 && node.bounds.h > 0 && node.bounds.x2 > 0 && node.bounds.y2 > 0) {
      screenBounds = node.bounds;
    }

    const role = simplifyAndroidClass(node.className);
    const isProtected = Boolean(node.password) || inProtected;
    const rawText = isProtected ? '' : escapeOneLine(node.text);
    const rawDesc = escapeOneLine(node.contentDesc);
    let contentDesc = rawDesc;
    if (inProtected) {
      contentDesc = '';
    } else if (isProtected && rawDesc) {
      const escapedNodeText = escapeOneLine(node.text);
      const isMaskedOnlyText = escapedNodeText.length > 0 && /^[\u2022\u25cf\u00b7\u25e6*•●·▪◾⬤]+$/.test(escapedNodeText);
      const rawTextTrimmed = String(node.text || '').trim();
      const descContainsSecret =
        escapedNodeText.length > 0 &&
        (rawDesc.includes(escapedNodeText) ||
          rawDesc.toLowerCase().includes(escapedNodeText.toLowerCase()) ||
          (rawTextTrimmed.length > 0 && String(node.contentDesc || '').includes(rawTextTrimmed)));
      if (!escapedNodeText || isMaskedOnlyText || descContainsSecret) {
        contentDesc = '';
      }
    }
    const resourceId = escapeOneLine(node.resourceId, 80);

    const isEditable = role === 'EditText' || role === 'AutoCompleteTextView' || role === 'MultiAutoCompleteTextView';
    const isInteractive =
      Boolean(node.clickable) ||
      Boolean(node.longClickable) ||
      Boolean(node.checkable) ||
      isEditable ||
      isProtected ||
      INTERACTIVE_ANDROID_ROLES.has(role);

    const isNoiseWrapper =
      CONTAINER_NOISE_ROLES.has(role) &&
      !rawText &&
      !contentDesc &&
      !resourceId &&
      !node.clickable &&
      !node.longClickable &&
      !node.checkable &&
      !node.scrollable &&
      !node.focused &&
      !isEditable &&
      !isProtected;

    if (isNoiseWrapper) {
      for (const c of node.children || []) walk(c, depth, isProtected);
      return;
    }

    const states = [];
    if (node.clickable) states.push('clickable');
    if (node.longClickable) states.push('long-clickable');
    if (isEditable) states.push('editable');
    if (node.checkable) states.push('checkable');
    if (node.checked) states.push('checked');
    if (node.focused) states.push('focused');
    if (node.selected) states.push('selected');
    if (node.scrollable) states.push('scrollable');
    if (node.enabled === false) states.push('disabled');
    if (isProtected) states.push('protected');
    states.sort();

    const ref = `a${revision}:${nextIdx++}`;
    const value = isProtected ? '[REDACTED]' : '';
    const label = rawText || contentDesc;

    const attrs = [];
    if (value) attrs.push(`value=${JSON.stringify(value)}`);
    if (rawText && contentDesc && contentDesc !== rawText) {
      attrs.push(`desc=${JSON.stringify(contentDesc)}`);
    }
    if (resourceId) attrs.push(`id=${JSON.stringify(resourceId)}`);
    if (node.bounds && node.bounds.w > 0 && node.bounds.h > 0) {
      attrs.push(`at=${node.bounds.cx},${node.bounds.cy}`);
    }
    for (const s of states) attrs.push(s);

    const attrSuffix = attrs.length > 0 ? ` [${attrs.join(' ')}]` : '';
    const indent = '  '.repeat(Math.min(depth, 14));
    const namePart = label ? ` ${JSON.stringify(label)}` : '';
    const line = `${indent}- [${ref}] ${role}${namePart}${attrSuffix}`;

    const boundsKey = node.boundsStr || '';
    const key = resourceId
      ? `id:${depth}:${resourceId}:${role}:${boundsKey}`
      : `pos:${depth}:${role}:${boundsKey}:${contentDesc}`;
    const sig = JSON.stringify([role, label, value, states, boundsKey]);

    const item = {
      idx: allItems.length,
      ref,
      role,
      label,
      text: rawText,
      contentDesc,
      resourceId,
      value,
      states,
      isInteractive,
      bounds: node.bounds,
      line,
      key,
      sig,
    };
    allItems.push(item);

    refMap.set(ref, {
      ref,
      role,
      resourceId,
      bounds: node.bounds,
      clickable: Boolean(node.clickable),
      longClickable: Boolean(node.longClickable),
      checkable: Boolean(node.checkable),
      editable: isEditable,
      enabled: node.enabled !== false,
      password: isProtected,
    });

    for (const c of node.children || []) walk(c, depth + 1, isProtected);
  };

  for (const r of roots) walk(r, 0, false);

  const totalElements = allItems.length;
  let projected = allItems;
  const useForms = Boolean(forms);
  if (useForms) {
    projected = projected.filter((item) => item.isInteractive);
  }

  const normQuery = typeof query === 'string' && query.trim() ? query.trim() : null;
  if (normQuery) {
    const terms = normQuery.split('|').map((t) => t.trim().toLowerCase()).filter(Boolean);
    projected = projected.filter((item) => {
      const hay = `${item.role} ${item.label} ${item.contentDesc} ${item.resourceId} ${item.value} ${item.states.join(' ')}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    });
  }

  const cap = Math.max(1, Number.isInteger(maxElements) ? maxElements : 250);
  const useTail = Boolean(tail);
  const elementTruncated = projected.length > cap;
  const kept = elementTruncated ? (useTail ? projected.slice(-cap) : projected.slice(0, cap)) : projected;

  const entries = new Map();
  const orderedKeys = [];
  for (const item of kept) {
    let k = item.key;
    if (entries.has(k)) {
      let dup = 1;
      while (entries.has(`${k}#${dup}`)) dup++;
      k = `${k}#${dup}`;
    }
    entries.set(k, { line: item.line, sig: item.sig, ref: item.ref });
    orderedKeys.push(k);
  }

  const snapshotId = `as${String(revision).padStart(6, '0')}`;
  const currentSnap = {
    snapshotId,
    revision,
    query: normQuery,
    maxElements: cap,
    tail: useTail,
    forms: useForms,
    orderedKeys,
    entries,
  };

  const sameProjection = (s) =>
    s.query === normQuery &&
    s.maxElements === cap &&
    Boolean(s.tail) === useTail &&
    Boolean(s.forms) === useForms;

  let baseline = null;
  let sinceStatus = 'full';
  if (since) {
    if (since === 'latest') {
      for (let i = prevSnapshots.length - 1; i >= 0; i--) {
        if (sameProjection(prevSnapshots[i])) {
          baseline = prevSnapshots[i];
          break;
        }
      }
    } else {
      const found = prevSnapshots.find((s) => s.snapshotId === since);
      if (found && sameProjection(found)) baseline = found;
    }
    sinceStatus = baseline ? 'diff' : 'fallback_full';
  }

  const header = [
    `snapshot_id=${snapshotId} android_rev=${revision} elements=${kept.length}/${totalElements} since_status=${sinceStatus}`,
    activePackage ? `package=${activePackage}` : null,
    useForms ? 'forms=true' : null,
    elementTruncated ? `truncated_elements=true (maxElements=${cap}${useTail ? ', tail=true' : ''})` : null,
  ].filter(Boolean).join(' ');

  let bodyLines = [];
  let diffStats = null;
  if (baseline) {
    let added = 0;
    let changed = 0;
    let removed = 0;
    for (const k of orderedKeys) {
      const cur = entries.get(k);
      const prev = baseline.entries.get(k);
      if (!prev) {
        added++;
        bodyLines.push(`+ ${cur.line.trimStart()}`);
      } else if (prev.sig !== cur.sig) {
        changed++;
        bodyLines.push(`~ ${cur.line.trimStart()}`);
      }
    }
    for (const k of baseline.orderedKeys) {
      if (!entries.has(k)) {
        removed++;
        const prev = baseline.entries.get(k);
        bodyLines.push(`- ${prev.line.trimStart()}`);
      }
    }
    diffStats = { since: baseline.snapshotId, added, changed, removed };
    if (bodyLines.length === 0) {
      bodyLines.push(`since ${baseline.snapshotId}: no change`);
    } else {
      bodyLines.unshift(`since ${baseline.snapshotId}: +${added} ~${changed} -${removed}`);
    }
  } else {
    bodyLines = orderedKeys.map((k) => entries.get(k).line);
  }

  const rawText = `${header}\n\n${bodyLines.join('\n')}`;
  const { text, truncated: byteTruncated } = truncateText(rawText, MAX_RESPONSE_BYTES);

  return {
    snapshotId,
    revision,
    sinceStatus,
    diffStats,
    totalElements,
    returnedElements: kept.length,
    truncated: elementTruncated || byteTruncated,
    text,
    refMap,
    screenBounds,
    packageName: activePackage,
    snapRecord: currentSnap,
  };
}

export function defaultAdbRunner(
  binPath,
  args,
  { timeoutMs = 15_000, maxBuffer = 16 * 1024 * 1024, encoding = 'utf8', env = process.env } = {},
) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(binPath, args, {
      windowsHide: true,
      shell: false,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      const err = new Error(`adb timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes <= maxBuffer) {
        outChunks.push(chunk);
      } else if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { child.kill(); } catch {}
        const err = new Error(`adb stdout exceeded maxBuffer (${maxBuffer} bytes)`);
        err.code = 'EMSGSIZE';
        reject(err);
      }
    });

    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= 256 * 1024) {
        errChunks.push(chunk);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuf = Buffer.concat(outChunks);
      const stderrStr = Buffer.concat(errChunks).toString('utf8');
      resolve({
        exitCode: typeof code === 'number' ? code : 1,
        stdout: encoding === 'buffer' ? stdoutBuf : stdoutBuf.toString('utf8'),
        stderr: stderrStr,
      });
    });
  });
}

function redactSecretsFromText(text, secrets) {
  let out = String(text ?? '');
  if (!out || !Array.isArray(secrets) || secrets.length === 0) return out;
  const uniqueSorted = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSorted) {
    out = out.replaceAll(secret, '[REDACTED]');
  }
  return out;
}

function isStrictAbsoluteAdbPath(p, { allowPosixStyle = false } = {}) {
  if (typeof p !== 'string') return false;
  const trimmed = p.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (process.platform === 'win32' && !allowPosixStyle) {
    return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  }
  return path.isAbsolute(trimmed);
}

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function mapAdbCommandError(serial, resOrErr, fallbackCode = 'adb_error', { redactSecrets = null } = {}) {
  const applyRedaction = (adbErr) => {
    if (!redactSecrets || redactSecrets.length === 0) return adbErr;
    const redactedMsg = redactSecretsFromText(adbErr.message, redactSecrets);
    const redactedDetails =
      typeof adbErr.details === 'string'
        ? redactSecretsFromText(adbErr.details, redactSecrets)
        : adbErr.details;
    return new AdbError(adbErr.code, redactedMsg, {
      status: adbErr.status,
      retry: adbErr.retry,
      details: redactedDetails,
    });
  };

  if (resOrErr instanceof AdbError) return applyRedaction(resOrErr);
  if (resOrErr?.code === 'ENOENT') {
    return applyRedaction(new AdbError('adb_not_found', 'adb executable not found (set UACT_ADB_PATH or add adb to PATH)', {
      status: 503,
      retry: 'safe',
    }));
  }
  if (resOrErr?.code === 'ETIMEDOUT') {
    return applyRedaction(new AdbError('timeout', resOrErr.message || 'adb command timed out', { status: 504, retry: 'unsafe' }));
  }
  const msg = String(resOrErr?.stderr || resOrErr?.stdout || resOrErr?.message || 'adb command failed').trim();
  if (/device unauthorized/i.test(msg)) {
    return applyRedaction(new AdbError('device_unauthorized', `Android device "${serial}" is unauthorized; accept USB debugging prompt on device`, {
      status: 503,
      retry: 'safe',
    }));
  }
  if (/device offline/i.test(msg)) {
    return applyRedaction(new AdbError('device_offline', `Android device "${serial}" is offline`, {
      status: 503,
      retry: 'safe',
    }));
  }
  if (/device ['"]?[^'"]+['"]? not found|no devices\/emulators found/i.test(msg)) {
    return applyRedaction(new AdbError('device_not_found', `Android device "${serial}" not found or disconnected`, {
      status: 404,
      retry: 'safe',
    }));
  }
  return applyRedaction(new AdbError(fallbackCode, msg || 'adb command failed', { status: 502, retry: 'safe' }));
}

export class AdbBridge {
  constructor({ env = process.env, enabled = true, runner = null, rng = Math.random, healthCacheTtlMs = 2000 } = {}) {
    this.env = env;
    this.enabledFlag = Boolean(enabled);
    this.hasCustomRunner = typeof runner === 'function';
    this.runner = this.hasCustomRunner ? runner : defaultAdbRunner;
    this.rng = rng;
    this.healthCacheTtlMs = Number.isFinite(healthCacheTtlMs) && healthCacheTtlMs >= 0 ? healthCacheTtlMs : 2000;

    this.probed = false;
    this.available = false;
    this.adbPath = null;
    this.adbVersion = null;
    this.status = this.enabledFlag ? 'unprobed' : 'disabled';
    this.statusDetail = this.enabledFlag ? null : 'ADB channel disabled';

    this.lastOnlineCount = 0;
    this.lastUnavailableCount = 0;
    this._lastDevicesCheckedAt = 0;
    this.deviceStates = new Map(); // serial -> { rev, refsByRev: Map<rev, Map>, snaps: [], screenBounds }
  }

  _getCandidateAdbBins() {
    const candidates = [];
    const seen = new Set();
    const exeName = process.platform === 'win32' ? 'adb.exe' : 'adb';
    const explicit = String(this.env?.UACT_ADB_PATH || '').trim();
    if (explicit && isStrictAbsoluteAdbPath(explicit, { allowPosixStyle: this.hasCustomRunner })) {
      if (this.hasCustomRunner || isExistingFile(explicit)) {
        candidates.push({ bin: explicit, explicit: true });
        seen.add(explicit);
      }
    }
    const pathEnv = String(this.env?.PATH || this.env?.Path || '');
    if (pathEnv) {
      for (const rawDir of pathEnv.split(path.delimiter)) {
        const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
        if (!dir || !isStrictAbsoluteAdbPath(dir, { allowPosixStyle: this.hasCustomRunner })) continue;
        const joined = path.join(dir, exeName);
        if (seen.has(joined)) continue;
        if (this.hasCustomRunner || isExistingFile(joined)) {
          candidates.push({ bin: joined, explicit: false });
          seen.add(joined);
        }
      }
    }
    return candidates;
  }

  async probe({ refresh = false } = {}) {
    if (!this.enabledFlag) {
      this.probed = true;
      this.available = false;
      this.status = 'disabled';
      this.statusDetail = 'ADB channel disabled';
      return this.health();
    }
    if (this.probed && !refresh && this.available) {
      return this.health();
    }

    const candidates = this._getCandidateAdbBins();
    for (const cand of candidates) {
      if (!this.hasCustomRunner && !isExistingFile(cand.bin)) continue;
      try {
        const res = await this.runner(cand.bin, ['version'], { timeoutMs: 3000, encoding: 'utf8', env: this.env });
        if (res && res.exitCode === 0) {
          const out = String(res.stdout || '');
          const verMatch = /Android Debug Bridge version\s+([^\s\r\n]+)/i.exec(out);
          this.probed = true;
          this.available = true;
          this.adbPath = cand.bin;
          this.adbVersion = verMatch ? verMatch[1] : 'unknown';
          this.status = 'ready';
          this.statusDetail = null;
          return this.health();
        }
      } catch {
        // try next candidate
      }
    }

    this.probed = true;
    this.available = false;
    this.adbPath = null;
    this.adbVersion = null;
    this.status = 'unavailable';
    this.statusDetail = 'adb executable not found (set UACT_ADB_PATH or add adb to PATH)';
    return this.health();
  }

  async _execAdb(args, { timeoutMs = 10_000, encoding = 'utf8', maxBuffer = 16 * 1024 * 1024 } = {}) {
    if (!this.enabledFlag) {
      throw new AdbError('adb_disabled', 'Android ADB channel is disabled', { status: 503, retry: 'safe' });
    }
    if (!this.probed || !this.available) {
      await this.probe({ refresh: !this.probed });
    }
    if (!this.available || !this.adbPath) {
      throw new AdbError('adb_not_found', this.statusDetail || 'adb executable not found', { status: 503, retry: 'safe' });
    }
    return this.runner(this.adbPath, args, { timeoutMs, encoding, maxBuffer, env: this.env });
  }

  _getDeviceState(serial) {
    let st = this.deviceStates.get(serial);
    if (!st) {
      st = { rev: 0, refsByRev: new Map(), snaps: [], screenBounds: null };
      this.deviceStates.set(serial, st);
    }
    return st;
  }

  _resolveRef(serial, refStr) {
    const raw = String(refStr || '').trim();
    const m = /^a(\d+):(\d+)$/.exec(raw);
    if (!m) {
      throw new AdbError('ref_not_found', `Invalid Android ref format "${raw}" (expected a<rev>:<idx>)`, {
        status: 400,
        retry: 'safe',
      });
    }
    const rev = Number.parseInt(m[1], 10);
    const st = this._getDeviceState(serial);
    const revMap = st.refsByRev.get(rev);
    if (!revMap) {
      throw new AdbError('stale_ref', `Android ref ${raw} is stale or expired; take a fresh snap`, {
        status: 404,
        retry: 'safe',
      });
    }
    const node = revMap.get(raw);
    if (!node) {
      throw new AdbError('ref_not_found', `Android ref ${raw} not found in revision ${rev}`, {
        status: 404,
        retry: 'safe',
      });
    }
    return node;
  }

  async listDevices(ctx = null) {
    if (!this.enabledFlag) {
      return { online: [], unavailable: [] };
    }
    if (!this.probed) {
      await this.probe();
    }
    if (!this.available || !this.adbPath) {
      this.lastOnlineCount = 0;
      this.lastUnavailableCount = 0;
      return { online: [], unavailable: [] };
    }
    const timeoutMs = Math.min(4000, Math.max(800, ctx?.remainingMs?.() ?? 3000));
    try {
      const res = await this._execAdb(['devices', '-l'], { timeoutMs, encoding: 'utf8' });
      this._lastDevicesCheckedAt = Date.now();
      if (res.exitCode !== 0) {
        this.lastOnlineCount = 0;
        this.lastUnavailableCount = 0;
        return { online: [], unavailable: [] };
      }
      const parsed = parseAdbDevices(res.stdout);
      this.lastOnlineCount = parsed.online.length;
      this.lastUnavailableCount = parsed.unavailable.length;
      return parsed;
    } catch {
      this._lastDevicesCheckedAt = Date.now();
      this.lastOnlineCount = 0;
      this.lastUnavailableCount = 0;
      return { online: [], unavailable: [] };
    }
  }

  health() {
    if (!this.enabledFlag) {
      return {
        enabled: false,
        available: false,
        status: 'disabled',
        reason: 'disabled',
        adbPath: null,
        version: null,
        devices: { online: 0, unavailable: 0 },
      };
    }
    if (!this.available) {
      return {
        enabled: false,
        available: false,
        status: 'unavailable',
        reason: 'adb_not_found',
        detail: this.statusDetail,
        adbPath: null,
        version: null,
        devices: { online: 0, unavailable: 0 },
      };
    }
    const hasOnline = this.lastOnlineCount > 0;
    return {
      enabled: hasOnline,
      available: true,
      status: hasOnline ? 'ready' : 'no_devices',
      ...(hasOnline ? {} : { reason: 'no_online_devices' }),
      adbPath: this.adbPath,
      version: this.adbVersion,
      devices: {
        online: this.lastOnlineCount,
        unavailable: this.lastUnavailableCount,
      },
    };
  }

  async healthAsync({ force = false } = {}) {
    if (!this.enabledFlag) return this.health();
    if (!this.probed) await this.probe();
    if (this.available) {
      const cacheFresh =
        !force &&
        this._lastDevicesCheckedAt > 0 &&
        this.healthCacheTtlMs > 0 &&
        Date.now() - this._lastDevicesCheckedAt < this.healthCacheTtlMs;
      if (!cacheFresh) {
        await this.listDevices({ remainingMs: () => 1500 });
      }
    }
    return this.health();
  }

  async _dumpHierarchyXml(serial, ctx) {
    const budget = () => Math.min(12_000, Math.max(1500, ctx?.remainingMs?.() ?? 10_000));
    let res;
    try {
      res = await this._execAdb(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], {
        timeoutMs: budget(),
        encoding: 'utf8',
      });
    } catch (err) {
      throw mapAdbCommandError(serial, err, 'uiautomator_failed');
    }

    if (res.exitCode === 0 && typeof res.stdout === 'string' && res.stdout.includes('<hierarchy')) {
      return res.stdout;
    }

    // Detect device-level errors early before falling back
    const combinedErr = `${res.stderr || ''} ${res.stdout || ''}`;
    if (/device unauthorized|device offline|not found|no devices/i.test(combinedErr)) {
      throw mapAdbCommandError(serial, res, 'uiautomator_failed');
    }

    // Fallback: dump to /sdcard/window_dump.xml, cat via exec-out, and remove temp dump
    const dumpPath = '/sdcard/window_dump.xml';
    try {
      const dumpRes = await this._execAdb(['-s', serial, 'shell', 'uiautomator', 'dump', dumpPath], {
        timeoutMs: budget(),
        encoding: 'utf8',
      });
      if (dumpRes.exitCode !== 0) {
        throw mapAdbCommandError(serial, dumpRes, 'uiautomator_failed');
      }
      const catRes = await this._execAdb(['-s', serial, 'exec-out', 'cat', dumpPath], {
        timeoutMs: budget(),
        encoding: 'utf8',
      });
      if (catRes.exitCode !== 0 || !String(catRes.stdout || '').includes('<hierarchy')) {
        throw mapAdbCommandError(serial, catRes, 'uiautomator_failed');
      }
      return catRes.stdout;
    } finally {
      await this._execAdb(['-s', serial, 'shell', 'rm', '-f', dumpPath], {
        timeoutMs: 2500,
        encoding: 'utf8',
      }).catch(() => {});
    }
  }

  async shotUnlocked(target, screenshotPath, ctx, opts = null) {
    const internalRoot = opts?.[INTERNAL_ALLOWED_ROOT_SYM];
    const check = validateScreenshotOutPath(screenshotPath, this.env, {
      ...(internalRoot ? { internalExtraRoots: [internalRoot] } : {}),
    });
    if (!check.ok) {
      throw new AdbError(check.code, check.message, {
        status: check.code === 'screenshot_path_forbidden' ? 403 : 400,
        retry: 'safe',
      });
    }
    if (check.ext !== '.png') {
      throw new AdbError('invalid_args', `Android screencap only outputs .png files (got ${check.ext})`, {
        status: 400,
        retry: 'safe',
      });
    }

    const timeoutMs = Math.min(12_000, Math.max(1500, ctx?.remainingMs?.() ?? 10_000));
    let res;
    try {
      res = await this._execAdb(['-s', target.serial, 'exec-out', 'screencap', '-p'], {
        timeoutMs,
        encoding: 'buffer',
      });
    } catch (err) {
      throw mapAdbCommandError(target.serial, err, 'screencap_failed');
    }

    if (res.exitCode !== 0) {
      throw mapAdbCommandError(target.serial, {
        stderr: res.stderr,
        stdout: Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8', 0, 256) : String(res.stdout || ''),
      }, 'screencap_failed');
    }

    const buf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout || ''), 'binary');
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
      throw new AdbError('screencap_failed', 'adb screencap -p did not return valid PNG bytes', {
        status: 502,
        retry: 'safe',
      });
    }

    fs.mkdirSync(path.dirname(check.path), { recursive: true });
    fs.writeFileSync(check.path, buf);

    return {
      ok: true,
      target: target.raw,
      noSnap: true,
      screenshotPath: check.path,
      screenshotBytes: buf.length,
      captureMethod: 'adb_screencap',
    };
  }

  async snapUnlocked(target, opts = {}, ctx = null) {
    if (opts?.noSnap && opts?.screenshotPath) {
      return this.shotUnlocked(target, opts.screenshotPath, ctx);
    }

    let validatedShotPath = null;
    if (opts?.screenshotPath) {
      const check = validateScreenshotOutPath(opts.screenshotPath, this.env);
      if (!check.ok) {
        throw new AdbError(check.code, check.message, {
          status: check.code === 'screenshot_path_forbidden' ? 403 : 400,
          retry: 'safe',
        });
      }
      if (check.ext !== '.png') {
        throw new AdbError('invalid_args', `Android screencap only outputs .png files (got ${check.ext})`, {
          status: 400,
          retry: 'safe',
        });
      }
      validatedShotPath = check.path;
    }

    const xml = await this._dumpHierarchyXml(target.serial, ctx);
    const parsedTree = parseUiAutomatorXml(xml);
    const st = this._getDeviceState(target.serial);
    st.rev += 1;

    const built = formatAndroidSnapshot(parsedTree, {
      revision: st.rev,
      since: opts?.since || null,
      query: opts?.query || null,
      maxElements: Number.isInteger(opts?.maxElements) ? opts.maxElements : 250,
      tail: Boolean(opts?.tail),
      forms: Boolean(opts?.forms),
      prevSnapshots: st.snaps,
    });

    if (built.screenBounds) {
      st.screenBounds = built.screenBounds;
    }
    st.refsByRev.set(st.rev, built.refMap);
    while (st.refsByRev.size > 5) {
      const oldestRev = st.refsByRev.keys().next().value;
      st.refsByRev.delete(oldestRev);
    }
    st.snaps.push(built.snapRecord);
    if (st.snaps.length > 5) st.snaps.shift();

    let shotMeta = null;
    if (validatedShotPath) {
      shotMeta = await this.shotUnlocked(target, validatedShotPath, ctx);
    }

    return {
      ok: true,
      target: target.raw,
      snapshotId: built.snapshotId,
      revision: built.revision,
      sinceStatus: built.sinceStatus,
      ...(built.diffStats ? { diffStats: built.diffStats } : {}),
      totalElements: built.totalElements,
      returnedElements: built.returnedElements,
      truncated: built.truncated,
      text: built.text,
      ...(shotMeta ? { screenshotPath: shotMeta.screenshotPath, screenshotBytes: shotMeta.screenshotBytes } : {}),
    };
  }

  _resolveActionableBounds(serial, refStr, existingNode = null) {
    const node = existingNode || this._resolveRef(serial, refStr);
    if (!node.bounds || node.bounds.w <= 0 || node.bounds.h <= 0) {
      throw new AdbError('invalid_args', `Ref ${refStr} has invalid or zero-size bounds`, { status: 400, retry: 'safe' });
    }
    const st = this._getDeviceState(serial);
    const clipped = clipBoundsToScreen(node.bounds, st.screenBounds);
    if (!clipped) {
      throw new AdbError('invalid_args', `Ref ${refStr} bounds are completely off-screen or negative`, { status: 400, retry: 'safe' });
    }
    return { bounds: clipped, node };
  }

  _resolveCoordsFromStep(serial, step) {
    if (step.ref) {
      return this._resolveActionableBounds(serial, step.ref);
    }
    if (Number.isFinite(step.x) && Number.isFinite(step.y)) {
      if (step.x < 0 || step.y < 0) {
        throw new AdbError('invalid_args', 'Coordinates x and y must be non-negative', { status: 400, retry: 'safe' });
      }
      const x = Math.round(step.x);
      const y = Math.round(step.y);
      return { bounds: { x1: x, y1: y, x2: x, y2: y, w: 0, h: 0, cx: x, cy: y }, node: null };
    }
    throw new AdbError('invalid_args', 'Step requires ref or finite {x, y} coordinates', { status: 400, retry: 'safe' });
  }

  async actUnlocked(target, body = {}, ctx = null) {
    const steps = Array.isArray(body.steps) ? body.steps : [];
    if (steps.length === 0) {
      throw new AdbError('invalid_args', 'steps must be a non-empty array', { status: 400, retry: 'safe' });
    }
    const defaultHuman = Boolean(body.human);
    const delayMs = Number.isInteger(body.delayMs) && body.delayMs > 0 ? Math.min(2000, body.delayMs) : 0;
    const serial = target.serial;
    const results = [];
    let completedSteps = 0;

    const cmdBudget = () => Math.min(12_000, Math.max(1500, ctx?.remainingMs?.() ?? 10_000));

    const runShellOrFail = async (adbArgs, errCode = 'adb_action_failed', { redactSecrets = null } = {}) => {
      let res;
      try {
        res = await this._execAdb(['-s', serial, ...adbArgs], { timeoutMs: cmdBudget(), encoding: 'utf8' });
      } catch (err) {
        throw mapAdbCommandError(serial, err, errCode, { redactSecrets });
      }
      if (res.exitCode !== 0) {
        throw mapAdbCommandError(serial, res, errCode, { redactSecrets });
      }
      return res;
    };

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!s || typeof s.op !== 'string') {
        throw new AdbError('invalid_args', `Step ${i} missing op`, { status: 400, retry: 'safe' });
      }
      const human = s.human !== undefined ? Boolean(s.human) : defaultHuman;

      if (s.op === 'wait') {
        const ms = clamp(Number(s.ms || 0), 0, 10_000);
        await sleep(ms);
        completedSteps += 1;
        results.push({ index: i, op: 'wait', ok: true, ms });
      } else if (s.op === 'click') {
        const { bounds, node } = this._resolveCoordsFromStep(serial, s);
        if (node && node.enabled === false) {
          throw new AdbError('target_disabled', `Android element ${s.ref} is disabled`, { status: 422, retry: 'safe' });
        }
        const pt = node
          ? computeAndroidClickPoint(bounds, { human, rng: this.rng })
          : { x: bounds.cx, y: bounds.cy, strategy: 'coords' };

        if (human) {
          await sleep(20 + Math.floor(clamp(Number(this.rng()), 0, 1) * 40));
        }
        const holdMs = Number.isInteger(s.holdMs) && s.holdMs > 0 ? clamp(s.holdMs, 50, 5000) : 0;
        if (holdMs > 0) {
          await runShellOrFail(['shell', 'input', 'swipe', String(pt.x), String(pt.y), String(pt.x), String(pt.y), String(holdMs)]);
        } else {
          await runShellOrFail(['shell', 'input', 'tap', String(pt.x), String(pt.y)]);
        }
        completedSteps += 1;
        results.push({ index: i, op: 'click', ok: true, x: pt.x, y: pt.y, strategy: pt.strategy });
      } else if (s.op === 'fill' || s.op === 'type') {
        let focusPt = null;
        let targetIsPassword = false;
        if (s.ref) {
          const node = this._resolveRef(serial, s.ref);
          if (node.enabled === false) {
            throw new AdbError('target_disabled', `Android element ${s.ref} is disabled`, { status: 422, retry: 'safe' });
          }
          targetIsPassword = Boolean(node.password);
          const { bounds } = this._resolveActionableBounds(serial, s.ref, node);
          focusPt = computeAndroidClickPoint(bounds, { human, rng: this.rng });
          await runShellOrFail(['shell', 'input', 'tap', String(focusPt.x), String(focusPt.y)]);
          if (human) await sleep(35 + Math.floor(clamp(Number(this.rng()), 0, 1) * 45));
        }

        const val = String(s.value ?? s.text ?? '');
        const isSecret = Boolean(s.secret) || targetIsPassword;
        const esc = escapeAdbInputText(val);
        const secretTokens = isSecret
          ? [val, esc.escaped, esc.base64, val ? val.replace(/ /g, '%s') : ''].filter((t) => typeof t === 'string' && t.length > 0)
          : null;

        if (esc.mode === 'non_ascii') {
          const useAdbKeyboard = s.ime === 'adbkeyboard' || this.env?.UACT_ADB_IME === 'adbkeyboard';
          if (!useAdbKeyboard) {
            throw new AdbError(
              'unsupported_non_ascii',
              'Android "input text" only supports printable ASCII. Enable ADBKeyboard (set UACT_ADB_IME=adbkeyboard to dispatch ADB_INPUT_B64 broadcast) or use ASCII text.',
              { status: 422, retry: 'safe' },
            );
          }
          await runShellOrFail(
            ['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', esc.base64],
            'adb_action_failed',
            { redactSecrets: secretTokens },
          );
        } else if (esc.mode === 'ascii') {
          await runShellOrFail(
            ['shell', 'input', 'text', esc.escaped],
            'adb_action_failed',
            { redactSecrets: secretTokens },
          );
        }

        completedSteps += 1;
        results.push({
          index: i,
          op: s.op,
          ok: true,
          ...(focusPt ? { x: focusPt.x, y: focusPt.y } : {}),
          ...(isSecret ? { redacted: true, length: val.length } : { length: val.length }),
        });
      } else if (s.op === 'key' || s.op === 'press_key') {
        const keycode = resolveAndroidKeycode(s.key);
        await runShellOrFail(['shell', 'input', 'keyevent', keycode]);
        completedSteps += 1;
        results.push({ index: i, op: 'key', ok: true, keycode });
      } else if (s.op === 'drag') {
        let sx;
        let sy;
        let ex;
        let ey;
        if (s.ref && s.toRef) {
          const fromResolved = this._resolveActionableBounds(serial, s.ref);
          const toResolved = this._resolveActionableBounds(serial, s.toRef);
          const p1 = computeAndroidClickPoint(fromResolved.bounds, { human, rng: this.rng });
          const p2 = computeAndroidClickPoint(toResolved.bounds, { human, rng: this.rng });
          sx = p1.x;
          sy = p1.y;
          ex = p2.x;
          ey = p2.y;
        } else if (s.ref && Number.isFinite(s.dx) && Number.isFinite(s.dy)) {
          const fromResolved = this._resolveActionableBounds(serial, s.ref);
          const p1 = computeAndroidClickPoint(fromResolved.bounds, { human, rng: this.rng });
          const sb = this._getDeviceState(serial).screenBounds;
          sx = p1.x;
          sy = p1.y;
          const rawEx = Math.round(sx + s.dx);
          const rawEy = Math.round(sy + s.dy);
          ex = sb && sb.x2 > 0 ? clamp(rawEx, 0, sb.x2) : Math.max(0, rawEx);
          ey = sb && sb.y2 > 0 ? clamp(rawEy, 0, sb.y2) : Math.max(0, rawEy);
        } else if (
          Number.isFinite(s.x1 ?? s.startX) &&
          Number.isFinite(s.y1 ?? s.startY) &&
          Number.isFinite(s.x2 ?? s.endX) &&
          Number.isFinite(s.y2 ?? s.endY)
        ) {
          sx = Math.round(s.x1 ?? s.startX);
          sy = Math.round(s.y1 ?? s.startY);
          ex = Math.round(s.x2 ?? s.endX);
          ey = Math.round(s.y2 ?? s.endY);
          if (sx < 0 || sy < 0 || ex < 0 || ey < 0) {
            throw new AdbError('invalid_args', 'drag coordinates must be non-negative', { status: 400, retry: 'safe' });
          }
        } else {
          throw new AdbError('invalid_args', 'drag requires (ref + toRef), (ref + dx/dy), or (x1,y1,x2,y2)', {
            status: 400,
            retry: 'safe',
          });
        }

        const dist = Math.hypot(ex - sx, ey - sy);
        const durationMs = computeAndroidSwipeDuration(dist, {
          human,
          rng: this.rng,
          durationMs: s.durationMs ?? null,
        });
        await runShellOrFail([
          'shell',
          'input',
          'swipe',
          String(sx),
          String(sy),
          String(ex),
          String(ey),
          String(durationMs),
        ]);
        completedSteps += 1;
        results.push({ index: i, op: 'drag', ok: true, startX: sx, startY: sy, endX: ex, endY: ey, durationMs });
      } else if (s.op === 'scroll') {
        const st = this._getDeviceState(serial);
        let area =
          (st.screenBounds && clipBoundsToScreen(st.screenBounds, null)) ||
          { x1: 0, y1: 0, x2: 1080, y2: 1920, w: 1080, h: 1920, cx: 540, cy: 960 };
        if (s.ref) {
          area = this._resolveActionableBounds(serial, s.ref).bounds;
        }
        const dir = typeof s.direction === 'string' ? s.direction.toLowerCase() : null;
        let dx = Number.isFinite(s.deltaX) ? s.deltaX : 0;
        let dy = Number.isFinite(s.deltaY) ? s.deltaY : 0;
        if (!dx && !dy) {
          const stepH = Math.round(area.h * 0.45);
          const stepW = Math.round(area.w * 0.45);
          if (dir === 'up') dy = -stepH;
          else if (dir === 'left') dx = -stepW;
          else if (dir === 'right') dx = stepW;
          else dy = stepH;
        }

        // Scroll down (dy > 0) = finger swipes upward (start lower -> end higher)
        const maxSpanY = Math.max(100, Math.round(area.h * 0.6));
        const maxSpanX = Math.max(100, Math.round(area.w * 0.6));
        const swipeY = clamp(dy, -maxSpanY, maxSpanY);
        const swipeX = clamp(dx, -maxSpanX, maxSpanX);

        const jitterX = human ? Math.round((clamp(Number(this.rng()), 0, 1) - 0.5) * Math.min(30, area.w * 0.08)) : 0;
        const jitterY = human ? Math.round((clamp(Number(this.rng()), 0, 1) - 0.5) * Math.min(30, area.h * 0.08)) : 0;
        const marginX = area.w >= 4 ? 2 : 0;
        const marginY = area.h >= 4 ? 2 : 0;
        const loX = Math.max(0, area.x1 + marginX);
        const hiX = Math.max(loX, area.x2 - marginX);
        const loY = Math.max(0, area.y1 + marginY);
        const hiY = Math.max(loY, area.y2 - marginY);
        const sx = clamp(Math.round(area.cx + swipeX / 2 + jitterX), loX, hiX);
        const sy = clamp(Math.round(area.cy + swipeY / 2 + jitterY), loY, hiY);
        const ex = clamp(Math.round(area.cx - swipeX / 2 + jitterX), loX, hiX);
        const ey = clamp(Math.round(area.cy - swipeY / 2 + jitterY), loY, hiY);

        const dist = Math.hypot(ex - sx, ey - sy);
        const durationMs = computeAndroidSwipeDuration(dist, {
          human,
          rng: this.rng,
          durationMs: s.durationMs ?? null,
        });
        await runShellOrFail([
          'shell',
          'input',
          'swipe',
          String(sx),
          String(sy),
          String(ex),
          String(ey),
          String(durationMs),
        ]);
        completedSteps += 1;
        results.push({ index: i, op: 'scroll', ok: true, startX: sx, startY: sy, endX: ex, endY: ey, durationMs });
      } else if (s.op === 'shot') {
        const out = await this.shotUnlocked(target, s.screenshotPath || s.outPath, ctx);
        completedSteps += 1;
        results.push({ index: i, op: 'shot', ok: true, screenshotPath: out.screenshotPath, screenshotBytes: out.screenshotBytes });
      } else if (s.op === 'launch') {
        const pkgInput = s.package || s.component || s.app;
        const validated = validateAndroidLaunchTarget(pkgInput, this.env);
        if (!validated.ok) {
          throw new AdbError(validated.code, validated.message, { status: validated.status, retry: 'safe' });
        }
        if (validated.kind === 'component') {
          const res = await runShellOrFail(['shell', 'am', 'start', '-n', validated.component], 'launch_failed');
          if (/Error:|does not exist|Unable to resolve Intent/i.test(`${res.stdout || ''} ${res.stderr || ''}`)) {
            throw new AdbError('not_found', `Unable to launch component ${validated.component}: ${res.stderr || res.stdout}`, {
              status: 404,
              retry: 'safe',
            });
          }
        } else {
          const res = await runShellOrFail(
            ['shell', 'monkey', '-p', validated.packageName, '-c', 'android.intent.category.LAUNCHER', '1'],
            'launch_failed',
          );
          if (/No activities found to run/i.test(`${res.stdout || ''} ${res.stderr || ''}`)) {
            throw new AdbError('not_found', `No launchable activity found for package ${validated.packageName}`, {
              status: 404,
              retry: 'safe',
            });
          }
        }
        completedSteps += 1;
        results.push({
          index: i,
          op: 'launch',
          ok: true,
          package: validated.packageName,
          ...(validated.component ? { component: validated.component } : {}),
        });
      } else {
        throw new AdbError('invalid_args', `Unsupported Android op: ${s.op}`, { status: 400, retry: 'safe' });
      }

      if (delayMs > 0 && i < steps.length - 1) {
        await sleep(delayMs);
      }
    }

    let observe = null;
    if (body.observe) {
      const snap = await this.snapUnlocked(target, { since: 'latest' }, ctx);
      observe = snap.text;
    }

    return { ok: true, target: target.raw, completedSteps, results, observe };
  }
}
