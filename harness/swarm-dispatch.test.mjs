import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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

async function setup(t,worker,{durable=false,recoverReview,clock}={}) {
  const {createSwarmDispatch}=await import('./swarm-dispatch.mjs');
  const directory=durable?mkdtempSync(join(tmpdir(),'swarm-test-')):null;
  const db=new DatabaseSync(directory?join(directory,'swarm.sqlite'):':memory:');
  const connections=[db];
  t.after(()=>{
    for(const connection of connections)connection.close();
    if(directory)rmSync(directory,{recursive:true,force:true});
  });
  const coordinator=new SwarmCoordinator(db,{clock});
  const calls=[];
  const runner={
    recoverReview,
    async run(job) {
      calls.push(job);
      return worker?worker(job):completed(job);
    },
  };
  const open=instance=>createSwarmDispatch({coordinator:instance,runner,localRoute:route});
  return {db,dispatcher:open(coordinator),open,calls,
    reopen:()=>{const connection=new DatabaseSync(join(directory,'swarm.sqlite'));connections.push(connection);
      return open(new SwarmCoordinator(connection,{clock}));}};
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
  const noWrites=plan();
  noWrites.nodes[0].writes=[];
  const duplicateRole=plan();
  duplicateRole.nodes[0].role='reviewer';
  const noReviewer=plan();
  noReviewer.nodes[1].role='builder';
  const extra=plan();
  extra.nodes.push({...extra.nodes[1],id:'extra'});
  for(const input of [writing,disconnected,unknown,parallel,noWrites,duplicateRole,noReviewer,extra])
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

test('Stop records verified cleanup even when cancellation prevents a usable result',async t=>{
  let settle;
  const {dispatcher}=await setup(t,job=>new Promise(resolve=>{
    settle=()=>resolve({...completed(job),outcome:'failed',artifactHash:null});
    job.signal.addEventListener('abort',settle,{once:true});
  }));
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  const running=dispatcher.runNext(draft.id,sourceHash);
  try {
    dispatcher.stop(draft.id);
    assert.equal((await running).nodes[0].receipt.outcome,'stopped');
  } finally {
    settle();
    await running;
  }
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

test('an expired approval can block another dispatch without disabling Stop on the live claim',async t=>{
  let now=0,complete;
  const {dispatcher}=await setup(t,job=>new Promise(resolve=>{
    complete=()=>resolve(completed(job));
    job.signal.addEventListener('abort',complete,{once:true});
  }),{clock:()=>now});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  const running=dispatcher.runNext(draft.id,sourceHash);
  try {
    now=500000;
    await assert.rejects(dispatcher.runNext(draft.id,sourceHash),/expired/i);
    assert.equal(dispatcher.view(draft.id).status,'needs-attention');
    assert.equal(dispatcher.stop(draft.id).status,'stopping');
    assert.equal((await running).status,'stopped');
  } finally {
    complete();
    await running;
  }
});

test('a missing cleanup receipt holds the pair and prevents another plan from claiming the host',async t=>{
  let recoveryReads=0;
  const {dispatcher,calls}=await setup(t,job=>({...completed(job),cleanup:'unknown'}),{
    recoverReview(){recoveryReads++;return null;},
  });
  const first=dispatcher.create(plan());
  const second=dispatcher.create({...plan(),parentTaskId:'task-synthetic-2'});
  approve(dispatcher,first);
  approve(dispatcher,second);
  const state=await dispatcher.runNext(first.id,sourceHash);
  assert.equal(state.status,'needs-recovery');
  assert.equal(state.nodes[0].status,'unknown');
  assert.equal(state.nodes[1].status,'pending');
  assert.equal((await dispatcher.recoverReview(first.id)).status,'needs-recovery');
  assert.equal(recoveryReads,0);
  await assert.rejects(dispatcher.runNext(second.id,sourceHash),/worker|claim|recovery/i);
  assert.equal(calls.length,1);
});

test('a second SQLite connection cannot claim an overlapping writer and startup recovery cannot redispatch it',async t=>{
  let finish;
  const {dispatcher,calls,reopen}=await setup(t,job=>new Promise(resolve=>{
    finish=()=>resolve(completed(job));
  }),{durable:true});
  const other=reopen();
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
  assert.equal(state.status,'needs-recovery');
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

test('restart adopts one bound reviewer completion without a second dispatch',async t=>{
  let resume,receipt,reads=0;
  const {dispatcher,reopen,calls}=await setup(t,job=>{
    if(job.role==='builder')return completed(job);
    receipt=completed(job);
    return new Promise(resolve=>{resume=()=>resolve(receipt);});
  },{durable:true,recoverReview:async job=>{reads++;return job.requestId===receipt.requestId?receipt:null;}});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const inflight=dispatcher.runNext(draft.id,sourceHash);
  const restarted=reopen();
  restarted.recoverInterrupted();
  let result;
  try {
    result=await restarted.recoverReview(draft.id);
    assert.equal(result.status,'completed');
    assert.equal(result.nodes[1].artifactHash,reviewHash);
    assert.equal(result.nodes[1].receipt.receiptId,'reviewer-proof');
    assert.deepEqual(await restarted.recoverReview(draft.id),result);
    assert.equal(reads,1);
  } finally {resume();}
  assert.deepEqual(await inflight,result);
  assert.equal(calls.length,2);
});

test('a verified stopped reviewer receipt can resolve a restart hold',async t=>{
  let finish,receipt;
  const {dispatcher,reopen,calls}=await setup(t,job=>{
    if(job.role==='builder')return completed(job);
    receipt={...completed(job),outcome:'stopped',artifactHash:null};
    return new Promise(resolve=>{finish=()=>resolve(receipt);});
  },{durable:true,recoverReview:()=>receipt});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const inflight=dispatcher.runNext(draft.id,sourceHash);
  try {
    const restarted=reopen();
    restarted.recoverInterrupted();
    assert.equal(restarted.view(draft.id).status,'needs-recovery');
    const result=await restarted.recoverReview(draft.id);
    assert.equal(result.status,'stopped');
    assert.equal(result.nodes[1].receipt.outcome,'stopped');
    assert.equal(result.nodes[1].artifactHash,null);
  } finally {
    finish();
    await inflight;
  }
  assert.equal(calls.length,2);
});

test('durable Stop precedes the signal and wins over a completed review recovered after restart',async t=>{
  let resume,receipt,restarted,stopObserved;
  const {dispatcher,reopen,calls}=await setup(t,job=>{
    if(job.role==='builder')return completed(job);
    receipt=completed(job);
    job.signal.addEventListener('abort',()=>{stopObserved=restarted.view(draft.id).status;},{once:true});
    return new Promise(resolve=>{resume=()=>resolve(receipt);});
  },{durable:true,recoverReview:()=>receipt});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const inflight=dispatcher.runNext(draft.id,sourceHash);
  restarted=reopen();
  dispatcher.stop(draft.id);
  assert.equal(stopObserved,'stopping');
  restarted.recoverInterrupted();
  const result=await restarted.recoverReview(draft.id);
  assert.equal(result.status,'stopped');
  assert.equal(result.nodes[1].receipt.outcome,'stopped');
  assert.equal(result.nodes[1].artifactHash,null);
  assert.equal(result.nodes[1].receipt.reviewedArtifactHash,undefined);
  resume();
  assert.deepEqual(await inflight,result);
  assert.equal(calls.length,2);
});

test('restart retains the worker hold for incomplete or cross-artifact review evidence',async t=>{
  let resume,receipt;
  const {dispatcher,reopen,calls}=await setup(t,job=>{
    if(job.role==='builder')return completed(job);
    receipt=completed(job);
    return new Promise(resolve=>{resume=()=>resolve(receipt);});
  },{durable:true,recoverReview:()=>({...receipt,reviewedArtifactHash:'d'.repeat(64)})});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const inflight=dispatcher.runNext(draft.id,sourceHash);
  const restarted=reopen();
  restarted.recoverInterrupted();
  assert.equal((await restarted.recoverReview(draft.id)).status,'needs-recovery');
  const next=restarted.create({...plan(),parentTaskId:'task-synthetic-2'});
  approve(restarted,next);
  await assert.rejects(restarted.runNext(next.id,sourceHash),/worker|claim|recovery/i);
  resume();
  assert.equal((await inflight).status,'needs-recovery');
  assert.equal(calls.length,2);
});

test('a claim refuses a projection version that changed before the write transaction',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const coordinator=new SwarmCoordinator(db);
  const draft=coordinator.create(plan());
  coordinator.approve(draft.id,draft.planHash,sourceHash,undefined,{exclusive:true});
  assert.throws(()=>coordinator.claimReady(draft.id,sourceHash,{exclusive:true,expectedVersion:draft.version}),/changed/i);
  assert.equal(coordinator.view(draft.id).nodes[0].status,'pending');
});

test('malformed worker evidence never becomes a checked artifact',async t=>{
  for(const partial of [{receiptId:'!invalid'},{receiptId:['builder-proof']},
    {artifactHash:'wrong-hash'},{artifactHash:[patchHash]}]){
    const {dispatcher,calls}=await setup(t,job=>({...completed(job),...partial}));
    const draft=dispatcher.create(plan());
    approve(dispatcher,draft);
    const state=await dispatcher.runNext(draft.id,sourceHash);
    assert.equal(state.status,partial.receiptId?'needs-recovery':'needs-attention');
    assert.equal(state.nodes[0].artifactHash,null);
    assert.equal(state.nodes[1].status,'pending');
    assert.equal(calls.length,1);
  }
});

test('the durable pair hold also blocks an ordinary coordinator claim',async t=>{
  const {dispatcher,db}=await setup(t,job=>({...completed(job),cleanup:'unknown'}));
  const legacy=new SwarmCoordinator(db);
  const pair=dispatcher.create(plan());
  const ordinary=legacy.create({...plan(),parentTaskId:undefined});
  approve(dispatcher,pair);
  legacy.approve(ordinary.id,ordinary.planHash,sourceHash);
  assert.equal((await dispatcher.runNext(pair.id,sourceHash)).status,'needs-recovery');
  assert.throws(()=>legacy.claimReady(ordinary.id,sourceHash),/worker|recovery/i);
});

test('legacy methods cannot inject receipts or complete a managed pair',async t=>{
  const {dispatcher,db}=await setup(t);
  const legacy=new SwarmCoordinator(db);
  const pair=dispatcher.create(plan());
  assert.throws(()=>legacy.approve(pair.id,pair.planHash,sourceHash),/pair|dispatch/i);
  approve(dispatcher,pair);
  assert.throws(()=>legacy.claimReady(pair.id,sourceHash),/pair|dispatch/i);
  const plain=legacy.create({...plan(),parentTaskId:undefined});
  legacy.approve(plain.id,plain.planHash,sourceHash);
  const [claim]=legacy.claimReady(plain.id,sourceHash);
  assert.throws(()=>legacy.finish(plain.id,claim.nodeId,claim.claim,{status:'succeeded',
    artifactHash:patchHash,receipt:{unexpected:'SYNTHETIC_RECEIPT_CANARY'}}),/receipt/i);
  await assert.rejects(dispatcher.runNext(plain.id,sourceHash),/pair/i);
  legacy.finish(plain.id,claim.nodeId,claim.claim,{status:'succeeded',artifactHash:patchHash});
  assert.doesNotMatch(JSON.stringify(legacy.view(plain.id)),/SYNTHETIC_RECEIPT_CANARY/);
});

test('a stopped reviewer cannot release the host with the builder cleanup receipt',async t=>{
  const {dispatcher}=await setup(t,job=>job.role==='builder'?completed(job):
    {...completed(job),outcome:'stopped',receiptId:'builder-proof',artifactHash:null});
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const state=await dispatcher.runNext(draft.id,sourceHash);
  assert.equal(state.status,'needs-recovery');
  assert.equal(state.nodes[1].receipt,null);
});

test('completed replay with a malformed stored receipt fails without echoing it',async t=>{
  const {dispatcher,db,calls}=await setup(t);
  const draft=dispatcher.create(plan());
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const completedPair=await dispatcher.runNext(draft.id,sourceHash);
  const untrusted={...completedPair.nodes[0].receipt,raw:'SYNTHETIC_RECEIPT_CANARY'};
  const staticRefusal=error=>/receipt needs recovery/.test(error.message)&&!/CANARY/.test(error.message);
  for(const body of [JSON.stringify(untrusted),'SYNTHETIC_RECEIPT_CANARY']){
    db.prepare('UPDATE swarm_worker_receipts SET body=? WHERE swarm_id=? AND node_id=?').run(body,draft.id,'build');
    assert.throws(()=>dispatcher.view(draft.id),staticRefusal);
    await assert.rejects(dispatcher.runNext(draft.id,sourceHash),staticRefusal);
  }
  assert.equal(calls.length,2);
});

test('an exhausted parent completion allowance survives restart and blocks the reviewer before claim',async t=>{
  const {dispatcher,calls,reopen}=await setup(t,undefined,{durable:true});
  const draft=dispatcher.create({...plan(),parentCompletionTokenCap:512});
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  assert.deepEqual(calls.map(job=>job.role),['builder']);
  const restarted=reopen();
  restarted.recoverInterrupted();
  const recovered=restarted.view(draft.id);
  approve(restarted,recovered);
  await assert.rejects(restarted.runNext(draft.id,sourceHash),/parent completion token allowance/i);
  assert.deepEqual(calls.map(job=>job.role),['builder']);
  assert.equal(restarted.view(draft.id).nodes[1].status,'pending');
});

test('managed plans reserve one fixed worker allowance and cannot change the parent cap',async t=>{
  const {dispatcher,calls,reopen}=await setup(t,undefined,{durable:true});
  for(const value of [-1,1.5,1025,'512',null]){
    assert.throws(()=>dispatcher.create({...plan(),parentCompletionTokenCap:value}),/parent completion token/i);
  }
  const draft=dispatcher.create({...plan(),parentCompletionTokenCap:511});
  assert.equal(draft.plan.parentCompletionTokenCap,511);
  const other=reopen();
  assert.throws(()=>other.create({...plan(),parentCompletionTokenCap:512}),/parent completion token/i);
  approve(dispatcher,draft);
  await assert.rejects(dispatcher.runNext(draft.id,sourceHash),/parent completion token allowance/i);
  assert.deepEqual(calls,[]);
  assert.equal(dispatcher.view(draft.id).nodes[0].status,'pending');
});

test('another plan cannot reset a shared local parent allowance',async t=>{
  const {dispatcher,calls,reopen}=await setup(t,undefined,{durable:true});
  const draft=dispatcher.create({...plan(),parentCompletionTokenCap:512});
  approve(dispatcher,draft);
  await dispatcher.runNext(draft.id,sourceHash);
  const other=reopen();
  const replacement=other.create({...plan(),title:'Another plan for this parent',parentCompletionTokenCap:512});
  approve(other,replacement);
  await assert.rejects(other.runNext(replacement.id,sourceHash),/parent completion token allowance/i);
  const independent=other.create({...plan(),parentTaskId:'independent-task',parentCompletionTokenCap:1024});
  approve(other,independent);
  await other.runNext(independent.id,sourceHash);
  assert.equal((await other.runNext(independent.id,sourceHash)).status,'completed');
  assert.deepEqual(calls.map(job=>job.role),['builder','builder','reviewer']);
});

test('a zero-token parent cap records the approved scope but prevents every worker claim',async t=>{
  const {dispatcher,calls}=await setup(t);
  const draft=dispatcher.create({...plan(),parentCompletionTokenCap:0});
  assert.equal(draft.plan.parentCompletionTokenCap,0);
  approve(dispatcher,draft);
  await assert.rejects(dispatcher.runNext(draft.id,sourceHash),/parent completion token allowance/i);
  assert.deepEqual(calls,[]);
  assert.ok(dispatcher.view(draft.id).nodes.every(node=>node.status==='pending'));
});
