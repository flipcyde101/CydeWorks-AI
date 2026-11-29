import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openWorkstationQueue} from './workstation-live-queue.mjs';
import {openSubscriptionPolicy} from './subscription-policy.mjs';
import {assessNativeCapacity,automaticFingerprint,holdsLegacyRecovery,openNativeAutomatic} from './route-native-automatic.mjs';

const now=1_795_891_200_000, binding='a'.repeat(64), other='b'.repeat(64);
const evidence=(remaining,reset=now+1000)=>({status:remaining?'ready':'held',reason:remaining?null:'quota-exhausted',
  teardown:'process-exit-verified',accountBinding:binding,
  modelInventory:{models:['test-model'],defaultModel:'test-model'},
  quota:{observedAtMs:now,windows:[{window:'weekly',remainingPercent:remaining,resetAtMs:reset}]}});
const task=()=>({id:randomUUID(),version:0,kind:'change',request:'Change it',source:'before',
  sourceHash:'c'.repeat(64),filename:'sample.txt',expected:'after'});

test('capacity uses each reported window and keeps missing reset and missing windows unknown',()=>{
  assert.equal(assessNativeCapacity(evidence(25,null),now).state,'ready');
  assert.deepEqual(assessNativeCapacity(evidence(0,null),now),{state:'limited',recheckAtMs:now+30_000});
  assert.deepEqual(assessNativeCapacity(evidence(0),now),{state:'limited',recheckAtMs:now+1000});
  assert.equal(assessNativeCapacity({...evidence(25),quota:{observedAtMs:now,windows:[]}},now).state,'unavailable');
  assert.equal(assessNativeCapacity(evidence(25,now),now).state,'unavailable');
  assert.equal(assessNativeCapacity({...evidence(25),reason:'rate-limit',status:'held'},now).state,'limited');
});

test('policy, scope, account and durable successor are bound and replay cannot mint another successor',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const queue=openWorkstationQueue(db,{clock:()=>now}),policy=openSubscriptionPolicy(db);
    let auto=openNativeAutomatic(db,{queue,policy,clock:()=>now});
    assert.throws(()=>auto.savePolicy({version:0,enabled:true,mode:'wait-for-reset',allowedRoutes:['codex-subscription']},null));
    const saved=auto.savePolicy({version:0,enabled:true,mode:'wait-for-reset',allowedRoutes:['codex-subscription']},evidence(25));
    const work=task(),request={requestId:randomUUID(),version:0,sourceHash:work.sourceHash,policyVersion:saved.version,model:'test-model'};
    const input=auto.makeInput(work,request,evidence(25));
    assert.equal(auto.validate(work,input),true);
    assert.equal(auto.validate({...work,request:'different'},input),false);
    assert.equal(auto.validate(work,{...input,accountBinding:other}),false);
    queue.enqueue({id:input.requestId,taskId:work.id,taskVersion:0,routeId:automaticFingerprint(work.id,input),linkId:null},input);
    const claim=queue.claim(input.requestId).record;
    assert.equal(auto.defer(claim,input,0,now+1000),true);
    auto=openNativeAutomatic(db,{queue,policy,clock:()=>now+1000});
    const wait=auto.nextWait();
    const successor=auto.successor(wait,work,input);
    assert.ok(successor);
    assert.equal(auto.successor(wait,work,input),null);
    assert.equal(queue.get(successor).state,'queued');
    assert.equal(queue.dispatchInput(successor).scopeDigest,input.scopeDigest);
    assert.equal(auto.nextWait(),null);
    assert.deepEqual(auto.makeInput(work,request),input);
    assert.throws(()=>auto.makeInput(work,{...request,model:'changed'}));
  } finally { db.close(); }
});

test('stopping a quota wait prevents a successor and policy revisions invalidate pending scope',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const queue=openWorkstationQueue(db,{clock:()=>now}),policy=openSubscriptionPolicy(db);
    const auto=openNativeAutomatic(db,{queue,policy,clock:()=>now});
    auto.savePolicy({version:0,enabled:true,mode:'switch-provider',allowedRoutes:['codex-subscription','local']},evidence(25));
    const work=task(),input=auto.makeInput(work,{requestId:randomUUID(),version:0,sourceHash:work.sourceHash,policyVersion:1,model:'test-model'},evidence(25));
    queue.enqueue({id:input.requestId,taskId:work.id,taskVersion:0,routeId:automaticFingerprint(work.id,input),linkId:null},input);
    auto.defer(queue.claim(input.requestId).record,input,0,now+1000);
    const wait=auto.nextWait();
    assert.equal(auto.stopWait(input.requestId).state,'cancelled');
    assert.equal(auto.successor(wait,work,input),null);
    auto.savePolicy({version:1,enabled:false,mode:'switch-provider',allowedRoutes:[]},null);
    assert.equal(auto.validate(work,input),false);
  } finally { db.close(); }
});

