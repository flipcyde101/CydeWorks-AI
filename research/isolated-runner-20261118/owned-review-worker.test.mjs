import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SwarmCoordinator} from '../../harness/swarm.mjs';
import {createSwarmDispatch} from '../../harness/swarm-dispatch.mjs';
import {digest} from './runner-lifecycle.mjs';
import {ownedModelRoute} from './owned-model-connection.mjs';

const patch=['limits.py','measurement.py'].map(name=>
  'diff --git a/'+name+' b/'+name+'\n--- a/'+name+'\n+++ b/'+name+'\n@@ -1 +1 @@\n-old\n+new\n').join('');
const artifactHash=digest(patch);
const route=ownedModelRoute({pid:11,port:45123,birthTicks:'638000000000000000',
  modelSha256:'a'.repeat(64),serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)});

async function setup(t,{cleanup='verified',review,authorize=()=>{}}={}) {
  const {executeOwnedReviewer,readOwnedReviewerCompletion}=await import('./owned-review-worker.mjs');
  const journalDirectory=mkdtempSync(join(tmpdir(),'owned-review-'));
  t.after(()=>rmSync(journalDirectory,{recursive:true,force:true}));
  const control=new AbortController(),calls=[];
  const profile='opencode-qwen-review';
  const host={profile,async start({nonce,record}){
    calls.push('start');
    const identity={schema:'cydeworks.opencode-stop.v1',nonce,profile,
      init:{pid:21,start:'400',pidNs:'pid:[1234]'},bwrap:{pid:20,start:'390',pidNs:'pid:[1233]'},
      bootId:'fixture-boot',birthIdentity:'fixture-boot:21:400:pid:[1234]',uid:65534,depth:1};
    record(identity);
    calls.push('released');
    return identity;
  },async stopAndVerify(){calls.push('stop');return {cleanup};}};
  const readReview=review??(async ({claim,artifactHash:boundHash,authorize:check})=>{
    calls.push('model');
    check();
    const {prepareTwoFileReviewScope}=await import('./owned-qwen.mjs');
    const {promptDigest}=prepareTwoFileReviewScope({patch,artifactHash});
    claim.beginModelIntent(promptDigest);
    claim.recordModelSettlement?.('settled');
    return {reviewedArtifactHash:boundHash,opinionHash:digest('synthetic opinion'),opinion:{verdict:'looks-correct',comment:'SYNTHETIC_COMMENT'},
      receipt:{state:'settled',dispatched:1,completed:1}};
  });
  const job={requestId:'swarm-'+digest('synthetic review'),scopeHash:digest('synthetic source'),role:'reviewer',
    writes:[],route:{engine:'opencode',model:'qwen3-4b-local'},reviewedArtifactHash:artifactHash,signal:control.signal,authorize};
  const input={job,host,route,artifact:{patch,artifactHash},journalDirectory};
  return {run:(changes={})=>executeOwnedReviewer({...input,...changes},{requestReview:readReview}),
    read:(changes={})=>readOwnedReviewerCompletion({...input,...changes}),input,calls,control,journalDirectory};
}

test('the host journals the reviewer identity, verifies cleanup and refuses a second launch of the same request',async t=>{
  const {run,input,calls,journalDirectory}=await setup(t);
  const result=await run();
  assert.equal(result.outcome,'passed');
  assert.equal(result.cleanup,'verified');
  assert.equal(result.reviewedArtifactHash,artifactHash);
  assert.equal(result.artifactHash,digest('synthetic opinion'));
  assert.deepEqual(calls,['start','released','model','stop']);
  const journalName=input.job.requestId+'.review.jsonl';
  assert.deepEqual(readdirSync(journalDirectory).sort(),[journalName,journalName+'.complete']);
  const journal=readFileSync(join(journalDirectory,journalName),'utf8');
  assert.doesNotMatch(journal,/SYNTHETIC_COMMENT|diff --git/);
  const rows=journal.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.map(row=>row.state),['claimed','launching','owned','model-intent','review-model-settlement','review-completed']);
  assert.equal(rows[0].scope.requestId,input.job.requestId);
  assert.equal(rows[0].scope.artifactHash,artifactHash);
  assert.equal(result.receiptId,rows[0].id);
  await assert.rejects(run(),/EEXIST|reserved/i);
  assert.equal(calls.filter(entry=>entry==='start').length,1);
});

