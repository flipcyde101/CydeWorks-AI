import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openRecoveryClaims} from './recovery-claims.mjs';
import {decideQuotaRecovery} from './subscription-quota-recovery.mjs';
import {createWorkstationQuotaCoordinator} from './workstation-quota-coordinator.mjs';
import {prepareRunSubmission} from './run-submission.mjs';
import {
  WORKSTATION_QUEUE_LIST_LIMIT,
  WORKSTATION_QUEUE_MAX_JOBS,
  WORKSTATION_QUEUE_UNCERTAIN_REASON,
  openWorkstationQueue,
} from './workstation-live-queue.mjs';

const job=(id,extra={})=>({id,taskId:`task-${id}`,taskVersion:'v1',routeId:'route-a',linkId:null,...extra});

function memoryQueue(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let ms=1000;
  return {db,queue:openWorkstationQueue(db,{clock:()=>++ms})};
}

test('enqueue stores identity only, replays the same scope and rejects a conflicting scope', t=>{
  const {queue}=memoryQueue(t);
  const first=queue.enqueue(job('j1',{linkId:'link-1'}));
  assert.equal(first.created,true);
  assert.deepEqual(Object.keys(first.record).sort(),
    ['claimId','id','linkId','reason','routeId','state','taskId','taskVersion','updatedAtMs']);
  assert.equal(first.record.state,'queued');
  assert.equal(first.record.claimId,null);
  assert.equal(first.record.reason,null);

  const replay=queue.enqueue(job('j1',{linkId:'link-1'}));
  assert.equal(replay.created,false);
  assert.deepEqual(replay.record,first.record);
  assert.equal(queue.list().length,1);

  for(const changed of [{taskId:'other'},{taskVersion:'v2'},{routeId:'route-b'},{linkId:null}]) {
    assert.throws(()=>queue.enqueue(job('j1',{linkId:'link-1',...changed})),{code:'QUEUE_ID_CONFLICT',status:409});
  }
  assert.equal(queue.enqueue(job('j2',{taskVersion:3})).record.taskVersion,'3');
});

test('enqueue rejects payload, missing fields and unsafe tokens', t=>{
  const {queue}=memoryQueue(t);
  assert.throws(()=>queue.enqueue(job('j1',{prompt:'text'})),TypeError);
  assert.throws(()=>queue.enqueue({id:'j1',taskId:'t',taskVersion:'v1',routeId:'r'}),TypeError);
  assert.throws(()=>queue.enqueue(job('j1',{linkId:undefined})),TypeError);
  assert.throws(()=>queue.enqueue(job('bad id')),TypeError);
  assert.throws(()=>queue.enqueue(job('j1',{taskVersion:-1})),TypeError);
  assert.throws(()=>queue.enqueue(null),TypeError);
  assert.equal(queue.list().length,0);
});

test('claim wins only for a queued job and only one dispatching job exists', t=>{
  const {queue}=memoryQueue(t);
  queue.enqueue(job('a'));
  queue.enqueue(job('b'));
  assert.deepEqual(queue.claim('missing'),{won:false,record:null});

  const won=queue.claim('a');
  assert.equal(won.won,true);
  assert.equal(won.record.state,'dispatching');
  assert.match(won.record.claimId,/^[0-9a-f-]{36}$/);

  assert.deepEqual(queue.claim('a'),{won:false,record:null});
  assert.deepEqual(queue.claim('b'),{won:false,record:null});
  assert.equal(queue.get('b').state,'queued');
});