test('default selection and explicit override require a verified inventory',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const queue=openWorkstationQueue(db,{clock:()=>now}),policy=openSubscriptionPolicy(db);
    const auto=openNativeAutomatic(db,{queue,policy,clock:()=>now});
    auto.savePolicy({version:0,enabled:true,mode:'wait-for-reset',allowedRoutes:['codex-subscription']},evidence(25));
    const work=task(),request={requestId:randomUUID(),version:0,sourceHash:work.sourceHash,policyVersion:1};
    assert.equal(auto.makeInput(work,request,evidence(25)).model,'test-model');
    assert.throws(()=>auto.makeInput(work,request,{...evidence(25),modelInventory:{models:['test-model'],defaultModel:null}}),/default model/);
    assert.throws(()=>auto.makeInput(work,{...request,model:'not-listed'},evidence(25)),/not in the provider inventory/);
    assert.throws(()=>auto.makeInput(work,request,{...evidence(25),modelInventory:null}),/inventory is unavailable/);
  } finally {db.close();}
});

test('legacy recovery bindings are held while separate native automatic jobs are unaffected',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const queue=openWorkstationQueue(db,{clock:()=>now}),id=randomUUID();
    db.prepare('INSERT INTO workstation_queue_recovery_bindings VALUES (?,?,?,?,?)')
      .run(id,'a'.repeat(64),'b'.repeat(64),'c'.repeat(64),'d'.repeat(64));
    assert.equal(holdsLegacyRecovery(queue,db,id,false),true);
    assert.equal(holdsLegacyRecovery(queue,db,id,true),true);
    assert.equal(holdsLegacyRecovery(queue,db,randomUUID(),false),false);
    assert.equal(holdsLegacyRecovery(queue,db,randomUUID(),true),false);
    assert.equal(holdsLegacyRecovery({hasRecoveryBinding:()=>true},db,randomUUID(),false),true);
  } finally {db.close();}
});

test('a switch successor is unique, route-bound, and rejected for stale evidence or wait mode',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const queue=openWorkstationQueue(db,{clock:()=>now}),policy=openSubscriptionPolicy(db);
    const auto=openNativeAutomatic(db,{queue,policy,clock:()=>now});
    auto.savePolicy({version:0,enabled:true,mode:'switch-provider',allowedRoutes:['codex-subscription','local']},evidence(25));
    const work=task(),body={requestId:randomUUID(),version:0,sourceHash:work.sourceHash,policyVersion:1};
    const input=auto.makeInput(work,body,evidence(25));
    queue.enqueue({id:body.requestId,taskId:work.id,taskVersion:0,routeId:automaticFingerprint(work.id,input),linkId:null},input);
    const job=queue.claim(body.requestId).record;
    const local={model:'qwen3:1.7b',engine:'ollama',backend:'ollama',modelDigest:'d'.repeat(64),
      routeRevision:'e'.repeat(64),observedAtMs:now};
    assert.equal(auto.switchSuccessor(job,work,input,{...local,observedAtMs:now-30_000},0,now+1000),null);
    const successor=auto.switchSuccessor(job,work,input,local,0,now+1000);
    assert.ok(successor);
    assert.equal(auto.switchSuccessor(job,work,input,local,0,now+1000),null);
    const selected=queue.dispatchInput(successor);
    assert.equal(selected.target,'local');assert.deepEqual(selected.local,local);
    assert.notEqual(automaticFingerprint(work.id,selected),automaticFingerprint(work.id,{...selected,local:{...local,modelDigest:'f'.repeat(64)}}));
    auto.savePolicy({version:1,enabled:true,mode:'wait-for-reset',allowedRoutes:['codex-subscription','local']},evidence(25));
    assert.equal(auto.canSwitch(work,selected),false);
  } finally {db.close();}
});
