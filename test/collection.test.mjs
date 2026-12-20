import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { Readable, Writable } from 'node:stream';
import { CdpBridge } from '../lib/cdp-bridge.mjs';
import { TargetAxStore } from '../lib/ax-diff.mjs';
import { Collection, runCollection } from '../lib/collection.mjs';
import { serve } from '../lib/collection-mcp.mjs';
import { checkRecipe, readBatch } from '../lib/list-reader.mjs';

test('scroll: insufficient budget before or during dispatch is not silent success', async () => {
  const b = new CdpBridge({env:{}});
  const target = {kind:'ext', raw:'ext:mock:42'};
  for (const stop of [0,1,100]) {
    let budget = 5000, sent = 0;
    b._getSessionUnlocked = async () => ({send:async () => { if (++sent === stop) budget = 150; }});
    b._assertNoForbiddenFrames = async () => { if (!stop) budget = 150; };
    const action = b.actUnlocked(target, {steps:[{op:'scroll',deltaY:600}],human:true}, {remainingMs:()=>budget});
    if (stop < 2) await assert.rejects(action, e => e.code === 'budget_exceeded' &&
      e.details.dispatched === stop && e.retry === (stop ? 'unsafe' : 'safe'));
    else {
      const result = (await action).results[0];
      assert.equal(result.dispatched, sent);
      assert.equal(result.movement, 'unverified');
    }
  }
});

test('eval never falls back to main world on a missing isolated context', async () => {
  const b = new CdpBridge({env:{}});
  b._assertNoForbiddenFrames = async () => {};
  b._getSessionUnlocked = async () => ({getIsolatedContextId:async()=>null,send:()=>assert.fail()});
  await assert.rejects(b.evalUnlocked({kind:'ext'},{expression:'1'},{remainingMs:()=>2000}),{code:'isolation_unavailable'});
});

test('truncated no-change explicitly covers a subset, full view sees the missing row', () => {
  const store = new TargetAxStore();
  const nodes = Array.from({length:321}, (_,i) => ({ nodeId:String(i), role:{value:i?'link':'RootWebArea'},
    name:{value:'row'+i},backendDOMNodeId:i+1,childIds:[] }));
  nodes[0].childIds = nodes.slice(1).map(n=>n.nodeId);
  const snap = maxElements => store.buildMultiFrameSnapshot([{frameId:'f',nodes}],{maxElements,since:'latest'});
  snap(250); snap(400);
  nodes[220].name.value = 'updated';
  const small = snap(250);
  assert.equal(small.coverage,'partial');
  assert.match(small.text,/subset only/);
  assert.equal(snap(400).diffStats.changed,1);
});

const recipe = {url:'https://example.org/list', item:'article', key:'id',
  fields:{id:{attr:'data-id'},title:{selector:'a'}},limit:1000,mode:'scroll',end:'.end'};