test('an exact durable review journal can be read after the host returns',async t=>{
  const {run,read,input,calls}=await setup(t);
  assert.equal(read(),null);
  const result=await run();
  assert.deepEqual(read(),result);
  assert.equal(read({job:{...input.job,scopeHash:digest('wrong source')}}),null);
  assert.equal(read({job:{...input.job,reviewedArtifactHash:digest('wrong patch')}}),null);
  assert.equal(read({route:ownedModelRoute({...input.route.identity,modelSha256:digest('different model')})}),null);
  assert.deepEqual(read({route:ownedModelRoute({...input.route.identity,pid:34,port:45124})}),result);
  assert.equal(calls.filter(entry=>entry==='start').length,1);
});

for(const stop of [false,true]) {
  test('a second controller adopts the real private journal '+(stop?'as stopped':'as completed')+' without dispatch',async t=>{
    let firstDb,secondDb;
    t.after(()=>{firstDb?.close();secondDb?.close();});
    const {run,read,input,calls,journalDirectory}=await setup(t);
    const dbPath=join(journalDirectory,'team.sqlite');
    firstDb=new DatabaseSync(dbPath);
    secondDb=new DatabaseSync(dbPath);
    const checkpoint=Promise.withResolvers(),returnToController=Promise.withResolvers();
    const selectedRoute=input.job.route,scopeHash=input.job.scopeHash;
    const runner={
      async run(job) {
        if(job.role==='builder')return {requestId:job.requestId,role:'builder',scopeHash,
          receiptId:'observed-builder',cleanup:'verified',outcome:'passed',artifactHash};
        const result=await run({job}).catch(error=>{checkpoint.reject(error);throw error;});
        checkpoint.resolve(result);
        await returnToController.promise;
        return result;
      },
      recoverReview(job) {
        assert.match(job.builderRequestId,/^swarm-/);
        return read({job});
      },
    };
    const open=db=>createSwarmDispatch({coordinator:new SwarmCoordinator(db),runner,localRoute:selectedRoute});
    const original=open(firstDb),restored=open(secondDb);
    const draft=original.create({title:'Synthetic patch and review',parentTaskId:'recovery-fixture',scopeHash,maxConcurrent:1,nodes:[
      {id:'build',role:'builder',request:'Propose fixed change',route:selectedRoute,dependsOn:[],writes:['limits.py','measurement.py']},
      {id:'review',role:'reviewer',request:'Review fixed change',route:selectedRoute,dependsOn:['build'],writes:[]},
    ]});
    original.approve(draft.id,draft.planHash,scopeHash);
    await original.runNext(draft.id,scopeHash);
    const active=original.runNext(draft.id,scopeHash);
    try {
      assert.equal((await checkpoint.promise).outcome,'passed');
      if(stop)original.stop(draft.id);
      assert.equal(restored.recoverInterrupted(),1);
      const result=await restored.recoverReview(draft.id);
      assert.equal(result.status,stop?'stopped':'completed');
      assert.equal(result.nodes[1].artifactHash,stop?null:digest('synthetic opinion'));
      assert.equal(result.nodes[1].receipt.outcome,stop?'stopped':'passed');
      assert.deepEqual(await restored.recoverReview(draft.id),result);
    } finally {
      returnToController.resolve();
      await active;
    }
    assert.deepEqual(calls,['start','released','model','stop']);
  });
}

test('a missing, partial, or mismatched completion anchor leaves the journal unresolved',async t=>{
  const {run,read,input,journalDirectory}=await setup(t);
  const result=await run();
  const path=join(journalDirectory,input.job.requestId+'.review.jsonl');
  const anchor=path+'.complete';
  const complete=readFileSync(anchor,'utf8');
  const original=readFileSync(path,'utf8');
  for(const corrupt of ['{',JSON.stringify({...JSON.parse(complete),digest:'f'.repeat(64)})]){
    writeFileSync(anchor,corrupt);
    assert.equal(read(),null);
  }
  writeFileSync(anchor,complete);
  assert.deepEqual(read(),result);
  writeFileSync(path,original+'{}\n');
  assert.equal(read(),null);
  writeFileSync(path,original);
  rmSync(anchor);
  assert.equal(read(),null);
});

test('a reader cannot see a complete anchor while its private write is flushing',async t=>{
  const {run,read,journalDirectory}=await setup(t);
  const original=fs.fsyncSync;
  let checked=false;
  fs.fsyncSync=fd=>{
    const pending=readdirSync(journalDirectory).find(name=>name.endsWith('.pending'));
    if(pending&&fs.statSync(join(journalDirectory,pending)).ino===fs.fstatSync(fd).ino) {
      checked=true;
      assert.equal(read(),null);
      throw Error('synthetic checkpoint flush failure');
    }
    return original(fd);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(run(),/synthetic checkpoint flush failure/);
    assert.equal(checked,true);
    assert.equal(read(),null);
    assert.ok(readdirSync(journalDirectory).every(name=>name.endsWith('.review.jsonl')));
  } finally {fs.fsyncSync=original;syncBuiltinESMExports();}
});

