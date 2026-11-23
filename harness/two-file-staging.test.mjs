import assert from 'node:assert/strict';
import {cp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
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
        export function createTwoFileStaging(){return {
          status:()=>({phase:'completed'}),act:action=>({action}),download:()=>'checked synthetic patch',close(){}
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
  assert.deepEqual(await (await request(path)).json(),{phase:'completed'});
  assert.deepEqual(await (await request(path+'/start',{})).json(),{action:'start'});
  assert.deepEqual(await (await request(path+'/stop',{})).json(),{action:'stop'});
  const allowed=await request(download,{});
  assert.equal(allowed.status,200);assert.equal(allowed.headers.get('content-type'),'application/octet-stream');
  assert.match(allowed.headers.get('content-disposition'),/measurement-limits\.patch/);
  assert.equal(await allowed.text(),'checked synthetic patch');
  assert.equal((await request('/api/session/lock',{})).status,200);
  assert.equal((await request(download,{})).status,401);
});
