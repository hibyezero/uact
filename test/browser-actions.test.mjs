import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runBrowserAction, validateActions } from '../lib/browser-actions.mjs';
import { validateUploadFiles } from '../lib/config.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const value = '私有标题-本地模拟';
const upload = {file:'sample',confirm:true};
const fill = {field:'title',value,confirm:true};
const learn = {action:'learn',name:'draft',values:{title:value},confirm:true};
const run = {...learn,action:'run'};
const repair = {action:'repair',name:'draft'};
const match = {action:'match'};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'actions-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const uploadDir = path.join(root,'uploads'), workspace = path.join(root,'ws');
  fs.mkdirSync(uploadDir);
  fs.mkdirSync(workspace);
  const file = path.join(uploadDir,'sample.txt');
  const content = Buffer.from('mock bytes');
  fs.writeFileSync(file,content);
  const spec = {
    url:'https://example.org/profile', marker:'#profile-page', identity:'#account',
    identitySha256:sha('测试甲'), fields:{title:'#title'}, uploadAllowed:true,
    files:{sample:{selector:'#attachment',filename:'sample.txt',size:content.length,sha256:sha(content)}},
    flows:{draft:{fields:['title']}},
  };
  const state = {spec,root,uploadDir,workspace,file,log:[],marks:0,events:0,uploads:0};
  function element(id, tagName='DIV', type='', innerText='') {
    return {id,tagName,type,innerText,value:'',maxLength:-1,files:[],
      getAttribute(k) {return k==='id'?this.id:k==='type'?type:null;},
      getClientRects:()=>[{}],closest:()=>null,matches:()=>false,
      dispatchEvent(event) {assert.equal(event.type,'input');state.events++;state.onInput?.();}};
  }
  const account=element('account','SPAN','',' 测试甲 '), title=element('title','INPUT','text');
  const attachment=element('attachment','INPUT','file');
  const nodes=[element('profile-page'),account,title,element('other','INPUT','text'),attachment];
  const document={readyState:'complete',getElementById:id=>nodes.find(n=>n.id===id),
    querySelectorAll(s) {
      if (s.includes('captcha')) return state.challenge?[account]:[];
      if (s==='[id]') return nodes;
      if (s.startsWith('#')) return nodes.filter(n=>'#'+n.id===s);
      throw new Error('unexpected selector');
    }};
  const page=vm.createContext({document,location:new URL(spec.url),crypto:webcrypto,TextEncoder,Event,
    getComputedStyle:()=>({visibility:'visible',opacity:'1',display:'block'})});
  const target='ext:offline:8';
  const ctx={spec,uploadDir,workspace,target,page:'profile',
    guard:async()=>{state.log.push('guard');state.onGuard?.();},
    markWrite:()=>{state.marks++;state.log.push('mark');},
    async api(method,route,body) {
      state.log.push(route);
      assert.equal(method,'POST');
      assert.equal(body.target,target);
      const ok=extra=>({ok:true,data:{ok:true,target,...extra}});
      if (route==='/upload') {
        state.uploads++;
        assert.deepEqual(body,{target,selector:'#attachment',files:[file]});
        assert.equal(validateUploadFiles(body.files,{UACT_UPLOAD_ROOTS:state.denied?workspace:uploadDir}).ok,!state.denied);
        if (state.denied) return {ok:false,data:{error:{code:'upload_path_denied',message:file}}};
        if (state.fail) throw Object.assign(new Error(file),{code:'SECRET_' + file});
        attachment.files=[{name:'sample.txt',size:state.wrongSize?1:content.length}];
        return ok({mode:'direct_input',files:[file]});
      }
      assert.equal(route,'/eval');
      assert.equal(body.isolated,true);
      const result=await vm.runInContext(body.expression,page,{timeout:1500});
      return ok({isolated:true,value:result});
    }};
  const invoke=(name,args)=>runBrowserAction(name,{tab:'opaque',...args},ctx);
  return Object.assign(state,{ctx,account,title,attachment,nodes,page,invoke,
    flow:args=>invoke('uact_flow',args),fill:args=>invoke('uact_fill',args || fill),
    upload:args=>invoke('uact_upload',args || upload)});
}

test('invalid input length or line breaks are rejected before marking a write',async t=>{
  const f=fixture(t);
  f.title.maxLength=2;
  await assert.rejects(f.fill(),{code:'invalid_parameter'});
  await assert.rejects(f.flow(learn),{code:'invalid_parameter'});
  f.title.maxLength=-1;
  await assert.rejects(f.fill({...fill,value:'a\nb'}),{code:'invalid_parameter'});
  assert.equal(f.events,0);
  assert.equal(f.marks,0);
  assert.equal((await f.fill()).verified,'field_values');
  assert.equal(f.marks,1);
});

