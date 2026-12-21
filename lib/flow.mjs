import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseTarget } from './config.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const hex = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const record = x => x && typeof x === 'object' && !Array.isArray(x);
const only = (o, keys) => record(o) && Object.keys(o).every(k => keys.includes(k));
const slug = name => typeof name === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(name) &&
  !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(name);
class FlowError extends Error {}
function check(ok, reason = 'invalid_input') {
  if (!ok) throw new FlowError(reason);
}

async function readInput(input) {
  let size = 0;
  const chunks = [];
  for await (const chunk of input) {
    size += Buffer.byteLength(chunk);
    check(size <= 65536, 'input_too_large');
    chunks.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new FlowError('invalid_json'); }
}

function locator(selector) {
  check(typeof selector === 'string', 'invalid_selector');
  const id = /^#([a-zA-Z][\w-]{0,79})$/.exec(selector);
  const attr = /^\[(name|data-testid)="([a-zA-Z][\w-]{0,79})"\]$/.exec(selector);
  check(id || attr, 'invalid_selector');
  return id ? { attr:'id', token:id[1] } : { attr:attr[1], token:attr[2] };
}

function compile(data, repair) {
  check(only(data, repair ? ['marker','identity','steps'] : ['marker','identity','steps','values','confirm']));
  check(Array.isArray(data.steps) && data.steps.length && data.steps.length <= 16);
  const fields = [locator(data.marker)];
  if (data.identity !== undefined) fields.push(locator(data.identity));
  const ops = data.steps.map(step => {
    check(record(step) && ['assert','fill'].includes(step.op), 'unsupported_step');
    const fill = step.op === 'fill';
    check(only(step, fill ? ['op','selector','param'] : ['op','selector']));
    fields.push(locator(step.selector));
    if (!fill) return null;
    check(data.identity !== undefined, 'identity_required');
    check(slug(step.param), 'invalid_parameter');
    return hash(step.param);
  });
  check(new Set(ops.filter(Boolean)).size === ops.filter(Boolean).length, 'duplicate_parameter');
  return { fields, ops, identity: data.identity !== undefined };
}

function parameters(ops, data) {
  const params = ops.filter(Boolean);
  if (!params.length) {
    check(data.values === undefined && data.confirm === undefined);
    return null;
  }
  check(data.confirm === true, 'confirmation_required');
  check(record(data.values), 'values_required');
  const supplied = new Map(Object.entries(data.values).map(([name, value]) => {
    check(slug(name) && typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
      !/[\u0000-\u0008\u000b-\u001f]/.test(value), 'invalid_parameter');
    return [hash(name), value];
  }));
  check(params.length === supplied.size && params.every(k => supplied.has(k)), 'parameter_mismatch');
  return ops.map(key => supplied.get(key) ?? null);
}

