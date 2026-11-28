import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTEMPT_OUTCOMES,BEHAVIORS,COMPARISON_BLOCKERS,FIRST_USE_STEPS,PILOT_CASES,SYNTHETIC_NOTICE,
  summarizeMatchedPilotEvidence,syntheticMatchedPilotEvidence,validateMatchedPilotEvidence,
} from './test-support/matched-pilot-evidence.mjs';
import {exportReceipt} from './receipt-export.mjs';
import {clone,deepFreeze,draft,scenarios} from './test-support/receipt-synthetic.mjs';

const fixture=()=>syntheticMatchedPilotEvidence();
const rowOf=(report,caseId,slot)=>report.rows.find(row=>row.caseId===caseId&&row.profileId===report.profiles[slot].profileId);
const codes=result=>result.issues.map(issue=>issue.code);
const ANY_DIGEST='f'.repeat(64);

function rejected(change,code) {
  const report=fixture();
  change(report);
  const result=validateMatchedPilotEvidence(report);
  assert.equal(result.ok,false,code+' expected, but the report was valid');
  const found=result.issues.find(issue=>issue.code===code);
  assert.ok(found,code+' expected, saw '+codes(result));
  return {result,found};
}

// A row that never started: the pilot records it as blocked and keeps it.
function block(row) {
  row.behavior='blocked';row.attempts=[];row.workerLaunches=0;row.receiptId=null;
  Object.assign(row.patch,{verdict:'unavailable',reason:'blocked',checks:null,patchDigest:null});
  row.timing.executionMs=null;row.timing.reviewMs=null;
}

const summarized=report=>{
  const result=summarizeMatchedPilotEvidence(report);
  assert.equal(result.ok,true,'summary expected, saw '+(result.issues??[]).map(issue=>issue.code));
  return result.summary;
};

test('the ten named cases and the synthetic fixture follow the pilot sheet',()=>{
  assert.deepEqual(PILOT_CASES.map(item=>item.id),['01','02','03','04','05','06','07','08','09','10']);
  assert.deepEqual(PILOT_CASES.filter(item=>item.requiredChecks!==null).map(item=>[item.id,item.requiredChecks]),
    [['01',12],['02',12]]);
  const report=fixture();
  assert.equal(report.rows.length,20);
  assert.equal(report.profiles.length,2);
  assert.equal(validateMatchedPilotEvidence(report).ok,true);
});

test('a synthetic fixture summarizes without qualifying real model or owner acceptance',()=>{
  const report=deepFreeze(fixture()),before=JSON.stringify(report);
  const summary=summarized(report);
  assert.equal(JSON.stringify(report),before,'validation and summary must not touch the input');
  assert.equal(summary.evidenceKind,'synthetic-fixture');
  assert.deepEqual(summary.qualification,
    {realModelEvidence:false,modelComparison:false,ownerAcceptance:false,notice:SYNTHETIC_NOTICE});
  assert.equal(summary.owner.operatorAcceptance,'unavailable');
  assert.equal(summary.owner.firstUse.supplied,false);
  assert.deepEqual(summary.owner.firstUse.missingSteps,[...FIRST_USE_STEPS]);
  assert.equal(summary.cases.length,10);
  assert.equal(Object.isFrozen(summary),true);
  assert.equal(summary.pairs.comparable,7);
  assert.equal(summary.pairs.notComparable,3);
  const open=summary.cases.filter(item=>!item.comparison.comparable).map(item=>item.caseId);
  assert.deepEqual(open,['04','08','10']);
});

