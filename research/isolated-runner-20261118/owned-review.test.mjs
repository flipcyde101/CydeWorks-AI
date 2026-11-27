import assert from 'node:assert/strict';
import test from 'node:test';
import {digest} from './runner-lifecycle.mjs';
import {ownedModelRoute} from './owned-model-connection.mjs';
import * as worker from './owned-qwen.mjs';

const fixturePatch = (prefix='') => ['limits.py','measurement.py'].map(file=>[
  'diff --git a/'+prefix+file+' b/'+prefix+file,
  '--- a/'+prefix+file, '+++ b/'+prefix+file, '@@ -1 +1 @@', '-old', '+new', '',
].join('\n')).join('');
const patch=fixturePatch();
const artifactHash=digest(patch);
const model=port=>ownedModelRoute({pid:11,port,birthTicks:'638000000000000000',
  modelSha256:'a'.repeat(64),serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)});

test('the read-only prompt pins the exact checked two-file patch and fixture snapshot',()=>{
  const scope=worker.prepareTwoFileReviewScope({patch,artifactHash});
  assert.equal(scope.artifactHash,artifactHash);
  assert.equal(scope.promptDigest,digest(scope.prompt));
  assert.deepEqual(scope.fileDigests,worker.approvedTwoFileScope().fileDigests);
  assert.ok(scope.request.includes(JSON.stringify({patchSha256:artifactHash,patch})));
  assert.notEqual(scope.promptDigest,worker.approvedTwoFileScope().promptDigest);
  const nested=fixturePatch('src/');
  assert.equal(worker.prepareTwoFileReviewScope({patch:nested,artifactHash:digest(nested),layout:'nested'}).artifactHash,digest(nested));
  for(const invalid of [patch.replaceAll('limits.py','other.py'),patch.slice(patch.indexOf('diff --git a/measurement')),
    'arbitrary text',patch+'+α'.repeat(1400)]) {
    assert.throws(()=>worker.prepareTwoFileReviewScope({patch:invalid,artifactHash:digest(invalid)}),/checked patch/i);
  }
  assert.throws(()=>worker.prepareTwoFileReviewScope({patch,artifactHash:'0'.repeat(64)}),/checked patch/i);
});

test('the reviewer response is a bounded opinion and cannot carry patch or acceptance fields',()=>{
  assert.deepEqual(worker.decodeReviewOpinion('{"verdict":"needs-review","comment":"Check the lower bound."}'),
    {verdict:'needs-review',comment:'Check the lower bound.'});
  for(const raw of [null,'null','[]','{"verdict":"accepted","comment":"OK"}',
    '{"verdict":"looks-correct","comment":"OK","patch":"unapproved"}',
    '{"verdict":"looks-correct","comment":"  "}',
    JSON.stringify({verdict:'looks-correct',comment:'x'.repeat(501)})])
    assert.throws(()=>worker.decodeReviewOpinion(raw),/review opinion/i);
});

test('the review relay refuses a changed prompt before model intent or completion',async()=>{
  const frames=[];
  let messages=0;
  const host={readModelMessage:async()=>++messages===1?{type:'ready'}:{type:'model-request',promptDigest:'wrong'},
    sendModelMessage:(_identity,message)=>frames.push(message)};
  await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
    signal:new AbortController().signal,authorize(){},claim:{beginModelIntent:()=>assert.fail('unexpected intent')}}),/different scope/);
  assert.deepEqual(frames.map(frame=>[frame.type,frame.mode]),[['scope','review']]);
});

test('review approval is rechecked at model intent after the worker requests the right prompt',async()=>{
  const frames=[];
  let reads=0,checks=0;
  const expected=worker.prepareTwoFileReviewScope({patch,artifactHash});
  const host={readModelMessage:async()=>++reads===1?{type:'ready'}:{type:'model-request',promptDigest:expected.promptDigest},
    sendModelMessage:(_identity,message)=>frames.push(message)};
  await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
    signal:new AbortController().signal,authorize(){if(++checks===2)throw Error('Approval no longer current');},
    claim:{beginModelIntent:()=>assert.fail('unexpected intent')}}),/no longer current/);
  assert.equal(checks,2);
  assert.deepEqual(frames.map(frame=>frame.type),['scope']);
});