test('single dispatching slot holds across two connections', t=>{
  const workRoot=resolve(fileURLToPath(new URL('../work/',import.meta.url)));
  mkdirSync(workRoot,{recursive:true});
  const dir=mkdtempSync(join(workRoot,'wlq-synthetic-'));
  const dbA=new DatabaseSync(join(dir,'queue.sqlite'));
  const dbB=new DatabaseSync(join(dir,'queue.sqlite'));
  t.after(()=>{dbA.close();dbB.close();rmSync(dir,{recursive:true,force:true});});
  const a=openWorkstationQueue(dbA);
  const b=openWorkstationQueue(dbB);
  a.enqueue(job('a'));
  a.enqueue(job('b'));

  const won=a.claim('a');
  assert.equal(won.won,true);
  assert.deepEqual(b.claim('b'),{won:false,record:null});
  assert.equal(b.get('a').state,'dispatching');
  assert.equal(b.settle('a',won.record.claimId,{state:'completed'}).settled,true);
  assert.equal(b.claim('b').won,true);
  assert.equal(a.get('b').state,'dispatching');
});

test('settle accepts only the winning claim and an allowed outcome, once', t=>{
  const {queue}=memoryQueue(t);
  queue.enqueue(job('a'));
  assert.deepEqual(queue.settle('a','claim-x',{state:'completed'}),{settled:false,record:null});
  const {record}=queue.claim('a');

  assert.throws(()=>queue.settle('a',record.claimId,{state:'dispatching'}),TypeError);
  assert.throws(()=>queue.settle('a',record.claimId,{state:'queued'}),TypeError);
  assert.throws(()=>queue.settle('a',record.claimId,{state:'failed',reason:'Has Space'}),TypeError);
  assert.throws(()=>queue.settle('a',record.claimId,{state:'held',reason:WORKSTATION_QUEUE_UNCERTAIN_REASON}),TypeError);
  assert.deepEqual(queue.settle('a','claim-x',{state:'completed'}),{settled:false,record:null});
  assert.equal(queue.get('a').state,'dispatching');

  const done=queue.settle('a',record.claimId,{state:'failed',reason:'provider_error'});
  assert.equal(done.settled,true);
  assert.equal(done.record.state,'failed');
  assert.equal(done.record.reason,'provider_error');

  const stale=queue.settle('a',record.claimId,{state:'completed'});
  assert.deepEqual(stale,{settled:false,record:null});
  assert.equal(queue.get('a').state,'failed');
});

test('a settled job frees the slot and held is not claimable again', t=>{
  const {queue}=memoryQueue(t);
  queue.enqueue(job('a'));
  queue.enqueue(job('b'));
  const a=queue.claim('a').record;
  assert.equal(queue.settle('a',a.claimId,{state:'held',reason:'needs_owner'}).record.state,'held');
  assert.deepEqual(queue.claim('a'),{won:false,record:null});
  assert.equal(queue.claim('b').won,true);
});

test('stop cancels queued and held, and leaves an in-flight job for provider abort', t=>{
  const {queue}=memoryQueue(t);
  assert.equal(queue.stop('missing'),null);
  queue.enqueue(job('q'));
  queue.enqueue(job('h'));
  queue.enqueue(job('f'));

  const stoppedQueued=queue.stop('q');
  assert.equal(stoppedQueued.state,'cancelled');
  assert.equal(stoppedQueued.reason,'stopped');
  assert.deepEqual(queue.claim('q'),{won:false,record:null});

  const h=queue.claim('h').record;
  queue.settle('h',h.claimId,{state:'held'});
  assert.equal(queue.stop('h').state,'cancelled');

  const f=queue.claim('f').record;
  const inFlight=queue.stop('f');
  assert.equal(inFlight.state,'dispatching');
  assert.equal(inFlight.claimId,f.claimId);
  assert.equal(queue.settle('f',f.claimId,{state:'cancelled',reason:'stopped'}).record.state,'cancelled');
  assert.equal(queue.stop('f').state,'cancelled');
});