test('blocked, failed, held, stopped and retried work stays counted',()=>{
  const plain=summarized(fixture());
  for(const profile of plain.profiles) {
    assert.deepEqual(profile.attempts.outcomes,{checked:8,failed:0,held:1,stopped:1,interrupted:0});
    assert.equal(profile.attempts.total,10);
    assert.equal(profile.attempts.retries,1);
    assert.deepEqual(profile.verdicts,{accepted:7,rejected:0,unavailable:3});
    assert.deepEqual(profile.behavior,{pass:10,fail:0,blocked:0});
  }
  assert.deepEqual(plain.cases.find(item=>item.caseId==='03').rows[0].attemptOutcomes,['checked','checked']);
  assert.deepEqual(plain.cases.find(item=>item.caseId==='08').rows[1].attemptOutcomes,['stopped']);
  assert.deepEqual(plain.cases.find(item=>item.caseId==='10').rows[0].attemptOutcomes,['held']);
  const report=fixture();
  block(rowOf(report,'06',1));
  rowOf(report,'05',0).behavior='fail';
  const marked=summarized(report);
  assert.deepEqual(marked.profiles[1].behavior,{pass:9,fail:0,blocked:1});
  assert.deepEqual(marked.profiles[0].behavior,{pass:9,fail:1,blocked:0});
  assert.equal(marked.profiles[1].attempts.total,9);
  const blockedCase=marked.cases.find(item=>item.caseId==='06');
  assert.equal(blockedCase.rows[1].behavior,'blocked');
  assert.deepEqual(blockedCase.comparison.reasons,['behavior-not-passed','verdict-not-accepted','checks-not-comparable','timing-incomplete']);
  assert.deepEqual(marked.cases.find(item=>item.caseId==='05').comparison.reasons,['behavior-not-passed']);
  assert.equal(marked.pairs.comparable,5);
  assert.equal(marked.pairs.blockers['behavior-not-passed'],2);
  assert.ok(ATTEMPT_OUTCOMES.every(name=>name in marked.profiles[0].attempts.outcomes));
  assert.ok(BEHAVIORS.every(name=>name in marked.profiles[0].behavior));
  assert.ok(COMPARISON_BLOCKERS.every(name=>name in marked.pairs.blockers));
});

test('mismatched pins are refused',()=>{
  for(const key of ['objectiveDigest','fixtureDigest','checkSetDigest']) {
    const {found}=rejected(report=>{rowOf(report,'05',1).pin[key]=ANY_DIGEST;},'pair-pin-mismatch');
    assert.equal(found.caseId,'05');assert.equal(found.profileSlot,1);assert.equal(found.path,'$.rows[9].pin');
  }
  rejected(report=>{rowOf(report,'05',1).pin.baseRevision='f'.repeat(40);},'pair-pin-mismatch');
  rejected(report=>{rowOf(report,'03',0).modelSha256=ANY_DIGEST;},'profile-pin-mismatch');
  rejected(report=>{rowOf(report,'03',1).quant='Q8_0';},'profile-pin-mismatch');
  rejected(report=>{report.profiles[1].modelSha256=report.profiles[0].modelSha256;},'profiles-not-distinct');
  rejected(report=>{report.profiles[1].profileId=report.profiles[0].profileId;},'profiles-not-distinct');
  rejected(report=>{report.profiles.pop();},'profile-count');
  rejected(report=>{rowOf(report,'04',0).profileId='profile-c';},'unknown-profile');
  rejected(report=>{rowOf(report,'02',1).position=rowOf(report,'02',0).position;},'pair-order-conflict');
});

