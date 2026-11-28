import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const source=fileURLToPath(new URL('./',import.meta.url));
const parent=fileURLToPath(new URL('../work/',import.meta.url));

async function boot(t,state,shouldStart=true,extraEnv={}) {
  const child=spawn(process.execPath,['start.mjs'],{
    cwd:source,windowsHide:true,stdio:['ignore','pipe','pipe','ipc'],
    env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,
      BFE_UI:'experience',BFE_PORT:'0',BFE_DESKTOP_BOOTSTRAP:'1',BFE_WORKSPACE_STATE_DIR:state,...extraEnv},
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

test('an existing legacy task survives upgrade and the workspace refuses a concurrent owner',
  {timeout:20000},async t=>{
    await mkdir(parent,{recursive:true});
    const state=await mkdtemp(join(parent,'preview-legacy-'));
    t.after(()=>rm(state,{recursive:true,force:true}));
    const key='c'.repeat(64);
    const id='cb9b06c8-bafb-4d9c-b53a-30c76b314887';
    const legacy={
      id,version:1,status:'accepted',kind:'brief',title:'Legacy task',request:'Summarize',
      source:'Synthetic older data',filename:null,expected:null,
      sourceHash:createHash('sha256').update('Synthetic older data').digest('hex'),
      model:null,attempts:[],events:[{seq:1,at:'2026-01-01T00:00:00.000Z',event:'task.created'}],
    };
    await writeFile(join(state,'access.key'),key);
    const db=new DatabaseSync(join(state,'workspace.sqlite'));
    db.exec(\`CREATE TABLE tasks (id TEXT PRIMARY KEY, updated TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE task_draft_copies (request_id TEXT PRIMARY KEY,source_id TEXT NOT NULL,source_version INTEGER NOT NULL,draft_id TEXT NOT NULL);
      CREATE TABLE task_removal_audit (id INTEGER PRIMARY KEY, reference TEXT NOT NULL, removed_at TEXT NOT NULL, scope TEXT NOT NULL)\`);
    db.prepare('INSERT INTO tasks VALUES (?,?,?)').run(id,'2026-01-01T00:00:00.000Z',JSON.stringify(legacy));
    db.close();
    const first=await boot(t,state);
    const signed=await request(first.origin,'/api/session',{key});
    const cookie=signed.headers.get('set-cookie').split(';')[0];
    const before=await request(first.origin,'/api/tasks/'+id,undefined,cookie);
    assert.equal(before.status,200);
    const loaded=await before.json();
    assert.deepEqual([loaded.id,loaded.title,loaded.status,loaded.sourceHash],
      [legacy.id,legacy.title,legacy.status,legacy.sourceHash]);
    await boot(t,state,false);
    assert.equal((await first.stop())[0],0);
    const second=await boot(t,state);
    const login=await request(second.origin,'/api/session',{key});
    const saved=await (await request(second.origin,'/api/tasks/'+id,undefined,login.headers.get('set-cookie').split(';')[0])).json();
    assert.deepEqual([saved.id,saved.title,saved.status,saved.sourceHash],
      [legacy.id,legacy.title,legacy.status,legacy.sourceHash]);
    assert.equal((await second.stop())[0],0);
    const verify=new DatabaseSync(join(state,'workspace.sqlite'),{readOnly:true});
    assert.deepEqual(JSON.parse(verify.prepare('SELECT data FROM tasks WHERE id=?').get(id).data),legacy);
    verify.close();
  });

test('a state override rejects a relative path, missing files and the in-memory test mode',
  {timeout:20000},async t=>{
    await mkdir(parent,{recursive:true});
    const state=await mkdtemp(join(parent,'preview-invalid-'));
    t.after(()=>rm(state,{recursive:true,force:true}));
    await boot(t,'relative-preview-state',false);
    await boot(t,state,false);
    await writeFile(join(state,'access.key'),'d'.repeat(64));
    await boot(t,state,false);
    await writeFile(join(state,'workspace.sqlite'),'');
    await boot(t,state,false,{BFE_TEST_MEMORY:'1'});
  });
