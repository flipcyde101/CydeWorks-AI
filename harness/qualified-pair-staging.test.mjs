import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {builderProof,createQualifiedPairStaging} from './qualified-pair-staging.mjs';

const patch='synthetic checked patch';
const sourceHash='a'.repeat(64),patchHash=createHash('sha256').update(patch).digest('hex'),reviewHash='c'.repeat(64);
const actionBody=stage=>{const {id,version,planHash,scopeHash}=stage.status();return {id,version,planHash,scopeHash};};
const approve=stage=>stage.act('approve',{...actionBody(stage),confirm:true});
const run=stage=>stage.act('run',actionBody(stage));

function workerReplay(value=patch){
  return {outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
    result:{patch:value,checked:{claimId:'protected-builder',patchSha256:createHash('sha256').update(value).digest('hex')}}};
}

test('builder proof requires completion, verified cleanup and model settlement independently',()=>{
  for(const omit of [
    replay=>{replay.outcome='held';},
    replay=>{replay.terminal.cleanup='unknown';},
    replay=>{replay.terminal.modelOutcome='unknown';},
  ]){
    const replay=workerReplay();
    omit(replay);
    assert.equal(builderProof(replay),null);
  }
});

test('builder proof accepts an exact 65536-byte string and rejects malformed or oversize patch bytes',()=>{
  const exact='é'.repeat(32768);
  const replay=workerReplay(exact);
  assert.deepEqual(builderProof(replay),{receiptId:'protected-builder',
    artifact:{patch:exact,artifactHash:replay.result.checked.patchSha256}});
  for(const value of ['',Buffer.from('synthetic patch'),exact+'x'])
    assert.equal(builderProof(workerReplay(value)),null);
  const mismatched=workerReplay();
  mismatched.result.checked.patchSha256='e'.repeat(64);
  assert.equal(builderProof(mismatched),null);
});

test('builder proof does not return an absent or non-string receipt identity',()=>{
  for(const claimId of ['',false,123]){
    const replay=workerReplay();
    replay.result.checked.claimId=claimId;
    assert.equal(builderProof(replay),null);
  }
});

function setup(t,overrides={}) {
  const database=new DatabaseSync(':memory:');
  t.after(()=>database.close());
  let result=null,busy=false;
  const calls=[];
  const binding={database,taskId:'fixed-task',scopeHash:sourceHash,sourcePaths:['limits.py','measurement.py'],
    builderRequest:'Change the two approved files',
    readBuilder(requestId){calls.push(['read',requestId]);return result;},
    async startBuilder(job) {
      calls.push(['build',job.requestId]);job.authorize();
      result={outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
        result:{patch,checked:{claimId:'protected-builder',patchSha256:patchHash}}};
    },
    async startReviewer(job,artifact) {
      calls.push(['review',job.requestId,artifact]);
      job.authorize();
      return {requestId:job.requestId,scopeHash:job.scopeHash,role:'reviewer',
        receiptId:'protected-reviewer',reviewedArtifactHash:artifact.artifactHash,
        cleanup:'verified',outcome:'passed',artifactHash:reviewHash};
    },
    readReviewer(){return null;},
    workspaceBusy:()=>busy,
    ...overrides,
  };
  const stage=createQualifiedPairStaging(binding);
  return {stage,calls,binding,setResult:value=>{result=value;},setBusy:value=>{busy=value;}};
}

test('two explicit staging actions connect the managed builder and the exact protected reviewer artifact',async t=>{
  const {stage,calls}=setup(t);
  assert.equal(stage.status().status,'draft');
  assert.deepEqual(stage.status().plan.nodes[0].writes,['limits.py','measurement.py']);
  await assert.rejects(run(stage),/approval/i);
  await approve(stage);
  assert.equal((await run(stage)).nodes[0].status,'succeeded');
  assert.equal(calls.filter(item=>item[0]==='review').length,0);
  assert.equal((await run(stage)).status,'completed');
  assert.deepEqual(calls.map(item=>item[0]),['build','read','read','review']);
  assert.equal(calls[0][1],stage.builderRequestId);
  assert.equal(calls[1][1],stage.builderRequestId);
  assert.deepEqual(calls[3][2],{patch,artifactHash:patchHash});
  assert.equal(stage.status().nodes[1].receipt.reviewedArtifactHash,patchHash);
  assert.doesNotMatch(JSON.stringify(stage.status()),/synthetic checked patch/);
});