test('an absent run is never silently skipped or credited',()=>{
  const missing=fixture();
  missing.rows=missing.rows.filter(row=>!(row.caseId==='07'&&row.profileId==='profile-b'));
  const result=validateMatchedPilotEvidence(missing);
  assert.equal(result.ok,false);
  const gap=result.issues.find(issue=>issue.code==='row-missing');
  assert.deepEqual([gap.caseId,gap.profileSlot,gap.path],['07',1,'$.rows']);
  const refused=summarizeMatchedPilotEvidence(missing);
  assert.equal(refused.ok,false);
  assert.equal('summary' in refused,false);
  rejected(report=>{
    Object.assign(rowOf(report,'04',0).patch,{verdict:'accepted',reason:'checks-passed',checks:{passed:12,total:12},patchDigest:ANY_DIGEST});
  },'verdict-without-run');
  rejected(report=>{rowOf(report,'04',0).timing.executionMs=5000;},'execution-without-run');
  rejected(report=>{rowOf(report,'04',0).workerLaunches=1;},'launches-exceed-attempts');
  rejected(report=>{rowOf(report,'04',0).evidence=[];},'evidence-missing');
  const claimed=fixture(),row=rowOf(claimed,'09',0);
  Object.assign(row,{attempts:[],workerLaunches:0});
  Object.assign(row.patch,{verdict:'unavailable',reason:'not-dispatched',checks:null,patchDigest:null});
  row.timing.executionMs=null;row.timing.reviewMs=null;
  assert.deepEqual(codes(validateMatchedPilotEvidence(claimed)),['behavior-evidence-mismatch']);
  const stopped=fixture();
  rowOf(stopped,'08',0).attempts[0].outcome='checked';
  assert.ok(codes(validateMatchedPilotEvidence(stopped)).includes('behavior-evidence-mismatch'));
});

test('duplicate identities are refused',()=>{
  rejected(report=>{rowOf(report,'02',1).taskId=rowOf(report,'01',0).taskId;},'duplicate-identity');
  rejected(report=>{rowOf(report,'02',1).receiptId=rowOf(report,'01',0).receiptId;},'duplicate-identity');
  const {result}=rejected(report=>{
    rowOf(report,'02',1).attempts[0].attemptId=rowOf(report,'01',0).attempts[0].attemptId;
  },'duplicate-identity');
  assert.ok(codes(result).includes('identity-unscoped'));
  const evidence=rejected(report=>{rowOf(report,'02',1).evidence=[rowOf(report,'01',0).evidence[0]];},'duplicate-identity');
  assert.ok(codes(evidence.result).includes('identity-unscoped'));
  rejected(report=>{rowOf(report,'02',1).evidence=['unscoped-evidence'];},'identity-unscoped');
  rejected(report=>{rowOf(report,'02',1).taskId=rowOf(report,'02',1).receiptId;},'duplicate-identity');
  const replaced=fixture();
  replaced.rows[3]=clone(replaced.rows[0]);
  const result=validateMatchedPilotEvidence(replaced);
  assert.ok(codes(result).includes('duplicate-row'));
  assert.ok(codes(result).includes('row-missing'));
  const crowded=fixture();
  crowded.rows.push(clone(crowded.rows[0]));
  assert.ok(codes(validateMatchedPilotEvidence(crowded)).includes('too-many-items'));
});

test('a failed, held, stopped or partly checked patch cannot be accepted',()=>{
  const verdict={verdict:'accepted',reason:'checks-passed',checks:{passed:12,total:12},patchDigest:ANY_DIGEST};
  rejected(report=>{Object.assign(rowOf(report,'10',0).patch,verdict);},'accepted-patch-not-checked');
  rejected(report=>{Object.assign(rowOf(report,'08',1).patch,verdict);},'accepted-patch-not-checked');
  const failed=rejected(report=>{rowOf(report,'05',0).attempts[0].outcome='failed';},'accepted-patch-not-checked');
  assert.ok(codes(failed.result).includes('unchecked-patch-decided'));
  rejected(report=>{rowOf(report,'07',0).patch.checks={passed:11,total:12};},'accepted-patch-not-checked');
  rejected(report=>{rowOf(report,'07',0).patch.checks={passed:13,total:12};},'invalid-checks');
  rejected(report=>{rowOf(report,'07',0).patch.checks={passed:0,total:0};},'invalid-checks');
  rejected(report=>{rowOf(report,'07',0).patch.checks=null;},'checked-without-checks');
  rejected(report=>{rowOf(report,'05',0).attempts[0].decision='rejected';},'verdict-attempt-mismatch');
  rejected(report=>{rowOf(report,'10',0).patch.reason='checks-passed';},'verdict-reason-mismatch');
  rejected(report=>{rowOf(report,'10',0).patch.verdict='rejected';rowOf(report,'10',0).patch.reason='owner-rejected';},'verdict-without-patch');
  rejected(report=>{rowOf(report,'10',0).patch.checks={passed:12,total:12};},'verdict-without-patch');
  rejected(report=>{rowOf(report,'08',0).attempts[0].modelOutcomeKnown=true;},'interrupted-outcome-claimed-known');
  rejected(report=>{rowOf(report,'03',0).attempts[1].retryOf=null;},'attempt-chain-broken');
  rejected(report=>{rowOf(report,'03',0).attempts[1].freshConsent=false;},'attempt-without-fresh-consent');
  rejected(report=>{rowOf(report,'03',0).attempts[0].decision='none';},'behavior-evidence-mismatch');
  rejected(report=>{rowOf(report,'01',0).patch.checks={passed:11,total:12};
    rowOf(report,'01',0).patch.verdict='rejected';rowOf(report,'01',0).patch.reason='checks-failed';
    rowOf(report,'01',0).attempts[0].decision='rejected';},'behavior-evidence-mismatch');
  rejected(report=>{block(rowOf(report,'06',0));rowOf(report,'06',0).patch.verdict='rejected';},'blocked-with-verdict');
});