test('reconcileInterrupted holds dispatching as unknown, keeps the slot and never redispatches', t=>{
  const {queue}=memoryQueue(t);
  queue.enqueue(job('a'));
  queue.enqueue(job('b'));
  const a=queue.claim('a').record;

  const changed=queue.reconcileInterrupted();
  assert.equal(changed.length,1);
  assert.equal(changed[0].state,'held');
  assert.equal(changed[0].reason,WORKSTATION_QUEUE_UNCERTAIN_REASON);
  assert.deepEqual(queue.reconcileInterrupted(),[]);

  assert.deepEqual(queue.settle('a',a.claimId,{state:'completed'}),{settled:false,record:null});
  assert.deepEqual(queue.claim('a'),{won:false,record:null});
  assert.deepEqual(queue.claim('b'),{won:false,record:null});

  const replay=queue.enqueue(job('a'));
  assert.equal(replay.created,false);
  assert.equal(replay.record.state,'held');
  assert.deepEqual(queue.claim('b'),{won:false,record:null});

  assert.equal(queue.stop('a').state,'cancelled');
  assert.equal(queue.claim('b').won,true);
});

test('uncertain slot survives reopening the queue on the same database', t=>{
  const {db,queue}=memoryQueue(t);
  queue.enqueue(job('a'));
  queue.enqueue(job('b'));
  queue.claim('a');
  const rebooted=openWorkstationQueue(db);
  assert.equal(rebooted.reconcileInterrupted().length,1);
  assert.equal(openWorkstationQueue(db).claim('b').won,false);
});

test('list is bounded to the most recent jobs in stable order and enqueue is capped', t=>{
  const {queue}=memoryQueue(t);
  for(let i=0;i<WORKSTATION_QUEUE_MAX_JOBS;i+=1)queue.enqueue(job(`j${String(i).padStart(4,'0')}`));
  const listed=queue.list();
  assert.equal(listed.length,WORKSTATION_QUEUE_LIST_LIMIT);
  assert.equal(listed[0].id,`j${String(WORKSTATION_QUEUE_MAX_JOBS-WORKSTATION_QUEUE_LIST_LIMIT).padStart(4,'0')}`);
  assert.equal(listed.at(-1).id,`j${String(WORKSTATION_QUEUE_MAX_JOBS-1).padStart(4,'0')}`);
  assert.deepEqual(queue.list(),listed);
  assert.throws(()=>queue.enqueue(job('overflow')),{code:'QUEUE_FULL',status:429});
  assert.equal(queue.enqueue(job('j0000')).created,false);
  assert.equal(queue.get('j0000').state,'queued');
});

test('openWorkstationQueue validates database adapter methods and clock boundaries', t=>{
  const dbError={name:'TypeError',message:'Workstation queue requires a SQLite DatabaseSync handle.'};
  for(const badDb of [
    null,
    undefined,
    'sqlite',
    {},
    {prepare:()=>{}},
    {exec:()=>{throw new Error('must not execute');}},
  ]) {
    assert.throws(()=>openWorkstationQueue(badDb),dbError);
  }

  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  assert.throws(
    ()=>openWorkstationQueue(db,{clock:null}),
    {name:'TypeError',message:'Workstation queue clock must be a function.'},
  );

  const zeroClock=openWorkstationQueue(db,{clock:()=>0});
  assert.equal(zeroClock.enqueue(job('t0')).record.updatedAtMs,0);

  for(const [id,badMs] of [['neg',-1],['float',1.5],['nan',Number.NaN],['unsafe',Number.MAX_SAFE_INTEGER+1],['str','0']]) {
    const badClock=openWorkstationQueue(db,{clock:()=>badMs});
    assert.throws(
      ()=>badClock.enqueue(job(`clock-${id}`)),
      {code:'INVALID_CLOCK',status:500,message:'Invalid queue clock value.'},
    );
  }
});