function fixture(t, spec = recipe) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'uact-list-'));
  const previous = process.env.UACT_RUNTIME_DIR;
  process.env.UACT_RUNTIME_DIR = workspace;
  t.after(()=>{
    if (previous === undefined) delete process.env.UACT_RUNTIME_DIR;
    else process.env.UACT_RUNTIME_DIR = previous;
  });
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  for (const name of ['demo','other']) fs.writeFileSync(path.join(workspace,name+'.json'),JSON.stringify(spec));
  const closed = [], tabs = new Map();
  const state = {workspace,instance:'fake',closed,tabs,views:[[1,2],[2,3]],end:true};
  async function api(method, route, body) {
    assert.equal(method,'POST');
    const ok = data => ({ok:true,data:{ok:true,...data}});
    if (route === '/open-tab') {
      assert.equal(body.active,false);
      assert.equal(body.requireInstanceId,true);
      const target = 'ext:' + body.instanceId + ':' + (1 + tabs.size);
      let pos = 0;
      const root = {clientHeight:100, scrollTop:0, scrollHeight:100,
        scrollBy() { pos=Math.min(pos+1,state.views.length-1); this.scrollTop=pos*75; }};
      const document = Object.assign(new EventTarget(), {readyState:'complete', scrollingElement:root,
        querySelectorAll(sel) {
          if (sel === '.end' && state.end && pos === state.views.length-1) return [{getClientRects:()=>[1]}];
          if (sel !== 'article') return [];
          return state.views[pos].map(id=>({getClientRects:()=>[1],getAttribute:()=>String(id),matches:()=>false,
            querySelector:()=>({matches:()=>false,innerText:'name'+id+'x'.repeat(state.size||0)})}));
        }});
      tabs.set(target,vm.createContext({document,Event,location:{href:spec.url},getComputedStyle:()=>({visibility:'visible'})}));
      return ok({target});
    }
    assert.ok(tabs.has(body.target));
    if (route === '/snap') return ok({challengeHint:state.challenge});
    if (route === '/close-tab') {closed.push(body.target);return ok({closed:true});}
    assert.equal(route,'/eval');
    assert.equal(body.isolated,true);
    const value = vm.runInContext(body.expression,tabs.get(body.target),{timeout:1500});
    const truncated = Buffer.byteLength(JSON.stringify(value))>256*1024;
    return ok({isolated:true,truncated,value:truncated?undefined:value});
  }
  state.api = api;
  state.make = (call = api, sleep = async()=>{}) => new Collection(state, call, sleep);
  return state;
}

test('overlap, resume, scoped handles, tab cleanup and source identity',async t=>{
  const f=fixture(t), a=f.make(), b=f.make();
  const x=await a.start('demo'), y=await b.start('other');
  assert.throws(()=>a.status(y.task),{code:'unknown_task'});
  assert.equal((await a.step(x.task)).unique,2);
  await a.finish(x.task);
  assert.deepEqual(f.closed,['ext:fake:1']);
  assert.equal((await b.step(y.task)).unique,2);
  const z=await a.start('demo',true);
  assert.equal((await a.step(z.task)).added,0);
  const last=await a.step(z.task);
  assert.equal(last.reason,'end');
  assert.equal(last.unique,3);
  assert.deepEqual(a.rows(z.task,2).rows.map(r=>r.id),['3']);
  await a.finish(z.task);
  f.instance='changed';
  await assert.rejects(f.make().start('demo',true),{code:'source_changed'});
  await b.finish(y.task);
});

test('600 rows exceeding gateway limit are sliced with no missing IDs',async t=>{
  const f=fixture(t);
  f.size=3100;
  f.views=[Array.from({length:600},(_,i)=>i)];
  const a=f.make(), {task}=await a.start('demo');
  assert.equal((await a.step(task)).unique,600);
  const ids=[]; let offset=0;
  do {
    const p=a.rows(task,1,offset);
    ids.push(...p.rows.map(r=>r.id));
    offset=p.next;
  } while(offset!==null);
  assert.deepEqual(ids,f.views[0].map(String));
  await a.finish(task);
});

test('stalled, challenge, changed document and corrupt checkpoint fail closed',async t=>{
  const f=fixture(t), a=f.make();
  f.end=false; f.views=[[1]];
  const {task}=await a.start('demo');
  await a.step(task); await a.step(task);
  assert.equal((await a.step(task)).reason,'stalled');
  await a.finish(task);
  fs.writeFileSync(path.join(f.workspace,'demo.data','000001.json'),'{}');
  await assert.rejects(a.start('demo',true),{code:'bad_checkpoint'});
  const y=await a.start('other');
  f.challenge={vendor:'mock'};
  await assert.rejects(a.step(y.task),{code:'human_required'});
  assert.equal((await a.finish(y.task)).closed,false);
  f.challenge=null;
  const z=await a.start('other',true);
  f.tabs.get('ext:fake:3').location.href='https://example.org/login';
  await assert.rejects(a.step(z.task),{code:'page_changed'});
  assert.equal((await a.finish(z.task)).closed,false);
  assert.deepEqual(f.closed,['ext:fake:1']);
});