test('checkpoint publication never replaces an existing file',async t=>{
  const {run,read,input,journalDirectory}=await setup(t);
  const anchor=join(journalDirectory,input.job.requestId+'.review.jsonl.complete');
  writeFileSync(anchor,'existing checkpoint');
  await assert.rejects(run(),/EEXIST/);
  assert.equal(readFileSync(anchor,'utf8'),'existing checkpoint');
  assert.equal(read(),null);
  assert.equal(readdirSync(journalDirectory).some(name=>name.endsWith('.pending')),false);
});

test('the recovery descriptor stops at the bound even if the journal grows during the read',async t=>{
  const {run,read,input,journalDirectory}=await setup(t);
  await run();
  const journal=join(journalDirectory,input.job.requestId+'.review.jsonl');
  const inode=fs.statSync(journal).ino;
  const original=fs.readSync;
  let changed=false,bytes=0;
  fs.readSync=(fd,...args)=>{
    if(fs.fstatSync(fd).ino!==inode)return original(fd,...args);
    if(!changed){changed=true;fs.appendFileSync(journal,' '.repeat(70000));}
    const count=original(fd,...args);
    bytes+=count;
    return count;
  };
  syncBuiltinESMExports();
  try {
    assert.equal(read(),null);
    assert.equal(changed,true);
    assert.ok(bytes>0&&bytes<=65537);
  } finally {fs.readSync=original;syncBuiltinESMExports();}
});

test('a mismatched artifact or writer scope is rejected before the host reserves or starts a worker',async t=>{
  const {run,input,calls,journalDirectory}=await setup(t);
  await assert.rejects(run({artifact:{patch,artifactHash:'0'.repeat(64)}}),/review scope/i);
  await assert.rejects(run({job:{...input.job,writes:['limits.py']}}),/review scope/i);
  await assert.rejects(run({host:{...input.host,profile:'opencode-qwen-two-file'}}),/review scope/i);
  assert.deepEqual(calls,[]);
  assert.deepEqual(readdirSync(journalDirectory),[]);
});

test('the reviewer never reports verified work on unknown cleanup or interrupted inference',async t=>{
  const unknown=await setup(t,{cleanup:'unknown'});
  assert.equal((await unknown.run()).cleanup,'unknown');
  const stopped=await setup(t,{review:async()=>{stopped.control.abort();throw Error('SYNTHETIC_INTERNAL_FAILURE');}});
  const result=await stopped.run();
  assert.equal(result.outcome,'stopped');
  assert.equal(result.cleanup,'verified');
  assert.equal(Object.hasOwn(result,'artifactHash'),false);
  assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC_INTERNAL_FAILURE/);
});

test('the held worker cannot release after approval vanishes during setup',async t=>{
  let calls=0;
  const {run,calls:events}=await setup(t,{authorize(){if(++calls===2)throw Error('Approval expired');}});
  assert.equal((await run()).outcome,'failed');
  assert.deepEqual(events,['start','stop']);
});