// Fixed isolated-world program. The archive contains attribute positions plus a
// digest of the actual tokens and page structure. Never use position alone.
async function inspect(plan, expected, mode, values, pin) {
  let started = false;
  const fail = error => { throw new Error(error); };
  const visible = el => {
    if (!el.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const style = getComputedStyle(el);
    return style.visibility === 'visible' && style.display !== 'none' && style.opacity !== '0' &&
      (!el.checkVisibility || el.checkVisibility({ opacityProperty:true, visibilityProperty:true }));
  };
  const sensitive = /pass(word|code)?|pwd|secret|token|captcha|verify|verification|auth|otp|pin\b|credit|card|cvv|cvc|payment|email|phone|mobile|login|user.?name|security|one.?time|sms|account|address|bank|api.?key|id.?number|身份证|手机|密码|验证码|口令|密钥|银行卡|支付|邮箱|账号|住址|地址/i;
  function read() {
    if (!/^https?:$/.test(location.protocol) || location.username || location.password || location.port === '9223')
      fail('page_forbidden');
    if (document.readyState !== 'complete') fail('page_not_ready');
    if (/^(just a moment\.\.\.|attention required!\s*\|\s*cloudflare)$/i.test(document.title?.trim()) ||
        [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"],iframe[src*="captcha" i],iframe[src*="challenges.cloudflare.com" i],[id*="captcha" i],[class*="captcha" i]')].some(visible))
      fail('human_required');
    const fields = [], shape = [], nodes = [], writes = new Set();
    let identity = null;
    const offset = plan.identity ? 2 : 1;
    for (const [i, field] of plan.fields.entries()) {
      const { attr, token, index } = field;
      const pool = [...document.querySelectorAll('[' + attr + ']')];
      const key = token ?? pool[index]?.getAttribute(attr);
      if (!key) fail('ui_changed');
      const matches = pool.filter(n => n.getAttribute(attr) === key);
      if (matches.length > 1) fail('ambiguous_element');
      const el = matches[0];
      if (!el || !visible(el)) fail('ui_changed');
      const tag = el.tagName;
      const info = ['id','name','type','role','aria-label','placeholder','autocomplete','data-testid'].map(k => el.getAttribute(k));
      const labels = [...(el.labels || [])].map(l => l.innerText);
      const text = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) ? '' : el.innerText?.trim() || '';
      if (i === 1 && plan.identity) {
        if (!text || text.length > 256 || el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tag))
          fail('identity_required');
        identity = text;
      }
      const j = i - offset;
      if (plan.ops[j]) {
        const role = el.getAttribute('role');
        const auto = el.getAttribute('autocomplete');
        const aria = (el.getAttribute('aria-labelledby') || '').split(/\s+/)
          .map(id => document.getElementById(id)?.innerText || '');
        if (!(tag === 'TEXTAREA' || (tag === 'INPUT' && el.type === 'text' &&
              (!el.getAttribute('type') || el.getAttribute('type').toLowerCase() === 'text'))) ||
            el.matches(':disabled,[readonly],[aria-disabled="true"],[aria-readonly="true"],[list],[is]') ||
            el.isContentEditable || (role && role !== 'textbox') || (auto && auto !== 'off') ||
            (el.inputMode && el.inputMode !== 'text') ||
            sensitive.test([...info,...labels,...aria,el.className,el.form?.id,el.form?.name].join(' ')))
          fail('unsafe_field');
        if (writes.has(el)) fail('duplicate_field');
        writes.add(el);
        if (values && ((tag === 'INPUT' && values[j].includes('\n')) ||
          (el.maxLength >= 0 && values[j].length > el.maxLength))) fail('invalid_parameter');
      }
      fields.push({ attr, index:pool.indexOf(el) });
      shape.push([key, tag, info, labels, el.parentElement?.tagName, i === 1 && plan.identity ? null : text]);
      nodes.push(el);
    }
    return { fields, shape, identity, href:location.href, nodes, offset };
  }
  const digest = async (data, raw = false) => {
    const bytes = new TextEncoder().encode(raw ? data : JSON.stringify(data));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      b => b.toString(16).padStart(2,'0')).join('');
  };
  try {
    if (!globalThis.crypto?.subtle) fail('secure_context_required');
    const first = read();
    if (pin && first.href !== pin.url) fail('page_changed');
    if (pin && (!first.identity || await digest(first.identity,true) !== pin.identitySha256))
      fail('identity_changed');
    const [page, account, shape] = await Promise.all([
      digest(first.href), digest([first.href,first.identity]), digest(first.shape),
    ]);
    if (expected && expected.page !== page) fail('page_changed');
    if (expected && expected.account !== account) fail('identity_changed');
    if (expected?.shape && expected.shape !== shape) fail('ui_changed');
    // Do not yield between the last validation and a setter, even if the page
    // redraws while Web Crypto runs or an earlier field's input handler fires.
    function recheck() {
      const now = read();
      if (now.href !== first.href || now.identity !== first.identity ||
          JSON.stringify(now.shape) !== JSON.stringify(first.shape) ||
          now.nodes.some((el,i) => el !== first.nodes[i])) fail('ui_changed');
      return now.nodes;
    }
    const nodes = recheck();
    if (mode === 'write') {
      for (const [i, value] of values.entries()) {
        if (value === null) continue;
        const el = recheck()[i + first.offset];
        started = true;
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles:true }));
      }
    }
    if (mode === 'verify' || mode === 'write') {
      const current = mode === 'write' ? recheck() : nodes;
      if (values.some((v,i) => v !== null && current[i + first.offset].value !== v)) fail('value_not_retained');
    }
    return { page, account, shape, fields:first.fields, mode };
  } catch (e) { return { error:e.message, started }; }
}