test('enqueue and settle enforce input types, exact keys, numeric zero and token boundaries', t=>{
  const {queue}=memoryQueue(t);
  const objectError={name:'TypeError',message:'Queue job must be an object.'};
  for(const nonObject of [null,undefined,false,0,'j1',[],['id','linkId','routeId','taskId','taskVersion']]) {
    assert.throws(()=>queue.enqueue(nonObject),objectError);
  }

  const keysError={
    name:'TypeError',
    message:'Queue job must contain exactly id, taskId, taskVersion, routeId and linkId.',
  };
  for(const wrongKeys of [
    {},
    {id:'j1',linkId:null,routeId:'route-a',taskId:'task-j1'},
    {id:'j1',taskId:'task-j1',taskVersion:'v1',routeId:'route-a',extra:null},
    {id:'j1',linkId:null,routeId:'route-a',taskId:'task-j1',version:'v1'},
    job('j1',{extra:'x'}),
  ]) {
    assert.throws(()=>queue.enqueue(wrongKeys),keysError);
  }

  const zero=queue.enqueue(job('j0',{taskVersion:0}));
  assert.equal(zero.created,true);
  assert.equal(zero.record.taskVersion,'0');
  assert.equal(queue.enqueue(job('j0',{taskVersion:'0'})).created,false);

  const maxSafe=queue.enqueue(job('a'.repeat(128),{taskId:'task-max',taskVersion:Number.MAX_SAFE_INTEGER}));
  assert.equal(maxSafe.record.taskVersion,String(Number.MAX_SAFE_INTEGER));

  const versionError={name:'TypeError',message:'Invalid task version.'};
  for(const badVersion of [
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER+1,
    Number.POSITIVE_INFINITY,
    Number.NaN,
    true,
    false,
    null,
    undefined,
    '',
    '-v1',
    'a'.repeat(129),
    {},
    [0],
  ]) {
    assert.throws(()=>queue.enqueue(job('jbad',{taskVersion:badVersion})),versionError);
  }

  assert.throws(()=>queue.enqueue(job('-bad',{taskId:'task-ok'})),{name:'TypeError',message:'Invalid job id.'});
  assert.throws(()=>queue.enqueue(job('a'.repeat(129),{taskId:'task-ok'})),{name:'TypeError',message:'Invalid job id.'});
  assert.throws(()=>queue.enqueue(job('jbad',{linkId:true})),{name:'TypeError',message:'Invalid link id.'});

  const claimed=queue.claim('j0').record;
  assert.throws(
    ()=>queue.settle('j0',claimed.claimId,{state:'failed',reason:true}),
    {name:'TypeError',message:'Invalid settle reason.'},
  );
  assert.throws(
    ()=>queue.settle('j0',claimed.claimId,{state:'held',reason:WORKSTATION_QUEUE_UNCERTAIN_REASON}),
    {name:'TypeError',message:'Invalid settle reason.'},
  );
  assert.equal(queue.list().length,2);
});

test('post-restart reconciliation frees the slot only for safe classifications and holds uncertain ones', t=>{
  const {db,queue}=memoryQueue(t);
  queue.enqueue(job('a'));
  queue.enqueue(job('b'));
  queue.enqueue(job('c'));
  queue.enqueue(job('d'));

  const a=queue.claim('a').record;
  assert.equal(queue.hasActiveSlot(),true);
  assert.equal(queue.next(),null);

  let ms=2000;
  const boot1=openWorkstationQueue(db,{clock:()=>++ms});
  const seen=[];
  const r1=boot1.reconcileInterrupted(rec=>{
    seen.push(rec);
    return {state:'completed'};
  });
  assert.deepEqual(seen,[a]);
  assert.equal(r1.length,1);
  assert.equal(r1[0].state,'completed');
  assert.equal(r1[0].reason,null);
  assert.equal(r1[0].claimId,a.claimId);
  assert.equal(boot1.hasActiveSlot(),false);
  assert.equal(boot1.next()?.id,'b');

  const b=boot1.claim('b').record;
  const boot2=openWorkstationQueue(db,{clock:()=>++ms});
  const r2=boot2.reconcileInterrupted(()=>({state:'held',reason:'pre_dispatch'}));
  assert.equal(r2.length,1);
  assert.equal(r2[0].state,'held');
  assert.equal(r2[0].reason,'pre_dispatch');
  assert.equal(r2[0].claimId,b.claimId);
  assert.equal(boot2.hasActiveSlot(),false);
  assert.deepEqual(boot2.claim('b'),{won:false,record:null});
  assert.equal(boot2.next()?.id,'c');

  boot2.claim('c');
  const boot3=openWorkstationQueue(db,{clock:()=>++ms});
  const r3=boot3.reconcileInterrupted(()=>({state:'failed',reason:'provider_error'}));
  assert.equal(r3.length,1);
  assert.equal(r3[0].state,'held');
  assert.equal(r3[0].reason,WORKSTATION_QUEUE_UNCERTAIN_REASON);
  assert.equal(boot3.hasActiveSlot(),true);
  assert.equal(boot3.next(),null);
  assert.deepEqual(boot3.claim('d'),{won:false,record:null});

  assert.equal(boot3.stop('c').state,'cancelled');
  assert.equal(boot3.hasActiveSlot(),false);
  assert.equal(boot3.next()?.id,'d');
  assert.equal(boot3.claim('d').won,true);
});

