import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createQualifiedPairStaging} from './qualified-pair-staging.mjs';

const patch='synthetic checked patch';
const sourceHash='a'.repeat(64),patchHash=createHash('sha256').update(patch).digest('hex'),reviewHash='c'.repeat(64);
const actionBody=stage=>{const {id,version,planHash,scopeHash}=stage.status();return {id,version,planHash,scopeHash};};
const approve=stage=>stage.act('approve',{...actionBody(stage),confirm:true});
const run=stage=>stage.act('run',actionBody(stage));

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