const errors = new Set(['page_forbidden','page_not_ready','human_required','ui_changed','ambiguous_element',
  'identity_required','unsafe_field','duplicate_field','invalid_parameter','secure_context_required',
  'page_changed','identity_changed','value_not_retained','user_in_control','isolation_unavailable']);
function validFields(fields, count) {
  return Array.isArray(fields) && fields.length === count && fields.every(f => only(f,['attr','index']) &&
    ['id','name','data-testid'].includes(f.attr) && Number.isSafeInteger(f.index) && f.index >= 0);
}
async function evaluate(api, target, plan, expected, mode = 'check', values = null, pin) {
  const args = JSON.stringify([plan, expected, mode, values, pin]);
  const expression = '(' + inspect.toString() + ')(...' + args + ')';
  const r = await api('POST','/eval',{ target, isolated:true, awaitPromise:true, expression },{timeoutMs:10000});
  const data = r?.data;
  if (!r?.ok || data?.ok !== true) {
    const code = data?.error?.code;
    throw new FlowError(errors.has(code) ? code : 'gateway_error');
  }
  check(data.isolated === true && !data.truncated && (data.target === undefined || data.target === target),
    'unverified_response');
  const v = data.value;
  if (v?.error) {
    const e = new FlowError(errors.has(v.error) ? v.error : 'page_error');
    e.beforeWrite = mode === 'write' && v.started === false;
    throw e;
  }
  check(v?.mode === mode && hex(v.page) && hex(v.account) && hex(v.shape) &&
    validFields(v.fields,plan.fields.length), 'unverified_response');
  const proof = { page:v.page, account:v.account, shape:v.shape };
  if (expected) check(Object.keys(expected).every(k => proof[k] === expected[k]), 'unverified_response');
  return { proof, plan:{...plan, fields:v.fields} };
}

const suffix = '.flow.json';
function load(file) {
  const st = fs.lstatSync(file,{throwIfNoEntry:false});
  check(st,'flow_not_found');
  check(st.isFile() && st.size < 65536,'bad_archive');
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file,'utf8')); }
  catch { throw new FlowError('bad_archive'); }
  const { body, checksum } = saved || {};
  check(only(body,['version','instance','plan','proof']) && body.version === 1 &&
    hex(body.instance) && hash(body) === checksum,'bad_archive');
  const { plan, proof } = body;
  check(only(proof,['page','account','shape']) && hex(proof.page) && hex(proof.account) && hex(proof.shape) &&
    only(plan,['identity','ops','fields']) && typeof plan.identity === 'boolean' &&
    Array.isArray(plan.ops) && plan.ops.length && plan.ops.length <= 16 &&
    plan.ops.every(k => k === null || (plan.identity && hex(k))) &&
    validFields(plan.fields,plan.ops.length + (plan.identity ? 2 : 1)), 'bad_archive');
  return body;
}

