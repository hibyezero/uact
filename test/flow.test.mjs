import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { runFlow } from '../lib/flow.mjs';

const target = 'ext:offline:23';
const read = { marker:'#profile-page', identity:'#account',
  steps:[{op:'assert',selector:'#editor'}] };
const form = { ...read, steps:[...read.steps,{op:'fill',selector:'#title',param:'title'}] };
const values = { values:{title:'未公开的草稿内容'}, confirm:true };
const learn = {...form,...values};

function element(id, tagName='DIV', innerText='') {
  const attrs = { id };
  return { tagName, innerText, attrs, type:'text', value:'', maxLength:-1,
    getAttribute:k=>attrs[k] ?? null, getClientRects:()=>[{}], closest:()=>null, matches:()=>false,
    dispatchEvent:()=>assert.fail('unexpected event') };
}

function fixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),'flow-offline-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const marker=element('profile-page','DIV','页面标记');
  const account=element('account','SPAN','本地账号甲');
  const editor=element('editor','FORM'), title=element('title','INPUT');
  const nodes=[marker,account,editor,title];
  const location=new URL('https://example.org/profile?source=private-query#edit');
  const state={workspace,nodes,marker,account,editor,title,location,calls:0,events:0};
  title.dispatchEvent=e=>{
    assert.equal(e.type,'input');
    assert.equal(e.isTrusted,false);
    state.events++;
    state.onInput?.();
  };
  const document={readyState:'complete',getElementById:id=>nodes.find(n=>n.attrs.id===id),
    querySelectorAll(s) {
      if (s.includes('captcha')) return state.challenge ? [editor] : [];
      assert.match(s,/^\[(id|name|data-testid)\]$/);
      return nodes.filter(n=>n.getAttribute(s.slice(1,-1))!==null);
    }};
  const ctx=vm.createContext({document,location,crypto:webcrypto,TextEncoder,Event,
    getComputedStyle:()=>({visibility:'visible',display:'block',opacity:'1'})});
  async function api(method,route,body) {
    state.calls++;
    assert.equal(method,'POST');
    assert.equal(route,'/eval');
    assert.equal(body.target,target);
    assert.equal(body.isolated,true);
    assert.equal(body.awaitPromise,true);
    state.beforeCall?.();
    const value=await vm.runInContext(body.expression,ctx,{timeout:1000});
    if (state.disconnect && state.events) throw new Error('network lost ' + values.values.title);
    return {ok:true,data:{ok:true,target,isolated:!state.mainWorld,value}};
  }
  state.run=async(verb,data,name='draft',tab=target)=>{
    let out='';
    const io={stdin:Readable.from(data===undefined?[]:[JSON.stringify(data)]),stdout:{write:s=>{out+=s;}}};
    const code=await runFlow([verb,tab],{workspace,name:verb==='match'?undefined:name,stdin:data!==undefined},api,io);
    const result=JSON.parse(out);
    assert.equal(code,result.ok?0:1);
    assert.ok(!out.includes(values.values.title));
    return result;
  };
  state.files=()=>fs.readdirSync(workspace);
  state.archive=(name='draft')=>fs.readFileSync(path.join(workspace,name+'.flow.json'),'utf8');
  return state;
}

test('learn binds account, page and instance, match is read-only, run confirms every time',async t=>{
  const f=fixture(t);
  assert.equal((await f.run('learn',learn)).verified,'field_values');
  assert.equal(f.title.value,values.values.title);
  assert.equal(f.events,1);
  assert.deepEqual(f.files(),['draft.flow.json']);
  for (const raw of [values.values.title,f.account.innerText,f.marker.innerText,'example.org','private-query',
    'offline','profile-page','editor','title','#account','ext:','ref','screenshot']) assert.ok(!f.archive().includes(raw),raw);
  assert.equal((await f.run('match')).suggestion,'draft');
  assert.equal((await f.run('run',{values:values.values})).reason,'confirmation_required');
  assert.equal((await f.run('run',values,'draft','ext:another:23')).reason,'instance_changed');
  f.location.search='?source=other';
  assert.equal((await f.run('run',values)).reason,'page_changed');
  f.location.search='?source=private-query';
  f.account.innerText='同站点账号乙';
  assert.equal((await f.run('run',values)).reason,'identity_changed');
  assert.equal((await f.run('repair',form)).reason,'identity_changed');
  assert.deepEqual((await f.run('match')).matches,[]);
  assert.equal(f.events,1);
  f.account.innerText='本地账号甲';
  assert.equal((await f.run('run',{confirm:true,values:{title:'第二次'}})).filled,1);
  assert.equal(f.title.value,'第二次');
  assert.equal(f.events,2);
});

test('ambiguous targets and changed UI stop, repair retains the old version and never inputs',async t=>{
  const f=fixture(t);
  assert.ok((await f.run('learn',learn)).ok);
  const old=f.archive();
  f.nodes.push(element('title','INPUT'));
  assert.equal((await f.run('run',values)).reason,'ambiguous_element');
  f.nodes.pop();
  f.title.attrs.id='new-title';
  assert.equal((await f.run('run',values)).reason,'ui_changed');
  const updated={...form,steps:[...read.steps,{op:'fill',selector:'#new-title',param:'title'}]};
  assert.equal((await f.run('repair',{...updated,...values})).ok,false);
  assert.equal((await f.run('repair',read)).reason,'repair_scope_changed');
  const v2=await f.run('repair',updated);
  assert.equal(v2.name,'draft-v2');
  assert.equal(v2.filled,0);
  assert.equal(f.events,1);
  assert.equal(f.archive(),old);
  assert.equal((await f.run('match')).suggestion,'draft-v2');
  assert.ok((await f.run('run',values,v2.name)).ok);
  f.title.attrs.id='title';
  assert.equal((await f.run('match')).suggestion,'draft');
  assert.equal(f.events,2);
});

