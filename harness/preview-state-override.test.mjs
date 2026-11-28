import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const source=fileURLToPath(new URL('./',import.meta.url));
const parent=fileURLToPath(new URL('../work/',import.meta.url));

async function boot(t,state,shouldStart=true) {
  const child=spawn(process.execPath,['start.mjs'],{
    cwd:source,windowsHide:true,stdio:['ignore','pipe','pipe','ipc'],
    env:{...process.env,BFE_UI:'experience',BFE_PORT:'0',BFE_DESKTOP_BOOTSTRAP:'1',BFE_WORKSPACE_STATE_DIR:state},
  });
  child.stderr.resume();
  child.stdout.resume();
  const ended=once(child,'exit');
  const stop=async()=>{
    if(child.connected)child.disconnect();
    const timer=setTimeout(()=>child.kill('SIGKILL'),4000);
    try {return await ended;} finally {clearTimeout(timer);}
  };
  t.after(stop);
  const signal=AbortSignal.timeout(6000);
  if(!shouldStart) {
    const state=await Promise.race([once(child,'message',{signal}).then(()=>null),ended]);
    assert.equal(state?.[0],1);
    return;
  }
  const [ready]=await Promise.race([once(child,'message',{signal}),ended.then(()=>{throw Error('Preview exited before ready.');})]);
  assert.equal(ready.type,'bfe-desktop-ready');
  const origin='http://127.0.0.1:'+ready.port;
  return {origin,stop};
}

async function request(origin,path,body,cookie) {
  return fetch(origin+path,{method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(4000),
    headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
}

test('the preview reuses a saved workspace key and task store without regenerating either after restart',
  {timeout:20000},async t=>{
    await mkdir(parent,{recursive:true});
    const state=await mkdtemp(join(parent,'preview-state-'));
    t.after(()=>rm(state,{recursive:true,force:true}));
    const key='b'.repeat(64);
    await boot(t,state,false);
    await writeFile(join(state,'access.key'),key,{flag:'wx'});
    await writeFile(join(state,'workspace.sqlite'),'',{flag:'wx'});
    const first=await boot(t,state);
    assert.equal((await request(first.origin,'/api/tasks')).status,401);
    const signed=await request(first.origin,'/api/session',{key});
    assert.equal(signed.status,200);
    const cookie=signed.headers.get('set-cookie').split(';')[0];
    const created=await request(first.origin,'/api/tasks',
      {kind:'brief',title:'Preview restart',request:'Summarize this note',source:'A saved synthetic source'},cookie);
    assert.equal(created.status,201);
    const id=(await created.json()).id;
    assert.equal((await first.stop())[0],0);
    assert.equal(await readFile(join(state,'access.key'),'utf8'),key);
    const second=await boot(t,state);
    assert.equal((await request(second.origin,'/api/tasks/'+id,undefined,cookie)).status,401);
    const renewed=await request(second.origin,'/api/session',{key});
    const after=await request(second.origin,'/api/tasks/'+id,undefined,renewed.headers.get('set-cookie').split(';')[0]);
    assert.equal(after.status,200);
    assert.equal((await after.json()).id,id);
    assert.equal(await readFile(join(state,'access.key'),'utf8'),key);
    assert.equal((await second.stop())[0],0);
  });
