import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {terminalWorkspace} from './test-support/terminal-workspace.mjs';

const scope={kind:'brief',title:'Synthetic research',request:'Synthetic prompt only',source:'Synthetic source only'};

test('initial draft creation is keyed, lookup recovers the same draft, and different scopes conflict', async t => {
  const {request}=await terminalWorkspace(t,{startImmediately:false});
  const requestId=randomUUID();
  const first=await request('/api/tasks',{...scope,requestId});
  assert.equal(first.status,201);
  const task=await first.json();
  const second=await request('/api/tasks',{...scope,requestId});
  assert.equal(second.status,200);
  assert.equal((await second.json()).id,task.id);
  const lookup='/api/draft-creates/'+requestId;
  assert.deepEqual(await (await request(lookup)).json(),{taskId:task.id});
  assert.equal((await request(lookup,undefined,{authenticated:false})).status,401);
  assert.equal((await request('/api/tasks',{...scope,source:'Different input',requestId})).status,409);
});

test('receipt and audit indexes page by task ID and withhold full source and internal fields', async t => {
  const {request,start,task}=await terminalWorkspace(t,{startImmediately:false});
  await start(task);
  await request('/api/tasks',{...scope,requestId:randomUUID()});
  for(const [path,key] of [['/api/receipts','receipts'],['/api/audit','tasks']]){
    const first=await request(path+'?limit=1');
    assert.equal(first.status,200);
    const page=await first.json();
    assert.equal(page[key].length,1);
    assert.equal(page.total,2);
    assert.ok(page.nextCursor);
    assert.doesNotMatch(JSON.stringify(page),/Synthetic source only|Synthetic prompt only|Synthetic adapter active/);
    const next=await (await request(path+'?limit=1&after='+page.nextCursor)).json();
    assert.equal(next[key].length,1);
    assert.notEqual(next[key][0].id,page[key][0].id);
    assert.equal(next.nextCursor,null);
    assert.equal((await request(path+'?limit=1000')).status,400);
    assert.equal((await request(path,undefined,{authenticated:false})).status,401);
  }
});

test('archiving a draft frees active space and restoring it preserves its identity and source', async t => {
  const {request}=await terminalWorkspace(t,{startImmediately:false});
  const created=await (await request('/api/tasks',{...scope,requestId:randomUUID()})).json();
  const path='/api/tasks/'+created.id;
  assert.equal((await request(path+'/archive',{version:created.version,confirm:false})).status,400);
  assert.equal((await request(path+'/archive',{version:created.version-1,confirm:true})).status,409);
  const archived=await request(path+'/archive',{version:created.version,confirm:true});
  assert.equal(archived.status,200);
  const saved=await archived.json();
  assert.equal((await request(path)).status,404);
  const page=await request('/api/archive?limit=1');
  const items=await page.json();
  assert.equal(items.tasks[0].id,created.id);
  assert.doesNotMatch(JSON.stringify(items),/Synthetic source only|Synthetic prompt only/);
  assert.equal((await request(path+'/restore',{version:saved.version,confirm:true},{authenticated:false})).status,401);
  const restored=await request(path+'/restore',{version:saved.version,confirm:true});
  assert.equal(restored.status,200);
  const task=await restored.json();
  assert.equal(task.id,created.id);
  assert.equal(task.source,scope.source);
  assert.equal(task.events.at(-1).event,'task.restored');
  assert.equal((await (await request('/api/archive')).json()).tasks.length,0);
});

test('closing an unmatched draft request fences a late save under that request', async t => {
  const {request}=await terminalWorkspace(t,{startImmediately:false});
  const requestId=randomUUID(),path='/api/draft-creates/'+requestId;
  assert.equal((await request(path+'/close',{})).status,200);
  assert.equal((await request('/api/tasks',{...scope,requestId})).status,410);
  assert.equal((await request(path)).status,410);
  const created=await(await request('/api/tasks',{...scope,requestId:randomUUID()})).json();
  assert.equal(created.status,'draft');
});

test('read polling cannot extend a configured idle deadline',async t=>{
  const previous=process.env.BFE_TEST_SESSION_IDLE_MS;
  process.env.BFE_TEST_SESSION_IDLE_MS='500';
  let work;
  try {work=await terminalWorkspace(t,{startImmediately:false});}
  finally {
    if(previous===undefined)delete process.env.BFE_TEST_SESSION_IDLE_MS;
    else process.env.BFE_TEST_SESSION_IDLE_MS=previous;
  }
  const {request,path}=work;
  assert.equal((await request('/api/session/activity',{})).status,200);
  await new Promise(resolve=>setTimeout(resolve,275));
  assert.equal((await request(path)).status,200);
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal((await request(path)).status,401);
  assert.equal((await request('/api/session/activity',{})).status,401);
});
