import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isForbiddenUrl, parseTarget, resolveInstanceAlias } from './config.mjs';
import { runBrowserAction, validateActions } from './browser-actions.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const slug = x => typeof x === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(x) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(x);
const selector = x => typeof x === 'string' &&
  /^(?:#[a-zA-Z][\w-]{0,79}|\[(?:name|data-testid)="[a-zA-Z][\w-]{0,79}"\])$/.test(x);
const only = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).every(k => keys.includes(k));
class BrowserError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function check(ok, code = 'invalid_page') {
  if (!ok) throw new BrowserError(code);
}
const pageErrors = new Set(['human_required','user_in_control','page_changed','identity_changed',
  'identity_required','secure_context_required','ui_changed','ambiguous_element','unsafe_read',
  'target_busy','unsafe_button','already_applied','postcondition_failed','page_not_ready']);
const externalErrors = new Set([...pageErrors,'target_mismatch','gateway_error','isolation_unavailable',
  'url_forbidden','outcome_unknown','unsafe_field','invalid_parameter','invalid_field','invalid_file',
  'file_changed','upload_disabled','upload_not_allowed','unsafe_file','unsafe_upload_target',
  'unsafe_upload_directory','unsafe_flow_directory','invalid_flow','flow_not_found','flow_exists',
  'parameter_mismatch','confirmation_required','unknown_field','unknown_file','unknown_flow',
  'ext_not_connected','instance_pin_mismatch','upload_dir_required','value_not_retained']);
function sanitized(e) {
  if (e instanceof BrowserError) return e;
  return new BrowserError(externalErrors.has(e?.code) ? e.code : 'browser_error');
}

function loadPage(workspace, page) {
  check(slug(page), 'invalid_page_name');
  const dir = path.join(workspace, 'pages');
  const file = path.join(dir, page + '.json');
  check(fs.lstatSync(dir, { throwIfNoEntry:false })?.isDirectory(), 'page_not_found');
  const st = fs.lstatSync(file, { throwIfNoEntry:false });
  check(st, 'page_not_found');
  check(st.isFile() && st.nlink === 1 && st.size <= 65536);
  let spec;
  try { spec = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new BrowserError('invalid_page'); }
  check(only(spec, ['url','marker','identity','identitySha256','read','buttons','fields','files','flows','uploadAllowed']));
  check(typeof spec.url === 'string' && /^https?:\/\/[^\s\\]+$/i.test(spec.url) &&
    !/[\x00-\x1f\x7f]/.test(spec.url), 'url_forbidden');
  let url;
  try { url = new URL(spec.url); } catch { throw new BrowserError('url_forbidden'); }
  check(!url.username && !url.password && url.port !== '9223' && !isForbiddenUrl(url.href).forbidden, 'url_forbidden');
  spec.url = url.href;
  check(selector(spec.marker) && (spec.identity === undefined || selector(spec.identity)));
  if (spec.identitySha256 !== undefined) check(spec.identity && typeof spec.identitySha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(spec.identitySha256));
  check(spec.uploadAllowed === undefined || typeof spec.uploadAllowed === 'boolean');
  for (const key of ['read','buttons']) {
    const map = spec[key];
    if (map === undefined) continue;
    check(map && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).length <= 32);
    for (const [name, entry] of Object.entries(map)) {
      check(slug(name));
      if (key === 'read') check(selector(entry));
      else check(only(entry, ['selector','text','after']) && selector(entry.selector) && selector(entry.after) &&
        entry.selector !== entry.after && typeof entry.text === 'string' && entry.text.trim() === entry.text &&
        entry.text.length > 0 && entry.text.length <= 256);
    }
  }
  try { validateActions(spec); } catch { throw new BrowserError('invalid_page'); }
  return spec;
}