test('bounds, restricted specs, oversized single row and concurrent writes',async t=>{
  for (const patch of [{url:'file:///demo'},{url:'https://gemini.google.com/'},{url:'http://localhost:9223/'},
    {eval:'1'}, {fields:{id:{attr:'value'}}},{maxSteps:-1},{fields:{id:[]}},
    {url:[recipe.url]},{fields:{id:{attr:['id']}}}]) assert.throws(()=>checkRecipe({...recipe,...patch}));
  await assert.rejects(readBatch(async op=>op==='capture'?{total:1}:{truncated:true}),{code:'row_exceeds_response_limit'});
  const f=fixture(t,{...recipe,limit:1}), a=f.make(), b=f.make();
  await assert.rejects(a.start('../demo'),{code:'bad_job'});
  const x=await a.start('demo'), y=await b.start('demo',true);
  const r=await a.step(x.task);
  assert.equal(r.reason,'limit');
  assert.equal(r.complete,false);
  await assert.rejects(b.step(y.task),{code:'checkpoint_conflict'});
  await a.finish(x.task); await b.finish(y.task);
});

test('MCP browser mode exposes 13 tools and validates untrusted parameters before dispatch',async t=>{
  const f=fixture(t), out=[], dispatch=[];
  let finished=false;
  const browser={invoke(name,args){ dispatch.push(name);return {accepted:true}; },async finishAll(){finished=true;}};
  const call=(name,args)=>['tools/call',{name,arguments:args}];
  const a={tab:'test-tab',field:'title',value:'hello'};
  const reqs=[['initialize',{protocolVersion:'2025-11-25'}],['notifications/initialized'],['tools/list'],
    call('uact_fill',a),call('uact_fill',{...a,confirm:false}),call('uact_fill',{...a,confirm:true,target:'other'}),
    call('uact_upload',{tab:a.tab,file:'../other',confirm:true}),
    call('uact_flow',{tab:a.tab,action:'repair',name:'draft',confirm:true}),
    call('uact_open',{page:'demo',url:'https://example.org'}),call('uact_scroll',{tab:a.tab,deltaY:0}),
    call('uact_flow',{tab:a.tab,action:'run',name:'draft',confirm:true,values:{title:4}}),
    call('uact_fill',{...a,confirm:true})];
  const input=Readable.from(reqs.map(([method,params],i)=>JSON.stringify({id:i===1?undefined:i,jsonrpc:'2.0',method,params})+'\n'));
  await serve(f.make(),input,new Writable({write(chunk,enc,cb){out.push(JSON.parse(chunk));cb();}}),browser);
  assert.equal(out.length,reqs.length-1);
  assert.equal(new Set(out[1].result.tools.map(t=>t.name)).size,13);
  assert.ok(out.slice(2,-1).every(r=>r.result.isError));
  assert.deepEqual(dispatch,['uact_fill']);
  assert.equal(finished,true);
});

test('MCP initialization, tools, denied overrides and cleanup at EOF',async t=>{
  const f=fixture(t), a=f.make(), out=[];
  const requests = [['initialize',{protocolVersion:'2025-11-25'}],['notifications/initialized'],['tools/list'],
    ['tools/call',{name:'uact_start',arguments:{job:'demo',target:'steal'}}],
    ['tools/call',{name:'uact_start',arguments:{job:'demo'}}]];
  const input=Readable.from(requests.map(([method,params],i)=>JSON.stringify({id:i===1?undefined:i,jsonrpc:'2.0',method,params})+'\n'));
  await serve(a,input,new Writable({write(chunk,enc,cb){out.push(JSON.parse(chunk));cb();}}));
  assert.equal(out.length,4);
  assert.equal(out[1].result.tools.length,5);
  assert.equal(out[2].result.isError,true);
  assert.equal(out[3].result.structuredContent.reason,'ready');
  assert.deepEqual(f.closed,['ext:fake:1']);
});