test('the fixed plan rejects client overrides, stale actions, and an occupied workspace',async t=>{
  const {stage,calls,setBusy}=setup(t);
  const old=actionBody(stage);
  await assert.rejects(stage.act('approve',{...old,confirm:true,model:'replacement'}),{status:400});
  await approve(stage);
  await assert.rejects(stage.act('run',old),{status:409});
  setBusy(true);
  await assert.rejects(run(stage),{status:409});
  assert.deepEqual(calls,[]);
});

test('staging without an added workspace check can start the approved builder',async t=>{
  const {stage,calls}=setup(t,{workspaceBusy:undefined});
  await approve(stage);
  assert.equal((await run(stage)).nodes[0].status,'succeeded');
  assert.equal(calls.filter(item=>item[0]==='build').length,1);
});

test('a changed or incomplete builder replay holds the reviewer without forwarding bytes',async t=>{
  const {stage,calls,setResult}=setup(t);
  await approve(stage);
  await run(stage);
  setResult({outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
    result:{patch:'changed',checked:{claimId:'protected-builder',patchSha256:'e'.repeat(64)}}});
  assert.equal((await run(stage)).status,'needs-recovery');
  assert.equal(stage.holdsWorker(),true);
  assert.equal(calls.filter(item=>item[0]==='review').length,0);
});

test('the same patch from a different builder receipt cannot reach the reviewer',async t=>{
  const {stage,calls,setResult}=setup(t);
  await approve(stage);
  await run(stage);
  setResult({outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
    result:{patch,checked:{claimId:'different-builder',patchSha256:patchHash}}});
  assert.equal((await run(stage)).status,'needs-recovery');
  assert.equal(calls.filter(item=>item[0]==='review').length,0);
});

test('startup preserves the exact plan and never resumes an interrupted lease by dispatching',async t=>{
  const {stage,binding,calls}=setup(t);
  await approve(stage);
  await run(stage);
  const restarted=createQualifiedPairStaging(binding);
  await restarted.recover();
  assert.equal(restarted.status().id,stage.status().id);
  assert.equal(restarted.builderRequestId,stage.builderRequestId);
  assert.equal(restarted.status().status,'needs-approval');
  await assert.rejects(run(restarted),/approval/i);
  assert.equal(calls.filter(item=>item[0]==='build').length,1);
  assert.throws(()=>createQualifiedPairStaging({...binding,scopeHash:'f'.repeat(64)}),/changed/i);
});

test('lock retires the unused approval after the active builder settles',async t=>{
  let finish,checked=null;
  const {stage,calls}=setup(t,{
    readBuilder:()=>checked,
    async startBuilder(job) {
      job.authorize();
      await new Promise(resolve=>{finish=resolve;});
      job.authorize();
      checked={outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
        result:{patch,checked:{claimId:'protected-builder',patchSha256:patchHash}}};
    },
  });
  await approve(stage);
  assert.equal((await run(stage)).nodes[0].status,'running');
  stage.revokeApproval();
  finish();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stage.status().nodes[0].status,'succeeded');
  assert.equal(stage.status().status,'needs-approval');
  await assert.rejects(run(stage),{status:409});
  assert.deepEqual(calls,[]);
});