test('zero or many matches never run, read-only assertions recheck before saving',async t=>{
  const f=fixture(t);
  assert.equal((await f.run('match')).suggestion,null);
  f.beforeCall=()=>{if (f.calls===2) f.marker.innerText='页面更新';};
  assert.equal((await f.run('learn',read)).reason,'ui_changed');
  assert.deepEqual(f.files(),[]);
  assert.ok((await f.run('learn',read)).ok);
  assert.ok((await f.run('learn',read,'another')).ok);
  const match=await f.run('match');
  assert.deepEqual(match.matches,['another','draft']);
  assert.equal(match.suggestion,null);
  assert.equal(match.autoRun,false);
  assert.ok((await f.run('run')).ok);
  assert.equal(f.events,0);
});

test('reject unsupported actions, selectors, keys, targets and unconfirmed input before contacting the page',async t=>{
  const f=fixture(t);
  for (const op of ['click','submit','eval','upload','type','press','navigate']) {
    assert.equal((await f.run('learn',{...read,steps:[{op,selector:'#title'}]})).reason,'unsupported_step');
  }
  for (const data of [{...learn,identity:undefined},{...learn,confirm:false},{...learn,confirm:'true'},
    {...read,marker:'[value="private"]'},{...read,marker:'#editor, #title'},{...learn,js:'alert(1)'},
    {...read,steps:[{op:'assert',ref:'e1'}]},{...learn,values:{wrong:'bad'}}]) {
    assert.equal((await f.run('learn',data)).ok,false);
  }
  assert.equal((await f.run('learn',learn,'../draft')).reason,'invalid_name');
  assert.equal((await f.run('learn',learn,'draft','cdp:9222:1')).reason,'invalid_target');
  assert.equal(f.calls,0);
  assert.deepEqual(f.files(),[]);
});

test('identity changing between preflight and write stops before the first field',async t=>{
  const f=fixture(t);
  f.beforeCall=()=>{if (f.calls===2) f.account.innerText='临时切换';};
  assert.equal((await f.run('learn',learn)).reason,'identity_changed');
  assert.deepEqual(f.files(),[]);
  assert.equal(f.events,0);
  assert.equal(f.title.value,'');
});

test('CLI reads stdin, rejects missing confirmation and matches an empty workspace offline',t=>{
  const f=fixture(t);
  const cli=fileURLToPath(new URL('../uact.mjs',import.meta.url));
  const run=(verb,args)=>spawnSync(process.execPath,[cli,'flow',verb,target,'--workspace',f.workspace,'--json',...args],{
    env:{...process.env,TEMP:f.workspace,TMP:f.workspace,UACT_RUNTIME_DIR:f.workspace,
      UACT_EXT_CONFIG_FILE:path.join(f.workspace,'unused.json')},
    windowsHide:true,timeout:10000,encoding:'utf8',input:JSON.stringify(form),
  });
  const denied=run('learn',['--stdin','--name','draft']);
  assert.equal(denied.status,1);
  assert.equal(JSON.parse(denied.stdout).reason,'confirmation_required');
  const match=run('match',[]);
  assert.equal(match.status,0);
  assert.deepEqual(JSON.parse(match.stdout).matches,[]);
});

test('blocked pages, sensitive or disabled fields, non-isolated and ambiguous reads cannot create archives',async t=>{
  const f=fixture(t);
  f.challenge=true;
  assert.equal((await f.run('learn',learn)).reason,'human_required');
  f.challenge=false;
  f.mainWorld=true;
  assert.equal((await f.run('learn',learn)).reason,'unverified_response');
  f.mainWorld=false;
  for (const type of ['password','hidden','file','submit','email','tel','number']) {
    f.title.type=type;
    assert.equal((await f.run('learn',learn)).reason,'unsafe_field');
  }
  f.title.type='text';
  f.title.attrs.placeholder='短信验证码';
  assert.equal((await f.run('learn',learn)).reason,'unsafe_field');
  delete f.title.attrs.placeholder;
  f.title.matches=()=>true;
  assert.equal((await f.run('learn',learn)).reason,'unsafe_field');
  f.title.matches=()=>false;
  f.account.getClientRects=()=>[];
  assert.equal((await f.run('learn',learn)).reason,'ui_changed');
  assert.equal(f.events,0);
  assert.deepEqual(f.files(),[]);
});

for (const kind of ['disconnect','writeback']) test(kind+' after fill locks retries across names, no archive or raw values',async t=>{
  const f=fixture(t);
  if (kind==='disconnect') f.disconnect=true;
  else f.onInput=()=>setTimeout(()=>{f.title.value='页面回写';},50);
  const result=await f.run('learn',learn);
  assert.equal(result.reason,'outcome_unknown');
  assert.equal(result.locked,true);
  assert.equal(f.files().length,1);
  assert.match(f.files()[0],/^\.pending-[0-9a-f]{64}$/);
  assert.equal(fs.readFileSync(path.join(f.workspace,f.files()[0]),'utf8'),'pending\n');
  assert.equal((await f.run('learn',learn,'again')).reason,'outcome_unknown');
  assert.equal(f.events,1);
});
