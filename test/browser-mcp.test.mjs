import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { BrowserSession } from '../lib/browser-mcp.mjs';
import { Collection } from '../lib/collection.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const spec = { url:'http://127.0.0.1:34567/example', marker:'#profile',
  identity:'#account', identitySha256:sha('测试身份'), read:{status:'#status'},
  buttons:{expand:{selector:'#expand',text:'展开',after:'#details'}}, fields:{title:'#title'} };
const click = tab => ({tab,button:'expand',confirm:true});

function element(innerText, props = {}) {
  return {
    innerText, tagName:'DIV', getClientRects:()=>[1], closest:()=>null,
    matches:()=>false, querySelector:()=>null, getAttribute:()=>null, ...props,
  };
}

function fixture(t, page = spec) {
  const root = fs.realpathSync(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(root,'uact-browser-test-'));
  const previous = process.env.UACT_RUNTIME_DIR;
  process.env.UACT_RUNTIME_DIR = workspace;
  t.after(() => {
    if (previous === undefined) delete process.env.UACT_RUNTIME_DIR;
    else process.env.UACT_RUNTIME_DIR = previous;
    assert.equal(path.dirname(workspace), path.resolve(root));
    assert.match(path.basename(workspace), /^uact-browser-test-[a-zA-Z0-9]{6}$/);
    assert.equal(fs.realpathSync(workspace), workspace);
    fs.rmSync(workspace,{recursive:true,force:true});
  });
  const file = path.join(workspace,'pages','demo.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file,JSON.stringify(page));
  const instance = 'mock01';
  const pending = path.join(workspace,'.pending-' + sha(JSON.stringify(instance)));
  const state = { workspace, file, pending, closed:[], contexts:[], clicks:0, calls:[] };
  const ok = data => ({ ok:true,data:{ok:true,...data} });
  function newTab() {
    const nodes = {
      '#profile':[element('profile')], '#account':[element('  测试身份  ')],
      '#status':[element('  ready  ')], '#private':[element('PRIVATE')],
      '#expand':[element('展开',{
        tagName:'BUTTON', type:'button', getAttribute:k=>k==='type'?'button':null,
        click(){
          state.clicks++;
          state.lockedAtDispatch = fs.existsSync(pending);
          if (state.onClick) state.onClick(nodes);
          else nodes['#details'] = [element('shown')];
        },
      })],
    };
    const field = state.field ?? '#title';
    nodes[field] = [element('',{
      tagName:'INPUT',type:'text',value:'',
      dispatchEvent() {
        state.inputs = (state.inputs ?? 0) + 1;
        state.lockedAtDispatch = fs.existsSync(pending);
        if (state.dropInput) this.value = '';
      },
    })];
    nodes['[id]'] = Object.entries(nodes).map(([key,[el]])=>{
      const attr = el.getAttribute;
      el.getAttribute = k=>k === 'id' ? key.slice(1) : attr(k);
      return el;
    });
    const document = { readyState:'complete', title:'PRIVATE',
      getElementById:id=>nodes['#'+id]?.[0] ?? null,
      querySelectorAll:s=>s.startsWith('input[type=password]') ? state.captcha ? [element('test')] : [] : nodes[s] ?? [],
      scrollingElement:{clientHeight:200, scrollTop:0, scrollBy({top}) { this.scrollTop += top; }},
    };
    const context = vm.createContext({ document, crypto:webcrypto, TextEncoder, Event, location:new URL(spec.url),
      getComputedStyle:()=>({visibility:'visible',display:'block',opacity:'1'}) });
    const tab = { nodes, context };
    state.contexts.push(tab);
    return tab;
  }
  async function api(method,route,body) {
    assert.equal(method,'POST');
    state.calls.push(route);
    if (route === '/open-tab') {
      assert.deepEqual(body,{instanceId:instance,requireInstanceId:true,active:false,url:spec.url});
      newTab();
      return ok({target:state.target ?? 'ext:mock01:' + state.contexts.length});
    }
    const target = body.target;
    assert.match(target,/^ext:mock01:\d+$/);
    const tab = state.contexts[Number(target.split(':')[2])-1];
    if (route === '/snap') return ok({target,challengeHint:state.challenge});
    if (route === '/close-tab') { state.closed.push(target); return ok({target,closed:!state.refuseClose}); }
    assert.equal(route,'/eval');
    assert.equal(body.isolated,true);
    if (state.deny) return {ok:false,data:{ok:false,error:{code:state.deny,message:'PRIVATE'}}};
    const value = await vm.runInContext(body.expression,tab.context,{timeout:1000});
    if (state.lost && state.clicks) throw new Error('PRIVATE');
    return ok({target:state.wrongTarget?'ext:mock01:99':target,isolated:!state.main,truncated:state.truncated,
      value:JSON.parse(JSON.stringify(value))});
  }
  state.tasks = new Collection({ instance,workspace,'pin-instance':true },api);
  state.session = new BrowserSession(state.tasks,{});
  state.open = async (s=state.session) => (await s.invoke('uact_open',{page:'demo'})).tab;
  return state;
}

test('opaque connection handles, restricted snapshot, scroll, close and EOF',async t=>{
  const f=fixture(t), s=f.session, tab=await f.open(), second=await f.open();
  assert.notEqual(tab,second);
  assert.doesNotMatch(tab,/mock01|ext:/);
  await assert.rejects(new BrowserSession(f.tasks).invoke('uact_close',{tab}),{code:'unknown_tab'});
  await assert.rejects(s.invoke('uact_close',{tab:'ext:mock01:1'}),{code:'unknown_tab'});
  assert.deepEqual(await s.invoke('uact_snapshot',{tab}),{read:{status:'ready'}});
  assert.deepEqual(await s.invoke('uact_scroll',{tab,deltaY:300}),{before:0,after:300});
  for(const deltaY of [0,1.5,-2001]) await assert.rejects(s.invoke('uact_scroll',{tab,deltaY}));
  assert.deepEqual(await s.invoke('uact_close',{tab}),{closed:true});
  await assert.rejects(s.invoke('uact_close',{tab}),{code:'unknown_tab'});
  await s.finishAll();
  assert.deepEqual(f.closed,['ext:mock01:1','ext:mock01:2']);
  await assert.rejects(f.open(),{code:'session_closed'});
});

test('reject raw input, unsafe specs, device names, links and shadowed instance before open',async t=>{
  const f=fixture(t);
  for(const page of ['../demo','com1','aux','Demo','file:///demo','x'.repeat(49)])
    await assert.rejects(f.session.invoke('uact_open',{page}));
  await assert.rejects(f.session.invoke('uact_open',{page:'demo',url:'PRIVATE'}));
  for(const patch of [
    ...['file:///tmp','http://localhost:9223','https://sub.gemini.google.com./','https://bard.google.com/',
      Object.assign(new URL('https://localhost/'), {username:'example', password:'invalid'}).href,'javascript:1'].map(url=>({url})),
    {script:'PRIVATE'},{marker:'div'},{read:{nul:'#status'}},{read:{status:'body *'}},
    {buttons:{expand:{selector:'#expand',text:'展开'}}},{identitySha256:'bad'},
    {files:{sample:{filename:'../file',selector:'#upload'}}},{fields:{title:'textarea'}},
  ]){
    fs.writeFileSync(f.file,JSON.stringify({...spec,...patch}));
    await assert.rejects(f.open());
  }
  fs.writeFileSync(f.file,JSON.stringify(spec));
  const link=path.join(f.workspace,'extra');
  fs.linkSync(f.file,link);
  await assert.rejects(f.open(),{code:'invalid_page'});
  fs.unlinkSync(link);
  fs.writeFileSync(path.join(f.workspace,'aliases.json'),JSON.stringify({mock01:'changed'}));
  await assert.rejects(f.open(),{code:'instance_pin_mismatch'});
  assert.deepEqual(f.calls,[]);
});

test('wrong, ambiguous or already owned target never becomes a handle',async t=>{
  const f=fixture(t);
  for(const target of ['ext:other:2','ext:mock01:0','ext:mock01:01','win:123:456','ext:mock01:3 ']){
    f.target=target;await assert.rejects(f.open(),{code:'instance_mismatch'});
  }
  f.target='ext:mock01:9';
  f.tasks.jobs.set('existing',{target:f.target});
  await assert.rejects(f.open(),{code:'target_busy'});
  assert.ok(f.calls.every(x=>x==='/open-tab'));
});

test('changed URL, same-URL reload, identity, marker, challenge and human control preserve tabs',async t=>{
  const f=fixture(t);
  for(const change of [
    p=>{p.context.location.href+='?changed'}, p=>{p.context.document={...p.context.document}},
    p=>{p.nodes['#account'][0].innerText='other'},p=>{p.nodes['#profile']=[element('new')]},
    ()=>{f.challenge={vendor:'PRIVATE'}},()=>{f.captcha=true},()=>{f.deny='user_in_control'},
  ]){
    const tab=await f.open();change(f.contexts.at(-1));
    await assert.rejects(f.session.invoke('uact_click',click(tab)),e=>!e.message.includes('PRIVATE'));
    f.challenge=f.captcha=f.deny=undefined;
    await assert.rejects(f.session.invoke('uact_snapshot',{tab}),{code:'unknown_tab'});
  }
  await f.session.finishAll();
  assert.equal(f.clicks,0);assert.deepEqual(f.closed,[]);
});

test('unverified or private responses fail closed; recipe change prevents cleanup',async t=>{
  const f=fixture(t), tab=await f.open();
  for(const k of ['main','truncated','deny']){
    f[k]=k==='deny'?'PRIVATE':true;
    await assert.rejects(f.session.invoke('uact_snapshot',{tab}),e=>!String(e).includes('PRIVATE'));
    delete f[k];
  }
  f.wrongTarget=true;
  await assert.rejects(f.session.invoke('uact_snapshot',{tab}),{code:'target_mismatch'});
  f.wrongTarget=false;
  await f.open();
  fs.writeFileSync(f.file,JSON.stringify({...spec,read:{status:'#private'}}));
  await f.session.finishAll();
  assert.deepEqual(f.closed,[]);
});

test('read-only page without identity cannot write even with confirmation',async t=>{
  const f=fixture(t,{url:spec.url,marker:spec.marker,buttons:spec.buttons});
  const tab=await f.open();
  assert.deepEqual(await f.session.invoke('uact_snapshot',{tab}),{read:{}});
  await assert.rejects(f.session.invoke('uact_click',click(tab)),{code:'identity_required'});
  await assert.rejects(f.session.invoke('uact_fill',{tab,field:'title',value:'x',confirm:true}),{code:'identity_required'});
  assert.equal(f.clicks,0);assert.equal(fs.existsSync(f.pending),false);
});

test('verified button requires explicit consent and stable new result, never clicks twice',async t=>{
  const f=fixture(t), tab=await f.open();
  await assert.rejects(f.session.invoke('uact_click',{tab,button:'expand'}),{code:'confirmation_required'});
  await assert.rejects(f.session.invoke('uact_click',{...click(tab),target:'ext:mock01:9'}));
  const first=f.session.invoke('uact_click',click(tab));
  await assert.rejects(f.session.invoke('uact_click',click(tab)),{code:'tab_busy'});
  assert.deepEqual(await first,{clicked:true,verified:true});
  assert.ok(f.lockedAtDispatch);assert.equal(fs.existsSync(f.pending),false);
  delete f.contexts[0].nodes['#details'];
  await assert.rejects(f.session.invoke('uact_click',click(tab)),{code:'already_applied'});
  assert.equal(f.clicks,1);
});

test('button must match selector, type, text, link guard and absent postcondition',async t=>{
  const f=fixture(t);
  for(const change of [
    (b,n)=>{n['#expand'].push(b)}, b=>{b.type='submit'}, b=>{b.getAttribute=()=>null},
    b=>{b.innerText='different'}, b=>{b.closest=s=>s.startsWith('a,')?{}:null},
    (b,n)=>{n['#details']=[element('old')]},
  ]){
    const tab=await f.open(), n=f.contexts.at(-1).nodes;
    change(n['#expand'][0],n);
    await assert.rejects(f.session.invoke('uact_click',click(tab)));
    assert.equal(fs.existsSync(f.pending),false);
  }
  assert.equal(f.clicks,0);
});

test('flow UI change before writing keeps the same handle for match, repair and EOF cleanup',async t=>{
  const plan={...spec,flows:{draft:{fields:['title']}}};
  const f=fixture(t,plan),s=f.session;
  const flow=(tab,action,extra={})=>s.invoke('uact_flow',{tab,action,...extra});
  const old=await f.open();
  const write={name:'draft',confirm:true,values:{title:'test'}};
  assert.equal((await flow(old,'learn',write)).verified,'field_values');
  assert.equal(f.inputs,1);
  assert.ok(f.lockedAtDispatch);
  assert.equal(fs.existsSync(f.pending),false);
  await s.invoke('uact_close',{tab:old});

  f.field='#headline';
  fs.writeFileSync(f.file,JSON.stringify({...plan,fields:{title:f.field}}));
  const tab=await f.open();
  await assert.rejects(flow(tab,'run',write),{code:'ui_changed'});
  assert.equal(fs.existsSync(f.pending),false);
  assert.deepEqual((await flow(tab,'match')).matches,[]);
  const result=await flow(tab,'repair',{name:'draft'});
  assert.equal(result.name,'draft-v2');
  assert.equal(result.filled,0);
  assert.equal((await flow(tab,'match')).suggestion,'draft-v2');
  assert.equal(f.inputs,1);
  assert.equal(f.contexts.at(-1).nodes[f.field][0].value,'');
  await s.finishAll();
  assert.deepEqual(f.closed,['ext:mock01:1','ext:mock01:2']);
});

test('changed control still allows explicit close, but changed page anchor does not',async t=>{
  const f=fixture(t), tab=await f.open();
  delete f.contexts[0].nodes['#expand'];
  await assert.rejects(f.session.invoke('uact_click',click(tab)),{code:'ui_changed'});
  assert.equal((await f.session.invoke('uact_close',{tab})).closed,true);
  const next=await f.open();
  delete f.contexts[1].nodes['#profile'];
  await assert.rejects(f.session.invoke('uact_close',{tab:next}),{code:'page_changed'});
  await f.session.finishAll();
  assert.deepEqual(f.closed,['ext:mock01:1']);
});

test('unverified delegated field write preserves both the root lock and the tab',async t=>{
  const f=fixture(t),tab=await f.open();
  f.dropInput=true;
  await assert.rejects(f.session.invoke('uact_fill',{tab,field:'title',value:'test',confirm:true}),
    {code:'outcome_unknown'});
  assert.equal(f.inputs,1);
  assert.ok(f.lockedAtDispatch && fs.existsSync(f.pending));
  await f.session.finishAll();
  assert.deepEqual(f.closed,[]);
});

for(const mode of ['missing_result','lost_response','changed_account']){
  test(mode+' after dispatch preserves the root lock across sessions and action types',async t=>{
    const f=fixture(t),tab=await f.open();
    if(mode==='missing_result') f.onClick=()=>{};
    if(mode==='lost_response') f.lost=true;
    if(mode==='changed_account') f.onClick=n=>{n['#account'][0].innerText='other'};
    await assert.rejects(f.session.invoke('uact_click',click(tab)),{code:'outcome_unknown'});
    f.lost=false;
    const pending=fs.readFileSync(f.pending,'utf8');
    const other=new BrowserSession(f.tasks), fresh=await f.open(other);
    await assert.rejects(other.invoke('uact_fill',{tab:fresh,field:'title',value:'test',confirm:true}),{code:'outcome_unknown'});
    assert.equal(fs.readFileSync(f.pending,'utf8'),pending);
    await f.session.finishAll();
    assert.deepEqual(f.closed,[]);assert.equal(f.clicks,1);
  });
}