const RECOVERY_TIME=1_800_000_000_000;
const RECOVERY_TASK='11111111-1111-4111-8111-111111111111';
const RECOVERY_PRIOR='22222222-2222-4222-8222-222222222222';
const RECOVERY_POLICY='a'.repeat(64);
const RECOVERY_CHECKPOINT='b'.repeat(64);

function recoveryInput(nowMs=RECOVERY_TIME) {
  const routes=[
    {routeId:'route-a',accountId:'account-a',poolId:'pool-a',bindingKey:'binding-a',
      billingType:'subscription',boundary:'local',grantedScopes:['source'],evidenceObservedAtMs:nowMs},
    {routeId:'route-b',accountId:'account-b',poolId:'pool-b',bindingKey:null,
      billingType:'local',boundary:'local',grantedScopes:['source'],evidenceObservedAtMs:nowMs},
  ];
  return {nowMs,mode:'switch-provider',task:{taskId:RECOVERY_TASK,priorAttemptId:RECOVERY_PRIOR,requiredScopes:['source']},
    policy:{status:'active',revisionDigest:RECOVERY_POLICY,savedRevisionDigest:RECOVERY_POLICY,
      allowedRouteIds:['route-a','route-b'],maxEvidenceAgeMs:60_000,maxHoldMs:120_000,recheckIntervalMs:1_000},
    failure:{routeId:'route-a',accountId:'account-a',poolId:'pool-a',bindingKey:'binding-a',
      poolVerified:true,observedAtMs:RECOVERY_TIME-10_000,resetsAtMs:RECOVERY_TIME+5_000},
    cleanup:{taskId:RECOVERY_TASK,attemptId:RECOVERY_PRIOR,verified:true,remoteRequest:'terminal',
      writerReleased:true,sideEffects:'settled'},
    checkpoint:{digest:RECOVERY_CHECKPOINT,savedDigest:RECOVERY_CHECKPOINT,integrityVerified:true,
      writes:'none',transferable:false,containsVendorSession:false,containsRawSecrets:false},
    plan:{decision:'recommend',evaluatedAtMs:nowMs,executionAuthorized:false,rankedRouteIds:['route-b'],
      routeEvaluations:routes.map(route=>({routeId:route.routeId,eligible:route.routeId==='route-b',
        billingType:route.billingType,windows:route.bindingKey?[{bindingKey:route.bindingKey}]:[]}))},routes};
}

function recoveryResolution(job,decision) {
  const {successor,claim}=decision;
  return {dispatchInput:{requestId:job.id,version:1,sourceHash:'c'.repeat(64),approve:true,
    model:'synthetic-local',engine:'ollama',backend:'ollama',modelDigest:'f'.repeat(64),routeRevision:'d'.repeat(64)},
  binding:{routeId:successor.routeId,accountId:successor.accountId,poolId:successor.poolId,
    bindingKey:successor.bindingKey,billingType:successor.billingType,boundary:successor.boundary,
    policyRevisionDigest:claim.policyRevisionDigest,checkpointDigest:claim.checkpointDigest,resumeFrom:claim.resumeFrom}};
}