test('same-job start, step and finish cannot race, independent jobs can interleave',async t=>{
  const f=fixture(t), a=f.make();
  const opening=a.start('demo');
  await assert.rejects(a.start('demo',true),{code:'task_busy'});
  const {task}=await opening, other=await a.start('other');
  const first=a.step(task), second=a.step(other.task);
  await assert.rejects(a.step(task),{code:'task_busy'});
  await assert.rejects(a.finish(task),{code:'task_busy'});
  assert.equal((await first).unique,2);
  assert.equal((await second).unique,2);
  const closing=a.finish(task);
  await assert.rejects(a.finish(task),{code:'task_busy'});
  await assert.rejects(a.step(task),{code:'task_busy'});
  assert.equal((await closing).closed,true);
  assert.equal((await a.step(other.task)).unique,3);
  await a.finish(other.task);
  assert.deepEqual(f.closed,['ext:fake:1','ext:fake:2']);
});

test('a duplicate target cannot be claimed, and a replacement at the same URL survives cleanup',async t=>{
  const f=fixture(t), a=f.make(), {task}=await a.start('demo');
  const target='ext:fake:1';
  const b=f.make((method,route,body)=>route==='/open-tab'
    ? {ok:true,data:{ok:true,target}} : f.api(method,route,body));
  await assert.rejects(b.start('other'),{code:'target_busy'});
  await a.step(task);
  const old=f.tabs.get(target);
  f.tabs.set(target,vm.createContext({document:old.document,location:{href:recipe.url},getComputedStyle:old.getComputedStyle}));
  const result=await a.finish(task);
  assert.equal(result.closed,false);
  assert.equal(result.cleanupError,'page_changed');
  assert.deepEqual(f.closed,[]);
});

test('single and end require stable content, including non-key fields and loading state',async t=>{
  const f=fixture(t,{...recipe,mode:'single',loading:'.spinner'});
  f.views=[[1]];
  let ticks=0;
  const a=f.make(f.api,async()=>{if (++ticks===1) f.views=[[1,2]];});
  const x=await a.start('demo');
  assert.equal((await a.step(x.task)).unique,2);
  await a.finish(x.task);
  const b=f.make(f.api,async()=>{f.size=(f.size||0)+1;});
  const y=await b.start('other');
  await assert.rejects(b.step(y.task),{code:'list_not_ready'});
  assert.equal(b.status(y.task).batches,0);
  await b.finish(y.task);
  const z=await a.start('other',true);
  f.tabs.get('ext:fake:3').document.readyState='interactive';
  await assert.rejects(a.step(z.task),{code:'list_not_ready'});
  assert.equal(a.status(z.task).unique,0);
  await a.finish(z.task);
});

test('challenge during capture or before release prevents closing, even on a populated page',async t=>{
  const f=fixture(t), a=f.make(f.api,async()=>{f.challenge={vendor:'mock'};});
  const x=await a.start('demo');
  await assert.rejects(a.step(x.task),{code:'human_required'});
  assert.equal((await a.finish(x.task)).batches,0);
  f.challenge=null;
  const b=f.make(), y=await b.start('other');
  await b.step(y.task);
  const doc=f.tabs.get('ext:fake:2').document;
  doc.querySelectorAll=sel=>sel.includes('captcha')?[{getClientRects:()=>[1]}]:[];
  assert.equal((await b.finish(y.task)).cleanupError,'human_required');
  assert.deepEqual(f.closed,[]);
});

test('short or oversized chunks never commit a partial batch and can be retried',async t=>{
  const f=fixture(t);
  f.views=[Array.from({length:201},(_,i)=>i)];
  const a=f.make(async(...args)=>{
    const r=await f.api(...args);
    const rows=r.data.value?.rows;
    if (rows?.[0].id==='100') rows.pop();
    return r;
  });
  const x=await a.start('demo');
  await assert.rejects(a.step(x.task),{code:'short_chunk'});
  assert.equal((await a.finish(x.task)).batches,0);
  const b=f.make(), y=await b.start('demo',true);
  f.size=270000;
  f.views=[[1]];
  await assert.rejects(b.step(y.task),{code:'row_exceeds_response_limit'});
  assert.equal((await b.finish(y.task)).batches,0);
  f.size=0;
  const z=await b.start('demo',true);
  assert.equal((await b.step(z.task)).unique,1);
  await b.finish(z.task);
});

