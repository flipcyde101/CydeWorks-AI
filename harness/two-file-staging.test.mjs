import assert from 'node:assert/strict';
import {cp,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {terminalWorkspace} from './test-support/terminal-workspace.mjs';
import {createTwoFileStaging,validateTwoFileAction} from './two-file-staging.mjs';

test('the normal workspace exposes no staged model actions or page',async t=>{
  const {request}=await terminalWorkspace(t,{startImmediately:false});
  assert.equal(createTwoFileStaging({}),null);
  assert.equal((await request('/api/staging/two-file')).status,404);
  assert.equal((await request('/api/staging/two-file/start',{})).status,404);
  assert.equal((await request('/api/staging/two-file',undefined,{authenticated:false})).status,401);
  assert.equal((await request('/two-file')).status,404);
});

test('one approved fixed scope and the live generation are the only browser inputs',()=>{
  const scope={requestId:'browser-0123456789ab',approval:'b'.repeat(64),generation:'one-attempt'};
  const start={requestId:scope.requestId,approval:scope.approval,approved:true};
  assert.doesNotThrow(()=>validateTwoFileAction('start',start,scope));
  assert.doesNotThrow(()=>validateTwoFileAction('stop',{requestId:scope.requestId,generation:scope.generation},scope));
  for(const key of ['command','path','prompt','model','endpoint','provider','files','verdict'])
    assert.throws(()=>validateTwoFileAction('start',{...start,[key]:'replacement'},scope),{status:400});
  for(const body of [[],null,'run',{}, {...start,approved:1},{...start,approval:'old'},{...start,requestId:'another'}])
    assert.throws(()=>validateTwoFileAction('start',body,scope));
  for(const generation of ['',null,'other'])assert.throws(()=>validateTwoFileAction('stop',{requestId:scope.requestId,generation},scope),{status:409});
  assert.throws(()=>validateTwoFileAction('another-action',start,scope),{status:400});
});

test('enabled staging rechecks the current session on download and keeps every model action same-origin',async t=>{
  const previous=process.env.BFE_STAGING_RUNNER;
  process.env.BFE_STAGING_RUNNER='qualified-qwen-two-file';
  let preview;
  try {
    preview=await terminalWorkspace(t,{startImmediately:false,configure:async folder=>{
      await cp(new URL('./staging-web/',import.meta.url),join(folder,'staging-web'),{recursive:true});
      await writeFile(join(folder,'two-file-staging.mjs'),`
        export function createTwoFileStaging(){let decision=null;return {
          status:()=>({phase:'completed',decision}),act:action=>({action}),
          review:body=>({decision:decision=body.decision}),download:()=>'checked synthetic patch',close(){}
        }}`);
    }});
  } finally {if(previous===undefined)delete process.env.BFE_STAGING_RUNNER;else process.env.BFE_STAGING_RUNNER=previous;}
  const {request}=preview,path='/api/staging/two-file',download=path+'/download';
  assert.match(await (await request('/')).text(),/href="\/two-file"/);
  assert.equal((await request('/two-file')).status,200);
  assert.equal((await request(path,undefined,{authenticated:false})).status,401);
  assert.equal((await request(download)).status,405);
  assert.equal((await request(download,{}, {authenticated:false})).status,401);
  assert.equal((await request(download,{}, {originHeader:'http://example.invalid'})).status,403);
  assert.equal((await request(path+'/other',{})).status,404);
  assert.equal((await request(path+'/start')).status,405);
  assert.equal((await request(path+'/stop',{}, {originHeader:'http://example.invalid'})).status,403);
  assert.deepEqual(await (await request(path)).json(),{phase:'completed',decision:null});
  assert.deepEqual(await (await request(path+'/start',{})).json(),{action:'start'});
  assert.deepEqual(await (await request(path+'/stop',{})).json(),{action:'stop'});
  assert.equal((await request(download,{})).status,409);
  await request(path+'/review',{decision:'rejected'});
  assert.equal((await request(download,{})).status,409);
  await request(path+'/review',{decision:'accepted'});
  const allowed=await request(download,{});
  assert.equal(allowed.status,200);assert.equal(allowed.headers.get('content-type'),'application/octet-stream');
  assert.match(allowed.headers.get('content-disposition'),/measurement-limits\.patch/);
  assert.equal(await allowed.text(),'checked synthetic patch');
  assert.equal((await request('/api/session/lock',{})).status,200);
  assert.equal((await request(download,{})).status,401);
});

test('the staging page fetches initial state and conceals every protected field when locked',async()=>{
  const page=await readFile(new URL('./staging-web/page.js',import.meta.url),'utf8');
  const nodes=new Map(),calls=[];
  const element=id=>{
    if(!nodes.has(id))nodes.set(id,{hidden:false,checked:false,disabled:false,textContent:''});
    return nodes.get(id);
  };
  const result={requestId:'browser-123',approval:'reviewed',phase:'completed',baseRevision:'base',modelSha256:'model',
    route:'synthetic',request:'scope',files:[],passedCases:12,patch:'synthetic reviewed bytes',patchSha256:'digest'};
  await runInNewContext('(async()=>{'+page+'\n})()',{
    document:{getElementById:element,addEventListener(){}},setInterval(){},AbortSignal,
    fetch:async (path,options)=>{
      calls.push([path,options.method??'GET']);
      return {status:200,ok:true,json:async()=>path.endsWith('/lock')?{locked:true}:result};
    },
  });
  assert.deepEqual(calls,[['/api/staging/two-file','GET']]);
  assert.equal(element('task').hidden,false);assert.equal(element('result').hidden,false);
  assert.equal(element('lock-now').hidden,false);assert.equal(element('patch').textContent,result.patch);
  assert.equal(element('accept').hidden,false);assert.equal(element('save').hidden,true);
  element('consent').checked=true;
  await element('lock-now').onclick();
  assert.deepEqual(calls.at(-1),['/api/session/lock','POST']);
  assert.equal(element('lock').hidden,false);
  for(const id of ['task','result','stop','lock-now'])assert.equal(element(id).hidden,true,id);
  for(const id of ['scope','route','phase','activity','timing','checks','patch'])assert.equal(element(id).textContent,'',id);
  assert.equal(element('consent').checked,false);assert.equal(element('run').disabled,true);
});

test('staging conceals immediately even if Lock confirmation gets lost', async () => {
  const source = await readFile(new URL('./staging-web/page.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {hidden: false, checked: false, disabled: false, textContent: ''});
    return nodes.get(id);
  };
  let lost;
  const response = new Promise((_, reject) => { lost = reject; });
  const result = {requestId: 'one', approval: 'scope', phase: 'completed', baseRevision: 'base',
    modelSha256: 'model', route: 'synthetic', request: 'scope', files: [], passedCases: 12,
    patch: 'private sample', patchSha256: 'digest'};
  await runInNewContext('(async()=>{' + source + '\n})()', {
    document: {getElementById: element, addEventListener() {}}, setInterval() {}, AbortSignal,
    fetch(path) {
      if (path === '/api/session/lock') return response;
      return Promise.resolve({status: 200, ok: true, json: async () => result});
    },
  });
  const closing = element('lock-now').onclick();
  const concealedBeforeReply = element('task').hidden;
  lost(Error('Synthetic disconnect'));
  await closing;
  assert.equal(concealedBeforeReply, true);
  assert.equal(element('patch').textContent, '');
  assert.match(element('message').textContent, /could not confirm/);
});