function recoveryQueue(t,resolver=recoveryResolution,input=recoveryInput()) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const queue=openWorkstationQueue(db,{clock:()=>RECOVERY_TIME,
    resolveRecoveryDispatch:({job,decision})=>resolver(job,decision)});
  const claims=openRecoveryClaims(db);
  const decision=decideQuotaRecovery(input);
  const claimed=claims.claim(input);
  assert.equal(claimed.won,true);
  assert.equal(claims.beginDispatch(input,claimed.record.successorId).won,true);
  const job={id:claimed.record.successorId,taskId:RECOVERY_TASK,taskVersion:'1',routeId:'route-b',linkId:null};
  return {db,queue,claims,input,decision,job,adapter:queue.recoveryAdapter};
}

test('recovery adapter requires the same active transaction and uses the native job shape',t=>{
  const {db,queue,adapter,job,decision}=recoveryQueue(t);
  const other=new DatabaseSync(':memory:');
  t.after(()=>other.close());
  assert.throws(()=>adapter.getInTransaction({db,id:job.id}),/active transaction/);
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),/active transaction/);
  assert.throws(()=>adapter.cancelQueuedInTransaction({db,id:job.id}),/active transaction/);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.getInTransaction({db:other,id:job.id}),/same database/);
  assert.throws(()=>adapter.enqueueInTransaction({db,job:{...job,unexpected:true},decision}),TypeError);
  assert.equal(adapter.getInTransaction({db,id:job.id}),null);
  assert.equal(queue.get(job.id),null);
  db.exec('ROLLBACK');
});

test('recovery handoff and binding commit atomically, replay idempotently, and roll back together',t=>{
  const {db,queue,adapter,job,decision}=recoveryQueue(t);
  const payload=recoveryResolution(job,decision).dispatchInput;
  db.exec('BEGIN IMMEDIATE');
  const rolledBack=adapter.enqueueInTransaction({db,job,decision});
  assert.equal(rolledBack.created,true);
  assert.equal(queue.hasRecoveryBinding(job.id),true);
  assert.deepEqual(queue.dispatchInput(job.id),payload);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_recovery_bindings').get().n,1);
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
  assert.equal(queue.hasRecoveryBinding(job.id),false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_recovery_bindings').get().n,0);

  db.exec('BEGIN IMMEDIATE');
  const first=adapter.enqueueInTransaction({db,job,decision});
  const replay=adapter.enqueueInTransaction({db,job,decision});
  assert.equal(first.created,true);
  assert.equal(replay.created,false);
  assert.deepEqual(replay.record,first.record);
  db.exec('COMMIT');
  assert.equal(queue.get(job.id).state,'queued');
  assert.deepEqual(queue.dispatchInput(job.id),payload);
  const nativeJob={...job,routeId:prepareRunSubmission(job.taskId,payload).fingerprint};
  assert.equal(queue.enqueue(nativeJob,payload).created,false);
  assert.throws(()=>queue.enqueue(nativeJob,{...payload,sourceHash:'e'.repeat(64)}),{code:'QUEUE_ID_CONFLICT'});
});

test('recovery adapter rejects unbound payloads, invalid decisions, and unknown claims',t=>{
  const overrides={};
  const {db,queue,adapter,job,decision}=recoveryQueue(t,(scope,result)=>{
    const output=recoveryResolution(scope,result);
    Object.assign(output.binding,overrides.binding);
    Object.assign(output.dispatchInput,overrides.payload);
    return output;
  });
  const invalid=structuredClone(decision);
  invalid.claim.targetRouteId='route-other';
  const otherClaim=structuredClone(decision);
  otherClaim.claim.priorAttemptId='missing-prior';
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision:invalid}),{code:'RECOVERY_DECISION_INVALID'});
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision:otherClaim}),{code:'RECOVERY_CLAIM_UNKNOWN'});
  overrides.binding={checkpointDigest:'e'.repeat(64)};
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  overrides.binding={};
  overrides.payload={requestId:'33333333-3333-4333-8333-333333333333'};
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  overrides.payload={version:2};
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  overrides.payload={approve:false};
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{status:400});
  overrides.payload={approve:true,model:'fixture',engine:'fixture',backend:'fixture',modelDigest:null};
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  assert.equal(adapter.getInTransaction({db,id:job.id}),null);
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
});