test('pinned MCP instance refuses alias redirection before opening a tab or saving a checkpoint',async t=>{
  const f=fixture(t);
  f['pin-instance']=true;
  f.instance='demo1234';
  const tasks=f.make();
  fs.writeFileSync(path.join(f.workspace,'aliases.json'),JSON.stringify({demo1234:'different'}));
  await assert.rejects(tasks.start('demo'),{code:'instance_pin_mismatch'});
  assert.equal(f.tabs.size,0);
  assert.equal(fs.existsSync(path.join(f.workspace,'demo.data')),false);
  f.instance='abc';
  assert.throws(()=>f.make(),{code:'raw_instance_id_required'});
});

test('gateway resolves the original alias once and resume pins the resolved instance',async t=>{
  const f=fixture(t);
  const file=path.join(f.workspace,'aliases.json');
  const aliases={dev:'fake',fake:'else'};
  fs.writeFileSync(file,JSON.stringify(aliases));
  f.instance='dev';
  const a=f.make((method,route,body)=>{
    if (route==='/open-tab') {
      assert.equal(body.instanceId,'dev');
      body={...body,instanceId:aliases[body.instanceId]};
    }
    return f.api(method,route,body);
  });
  const x=await a.start('demo');
  await a.finish(x.task);
  assert.deepEqual(f.closed,['ext:fake:1']);
  fs.writeFileSync(file,JSON.stringify({dev:'else'}));
  await assert.rejects(a.start('demo',true),{code:'source_changed'});
});

test('CLI runner reports saved progress through step and reopen failures, then resumes without duplicates',async t=>{
  const f=fixture(t), flags={workspace:f.workspace,instance:f.instance,job:'demo'};
  const lines=[];
  const io={stdout:{write:line=>lines.push(JSON.parse(line))},stderr:{write:()=>{}}};
  let snaps=0;
  const fail={ok:false,data:{error:{code:'unreachable'}}};
  assert.equal(await runCollection('collect',flags,(method,route,body)=>
    route==='/snap' && ++snaps===3 ? fail : f.api(method,route,body),io),1);
  flags.resume=true;
  assert.equal(await runCollection('collect',flags,async()=>fail,io),1);
  for (const result of lines) {
    assert.equal(result.ok,false);
    assert.equal(result.reason,'unreachable');
    assert.equal(result.batches,1);
    assert.equal(result.unique,2);
  }
  assert.equal(await runCollection('collect',flags,f.api,io),0);
  assert.equal(lines.length,3);
  assert.equal(lines[2].complete,true);
  assert.equal(lines[2].unique,3);
  const last=JSON.parse(fs.readFileSync(path.join(f.workspace,'demo.data','000002.json'),'utf8'));
  assert.deepEqual(last.rows.map(r=>r.id),['3']);
});

test('disjoint scroll windows stop before committing even at end, resume can recover overlap',async t=>{
  const f=fixture(t), a=f.make();
  f.views=[[1,2],[4,5]];
  const x=await a.start('demo');
  await a.step(x.task);
  const gap=await a.step(x.task);
  assert.equal(gap.reason,'gap_suspected');
  assert.equal(gap.complete,false);
  assert.equal(gap.added,0);
  assert.equal(gap.unique,2);
  assert.equal((await a.finish(x.task)).batches,1);
  f.views=[[1,2],[2,3,4],[4,5]];
  const y=await a.start('demo',true);
  await a.step(y.task);
  await a.step(y.task);
  assert.equal((await a.step(y.task)).reason,'end');
  assert.equal((await a.finish(y.task)).unique,5);
});

