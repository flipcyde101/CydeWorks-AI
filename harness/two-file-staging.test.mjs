import assert from 'node:assert/strict';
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