test('a subscription recovery decision cannot enqueue a fixture as its destination',t=>{
  const input=recoveryInput();
  input.routes[1].billingType='subscription';
  input.routes[1].bindingKey='binding-b';
  input.plan.routeEvaluations[1].billingType='subscription';
  input.plan.routeEvaluations[1].windows=[{bindingKey:'binding-b'}];
  const {db,queue,adapter,job,decision}=recoveryQueue(t,(scope,result)=>{
    const output=recoveryResolution(scope,result);
    output.dispatchInput={requestId:scope.id,version:1,sourceHash:'c'.repeat(64),approve:true,
      model:'fixture',engine:'fixture',backend:'fixture',routeRevision:'d'.repeat(64)};
    return output;
  },input);
  assert.equal(decision.successor.billingType,'subscription');
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
  assert.equal(queue.hasRecoveryBinding(job.id),false);
});

test('a subscription claim cannot be disguised as a local model',t=>{
  const input=recoveryInput();
  input.routes[1].billingType='subscription';
  input.routes[1].bindingKey='binding-b';
  input.plan.routeEvaluations[1].billingType='subscription';
  input.plan.routeEvaluations[1].windows=[{bindingKey:'binding-b'}];
  const {db,queue,adapter,job,decision}=recoveryQueue(t,recoveryResolution,input);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
});

test('a remote data boundary cannot be relabeled as a local recovery destination',t=>{
  const input=recoveryInput();
  input.routes[0].boundary='remote';
  input.routes[1].boundary='remote';
  const {db,queue,adapter,job,decision}=recoveryQueue(t,recoveryResolution,input);
  assert.equal(decision.successor.billingType,'local');
  assert.equal(decision.successor.boundary,'remote');
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
});

test('a recovery payload must use an allowed local engine and backend independently',t=>{
  const overrides={};
  const {db,queue,adapter,job,decision}=recoveryQueue(t,(scope,result)=>{
    const output=recoveryResolution(scope,result);
    Object.assign(output.dispatchInput,overrides);
    return output;
  });
  db.exec('BEGIN IMMEDIATE');
  overrides.engine='unknown';
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  overrides.engine='ollama';
  overrides.backend='fixture';
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'RECOVERY_BINDING_MISMATCH'});
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
});

test('recovery adapter fails closed without a resolver or with a non-dispatching claim',t=>{
  const {db,job,decision}=recoveryQueue(t);
  const unresolved=openWorkstationQueue(db,{clock:()=>RECOVERY_TIME});
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>unresolved.recoveryAdapter.enqueueInTransaction({db,job,decision}),
    {code:'RECOVERY_DISPATCH_UNAVAILABLE'});
  db.exec('ROLLBACK');
  db.prepare("UPDATE recovery_successors SET state='claimed' WHERE task_id=? AND prior_attempt_id=?")
    .run(RECOVERY_TASK,RECOVERY_PRIOR);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>unresolved.recoveryAdapter.enqueueInTransaction({db,job,decision}),
    {code:'RECOVERY_CLAIM_UNKNOWN'});
  db.exec('ROLLBACK');
  assert.equal(unresolved.get(job.id),null);
});