test('startup adopts an exact protected builder result and requires a new reviewer approval',async t=>{
  let reads=0,started=0;
  const {stage,binding}=setup(t,{
    async startBuilder(){started++;},
    readBuilder(){
      if(++reads===1)throw Error('Controller stopped after the protected write');
      return {outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
        result:{patch,checked:{claimId:'protected-builder',patchSha256:patchHash}}};
    },
  });
  await approve(stage);
  assert.equal((await run(stage)).status,'needs-recovery');
  const restarted=createQualifiedPairStaging(binding);
  assert.equal((await restarted.recover()).status,'needs-approval');
  assert.equal(restarted.status().nodes[0].receipt.receiptId,'protected-builder');
  assert.equal(restarted.status().nodes[1].status,'pending');
  await assert.rejects(run(restarted),{status:409});
  assert.equal(started,1);
});

test('startup adopts a settled builder failure without dispatching the reviewer',async t=>{
  let reads=0,started=0;
  const {stage,binding,calls}=setup(t,{
    async startBuilder(){started++;},
    readBuilder(){
      if(++reads===1)throw Error('Controller stopped after the terminal write');
      return {outcome:'failed',terminal:{cleanup:'verified',modelOutcome:'settled',receiptId:'protected-failure'}};
    },
  });
  await approve(stage);
  assert.equal((await run(stage)).status,'needs-recovery');
  const restarted=createQualifiedPairStaging(binding);
  assert.equal((await restarted.recover()).status,'needs-attention');
  assert.equal(restarted.status().nodes[0].receipt.outcome,'failed');
  assert.equal(restarted.status().nodes[0].artifactHash,null);
  assert.equal(restarted.holdsWorker(),false);
  await assert.rejects(run(restarted),{status:409});
  assert.equal(started,1);
  assert.deepEqual(calls,[]);
});

for(const modelOutcome of ['not-dispatched','settled','unknown']) {
  test('builder Stop after verified guest cleanup with model outcome '+modelOutcome,async t=>{
    let replay=null;
    const {stage}=setup(t,{
      readBuilder:()=>replay,
      async startBuilder(job) {
        await new Promise(resolve=>job.signal.addEventListener('abort',resolve,{once:true}));
        assert.equal(job.wasStopped(),true);
        replay={outcome:'stopped',terminal:{cleanup:'verified',modelOutcome,receiptId:'protected-builder-stop'}};
      },
    });
    await approve(stage);
    assert.equal((await run(stage)).nodes[0].status,'running');
    await stage.act('stop',actionBody(stage));
    await new Promise(resolve=>setImmediate(resolve));
    const stopped=modelOutcome!=='unknown';
    assert.equal(stage.status().status,stopped?'stopped':'needs-recovery');
    assert.equal(stage.holdsWorker(),!stopped);
  });
}

test('staging reports the exhausted parent allowance without starting a review',async t=>{
  const {stage,calls}=setup(t,{parentCompletionTokenCap:512});
  await approve(stage);
  await run(stage);
  await assert.rejects(run(stage),{status:409,message:'The parent completion token allowance is exhausted.'});
  assert.equal(stage.status().nodes[1].status,'pending');
  assert.equal(calls.some(([action])=>action==='review'),false);
});

test('a pre-budget staging plan retains its exact durable definition and effective default',async t=>{
  const {stage,binding}=setup(t);
  const current=stage.status();
  const {parentCompletionTokenCap,...legacy}=current.plan;
  assert.equal(parentCompletionTokenCap,1024);
  const definition=JSON.stringify(legacy);
  const legacyHash=createHash('sha256').update(definition).digest('hex');
  binding.database.prepare('UPDATE swarm_plans SET definition=?,digest=? WHERE id=?').run(definition,legacyHash,current.id);
  const reopened=createQualifiedPairStaging(binding);
  assert.equal(reopened.status().planHash,legacyHash);
  await approve(reopened);
  await run(reopened);
  assert.equal((await run(reopened)).status,'completed');
  assert.throws(()=>createQualifiedPairStaging({...binding,parentCompletionTokenCap:512}),/scope changed/i);
});
