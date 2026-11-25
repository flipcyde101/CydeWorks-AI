import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {projectCheckedPatchReview, projectQualifiedWork, qualifiedTaskId} from './qualified-work.mjs';
import {terminalWorkspace} from './test-support/terminal-workspace.mjs';
import {validateReceiptExport} from './receipt-contract.mjs';
import {createHttpAdapter} from './web-experience/adapters/http.js';

const maxDateTimestamp = 8_640_000_000_000_000;

function projectFixture({requestId = 'projected-work-fixture', startedAt, finishedAt, reviewedAt} = {}) {
  return projectQualifiedWork({
    requestId,
    taskId: qualifiedTaskId(requestId),
    phase: 'completed',
    decision: 'accepted',
    request: 'Normalize measurement limits.',
    baseRevision: '1'.repeat(40),
    modelSha256: '2'.repeat(64),
    files: [],
    passedCases: 0,
    startedAt,
    terminal: {finishedAt},
    reviewedAt,
  });
}

test('qualified Work preserves both supported timestamp limits', () => {
  const task = projectFixture({startedAt: 0, finishedAt: maxDateTimestamp, reviewedAt: maxDateTimestamp});
  const [attempt] = task.attempts;

  assert.equal(attempt.started, '1970-01-01T00:00:00.000Z');
  assert.equal(attempt.ended, '+275760-09-13T00:00:00.000Z');
  assert.equal(attempt.elapsedMs, maxDateTimestamp);
  assert.equal(task.events.at(-1).at, attempt.ended);
});

test('qualified Work leaves invalid timestamps unavailable', () => {
  const invalidTimes = [
    ['before the epoch', -1],
    ['outside the Date range', maxDateTimestamp + 1],
    ['fractional milliseconds', 0.5],
    ['numeric text', '1700000000000'],
    ['infinite number', Infinity],
    ['missing observation', undefined],
  ];
  for (const [label, value] of invalidTimes) {
    const task = projectFixture({startedAt: value, finishedAt: value, reviewedAt: value});
    const [attempt] = task.attempts;

    assert.deepEqual([attempt.started, attempt.ended], [null, null], label);
    assert.ok(task.events.every(event => event.at === null), label);
    assert.equal(Object.hasOwn(attempt, 'elapsedMs'), false, label);
  }
});

test('qualified Work keeps task and attempt IDs stable across repeated projection', () => {
  const expectedIds = ['a2fe1341-cca2-42a0-a82f-a52319b27c1f', 'd38d30cc-054b-42d9-ae23-c34709175b4c'];
  const first = projectFixture();
  const replay = projectFixture();
  const other = projectFixture({requestId: 'another-projected-work-fixture'});

  assert.deepEqual([first.id, first.attempts[0].id], expectedIds);
  assert.deepEqual([replay.id, replay.attempts[0].id], expectedIds);
  assert.notEqual(other.id, first.id);
  assert.notEqual(other.attempts[0].id, first.attempts[0].id);
});

test('checked patch review projects the affected files and the two host verdicts', () => {
  const checked = {
    files: ['limits.py', 'measurement.py', 'approved-but-unchanged.py'],
    patchedFiles: ['limits.py', 'measurement.py'],
    reproducedFromDisposableBase: true,
    baseUnchanged: true,
    verification: {provenanceAuthenticated: true, passed: true, passedCases: 12, totalCases: 12, invocationNonce: 'fixture'},
  };

  assert.deepEqual(projectCheckedPatchReview(checked), {
    affectedFiles: ['limits.py', 'measurement.py'],
    reproduction: 'verified',
    protectedChecks: {passed: 12, total: 12},
  });
  assert.deepEqual(projectCheckedPatchReview({...checked, baseUnchanged: false}), {
    affectedFiles: ['limits.py', 'measurement.py'],
    reproduction: 'unavailable',
    protectedChecks: {passed: 12, total: 12},
  });
  assert.equal(projectCheckedPatchReview({...checked, reproducedFromDisposableBase: false}).reproduction, 'unavailable');
});

test('checked patch review does not report unsupported protected results', () => {
  const verification = {provenanceAuthenticated: true, passed: true, passedCases: 12, totalCases: 12};
  for (const variant of [
    {...verification, provenanceAuthenticated: false},
    {...verification, passed: false},
    {...verification, passedCases: 11},
    {...verification, passedCases: 12.5, totalCases: 12.5},
    {...verification, passedCases: 0, totalCases: 0},
    undefined,
  ]) {
    assert.deepEqual(projectCheckedPatchReview({verification: variant}), {
      affectedFiles: [],
      reproduction: 'unavailable',
      protectedChecks: null,
    });
  }
});

