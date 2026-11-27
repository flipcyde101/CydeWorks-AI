import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SwarmCoordinator} from './swarm.mjs';

const sourceHash='a'.repeat(64);
const patchHash='b'.repeat(64);
const reviewHash='c'.repeat(64);
const route={engine:'opencode',model:'local-coder'};
const plan=()=>({title:'Check a two-file proposal',parentTaskId:'task-synthetic-1',scopeHash:sourceHash,maxConcurrent:1,nodes:[
  {id:'build',role:'builder',request:'Propose the scoped change',route,dependsOn:[],writes:['src/one.txt','src/two.txt']},
  {id:'review',role:'reviewer',request:'Check the proposal',route,dependsOn:['build'],writes:[]},
]});

const completed=job=>({requestId:job.requestId,role:job.role,scopeHash:job.scopeHash,cleanup:'verified',outcome:'passed',
  receiptId:job.role==='builder'?'builder-proof':'reviewer-proof',artifactHash:job.role==='builder'?patchHash:reviewHash,
  ...(job.reviewedArtifactHash?{reviewedArtifactHash:job.reviewedArtifactHash}:{})});

async function setup(t,worker) {
  const {createSwarmDispatch}=await import('./swarm-dispatch.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const coordinator=new SwarmCoordinator(db);
  const calls=[];
  const runner={
    async run(job) {
      calls.push(job);
      return worker?worker(job):completed(job);
    },
  };
  const open=instance=>createSwarmDispatch({coordinator:instance,runner,localRoute:route});
  return {db,dispatcher:open(coordinator),open,calls};
}

const approve=(dispatch,draft)=>dispatch.approve(draft.id,draft.planHash,sourceHash);

test('the approved pair runs the builder then a read-only reviewer and stores attributed receipts',async t=>{
  const {dispatcher,calls,db,open}=await setup(t);
  const draft=dispatcher.create(plan());
  assert.equal(draft.plan.parentTaskId,'task-synthetic-1');
  await assert.rejects(dispatcher.runNext(draft.id,sourceHash),/approval/i);
  assert.equal(calls.length,0);
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  assert.deepEqual(calls.map(job=>job.role),['builder']);
  assert.deepEqual(calls[0].writes,['src/one.txt','src/two.txt']);
  await dispatcher.runNext(draft.id,sourceHash);
  assert.deepEqual(calls.map(job=>job.role),['builder','reviewer']);
  assert.deepEqual(calls[1].writes,[]);
  assert.equal(calls[1].reviewedArtifactHash,patchHash);
  assert.notEqual(calls[0].requestId,calls[1].requestId);
  const restarted=open(new SwarmCoordinator(db));
  const state=restarted.view(draft.id);
  assert.equal(state.status,'completed');
  assert.deepEqual(state.nodes.map(node=>[node.receipt.requestId,node.receipt.receiptId,node.artifactHash]),[
    [calls[0].requestId,'builder-proof',patchHash],[calls[1].requestId,'reviewer-proof',reviewHash],
  ]);
  assert.doesNotMatch(JSON.stringify(state),/grantId|"claim"/);
  assert.deepEqual(await restarted.runNext(draft.id,sourceHash),state);
  assert.equal(calls.length,2);
});

test('plan review rejects extra roles, a writing reviewer and a route outside the qualified profile',async t=>{
  const {dispatcher,calls}=await setup(t);
  const writing=plan();
  writing.nodes[1].writes=['SRC/one.txt'];
  const disconnected=plan();
  disconnected.nodes[1].dependsOn=[];
  const unknown=plan();
  unknown.nodes[0].route={...route,model:'unqualified'};
  const parallel=plan();
  parallel.maxConcurrent=2;
  const extra=plan();
  extra.nodes.push({...extra.nodes[1],id:'extra'});
  for(const input of [writing,disconnected,unknown,parallel,extra])
    assert.throws(()=>dispatcher.create(input),/pair|qualified|reviewer|worker/i);
  assert.equal(calls.length,0);
});

test('a live Stop invalidates success and records verified cleanup before holding the reviewer',async t=>{
  const {dispatcher,calls}=await setup(t,job=>new Promise(resolve=>{
    job.signal.addEventListener('abort',()=>resolve({...completed(job),outcome:'stopped',artifactHash:null}),{once:true});
  }));
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  const current=dispatcher.runNext(draft.id,sourceHash);
  assert.equal(calls.length,1);
  dispatcher.stop(draft.id);
  const state=await current;
  assert.equal(state.status,'stopped');
  assert.equal(state.nodes[0].receipt.outcome,'stopped');
  assert.equal(state.nodes[1].status,'pending');
  assert.equal(calls[0].signal.aborted,true);
  await assert.rejects(dispatcher.runNext(draft.id,sourceHash),/approval|stopped/i);
  assert.equal(calls.length,1);
});

test('Stop between stages prevents the reviewer from starting',async t=>{
  const {dispatcher,calls}=await setup(t);
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  assert.equal(dispatcher.stop(draft.id).status,'stopped');
  await assert.rejects(dispatcher.runNext(draft.id,sourceHash),/approval|stopped/i);
  assert.equal(calls.length,1);
});

test('a missing cleanup receipt holds the pair and prevents another plan from claiming the host',async t=>{
  const {dispatcher,calls}=await setup(t,job=>({...completed(job),cleanup:'unknown'}));
  const first=dispatcher.create(plan());
  const second=dispatcher.create({...plan(),parentTaskId:'task-synthetic-2'});
  approve(dispatcher,first);
  approve(dispatcher,second);
  const state=await dispatcher.runNext(first.id,sourceHash);
  assert.equal(state.status,'needs-recovery');
  assert.equal(state.nodes[0].status,'unknown');
  assert.equal(state.nodes[1].status,'pending');
  await assert.rejects(dispatcher.runNext(second.id,sourceHash),/worker|claim|recovery/i);
  assert.equal(calls.length,1);
});

test('a second coordinator cannot claim an overlapping writer and startup recovery cannot redispatch it',async t=>{
  let finish;
  const {dispatcher,calls,db,open}=await setup(t,job=>new Promise(resolve=>{
    finish=()=>resolve(completed(job));
  }));
  const other=open(new SwarmCoordinator(db));
  const first=dispatcher.create(plan());
  const second=other.create({...plan(),parentTaskId:'task-synthetic-2'});
  approve(dispatcher,first);
  approve(other,second);
  const pending=dispatcher.runNext(first.id,sourceHash);
  await assert.rejects(other.runNext(second.id,sourceHash),/worker|claim|recovery/i);
  assert.equal(other.recoverInterrupted(),2);
  assert.equal(other.view(first.id).status,'needs-recovery');
  finish();
  assert.equal((await pending).status,'needs-recovery');
  await assert.rejects(other.runNext(first.id,sourceHash),/approval|recovery/i);
  assert.equal(calls.length,1);
});

test('a reviewer receipt must identify the exact checked builder artifact',async t=>{
  const {dispatcher}=await setup(t,job=>job.role==='builder'?completed(job):
    {...completed(job),reviewedArtifactHash:'d'.repeat(64)});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const state=await dispatcher.runNext(draft.id,sourceHash);
  assert.equal(state.status,'needs-attention');
  assert.equal(state.nodes[1].artifactHash,null);
  assert.equal(state.nodes[1].receipt,null);
});

test('a reviewer cannot reuse the builder worker receipt',async t=>{
  const {dispatcher}=await setup(t,job=>({...completed(job),receiptId:'builder-proof'}));
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const state=await dispatcher.runNext(draft.id,sourceHash);
  assert.equal(state.status,'needs-attention');
  assert.equal(state.nodes[1].receipt,null);
});

test('restart between stages preserves the builder receipt and holds the reviewer until fresh approval',async t=>{
  const {dispatcher,db,open,calls}=await setup(t);
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  const before=await dispatcher.runNext(draft.id,sourceHash);
  const restarted=open(new SwarmCoordinator(db));
  assert.equal(restarted.recoverInterrupted(),1);
  assert.equal(restarted.view(draft.id).status,'needs-approval');
  assert.deepEqual(restarted.view(draft.id).nodes[0].receipt,before.nodes[0].receipt);
  await assert.rejects(restarted.runNext(draft.id,sourceHash),/approval/i);
  approve(restarted,draft);
  assert.equal((await restarted.runNext(draft.id,sourceHash)).status,'completed');
  assert.deepEqual(calls.map(job=>job.role),['builder','reviewer']);
});

test('a claim refuses a projection version that changed before the write transaction',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const coordinator=new SwarmCoordinator(db);
  const draft=coordinator.create(plan());
  coordinator.approve(draft.id,draft.planHash,sourceHash);
  assert.throws(()=>coordinator.claimReady(draft.id,sourceHash,{exclusive:true,expectedVersion:draft.version}),/changed/i);
  assert.equal(coordinator.view(draft.id).nodes[0].status,'pending');
});