test('recovery replay rejects a changed decision or a preexisting ordinary queue identity',t=>{
  const {db,queue,adapter,job,decision}=recoveryQueue(t);
  const changed=structuredClone(decision);
  changed.claim.decisionDigest='e'.repeat(64);
  db.exec('BEGIN IMMEDIATE');
  adapter.enqueueInTransaction({db,job,decision});
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision:changed}),{code:'QUEUE_ID_CONFLICT'});
  db.exec('ROLLBACK');
  const payload=recoveryResolution(job,decision).dispatchInput;
  queue.enqueue({...job,routeId:prepareRunSubmission(job.taskId,payload).fingerprint},payload);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'QUEUE_ID_CONFLICT'});
  db.exec('ROLLBACK');
});

test('recovery insertion enforces the native capacity limit',t=>{
  const {db,queue,adapter,job,decision}=recoveryQueue(t);
  for(let i=0;i<WORKSTATION_QUEUE_MAX_JOBS;i+=1)queue.enqueue({id:`full-${i}`,taskId:`task-${i}`,
    taskVersion:'1',routeId:'route-a',linkId:null});
  db.exec('BEGIN IMMEDIATE');
  assert.throws(()=>adapter.enqueueInTransaction({db,job,decision}),{code:'QUEUE_FULL',status:429});
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_recovery_bindings').get().n,0);
});

test('recovery cancellation only changes queued jobs and preserves interrupted unknown slots',t=>{
  const {db,queue,adapter,job,decision}=recoveryQueue(t);
  db.exec('BEGIN IMMEDIATE');
  adapter.enqueueInTransaction({db,job,decision});
  assert.equal(adapter.cancelQueuedInTransaction({db,id:job.id}).state,'cancelled');
  db.exec('ROLLBACK');
  assert.equal(queue.get(job.id),null);
  queue.enqueue({id:'uncertain',taskId:'task-other',taskVersion:'1',routeId:'route-a',linkId:null});
  assert.equal(queue.claim('uncertain').won,true);
  queue.reconcileInterrupted();
  db.exec('BEGIN IMMEDIATE');
  const unknown=adapter.cancelQueuedInTransaction({db,id:'uncertain'});
  assert.equal(unknown.state,'held');
  assert.equal(unknown.reason,WORKSTATION_QUEUE_UNCERTAIN_REASON);
  assert.equal(adapter.cancelQueuedInTransaction({db,id:'missing'}),null);
  db.exec('COMMIT');
  assert.equal(queue.hasActiveSlot(),true);
});

test('coordinator handoff uses the actual native recovery adapter and its bound submission',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const queue=openWorkstationQueue(db,{clock:()=>RECOVERY_TIME,
    resolveRecoveryDispatch:({job,decision})=>recoveryResolution(job,decision)});
  const timers={setTimeout:()=>1,clearTimeout:()=>{}};
  const host={refresh:async()=>true,readCurrent:({nowMs})=>({input:recoveryInput(nowMs),
    priorState:'closed',workState:'recoverable',taskVersion:1,linkId:null})};
  const coordinator=createWorkstationQuotaCoordinator({db,host,queue:queue.recoveryAdapter,
    clock:()=>RECOVERY_TIME,timers});
  const key={taskId:RECOVERY_TASK,priorAttemptId:RECOVERY_PRIOR};
  coordinator.request(key);
  coordinator.start();
  await coordinator.runDue();
  const result=coordinator.get(key);
  assert.equal(result.state,'enqueued');
  const payload=queue.dispatchInput(result.successorId);
  assert.equal(queue.get(result.successorId).routeId,prepareRunSubmission(RECOVERY_TASK,payload).fingerprint);
  assert.equal(payload.requestId,result.successorId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_recovery_bindings').get().n,1);
  assert.deepEqual(coordinator.cancel(key),{state:'cancelled'});
  assert.equal(queue.get(result.successorId).state,'cancelled');
  await coordinator.stop();
});
