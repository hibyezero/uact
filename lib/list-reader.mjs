import { isForbiddenUrl } from './config.mjs';

export function requireThat(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}

export function checkRecipe(spec) {
  requireThat(spec && typeof spec === 'object' && !Array.isArray(spec), 'bad_recipe');
  const { url, item, fields, key, mode = 'single', limit = 100, maxSteps = 40 } = spec;
  const allowed = ['url', 'item', 'fields', 'key', 'mode', 'limit', 'maxSteps', 'container', 'end', 'blocked', 'loading', 'expectedTotal'];
  requireThat(Object.keys(spec).every(k => allowed.includes(k)), 'unknown_recipe_option');
  requireThat(typeof url === 'string', 'url_forbidden');
  const u = new URL(url);
  requireThat(/^https?:$/.test(u.protocol) && !u.username && !u.password && u.port !== '9223' &&
    !isForbiddenUrl(u.href).forbidden, 'url_forbidden');
  const selector = s => typeof s === 'string' && s.trim().length && s.length <= 512;
  requireThat(selector(item) && ['container','end','blocked','loading'].every(k => !(k in spec) || selector(spec[k])), 'bad_selector');
  requireThat(['single','scroll'].includes(mode) && Number.isInteger(limit) && limit > 0 && limit <= 100000 &&
    Number.isInteger(maxSteps) && maxSteps > 0 && maxSteps <= 2000, 'bad_limits');
  requireThat(spec.expectedTotal === undefined || (Number.isInteger(spec.expectedTotal) &&
    spec.expectedTotal >= 0 && spec.expectedTotal <= 100000), 'bad_expected_total');
  requireThat(fields && typeof fields === 'object' && !Array.isArray(fields) &&
    typeof key === 'string' && Object.hasOwn(fields, key) && Object.keys(fields).length <= 32, 'bad_fields');
  for (const [name, f] of Object.entries(fields)) {
    requireThat(/^[a-zA-Z][\w-]{0,47}$/.test(name) && f && typeof f === 'object' && !Array.isArray(f) &&
      Object.keys(f).every(k => ['selector','attr'].includes(k)) &&
      (f.selector === undefined || selector(f.selector)) &&
      (f.attr === undefined || (typeof f.attr === 'string' &&
        /^(href|datetime|title|aria-label|id|data-[\w-]+)$/.test(f.attr))), 'bad_field');
  }
  return { ...spec, url: u.href, mode, limit, maxSteps };
}

// Serialized as a fixed function. Recipe values are JSON data, never executable JS.
// A page is frozen once in the extension's isolated world, so virtualized rows
// cannot shift between chunks. Only the named fields leave the page.
export function inPage(spec, slot, op, start, count) {
  if (op === 'claim' && location.href === 'about:blank') return { waiting: true };
  if (location.href !== spec.url) return { error: 'page_changed' };
  // This isolated-world marker disappears even on a reload of the same URL.
  const owner = Symbol.for('uact.collection');
  const state = globalThis[owner];
  if (op === 'claim') {
    if (state) return { error: 'target_busy' };
    globalThis[owner] = { slot, document };
    return { claimed: true };
  }
  if (state?.slot !== slot || state.document !== document) return { error: 'page_changed' };
  const watch = state.watch;
  if (watch && (op === 'settle' || op === 'release')) {
    watch.target.removeEventListener('scroll', watch.observe);
    delete state.watch;
  }
  const visible = s => s && [...document.querySelectorAll(s)].some(n =>
    n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden');
  if (visible('input[type=password],iframe[src*="captcha" i],[id="captcha" i],iframe[src*="challenges.cloudflare.com" i]') || visible(spec.blocked))
    return { error: 'human_required' };
  if (op === 'release') {
    // Keep the claim until the tab closes. Another task must not acquire it mid-close.
    delete state.rows;
    return { released: true };
  }
  if (op === 'chunk') {
    const data = state.rows;
    return data ? { rows: data.slice(start, start + count) } : { error: 'snapshot_lost' };
  }
  if (document.readyState !== 'complete' || visible(spec.loading)) return { waiting: true };
  const root = spec.container ? document.querySelector(spec.container) : document.scrollingElement;
  if (!root || !root.clientHeight) return { waiting: true };
  if (op === 'advance') {
    const before = root.scrollTop;
    const target = root === document.scrollingElement ? document : root;
    const hidden = document.visibilityState === 'hidden';
    const pending = { root, target, before, observed: false };
    pending.observe = event => { if (event.target === target) pending.observed = true; };
    if (hidden) target.addEventListener('scroll', pending.observe, { passive: true });
    try {
      root.scrollBy({ top: Math.max(1, Math.floor(root.clientHeight * 0.75)), behavior: 'instant' });
      pending.after = root.scrollTop;
      if (hidden && pending.after > before) state.watch = pending;
      return { before, after: pending.after, watching: !!state.watch };
    } finally {
      if (hidden && !state.watch) target.removeEventListener('scroll', pending.observe);
    }
  }
  if (op === 'settle') {
    // Hidden Chrome tabs can move without delivering a scroll event. Consume the
    // observation once, after the host-side grace period (page timers may throttle).
    if (!watch || watch.observed || document.visibilityState !== 'hidden') return { notified: false };
    if (watch.root !== root || root.scrollTop !== watch.after || watch.after <= watch.before)
      return { error: 'list_not_ready' };
    watch.target.dispatchEvent(new Event('scroll', { bubbles: watch.target === document }));
    return { notified: true };
  }
  const nodes = (spec.container ? root : document).querySelectorAll(spec.item);
  if (nodes.length > 10000) return { error: 'narrow_selector' };
  const rows = [];
  let size = 0;
  for (const n of nodes) {
    if (!n.getClientRects().length) continue;
    const row = {};
    for (const [name, field] of Object.entries(spec.fields)) {
      const el = field.selector ? n.querySelector(field.selector) : n;
      if (!el || el.matches('input,textarea,select,script,style,[contenteditable]')) {
        row[name] = null;
        continue;
      }
      const v = field.attr ? el.getAttribute(field.attr) : el.innerText;
      row[name] = v == null ? null : v.trim();
      size += row[name]?.length || 0;
      if (size > 8000000) return { error: 'narrow_selector' };
    }
    if (!row[spec.key]) return { error: 'missing_row_key' };
    rows.push(row);
  }
  const bottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 2;
  const view = { total: rows.length, top: root.scrollTop, height: root.scrollHeight, bottom,
    end: Boolean(visible(spec.end) && bottom) };
  if (op === 'verify') {
    return { stable: JSON.stringify(view) === JSON.stringify(state.view) &&
      JSON.stringify(rows) === JSON.stringify(state.rows) };
  }
  state.rows = rows;
  state.view = view;
  return view;
}

export async function readBatch(evaluate) {
  const view = await evaluate('capture');
  if (view.waiting) return view;
  requireThat(Number.isInteger(view.total) && view.total >= 0 && view.total <= 10000, 'invalid_capture');
  const rows = [];
  let count = 100;
  while (rows.length < view.total) {
    const n = Math.min(count, view.total - rows.length);
    const chunk = await evaluate('chunk', rows.length, n);
    if (chunk.truncated) {
      requireThat(n > 1, 'row_exceeds_response_limit');
      count = Math.floor(n / 2);
      continue;
    }
    requireThat(Array.isArray(chunk.rows) && chunk.rows.length === n, 'short_chunk');
    rows.push(...chunk.rows);
  }
  return { ...view, rows };
}
