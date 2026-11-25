import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import test from 'node:test';

test('a clean fixture launch serves the experience UI without requiring an access file', {timeout:15000}, async t => {
  const child=spawn(process.execPath,['start.mjs','--demo'],{
    cwd:new URL('./',import.meta.url),env:{...process.env,BFE_PORT:'0',BFE_TEST_MEMORY:'0',BFE_STAGING_RUNNER:'qualified-qwen-two-file'},
    windowsHide:true,stdio:['ignore','pipe','pipe'],
  });
  t.after(async()=>{if(child.exitCode===null && child.signalCode===null){const done=once(child,'exit');child.kill();await done;}});
  let error='';
  child.stderr.on('data',chunk=>{error+=chunk;});
  const url=await new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('exit',code=>reject(Error('Demo exited '+code+' '+error)));
    child.stdout.on('data',chunk=>{
      const found=/http:\/\/127\.0\.0\.1:\d+/.exec(chunk.toString());
      if(found)resolve(found[0]);
    });
  });
  const index=await (await fetch(url)).text();
  assert.match(index,/name="cydeworks-adapter" content="demo"/);
  const build=await (await fetch(url+'/api/build')).json();
  assert.equal(build.uiMode,'experience');
  assert.equal(build.profile,'fixture');
  assert.equal(build.receiptExportVersion,2);
  assert.match(build.uiSha256,/^[a-f0-9]{64}$/);
  assert.match(build.buildSha256,/^[a-f0-9]{64}$/);
  for(const path of ['/api/models','/api/staging/two-file','/api/tasks'])assert.equal((await fetch(url+path)).status,404);
});