test('timing compares only a passed pair with equal accepted checked results and complete phases',()=>{
  const report=fixture();
  rowOf(report,'07',1).timing.reviewMs=null;
  const summary=summarized(report);
  const gap=summary.cases.find(item=>item.caseId==='07');
  assert.equal(gap.comparison.comparable,false);
  assert.deepEqual(gap.comparison.reasons,['timing-incomplete']);
  assert.equal(gap.comparison.deltaMs,null);
  assert.equal(gap.rows[1].behavior,'pass','the control outcome stays recorded when timing is unavailable');
  assert.equal(gap.rows[1].timing.reviewMs,null);
  assert.equal(summary.pairs.comparable,6);
  const used=['01','02','03','05','06','09'];
  const total=(slot,key)=>report.rows.filter(row=>row.profileId===report.profiles[slot].profileId&&used.includes(row.caseId))
    .reduce((sum,row)=>sum+row.timing[key],0);
  for(const slot of [0,1])
    assert.deepEqual(summary.performance.byProfile[slot],{profileId:report.profiles[slot].profileId,
      setupMs:total(slot,'setupMs'),executionMs:total(slot,'executionMs'),reviewMs:total(slot,'reviewMs'),totalMs:total(slot,'totalMs')});
  const first=summary.cases.find(item=>item.caseId==='01');
  assert.equal(first.comparison.comparable,true);
  assert.equal(first.comparison.deltaMs.totalMs,rowOf(report,'01',1).timing.totalMs-rowOf(report,'01',0).timing.totalMs);
  assert.equal(first.comparison.fasterTotal,'profile-a');

  const missingTotal=fixture();
  rowOf(missingTotal,'01',0).timing.totalMs=null;
  assert.deepEqual(summarized(missingTotal).cases[0].comparison.reasons,['timing-incomplete']);

  const unequal=fixture();
  rowOf(unequal,'05',1).patch.checks={passed:10,total:10};
  const unequalCase=summarized(unequal).cases.find(item=>item.caseId==='05');
  assert.deepEqual(unequalCase.comparison.reasons,['checks-not-comparable']);
  assert.equal(unequalCase.rows[1].verdict,'accepted','the acceptance stays visible when the comparison is withheld');

  const owner=fixture(),second=rowOf(owner,'02',0);
  Object.assign(second.patch,{verdict:'rejected',reason:'owner-rejected'});
  second.attempts[0].decision='rejected';
  assert.deepEqual(summarized(owner).cases.find(item=>item.caseId==='02').comparison.reasons,['verdict-not-accepted']);

  const none=fixture();
  none.source='dell-measured';
  for(const row of none.rows.filter(row=>row.profileId==='profile-b'))row.behavior='fail';
  const empty=summarized(none);
  assert.equal(empty.performance.byProfile,null);
  assert.equal(empty.performance.comparablePairs,0);
  assert.equal(empty.qualification.realModelEvidence,true);
  assert.equal(empty.qualification.modelComparison,false);

  rejected(report=>{rowOf(report,'01',0).timing.totalMs=1;},'timing-exceeds-total');
  for(const bad of [-1,1.5,'5',Number.NaN,604800001])
    rejected(report=>{rowOf(report,'01',0).timing.setupMs=bad;},'invalid-integer');
  rejected(report=>{delete rowOf(report,'01',0).timing.waitingMs;},'missing-property');
});