test('strict action aliases, selectors, template references and file metadata',t=>{
  const {spec}=fixture(t);
  validateActions({});
  validateActions(spec);
  const file=spec.files.sample;
  for (const fields of [null,[],{con:'#x'},{bad:'[value="private"]'},{title:'#a,#b'},{'../x':'#ok'}])
    assert.throws(()=>validateActions({fields}));
  for (const fields of [[],['unknown'],['title','title'],'title'])
    assert.throws(()=>validateActions({...spec,flows:{draft:{fields}}}));
  for (const filename of ['../bad','a/b','a\\b','C:bad','x:stream','con.txt','nul','foo.','foo ','..',''])
    assert.throws(()=>validateActions({files:{x:{...file,filename}}}));
  for (const patch of [{size:undefined},{size:-1},{size:1.5},{sha256:'A'.repeat(64)},{trigger:'#button'}])
    assert.throws(()=>validateActions({files:{sample:{...file,...patch}}}));
  assert.throws(()=>validateActions({uploadAllowed:1}));
});

test('unknown arguments, missing confirmation, unauthorized aliases or unpinned identity never dispatch',async t=>{
  const f=fixture(t);
  await assert.rejects(f.fill({...fill,selector:'#other'}));
  await assert.rejects(f.fill({...fill,field:'other'}));
  await assert.rejects(f.upload({...upload,path:f.file}));
  await assert.rejects(f.upload({...upload,trigger:'#title'}));
  await assert.rejects(f.flow({...learn,name:'draft-v2'}));
  await assert.rejects(f.flow({...repair,values:learn.values}));
  await assert.rejects(f.flow({...run,confirm:false}),{code:'confirmation_required'});
  await assert.rejects(f.fill({...fill,confirm:'true'}),{code:'confirmation_required'});
  await assert.rejects(f.upload({file:'sample'}),{code:'confirmation_required'});
  f.spec.uploadAllowed=false;
  await assert.rejects(f.upload(),{code:'upload_disabled'});
  delete f.spec.identitySha256;
  await assert.rejects(f.flow(learn),{code:'identity_required'});
  await assert.rejects(f.fill(),{code:'identity_required'});
  assert.deepEqual(f.log,[]);
});

test('transient fill uses session guard and marker, rechecks after input with no plaintext or archive',async t=>{
  const f=fixture(t);
  const pending='.pending-'+sha(JSON.stringify('offline'));
  fs.writeFileSync(path.join(f.workspace,pending),'pending');
  const result=await f.fill();
  assert.equal(result.verified,'field_values');
  assert.equal(f.title.value,value);
  assert.equal(f.events,1);
  assert.equal(f.marks,1);
  assert.deepEqual(f.log,['guard','/eval','guard','mark','/eval','guard','/eval','guard']);
  assert.deepEqual(fs.readdirSync(f.workspace),[pending]);
  assert.ok(!JSON.stringify(result).includes(value));
  assert.equal((await f.flow(match)).locked,true);
  assert.deepEqual(fs.readdirSync(f.workspace),[pending]);
});

test('changed account, URL, challenge, sensitive input and duplicate element fail before marking',async t=>{
  const f=fixture(t);
  f.account.innerText='测试乙';
  await assert.rejects(f.fill(),{code:'identity_changed'});
  f.account.innerText='测试甲';
  f.page.location.search='?other';
  await assert.rejects(f.fill(),{code:'page_changed'});
  f.page.location.search='';
  f.challenge=true;
  await assert.rejects(f.fill(),{code:'human_required'});
  f.challenge=false;
  f.title.type='password';
  await assert.rejects(f.fill(),{code:'unsafe_field'});
  f.title.type='text';
  f.nodes.push(f.title);
  await assert.rejects(f.fill(),{code:'ambiguous_element'});
  assert.equal(f.events,0);
  assert.equal(f.marks,0);
});

test('post-write uncertainty is marked, never retried, and rejected learn never publishes',async t=>{
  const f=fixture(t);
  f.onInput=()=>{f.title.value='changed';};
  await assert.rejects(f.flow(learn),{code:'value_not_retained'});
  assert.equal(f.events,1);
  assert.equal(f.marks,1);
  assert.equal(f.log.at(-1),'guard');
  assert.deepEqual(fs.readdirSync(path.join(f.workspace,'flows','profile')),[]);
});