// Serialized unchanged into the extension's isolated world. No caller-supplied code.
// Share Collection's claim slot so a second task cannot claim this document mid-close.
async function inspect(plan, slot, op, arg) {
  const fail = error => { throw new Error(error); };
  const key = Symbol.for('uact.collection');
  const visible = el => {
    if (!el?.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const s = getComputedStyle(el);
    return s.visibility === 'visible' && s.display !== 'none' && s.opacity !== '0' &&
      (!el.checkVisibility || el.checkVisibility({ opacityProperty:true, visibilityProperty:true }));
  };
  function one(sel, optional = false) {
    const list = document.querySelectorAll(sel);
    if (list.length > 1) fail('ambiguous_element');
    if (visible(list[0])) return list[0];
    if (!optional) fail('ui_changed');
  }
  function text(el) {
    const unsafe = 'input,textarea,select,script,style,[contenteditable]';
    if (el.isContentEditable || el.matches(unsafe) || el.querySelector(unsafe) ||
        typeof el.innerText !== 'string') fail('unsafe_read');
    return el.innerText.trim();
  }
  function current() {
    if (location.href !== plan.url) fail('page_changed');
    if (document.readyState !== 'complete') fail('page_not_ready');
    if (/^(just a moment\.\.\.|attention required!\s*\|\s*cloudflare)$/i.test(document.title?.trim()) ||
        [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"],iframe[src*="captcha" i],iframe[src*="challenges.cloudflare.com" i],[id*="captcha" i],[class*="captcha" i]')].some(visible))
      fail('human_required');
    // A missing anchor invalidates the document. A missing action control alone
    // must leave its handle usable for guarded inspection, repair and close.
    let marker, identity;
    try { marker = one(plan.marker); }
    catch { fail('page_changed'); }
    try { identity = plan.identity ? text(one(plan.identity)) : null; }
    catch { fail('identity_changed'); }
    if (plan.identity && (!identity || identity.length > 256)) fail('identity_changed');
    return { marker, identity };
  }
  try {
    if (op === 'claim') {
      if (location.href === 'about:blank') return { waiting:true };
      if (globalThis[key]) fail('target_busy');
      const first = current();
      if (plan.identitySha256) {
        if (!globalThis.crypto?.subtle) fail('secure_context_required');
        const bytes = new TextEncoder().encode(first.identity);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        if (Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join('') !== plan.identitySha256)
          fail('identity_changed');
      }
      const now = current();
      if (globalThis[key]) fail('target_busy');
      if (now.marker !== first.marker || now.identity !== first.identity) fail('page_changed');
      globalThis[key] = { slot, document, ...first };
      return { op };
    }
    const state = globalThis[key];
    if (state?.slot !== slot || state.document !== document) fail('page_changed');
    const now = current();
    if (state.marker !== now.marker) fail('page_changed');
    if (state.identity !== now.identity) fail('identity_changed');
    if (op === 'snapshot') {
      const read = {};
      for (const [alias, sel] of Object.entries(arg)) {
        const value = text(one(sel));
        if (value.length > 2048) fail('unsafe_read');
        read[alias] = value;
      }
      return { op, read };
    }
    if (op === 'scroll') {
      const root = document.scrollingElement;
      if (!root?.clientHeight) fail('ui_changed');
      const before = root.scrollTop;
      root.scrollBy({ top:arg, behavior:'instant' });
      return { op, before, after:root.scrollTop };
    }
    if (op === 'prepare' || op === 'click') {
      const el = one(arg.selector);
      if (one(arg.after, true)) fail('already_applied');
      if (el.tagName !== 'BUTTON' || el.getAttribute('type')?.toLowerCase() !== 'button' ||
          el.type !== 'button' || el.matches(':disabled,[formaction],[is],[popovertarget],[commandfor]') ||
          el.closest('a,area,[role="link"],[aria-disabled="true"],[contenteditable]') ||
          el.querySelector('a,area,[role="link"]') || text(el) !== arg.text) fail('unsafe_button');
      if (op === 'prepare') state.button = el;
      else {
        if (state.button !== el) fail('ui_changed');
        delete state.button;
        el.click();
      }
    }
    if (op === 'after' && !one(arg.after, true)) fail('postcondition_failed');
    return { op };
  } catch (e) {
    if (op === 'claim' && e.message === 'page_not_ready') return { waiting:true };
    return { error:e.message };
  }
}

const tools = {
  uact_open:['page'], uact_close:['tab'], uact_snapshot:['tab'], uact_scroll:['tab','deltaY'],
  uact_click:['tab','button','confirm'], uact_fill:['tab','field','value','confirm'],
  uact_upload:['tab','file','confirm'], uact_flow:['tab','action','name','values','confirm'],
};
function validate(name, args) {
  check(Object.hasOwn(tools, name) && only(args, tools[name]), 'invalid_tool');
  if (name === 'uact_scroll') check(Number.isSafeInteger(args.deltaY) && args.deltaY !== 0 &&
    Math.abs(args.deltaY) <= 2000, 'invalid_scroll');
  if (name === 'uact_flow') {
    check(['match','learn','run','repair'].includes(args.action), 'invalid_flow');
    check(args.action === 'match' ? args.name === undefined : slug(args.name), 'invalid_flow');
  }
  for (const key of ['button','field','file']) if (tools[name].includes(key)) check(slug(args[key]), 'invalid_alias');
  return ['uact_click','uact_fill','uact_upload'].includes(name) ||
    (name === 'uact_flow' && ['learn','run'].includes(args.action));
}

export class BrowserSession {
  #tabs = new Map();
  #tasks;
  #instance;
  #workspace;
  #uploadDir;
  #pending;
  #finished = false;

  constructor(tasks, { uploadDir } = {}) {
    check(typeof tasks.instance === 'string' && /^[a-zA-Z0-9_-]{4,32}$/.test(tasks.instance) &&
      tasks.pinInstance !== false, 'instance_pin_required');
    this.#tasks = tasks;
    this.#instance = tasks.instance;
    this.#workspace = tasks.workspace;
    this.#uploadDir = uploadDir;
    this.#pending = path.join(tasks.workspace, '.pending-' + hash(tasks.instance));
  }

  #pin() {
    check(this.#tasks.instance === this.#instance &&
      resolveInstanceAlias(this.#instance, process.env.UACT_RUNTIME_DIR).instanceId === this.#instance,
    'instance_pin_mismatch');
  }

  async #open(page) {
    const spec = loadPage(this.#workspace, page);
    this.#pin();
    const opened = await this.#tasks.call('/open-tab', {
      instanceId:this.#instance, requireInstanceId:true, active:false, url:spec.url,
    });
    const target = opened.target;
    const parsed = parseTarget(target);
    check(parsed.ok && parsed.kind === 'ext' && parsed.instanceId === this.#instance &&
      parsed.lockKey === target && Number.isSafeInteger(parsed.tabId) && parsed.tabId > 0 &&
      (opened.instanceId === undefined || opened.instanceId === parsed.instanceId) &&
      (opened.tabId === undefined || opened.tabId === parsed.tabId), 'instance_mismatch');
    check(![...this.#tabs.values(), ...(this.#tasks.jobs?.values() ?? [])].some(t => t.target === target),
      'target_busy');
    const tab = randomUUID();
    const t = { page, spec, target, slot:randomUUID(), clicked:new Set(), busy:true };
    this.#tabs.set(tab, t);
    try {
      for (let i = 0; ; i++) {
        const claimed = await this.#inspect(t, 'claim');
        if (!claimed.waiting) break;
        check(i < 5, 'page_not_ready');
        await wait(250);
      }
      check(!this.#finished, 'session_closed');
      t.busy = false;
      return { tab, page };
    } catch (e) {
      // No verified claim, no permission to close an unknown or redirected document.
      this.#tabs.delete(tab);
      throw e;
    }
  }

  async #inspect(t, op = 'guard', arg) {
    this.#pin();
    check(hash(loadPage(this.#workspace, t.page)) === hash(t.spec), 'page_changed');
    const target = t.target;
    const snap = await this.#tasks.call('/snap', { target, maxElements:1 });
    check(!snap.challengeHint, 'human_required');
    const { url, marker, identity, identitySha256 } = t.spec;
    const params = JSON.stringify([{ url, marker, identity, identitySha256 }, t.slot, op, arg]);
    const expression = '(' + inspect.toString() + ')(...' + params + ')';
    const r = await this.#tasks.call('/eval', { target, isolated:true, awaitPromise:true, expression });
    check(r.isolated === true && !r.truncated && r.value, 'unverified_response');
    const v = r.value;
    if (v.error) throw new BrowserError(pageErrors.has(v.error) ? v.error : 'page_error');
    if (op === 'claim' && v.waiting === true) return v;
    check(v.op === op, 'unverified_response');
    return v;
  }

  async #click(t, button, ctx) {
    check(Object.hasOwn(t.spec.buttons ?? {}, button), 'unknown_button');
    const b = t.spec.buttons[button];
    check(!t.clicked.has(b.selector), 'already_applied');
    await this.#inspect(t, 'prepare', b);
    ctx.markWrite();
    t.clicked.add(b.selector);
    await this.#inspect(t, 'click', b);
    // Never repeat the click. Require the previously absent result to stay visible.
    for (let i = 0; ; i++) {
      try { await this.#inspect(t, 'after', b); break; }
      catch (e) {
        if (e.code !== 'postcondition_failed' || i >= 4) throw e;
        await wait(200);
      }
    }
    await wait(250);
    await this.#inspect(t, 'after', b);
    return { clicked:true, verified:true };
  }

  async #action(t, name, args, writes) {
    const { spec, target, page } = t;
    if (writes) {
      check(args.confirm === true, 'confirmation_required');
      check(spec.identity && spec.identitySha256, 'identity_required');
    }
    if (name === 'uact_upload') check(spec.uploadAllowed === true && this.#uploadDir, 'upload_disabled');
    let marked = false;
    const ctx = {
      spec, page, target, workspace:this.#workspace, uploadDir:this.#uploadDir, api:this.#tasks.api,
      guard:async () => { await this.#inspect(t); },
      markWrite:() => {
        check(writes && !marked, 'write_not_authorized');
        marked = true;
      },
    };
    await ctx.guard();
    if (!writes) {
      const result = await runBrowserAction(name, args, ctx);
      await ctx.guard();
      return result;
    }

    // Same workspace/instance lock as CLI flow. Never unlink a pre-existing or
    // replaced lock. After dispatch even cleanup errors leave the operation pending.
    const token = randomUUID();
    try { fs.writeFileSync(this.#pending, token, { flag:'wx', mode:0o600, flush:true }); }
    catch (e) { throw new BrowserError(e.code === 'EEXIST' ? 'outcome_unknown' : 'lock_unavailable'); }
    const release = () => {
      const st = fs.lstatSync(this.#pending);
      check(st.isFile() && st.nlink === 1 && st.size === token.length &&
        fs.readFileSync(this.#pending,'utf8') === token, 'outcome_unknown');
      fs.unlinkSync(this.#pending);
    };
    try {
      const result = name === 'uact_click' ? await this.#click(t,args.button,ctx) :
        await runBrowserAction(name,args,ctx);
      const proof = name === 'uact_click' ? true : name === 'uact_upload' ? 'file_selected' : 'field_values';
      check(marked && result?.verified === proof && result.ok !== false, 'outcome_unknown');
      await ctx.guard();
      release();
      return result;
    } catch (e) {
      if (marked || e?.code === 'outcome_unknown') {
        t.uncertain = true;
        throw new BrowserError('outcome_unknown');
      }
      release();
      throw e;
    }
  }

  async #invoke(name, args) {
    check(!this.#finished, 'session_closed');
    const writes = validate(name,args);
    if (name === 'uact_open') return this.#open(args.page);
    const t = this.#tabs.get(args.tab);
    check(t, 'unknown_tab');
    check(!t.busy, 'tab_busy');
    t.busy = true;
    try {
      if (name === 'uact_close') {
        await this.#inspect(t);
        this.#tabs.delete(args.tab);
        const r = await this.#tasks.call('/close-tab', { target:t.target });
        check(r.closed === true, 'close_unconfirmed');
        return { closed:true };
      }
      if (name === 'uact_snapshot') {
        const map = t.spec.read ?? {};
        const { read } = await this.#inspect(t, 'snapshot', map);
        check(only(read, Object.keys(map)) && Object.keys(map).every(k => Object.hasOwn(read,k) &&
          typeof read[k] === 'string' && read[k].length <= 2048), 'unverified_response');
        return { read };
      }
      if (name === 'uact_scroll') {
        const { before, after } = await this.#inspect(t, 'scroll', args.deltaY);
        check(Number.isFinite(before) && Number.isFinite(after), 'unverified_response');
        await this.#inspect(t);
        return { before, after };
      }
      return await this.#action(t,name,args,writes);
    } catch (e) {
      if (t.uncertain || ['page_changed','identity_changed','user_in_control','human_required',
        'instance_pin_mismatch','target_mismatch'].includes(e?.code)) {
        this.#tabs.delete(args.tab);
      }
      throw e;
    } finally { t.busy = false; }
  }

  async invoke(name, args) {
    try { return await this.#invoke(name, args); }
    catch (e) { throw sanitized(e); }
  }

  async finishAll() {
    for (const tab of this.#tabs.keys()) {
      try { await this.invoke('uact_close', { tab }); }
      catch { /* Preserve any tab whose identity, ownership or closure is uncertain. */ }
    }
    this.#tabs.clear();
    this.#finished = true;
  }
}