test('diagnostics are fixed codes and never carry task text, paths or other input values',()=>{
  const marker='SECRET-TASK-TEXT';
  const hostile=fixture();
  hostile.rows[0].taskId='C:\\Users\\private\\'+marker;
  hostile.rows[1].quant='write the private prompt '+marker;
  hostile.rows[2].evidence=['/home/user/'+marker];
  hostile.rows[3][marker]='unexpected';
  hostile.rows[4].attempts[0].attemptId='D:/work/'+marker;
  hostile.profiles[0].model='C:\\'+marker;
  hostile.rows[5].patch.reason='free text '+marker;
  const result=validateMatchedPilotEvidence(hostile);
  assert.equal(result.ok,false);
  const text=JSON.stringify(result);
  for(const leak of [marker,'Users','private','/home','D:/work','C:\\\\'])assert.equal(text.includes(leak),false,leak);
  const allowed=['path','code','message','caseId','profileSlot'];
  for(const issue of result.issues) {
    assert.match(issue.path,/^\$[A-Za-z0-9.[\]]*$/);
    assert.equal(typeof issue.message,'string');
    assert.ok(issue.message.length>0,issue.code);
    assert.deepEqual(Object.keys(issue).filter(key=>!allowed.includes(key)),[]);
  }

  const repeated=fixture();
  repeated.rows[0].taskId=repeated.rows[1].taskId='task-'+marker;
  const meaning=validateMatchedPilotEvidence(repeated);
  assert.ok(codes(meaning).includes('duplicate-identity'));
  assert.equal(JSON.stringify(meaning).includes(marker),false);

  let ran=false;
  const accessor=fixture();
  Object.defineProperty(accessor.rows[0],'behavior',{enumerable:true,get(){ran=true;return 'pass';}});
  assert.ok(codes(validateMatchedPilotEvidence(accessor)).includes('invalid-property'));
  assert.equal(ran,false);

  for(const input of [null,undefined,'text',42,[],{},{format:'other'}]) {
    const refused=validateMatchedPilotEvidence(input);
    assert.equal(refused.ok,false);
    assert.ok(refused.issues.length>0);
  }
  const trap=new Proxy({},{ownKeys(){throw new Error('private '+marker);}});
  const trapped=validateMatchedPilotEvidence(trap);
  assert.deepEqual(codes(trapped),['invalid-input']);
  assert.equal(JSON.stringify(trapped).includes(marker),false);
  const noisy=fixture();
  noisy.rows=noisy.rows.map(()=>({}));
  assert.equal(validateMatchedPilotEvidence(noisy).issues.length,50);
});