test('explicit job errors, missing IDs and URL parameter changes fail closed',async t=>{
  const f=fixture(t), a=f.make();
  await assert.rejects(a.start('missing'),{code:'recipe_not_found'});
  await assert.rejects(a.start('demo',true),{code:'checkpoint_not_found'});
  const x=await a.start('demo');
  f.views=[[1,'',3]];
  await assert.rejects(a.step(x.task),{code:'missing_row_key'});
  assert.equal((await a.finish(x.task)).unique,0);
  await assert.rejects(a.start('demo'),{code:'job_exists_use_resume'});
  const y=await a.start('demo',true);
  f.tabs.get('ext:fake:2').location.href+='?account=other';
  await assert.rejects(a.step(y.task),{code:'page_changed'});
  assert.equal((await a.finish(y.task)).closed,false);
  assert.deepEqual(f.closed,['ext:fake:1']);
});

// A permanent footer already exists at the bottom. Moving the viewport alone
// does not change a single row. Only a scroll listener can load the next window.
function fixedFooter(f, {visibility='hidden', delivered=false, move=true, load=false}={}) {
  f.views=[[1,2]];
  const {document}=Array.from(f.tabs.values()).at(-1);
  document.visibilityState=visibility;
  const root=document.scrollingElement;
  root.scrollHeight=175;
  const events=[];
  document.addEventListener('scroll',event=>{
    events.push({trusted:event.isTrusted,bubbles:event.bubbles});
    if (load) f.views=[[2,3]];
  });
  root.scrollBy=()=>{
    if (move) root.scrollTop=75;
    if (delivered) document.dispatchEvent(new Event('scroll',{bubbles:true}));
  };
  return events;
}

test('only a hidden, moved viewport missing its scroll event gets one ordinary notification',async t=>{
  const f=fixture(t), a=f.make();
  for (const options of [{load:true},{load:true,delivered:true},{visibility:'visible'},{move:false}]) {
    const {task}=await a.start('demo',f.tabs.size>0);
    const events=fixedFooter(f,options);
    assert.equal((await a.step(task)).reason,'ready');
    const step=await a.step(task);
    assert.deepEqual(events,options.load?[{trusted:false,bubbles:true}]:[]);
    assert.equal(step.complete,!!options.load);
    if (options.load) {
      assert.equal(step.unique,3);
      assert.equal(step.reason,'end');
    }
    await a.finish(task);
  }
});

test('a fixed footer without new keys cannot prove completion even after notification',async t=>{
  const f=fixture(t), a=f.make(), {task}=await a.start('demo');
  const events=fixedFooter(f);
  await a.step(task);
  const last=await a.step(task);
  assert.deepEqual(last.movement,{before:0,after:75});
  assert.equal(last.reason,'stalled');
  assert.equal(last.complete,false);
  assert.equal(last.unique,2);
  assert.equal((await a.step(task)).reason,'stalled');
  assert.equal(events.length,1);
  await a.finish(task);
});

test('one-screen lists can finish directly, static scroll lists need a matching declared count',async t=>{
  for (const expectedTotal of [-1,1.5,'2',100001]) {
    assert.throws(()=>checkRecipe({...recipe,expectedTotal}),{code:'bad_expected_total'});
  }
  const f=fixture(t), a=f.make();
  f.views=[[1,2]];
  const one=await a.start('demo');
  assert.equal((await a.step(one.task)).reason,'end');
  await a.finish(one.task);
  for (const expectedTotal of [2,3]) {
    const job='static'+expectedTotal;
    fs.writeFileSync(path.join(f.workspace,job+'.json'),JSON.stringify({...recipe,expectedTotal}));
    const {task}=await a.start(job);
    fixedFooter(f);
    await a.step(task);
    const last=await a.step(task);
    assert.equal(last.reason,expectedTotal===2?'end':'total_mismatch');
    assert.equal(last.complete,expectedTotal===2);
    await a.finish(task);
  }
});