test('the held worker rechecks approval after its identity is durably recorded',async t=>{
  let checks=0;
  const {run,calls,journalDirectory}=await setup(t,{authorize(){if(++checks===3)throw Error('Approval expired');}});
  assert.equal((await run()).outcome,'failed');
  assert.deepEqual(calls,['start','stop']);
  const path=join(journalDirectory,readdirSync(journalDirectory)[0]);
  const rows=readFileSync(path,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(rows.some(row=>row.state==='owned'));
  assert.ok(rows.every(row=>row.state!=='model-intent'));
});

test('a release with a different identity keeps the worker slot held',async t=>{
  const {run,input,calls}=await setup(t);
  const host={...input.host,async start(args){
    const recorded=await input.host.start(args);
    return {...recorded,init:{pid:22,start:'401'}};
  }};
  const result=await run({host});
  assert.deepEqual(calls,['start','released','stop']);
  assert.equal(result.cleanup,'unknown');
  assert.equal(result.outcome,'unknown');
});

test('artifact metadata cannot replace the owned route, signal, or journal authority',async t=>{
  const {run,input,calls}=await setup(t);
  const artifact={...input.artifact,route:null,host:null,identity:null,signal:null,
    authorize:()=>assert.fail('artifact supplied authority')};
  assert.equal((await run({artifact})).outcome,'passed');
  assert.deepEqual(calls,['start','released','model','stop']);
});

test('Stop after model intent keeps the host held when guest termination is the only proof',async t=>{
  const {prepareTwoFileReviewScope}=await import('./owned-qwen.mjs');
  const setupRun=await setup(t,{review:async ({claim})=>{
    claim.beginModelIntent(prepareTwoFileReviewScope({patch,artifactHash}).promptDigest);
    setupRun.control.abort();
    throw Error('connection ended');
  }});
  const result=await setupRun.run();
  assert.equal(result.outcome,'unknown');
  assert.equal(result.cleanup,'unknown');
  const path=join(setupRun.journalDirectory,readdirSync(setupRun.journalDirectory)[0]);
  const terminal=JSON.parse(readFileSync(path,'utf8').trim().split('\n').at(-1));
  assert.equal(terminal.workerCleanup,'verified');
  assert.equal(terminal.modelOutcome,'unknown');
});

test('an active reviewer Stop records a signal only with verified same-boot evidence',async t=>{
  const invalid=[{confirmedAbsent:false},{sameBoot:false},{pendingModelRequest:false},
    {signalled:['bwrap']},{signalled:'init'},{cleanup:'unknown'}];
  for(const variation of [...invalid,null]){
    const {prepareTwoFileReviewScope}=await import('./owned-qwen.mjs');
    const staged=await setup(t,{review:async ({claim})=>{
      claim.beginModelIntent(prepareTwoFileReviewScope({patch,artifactHash}).promptDigest);
      staged.control.abort();
      throw Error('connection ended');
    }});
    const host={...staged.input.host,async stopAndVerify(){
      const {cleanup='verified',confirmedAbsent=true,...live}=variation??{};
      return {cleanup,evidence:{confirmedAbsent,
        liveStop:{pendingModelRequest:true,signalled:['init'],sameBoot:true,...live}}};
    }};
    const result=await staged.run({host});
    assert.equal(result.outcome,'unknown');
    const path=join(staged.journalDirectory,staged.input.job.requestId+'.review.jsonl');
    const terminal=JSON.parse(readFileSync(path,'utf8').trim().split('\n').at(-1));
    assert.equal(terminal.liveWorkerStop,variation?undefined:true);
  }
});

test('a positively undispatched model attempt can settle Stop once the guest exits',async t=>{
  const {prepareTwoFileReviewScope}=await import('./owned-qwen.mjs');
  const setupRun=await setup(t,{review:async ({claim})=>{
    claim.beginModelIntent(prepareTwoFileReviewScope({patch,artifactHash}).promptDigest);
    setupRun.control.abort();
    claim.recordModelSettlement?.('not-dispatched');
    throw Error('peer refused');
  }});
  const result=await setupRun.run();
  assert.equal(result.outcome,'stopped');
  assert.equal(result.cleanup,'verified');
  const recovered=setupRun.read();
  assert.equal(recovered.outcome,'stopped');
  assert.equal(recovered.reviewedArtifactHash,artifactHash);
});

test('a reviewer cannot report settlement before recording model intent',async t=>{
  const staged=await setup(t,{review:async ({claim})=>{
    claim.recordModelSettlement('unknown');
    staged.control.abort();
    throw Error('stopped before model intent');
  }});
  assert.equal((await staged.run()).outcome,'stopped');
  const path=join(staged.journalDirectory,staged.input.job.requestId+'.review.jsonl');
  const rows=readFileSync(path,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows.some(row=>row.state==='review-model-settlement'),false);
  assert.equal(rows.at(-1).modelOutcome,'not-dispatched');
});

test('Stop starts guest cleanup while the existing model response drains',async t=>{
  const modelStarted=Promise.withResolvers(),drain=Promise.withResolvers(),guestStop=Promise.withResolvers();
  const staged=await setup(t,{review:async ({claim})=>{
    const {prepareTwoFileReviewScope}=await import('./owned-qwen.mjs');
    claim.beginModelIntent(prepareTwoFileReviewScope({patch,artifactHash}).promptDigest);
    modelStarted.resolve();
    await drain.promise;
    claim.recordModelSettlement('settled');
  }});
  const host={...staged.input.host,async stopAndVerify(){
    guestStop.resolve();
    return {cleanup:'verified',evidence:{confirmedAbsent:true,
      liveStop:{sameBoot:true,pendingModelRequest:true,signalled:['init']}}};
  }};
  const pending=staged.run({host});
  try {
    await Promise.race([modelStarted.promise,pending.then(()=>assert.fail('model was not dispatched'))]);
    staged.control.abort();
    const cleanupStarted=await Promise.race([guestStop.promise.then(()=>true),new Promise(resolve=>setImmediate(()=>resolve(false)))]);
    assert.equal(cleanupStarted,true,'guest Stop must not wait for the model drain');
  } finally {
    drain.resolve();
    await pending;
  }
  assert.equal((await pending).outcome,'stopped');
});