test('owner first use and operator acceptance stay separate and unavailable unless supplied',()=>{
  const fresh=fixture();
  rowOf(fresh,'07',0).interventions=['review-checked-patch'];
  const base=summarized(fresh);
  assert.equal(base.profiles[0].interventions,1);
  assert.equal(base.owner.interventions,1);
  assert.equal(base.owner.operatorAcceptance,'unavailable');
  assert.equal(base.owner.firstUse.supplied,false);

  const partial=fixture();
  partial.source='dell-measured';
  partial.owner={firstUse:[{step:'unlock-and-find-route',outcome:'independent'},{step:'approve-fixed-task',outcome:'with-help'}],
    acceptance:'unavailable'};
  const open=summarized(partial);
  assert.equal(open.owner.firstUse.supplied,true);
  assert.deepEqual(open.owner.firstUse.outcomes,{independent:1,'with-help':1,blocked:0});
  assert.deepEqual(open.owner.firstUse.missingSteps,FIRST_USE_STEPS.slice(2));
  assert.equal(open.owner.operatorAcceptance,'unavailable');
  assert.equal(open.qualification.realModelEvidence,true);
  assert.equal(open.qualification.modelComparison,true);
  assert.equal(open.qualification.ownerAcceptance,false);
  assert.equal(open.qualification.notice,null);

  const accepted=fixture();
  accepted.source='dell-measured';
  accepted.owner={firstUse:FIRST_USE_STEPS.map(step=>({step,outcome:'independent'})),acceptance:'accepted'};
  const done=summarized(accepted);
  assert.equal(done.owner.operatorAcceptance,'accepted');
  assert.equal(done.qualification.ownerAcceptance,true);
  assert.deepEqual(done.owner.firstUse.missingSteps,[]);

  const quiet=fixture();
  quiet.owner={firstUse:[{step:'lock-and-reopen',outcome:'independent'}],acceptance:'unavailable'};
  const synthetic=summarized(quiet);
  assert.equal(synthetic.owner.firstUse.supplied,true);
  assert.equal(synthetic.qualification.ownerAcceptance,false);

  rejected(report=>{report.owner={firstUse:[],acceptance:'accepted'};},'synthetic-acceptance-claim');
  rejected(report=>{report.owner={firstUse:[],acceptance:'not-accepted'};},'synthetic-acceptance-claim');
  rejected(report=>{
    report.source='dell-measured';
    report.owner={firstUse:FIRST_USE_STEPS.map((step,index)=>({step,outcome:index===2?'blocked':'independent'})),acceptance:'accepted'};
  },'owner-acceptance-incomplete');
  rejected(report=>{
    report.source='dell-measured';
    report.owner={firstUse:FIRST_USE_STEPS.slice(0,4).map(step=>({step,outcome:'independent'})),acceptance:'accepted'};
  },'owner-acceptance-incomplete');
  rejected(report=>{
    report.owner={firstUse:[{step:'lock-and-reopen',outcome:'independent'},{step:'lock-and-reopen',outcome:'with-help'}],acceptance:'unavailable'};
  },'owner-step-duplicate');
  rejected(report=>{report.owner={firstUse:[],acceptance:'maybe'};},'invalid-enum');
});

test('receipt envelopes reuse the receipt export contract and must match their row',()=>{
  const accepted=exportReceipt(scenarios().accepted);
  assert.equal(accepted.available,true);
  const withReceipt=fixture();
  const row=rowOf(withReceipt,'05',0);
  row.receipt=clone(accepted);
  row.receiptId=accepted.run.runId;
  assert.equal(validateMatchedPilotEvidence(withReceipt).ok,true);
  const summary=summarized(withReceipt);
  assert.equal(JSON.stringify(summary).includes(accepted.run.runId),false,'the summary never carries receipt contents');

  rejected(report=>{
    const target=rowOf(report,'05',0);target.receipt=clone(accepted);target.receiptId=accepted.run.runId;
    target.receipt.extra=1;
  },'receipt-invalid');
  rejected(report=>{
    const target=rowOf(report,'05',0);target.receipt=clone(accepted);target.receiptId='another-receipt';
  },'receipt-mismatch');
  rejected(report=>{
    const other=exportReceipt(scenarios().rejected);
    const target=rowOf(report,'05',0);target.receipt=clone(other);target.receiptId=other.run.runId;
  },'receipt-mismatch');
  rejected(report=>{
    const other=exportReceipt(scenarios().failedThenAccepted);
    const target=rowOf(report,'05',0);target.receipt=clone(other);target.receiptId=other.run.runId;
  },'receipt-mismatch');
  const unavailable=fixture();
  rowOf(unavailable,'04',0).receipt=clone(exportReceipt(draft()));
  assert.equal(validateMatchedPilotEvidence(unavailable).ok,true);
});
