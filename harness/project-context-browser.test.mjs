import test from 'node:test';
import assert from 'node:assert/strict';
import * as approval from './web-experience/logic/approval.js';

const task={id:'task-a',version:3,sourceHash:'a'.repeat(64),kind:'change',request:'Change one file',attempts:[]};
const route={key:'local-a',id:'qwen3:1.7b',engine:'ollama',backend:'ollama',type:'local',
  identity:{kind:'digest',value:'b'.repeat(64)},revision:'c'.repeat(64),readiness:{eligible:true}};
const entries=['a','b'];
const preview={projectId:'default-workspace',taskId:'task-a',bindingDigest:'d'.repeat(64),
  included:[{entryId:'b',revisionId:'f'.repeat(64),approvalId:'appr-2'},
    {entryId:'a',revisionId:'e'.repeat(64),approvalId:'appr-1'}],promptText:'<b>CONTEXT_TEXT_CANARY</b>'};

test('context preview is stale when the task, route, or exact selection changes',()=>{
  const reviewed=approval.captureContextReview(task,route,entries,preview);
  assert.equal(reviewed.promptText,preview.promptText);
  assert.ok(approval.matchesContextReview(reviewed,task,route,entries));
  assert.ok(approval.matchesContextReview(reviewed,task,route,['b','a']));
  assert.equal(approval.matchesContextReview(reviewed,{...task,version:4},route,entries),false);
  assert.equal(approval.matchesContextReview(reviewed,task,{...route,revision:'e'.repeat(64)},entries),false);
  assert.equal(approval.matchesContextReview(reviewed,task,route,['a']),false);
  assert.equal(approval.matchesContextReview(null,task,route,entries),false);
  for(const bad of [
    {...preview,taskId:'other-task'}, {...preview,projectId:'other-project'},
    {...preview,included:[{entryId:'b'},{entryId:'b'}]}, {...preview,bindingDigest:'no-digest'},
    {...preview,promptText:null},
  ]) assert.throws(()=>approval.captureContextReview(task,route,entries,bad),/context preview/i);
});

test('submission records only reviewed context IDs and digest, and detects a changed review',()=>{
  const reviewed=approval.captureContextReview(task,route,entries,preview);
  const binding=approval.captureApproval(task,route,{requestId:'run-a',context:reviewed});
  const body=approval.submissionBody(binding);
  assert.deepEqual(body.contextEntryIds,entries);
  assert.equal(body.contextBindingDigest,preview.bindingDigest);
  assert.doesNotMatch(JSON.stringify({binding,body}),/CONTEXT_TEXT_CANARY/);
  assert.deepEqual(approval.approvalProblems(binding,task,route,{context:reviewed}),[]);
  assert.match(approval.approvalProblems(binding,task,route,{context:null}).join(' '),/context review/);
  const changed=approval.captureContextReview(task,route,entries,{...preview,bindingDigest:'e'.repeat(64)});
  assert.match(approval.approvalProblems(binding,task,route,{context:changed}).join(' '),/context review/);
  assert.throws(()=>approval.captureApproval({...task,version:4},route,{requestId:'run-a',context:reviewed}),/context preview/i);
  assert.equal(Object.hasOwn(approval.submissionBody(approval.captureApproval(task,route,{requestId:'run-a'})),
    'contextEntryIds'),false);
});

test('context review requires an eligible local route and one to sixty-four valid unique entries',()=>{
  const options=ids=>({...preview,included:ids.map(entryId=>({entryId,revisionId:'e'.repeat(64),approvalId:'appr-1'}))});
  for(const denied of [
    {...route,type:'subscription'},
    {...route,engine:'fixture'},
    {...route,readiness:{eligible:false}},
  ]) assert.throws(()=>approval.captureContextReview(task,denied,entries,preview),/context preview/i);
  assert.ok(approval.captureContextReview(task,{...route,engine:'opencode'},entries,preview));
  const largest=Array.from({length:64},(_,index)=>'entry-'+index);
  assert.equal(approval.captureContextReview(task,route,largest,options(largest)).entryIds.length,64);
  for(const rejected of [[],['a','a'],['wrong.id'],[12],[...largest,'extra']])
    assert.throws(()=>approval.captureContextReview(task,route,rejected,options(rejected)),/context preview/i);
  assert.throws(()=>approval.captureContextReview(null,route,entries,preview),/context preview/i);
  assert.throws(()=>approval.captureContextReview(task,route,'a',preview),/context preview/i);
});