function publish(file, body) {
  const tmp = file + '.' + randomUUID() + '.part';
  const fd = fs.openSync(tmp,'wx',0o600);
  try {
    try {
      fs.writeFileSync(fd,JSON.stringify({body,checksum:hash(body)}));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.linkSync(tmp,file);
  } finally { fs.unlinkSync(tmp); }
}

async function execute(pos, flags, api, input, scope) {
  const [verb, raw] = pos;
  check(pos.length === 2 && ['learn','match','run','repair'].includes(verb),'invalid_command');
  const target = parseTarget(raw);
  check(target.ok && target.kind === 'ext' && raw === target.lockKey &&
    Number.isSafeInteger(target.tabId) && target.tabId > 0,'invalid_target');
  const instance = hash(target.instanceId);
  check(typeof flags.workspace === 'string' && fs.lstatSync(flags.workspace,{throwIfNoEntry:false})?.isDirectory(),
    'workspace_required');
  const dir = fs.realpathSync(flags.workspace);
  const file = name => path.join(dir,name + suffix);
  const pending = path.join(dir,'.pending-' + instance);
  const exists = f => !!fs.lstatSync(f,{throwIfNoEntry:false});
  const probe = (plan, proof, mode, values) => evaluate(api,raw,plan,proof,mode,values,scope?.pin);
  // MCP may replay only the current local template, never a locator supplied by an archive.
  const replay = (saved, template) => {
    if (!scope) return saved.plan;
    const plan = compile(template,true);
    check(plan.identity && saved.plan.identity && hash(plan.ops) === hash(saved.plan.ops),'ui_changed');
    return plan;
  };
  if (verb === 'match') {
    check(flags.name === undefined && !flags.stdin);
    const matches = [];
    for (const entry of fs.readdirSync(dir).sort()) {
      if (!entry.endsWith(suffix)) continue;
      const name = entry.slice(0,-suffix.length);
      if (!slug(name)) continue;
      const template = scope?.template(name);
      if (scope && !template) continue;
      const saved = load(file(name));
      if (instance !== saved.instance) continue;
      try { await probe(replay(saved,template),saved.proof); }
      catch (e) {
        if (e instanceof FlowError && ['ui_changed','identity_changed','page_changed','ambiguous_element',
          'unsafe_field','identity_required'].includes(e.message)) continue;
        throw e;
      }
      matches.push(name);
    }
    return { matches, suggestion:matches.length === 1 ? matches[0] : null, autoRun:false, locked:exists(pending) };
  }

  let name = flags.name;
  check(slug(name),'invalid_name');
  const learn = verb === 'learn', repair = verb === 'repair';
  if (learn && !scope?.transient) check(!exists(file(name)), 'flow_exists');
  const saved = learn ? null : load(file(name));
  if (saved) check(saved.instance === instance,'instance_changed');
  check(verb === 'run' || flags.stdin === true,'stdin_required');
  const data = flags.stdin ? await readInput(input) : {};
  if (verb === 'run') check(only(data,['values','confirm']));
  const plan = verb === 'run' ? replay(saved,scope?.template(name)) : compile(data,repair);
  if (repair) {
    check(plan.identity === saved.plan.identity && hash(plan.ops) === hash(saved.plan.ops),'repair_scope_changed');
    const base = name.replace(/-v[0-9]+$/,'');
    let version = 2;
    do { name = base + '-v' + version++; check(slug(name),'invalid_name'); } while (exists(file(name)));
  }
  const values = repair ? null : parameters(plan.ops,data);
  if (values && !scope?.transient) check(!exists(pending),'outcome_unknown');
  const expected = repair ? { page:saved.proof.page, account:saved.proof.account } : saved?.proof;
  // Validate UTF-16 length and line breaks before acquiring/marking a write.
  // The first, still unverified document only receives a masked shape.
  const layout = values?.map(value => value === null ? null : value.replace(/[^\n]/g, 'x')) ?? null;
  const checked = await probe(plan,expected,'check',layout);
  const { proof } = checked;
  let locked = false;
  try {
    if (values && !scope) {
      try { fs.writeFileSync(pending,'pending\n',{flag:'wx',mode:0o600}); }
      catch (e) {
        if (e.code === 'EEXIST') throw new FlowError('outcome_unknown');
        throw e;
      }
      locked = true;
    }
    if (values) {
      // BrowserSession owns its workspace-wide pending lock, including postflight.
      if (scope) await scope.beforeWrite();
      try { await probe(checked.plan,proof,'write',values); }
      finally { if (scope) await scope.guard(); }
    }
    await sleep(values ? 500 : 150);
    await probe(checked.plan,proof,values ? 'verify' : 'check',values);
    if (scope) await scope.guard();
    if ((learn || repair) && !scope?.transient) publish(file(name),{version:1,instance,...checked});
    if (locked) fs.unlinkSync(pending);
  } catch (e) {
    if (locked && e instanceof FlowError && e.beforeWrite) {
      fs.unlinkSync(pending);
      throw e;
    }
    if (locked) throw new FlowError('outcome_unknown');
    throw e;
  }
  return { name, ...(repair ? { previous:flags.name } : {}), saved:!scope?.transient && (learn || repair),
    verified:values ? 'field_values' : 'preflight', filled:values ? plan.ops.filter(Boolean).length : 0 };
}

export async function runFlow(pos, flags, apiCall, io = process, scope) {
  let result;
  try { result = {ok:true,...await execute(pos,flags,apiCall,io.stdin,scope)}; }
  catch (e) {
    const reason = e instanceof FlowError ? e.message :
      scope && errors.has(e?.code) ? e.code : 'flow_error';
    result = {ok:false,reason,...(reason === 'outcome_unknown' ? {locked:true} : {})};
  }
  io.stdout.write(JSON.stringify(result) + '\n');
  return result.ok ? 0 : 1;
}