test('flow archive binds current mapping, withdrawn fields cannot replay, repair is read-only and versioned',async t=>{
  const f=fixture(t);
  assert.deepEqual((await f.flow(match)).matches,[]);
  assert.deepEqual(fs.readdirSync(f.workspace),[]);
  assert.equal((await f.flow(learn)).saved,true);
  const dir=path.join(f.workspace,'flows','profile');
  const old=fs.readFileSync(path.join(dir,'draft.flow.json'),'utf8');
  for (const raw of [value,'测试甲','title','example.org']) assert.ok(!old.includes(raw));
  assert.equal((await f.flow(match)).suggestion,'draft');
  assert.equal(f.marks,1);
  f.spec.fields.title='#other';
  assert.deepEqual((await f.flow(match)).matches,[]);
  await assert.rejects(f.flow(run),{code:'ui_changed'});
  const v2=await f.flow(repair);
  assert.equal(v2.name,'draft-v2');
  assert.equal(f.events,1);
  assert.equal(f.marks,1);
  assert.equal(fs.readFileSync(path.join(dir,'draft.flow.json'),'utf8'),old);
  assert.deepEqual((await f.flow(match)).matches,['draft-v2']);
  const result=await f.flow({...run,name:v2.name,values:{title:'新版'}});
  assert.equal(result.filled,1);
  assert.equal(f.nodes[3].value,'新版');
  delete f.spec.flows.draft;
  await assert.rejects(f.flow({...run,name:v2.name}),{code:'unknown_flow'});
  assert.deepEqual((await f.flow(match)).matches,[]);
  assert.equal(f.events,2);
});

test('upload uses direct file input, verifies selection and never echoes a path',async t=>{
  const f=fixture(t);
  const selected=await f.upload();
  assert.equal(selected.verified,'file_selected');
  assert.deepEqual(f.log,['guard','/eval','guard','mark','/upload','/eval','guard']);
  assert.ok(!JSON.stringify(selected).includes(f.root));
  await assert.rejects(f.upload(),{code:'unsafe_upload_target'});
  assert.equal(f.uploads,1);
});

test('changed bytes, hard links, wrong size, wrong input and missing upload root never dispatch',async t=>{
  const f=fixture(t);
  f.ctx.uploadDir=null;
  await assert.rejects(f.upload(),{code:'upload_disabled'});
  f.ctx.uploadDir=f.uploadDir;
  f.attachment.type='text';
  await assert.rejects(f.upload(),{code:'unsafe_upload_target'});
  f.attachment.type='file';
  f.spec.files.sample.size++;
  await assert.rejects(f.upload(),{code:'unsafe_file'});
  f.spec.files.sample.size--;
  fs.writeFileSync(f.file,'mock BYTEs');
  await assert.rejects(f.upload(),{code:'file_changed'});
  fs.writeFileSync(f.file,'mock bytes');
  fs.linkSync(f.file,path.join(f.root,'second.txt'));
  await assert.rejects(f.upload(),{code:'unsafe_file'});
  assert.equal(f.uploads,0);
  assert.equal(f.marks,0);
});

test('linked upload and flow directories cannot escape their configured roots',async t=>{
  const f=fixture(t);
  const link=path.join(f.root,'linked');
  const type=process.platform==='win32'?'junction':'dir';
  fs.symlinkSync(f.uploadDir,link,type);
  f.ctx.uploadDir=link;
  await assert.rejects(f.upload(),{code:'unsafe_upload_directory'});
  fs.symlinkSync(f.uploadDir,path.join(f.workspace,'flows'),type);
  await assert.rejects(f.flow(learn),{code:'unsafe_flow_directory'});
  assert.equal(f.marks,0);
});

test('same-size file replacement during the final guard stops before dispatch',async t=>{
  const f=fixture(t);
  let guards=0;
  f.onGuard=()=>{
    if (++guards===2) {
      fs.renameSync(f.file,path.join(f.root,'original.txt'));
      fs.writeFileSync(f.file,'mock BYTEs');
    }
  };
  await assert.rejects(f.upload(),{code:'file_changed'});
  assert.equal(f.marks,0);
  assert.equal(f.uploads,0);
});

test('failed ownership check just before a fill never marks or dispatches',async t=>{
  const f=fixture(t);
  let guards=0;
  f.onGuard=()=>{
    if (++guards===2) throw Object.assign(new Error('private'),{code:'user_in_control'});
  };
  await assert.rejects(f.fill(),{code:'user_in_control',message:'user_in_control'});
  assert.equal(f.marks,0);
  assert.equal(f.events,0);
});

for (const mode of ['wrongSize','denied','fail']) test('upload '+mode+' keeps write marked, no retry or gateway details',async t=>{
  const f=fixture(t);
  f[mode]=true;
  await assert.rejects(f.upload(),e=>/^[a-z_]+$/.test(e.code) && !e.message.includes(f.root));
  assert.equal(f.marks,1);
  assert.equal(f.uploads,1);
  assert.equal(f.log.at(-1),'guard');
});