test('ordinary Work projects a fixed task and receipt from the staging result', {timeout:15000}, async t => {
  const prior = process.env.BFE_STAGING_RUNNER;
  process.env.BFE_STAGING_RUNNER = 'qualified-qwen-two-file';
  let workspace;
  try {
    workspace = await terminalWorkspace(t,{startImmediately:false,uiMode:'experience',configure:async folder=>{
      await cp(new URL('./staging-web/',import.meta.url),join(folder,'staging-web'),{recursive:true});
      await writeFile(join(folder,'two-file-staging.mjs'),String.raw`
import {createHash} from 'node:crypto';
import {projectCheckedPatchReview} from './qualified-work.mjs';
export function createTwoFileStaging(){
  const taskId='f4914066-27b5-489e-83a0-daf90e69b331', requestId='browser-synthetic';
  const patch=[
    'diff --git a/limits.py b/limits.py', '--- a/limits.py', '+++ b/limits.py', '@@ -1 +1 @@',
    '-limit = 4', '+limit = 8',
    'diff --git a/measurement.py b/measurement.py', '--- a/measurement.py', '+++ b/measurement.py', '@@ -1 +1 @@',
    '-scale = 2', '+scale = 3',
  ].join('\n')+'\n';
  const patchSha256=createHash('sha256').update(patch).digest('hex');
  const patchReview=projectCheckedPatchReview({
    patchedFiles:['limits.py','measurement.py'],reproducedFromDisposableBase:true,baseUnchanged:true,
    verification:{provenanceAuthenticated:true,passed:true,passedCases:12,totalCases:12},
  });
  let phase='ready',decision=null,starts=0;
  function status() { return {taskId,requestId,approval:'scope', phase, decision, generation:'current', starts,
    baseRevision:'1'.repeat(40), modelSha256:'2'.repeat(64),
    request:'Normalize measurements.', route:'Synthetic stage', files:[{name:'limits.py',sha256:'e'.repeat(64),source:'fixture'},{name:'measurement.py',sha256:'f'.repeat(64),source:'fixture'}],
    patch:phase==='completed'?patch:undefined,patchSha256,passedCases:12,baseUnchanged:true,
    patchReview:phase==='completed'?patchReview:undefined,
    startedAt:phase==='ready'?null:1700000000000,
    terminal:phase==='completed'?{cleanup:'verified',modelOutcome:'settled',finishedAt:1700000003000}:null}; }
  return {taskId,status,isActive:()=>false,
    act(){ if(phase==='ready'){phase='completed';starts++;} return status(); },
    review(body){ if(body.requestId!==requestId||body.patchSha256!==patchSha256)throw Object.assign(Error('Changed candidate'),{status:409});decision=body.decision;return status();},
    download(body){if(body.patchSha256!==patchSha256)throw Error('changed candidate');return patch;}
  };
}
`);
    }});
  } finally {
    if(prior===undefined)delete process.env.BFE_STAGING_RUNNER;
    else process.env.BFE_STAGING_RUNNER=prior;
  }
  const {request}=workspace;
  const snapshot=await (await request('/api/tasks')).json();
  const fixed=snapshot.tasks.find(item=>item.title==='Repair measurement limits');
  assert.ok(fixed,'the fixed task appears in Work');
  const path='/api/tasks/'+fixed.id;
  const adapter=createHttpAdapter({fetchImpl:(target,options)=>request(target,options?.body?JSON.parse(options.body):undefined)});
  assert.equal((await adapter.readiness()).taskId,workspace.task.id);
  assert.equal((await request(path,undefined,{authenticated:false})).status,401);
  const pending=await (await request(path)).json();
  assert.equal(pending.status,'draft');
  assert.equal(pending.qualified.patchReview, undefined);
  assert.equal(pending.qualified.files.length,2);
  assert.equal(pending.attempts.length,0);
  const startBody={requestId:pending.qualified.requestId,approval:pending.qualified.approval,approved:true};
  assert.equal((await request('/api/staging/two-file/start',startBody)).status,200);
  assert.equal((await request('/api/staging/two-file/start',startBody)).status,200);
  const reviewing=await (await request(path)).json();
  assert.equal(reviewing.status,'review');
  assert.equal(reviewing.attempts.length,1);
  assert.equal(reviewing.qualified.baseUnchanged,true);
  assert.deepEqual(reviewing.qualified.patchReview, {
    affectedFiles: ['limits.py','measurement.py'],
    reproduction: 'verified',
    protectedChecks: {passed: 12, total: 12},
  });
  assert.match(reviewing.qualified.patch,/diff --git a\/limits\.py b\/limits\.py/);
  assert.match(reviewing.qualified.patch,/diff --git a\/measurement\.py b\/measurement\.py/);
  assert.equal((await request(path+'/run',{})).status,409);
  const review={requestId:reviewing.qualified.requestId,patchSha256:reviewing.qualified.patchSha256,decision:'accepted'};
  const download={requestId:review.requestId,patchSha256:review.patchSha256};
  assert.equal((await request('/api/staging/two-file/download',download)).status,409);
  assert.equal((await request('/api/staging/two-file/review', {...review,patchSha256:'0'.repeat(64)})).status,409);
  assert.equal((await request('/api/staging/two-file/review',review)).status,200);
  assert.equal((await request('/api/staging/two-file/download',download)).status,200);
  const record=await (await request(path+'/receipt')).json();
  assert.equal(record.available,true);
  assert.equal(validateReceiptExport(record).ok,true);
  assert.equal(record.run.accepted,true);
  assert.equal(record.run.attempts.length,1);
  assert.equal(record.run.attempts[0].cost,null);
  assert.equal(record.evidence.attempts[0].checks.passed,12);
  assert.doesNotMatch(JSON.stringify(record),/limit = 8|scale = 3|fixture|Normalize measurements/i);
  const accepted=await (await request(path)).json();
  const key=new URLSearchParams({version:String(accepted.version),attemptId:accepted.attempts[0].id,artifactHash:accepted.qualified.patchSha256,format:'patch'});
  const file=await request(path+'/artifact?'+key);
  assert.equal(file.status,200);
  const returned=await file.text();
  assert.equal(returned,reviewing.qualified.patch);
  assert.equal(createHash('sha256').update(returned).digest('hex'),accepted.qualified.patchSha256);
  assert.equal(file.headers.get('x-artifact-sha256'),accepted.qualified.patchSha256);
  assert.equal((await request('/api/session/lock',{})).status,200);
  assert.equal((await request(path+'/receipt')).status,401);
});
