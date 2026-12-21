import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { parseTarget } from './config.mjs';
import { runFlow } from './flow.mjs';

class ActionError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function check(ok, code = 'invalid_action') {
  if (!ok) throw new ActionError(code);
}
const map = x => x !== null && typeof x === 'object' && !Array.isArray(x) &&
  [Object.prototype,null].includes(Object.getPrototypeOf(x));
const only = (o, keys) => map(o) && Object.keys(o).every(k => keys.includes(k));
const device = /^(?:con|aux|nul|prn|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
const alias = v => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(v) && !device.test(v);
const selector = s => typeof s === 'string' &&
  /^(?:#[a-zA-Z][\w-]{0,79}|\[(?:name|data-testid)="[a-zA-Z][\w-]{0,79}"\])$/.test(s);
const hex = h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h);
const filename = f => typeof f === 'string' && f.length <= 255 && f === f.trim() &&
  !/^[.]|[.]$|[\x00-\x1f<>:"/\\|?*]/.test(f) && !!f && !device.test(f);
const version = /-v(?:[2-9]|[1-9][0-9]+)$/;

export function validateActions(spec) {
  check(map(spec) && (spec.uploadAllowed === undefined || typeof spec.uploadAllowed === 'boolean'),'bad_actions');
  for (const dict of [spec.fields,spec.files,spec.flows]) {
    if (dict !== undefined) check(map(dict) && Object.keys(dict).every(alias),'bad_action_alias');
  }
  for (const s of Object.values(spec.fields || {})) check(selector(s),'bad_field');
  for (const f of Object.values(spec.files || {})) {
    check(only(f,['selector','filename','size','sha256']) && selector(f.selector) && filename(f.filename) &&
      Number.isSafeInteger(f.size) && f.size >= 0 && hex(f.sha256),'bad_file');
  }
  for (const [name,flow] of Object.entries(spec.flows || {})) {
    check(only(flow,['fields']) && Array.isArray(flow.fields) && flow.fields.length > 0 && flow.fields.length <= 16 &&
      flow.fields.every(k => alias(k) && Object.hasOwn(spec.fields || {},k)) &&
      new Set(flow.fields.map(k=>spec.fields[k])).size === flow.fields.length,'bad_flow');
    check(!version.test(name) || !Object.hasOwn(spec.flows,name.replace(version,'')),'bad_flow');
  }
}

function flowDirectory(workspace, page, learn) {
  let root = fs.realpathSync(workspace);
  for (const part of ['flows',page]) {
    root = path.join(root,part);
    let st = fs.lstatSync(root,{throwIfNoEntry:false});
    if (!st && !learn) return null;
    if (!st) {
      fs.mkdirSync(root,{mode:0o700});
      st = fs.lstatSync(root);
    }
    check(st.isDirectory() && fs.realpathSync(root) === root,'unsafe_flow_directory');
  }
  return root;
}

async function fieldsAction(fill, args, ctx, instance) {
  const {spec, page, target, workspace} = ctx;
  const verb = fill ? 'learn' : args.action;
  const match = verb === 'match', repair = verb === 'repair';
  const name = fill ? args.field : args.name;
  check(['match','learn','run','repair'].includes(verb));
  check(only(args, fill ? ['tab','field','value','confirm'] : match ? ['tab','action'] :
    repair ? ['tab','action','name'] : ['tab','action','name','values','confirm']));
  if (!match) check(alias(name),'invalid_alias');
  const steps = keys => ({ marker:spec.marker, identity:spec.identity,
    steps:keys.map(param=>({op:'fill',param,selector:spec.fields[param]})) });
  const declared = k => Object.hasOwn(spec.flows || {},k);
  function template(k) {
    const key = declared(k) ? k : k.replace(version,'');
    return declared(key) ? steps(spec.flows[key].fields) : null;
  }
  if (fill) check(Object.hasOwn(spec.fields || {},name),'unknown_field');
  else if (!match) {
    check(template(name) && (verb !== 'learn' || declared(name)),'unknown_flow');
    if (repair) check(declared(name.replace(/-v[0-9]+$/,'')),'unknown_flow');
  }
  let data = fill ? steps([name]) : match || verb === 'run' ? {} : template(name);
  if (!match && !repair) {
    const values = fill ? {[name]:args.value} : args.values;
    check(map(values) && Object.entries(values).every(([k,v])=>alias(k) && typeof v === 'string'),'invalid_parameter');
    data = {...data,values,confirm:args.confirm};
  }
  await ctx.guard();
  const dir = fill ? workspace : flowDirectory(workspace,page,verb === 'learn');
  const sessionLocked = () => {
    const id = createHash('sha256').update(JSON.stringify(instance)).digest('hex');
    return !!fs.lstatSync(path.join(workspace,'.pending-'+id),{throwIfNoEntry:false});
  };
  if (match && (!dir || !spec.identity || !spec.identitySha256)) {
    return {ok:true,matches:[],suggestion:null,autoRun:false,locked:sessionLocked()};
  }
  check(dir,'flow_not_found');
  const scope = {
    pin:{url:spec.url,identitySha256:spec.identitySha256}, template, transient:fill,
    guard:()=>ctx.guard(),
    async beforeWrite() { await ctx.guard(); ctx.markWrite(); },
  };
  let result;
  const io = {stdin:Readable.from([JSON.stringify(data)]),stdout:{write:s=>{result=JSON.parse(s);}}};
  const code = await runFlow([verb,target],{workspace:dir,name,stdin:!match},ctx.api,io,scope);
  check(code === 0 && result?.ok === true,result?.reason || 'flow_error');
  if (match) {
    await ctx.guard();
    result.locked ||= sessionLocked();
  }
  if (!match && !repair) check(result.verified === 'field_values' && result.filled > 0,'unverified_fill');
  return fill ? {ok:true,field:name,verified:result.verified,filled:result.filled} : result;
}

// Only regular, single-link files directly inside the configured directory.
// Hash the open handle and check it still names the same file before dispatch.
function verifyFile(file, saved) {
  const st = fs.lstatSync(file,{bigint:true});
  check(st.isFile() && st.nlink === 1n && st.size === BigInt(saved.size) &&
    fs.realpathSync(file) === file,'unsafe_file');
  const fd = fs.openSync(file,'r');
  const same = x => x.isFile() && x.nlink === 1n && x.dev === st.dev && x.ino === st.ino &&
    x.size === st.size && x.ctimeNs === st.ctimeNs && x.mtimeNs === st.mtimeNs;
  try {
    check(same(fs.fstatSync(fd,{bigint:true})),'file_changed');
    const digest = createHash('sha256'), buffer = Buffer.allocUnsafe(65536);
    let remaining = saved.size;
    while (remaining) {
      const n = fs.readSync(fd,buffer,0,Math.min(buffer.length,remaining));
      check(n > 0,'file_changed');
      digest.update(buffer.subarray(0,n));
      remaining -= n;
    }
    check(digest.digest('hex') === saved.sha256,'file_changed');
    return () => check(same(fs.lstatSync(file,{bigint:true})) && fs.realpathSync(file) === file,'file_changed');
  } finally { fs.closeSync(fd); }
}

// This fixed program never reads file contents or sends a filename back to the caller.
function fileInput(selector, expected) {
  const all = document.querySelectorAll(selector);
  if (all.length !== 1) return false;
  const el = all[0];
  if (el.tagName !== 'INPUT' || el.type !== 'file' ||
      el.matches(':disabled,[readonly],[webkitdirectory],[directory],[aria-disabled="true"],[is]') ||
      el.closest('[inert],[hidden],[aria-hidden="true"]') || !el.getClientRects().length ||
      getComputedStyle(el).visibility !== 'visible' ||
      (el.checkVisibility && !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))) return false;
  if (!expected) return el.files?.length === 0;
  return el.files?.length === 1 && el.files[0].name === expected.filename && el.files[0].size === expected.size;
}

async function upload(args, ctx) {
  const {spec, target, uploadDir, workspace} = ctx;
  check(only(args,['tab','file','confirm']) && alias(args.file) && Object.hasOwn(spec.files || {},args.file),'unknown_file');
  check(spec.uploadAllowed === true && typeof uploadDir === 'string' && uploadDir.length,'upload_disabled');
  const saved = spec.files[args.file];
  const root = path.resolve(uploadDir);
  check(!root.startsWith('\\\\'),'unsafe_upload_directory');
  check(fs.lstatSync(root).isDirectory() && fs.realpathSync(root) === root &&
    root !== fs.realpathSync(workspace) && root !== path.parse(root).root,'unsafe_upload_directory');
  const file = path.join(root,saved.filename);
  const call = async (route,body) => {
    const r = await ctx.api('POST',route,{target,...body},{timeoutMs:30000});
    check(r?.ok && r.data?.ok === true && (r.data.target === undefined || r.data.target === target),'upload_failed');
    return r.data;
  };
  const verify = async expected => {
    const expression = '(' + fileInput.toString() + ')(...' + JSON.stringify([saved.selector,expected]) + ')';
    const r = await call('/eval',{isolated:true,expression});
    check(r.isolated === true && !r.truncated && r.value === true,expected?'upload_unverified':'unsafe_upload_target');
  };
  await ctx.guard();
  const unchanged = verifyFile(file,saved);
  await verify(null);
  await ctx.guard();
  unchanged();
  ctx.markWrite();
  try {
    const r = await call('/upload',{selector:saved.selector,files:[file]});
    check(r.mode === 'direct_input','upload_unverified');
    await verify({filename:saved.filename,size:saved.size});
    unchanged();
  } finally { await ctx.guard(); }
  return {ok:true,file:args.file,verified:'file_selected'};
}

export async function runBrowserAction(name,args,ctx) {
  try {
    const target = parseTarget(ctx.target);
    check(target.ok && target.kind === 'ext' && target.lockKey === ctx.target &&
      Number.isSafeInteger(target.tabId) && target.tabId > 0 && alias(ctx.page),'invalid_target');
    check(map(args) && ['uact_fill','uact_upload','uact_flow'].includes(name));
    validateActions(ctx.spec);
    const match = name === 'uact_flow' && args.action === 'match';
    const repair = name === 'uact_flow' && args.action === 'repair';
    if (!match) {
      check(selector(ctx.spec.identity) && hex(ctx.spec.identitySha256),'identity_required');
      if (!repair) check(args.confirm === true,'confirmation_required');
    }
    return name === 'uact_upload' ? await upload(args,ctx) :
      await fieldsAction(name === 'uact_fill',args,ctx,target.instanceId);
  } catch (e) {
    if (e instanceof ActionError) throw e;
    if (['human_required','user_in_control','page_changed','identity_changed','instance_pin_mismatch',
      'target_mismatch','ui_changed','outcome_unknown'].includes(e?.code)) throw new ActionError(e.code);
    throw new ActionError('browser_action_failed');
  }
}
