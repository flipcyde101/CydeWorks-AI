// Portable evidence contract for the ten-case paired local-model pilot in
// docs/OWNER-PILOT.md. Pure data checks and summaries: no I/O, clock or
// randomness, and no Node built-ins.
//
// One report holds exactly two pinned local profiles and one row per profile and
// case (20 rows). Rows carry identifiers, digests, enumerated outcomes and
// millisecond phases only. They carry no task text, prompts, patches or paths, and
// every diagnostic is a fixed code with a fixed message that never echoes input.
//
// Receipt semantics stay with receipt-contract.mjs: a row may carry an export
// envelope, which is checked with validateReceiptExport and then compared with the
// row. The envelope is never copied into a summary.
import {validateReceiptExport} from '../receipt-contract.mjs';

export const PILOT_FORMAT='cydeworks.matched-pilot-evidence';
export const PILOT_VERSION=1;
export const SUMMARY_FORMAT='cydeworks.matched-pilot-summary';
export const SOURCES=Object.freeze(['synthetic-fixture','dell-measured']);
export const BEHAVIORS=Object.freeze(['pass','fail','blocked']);
export const VERDICTS=Object.freeze(['accepted','rejected','unavailable']);
export const VERDICT_REASONS=Object.freeze(['checks-passed','owner-rejected','checks-failed','not-dispatched','held',
  'stopped','interrupted','failed','blocked','awaiting-review']);
export const ATTEMPT_OUTCOMES=Object.freeze(['checked','failed','held','stopped','interrupted']);
export const DECISIONS=Object.freeze(['accepted','rejected','none']);
export const FIRST_USE_STEPS=Object.freeze(['unlock-and-find-route','approve-fixed-task','review-checked-patch',
  'find-receipt-and-download','lock-and-reopen']);
export const FIRST_USE_OUTCOMES=Object.freeze(['independent','with-help','blocked']);
export const OPERATOR_ACCEPTANCE=Object.freeze(['accepted','not-accepted','unavailable']);
export const COMPARISON_BLOCKERS=Object.freeze(['behavior-not-passed','verdict-not-accepted','checks-not-comparable',
  'timing-incomplete']);
export const PHASES=Object.freeze(['setupMs','executionMs','reviewMs','totalMs']);
export const SYNTHETIC_NOTICE='Synthetic fixture. This report does not qualify real model results or owner acceptance.';
export const LIMITS=Object.freeze({issues:50,rows:20,attempts:10,evidence:20,maxMs:604800000});

const pilotCase=(id,name,requiredChecks=null)=>Object.freeze({id,name,requiredChecks});
export const PILOT_CASES=Object.freeze([
  pilotCase('01','flat-two-file-patch',12),pilotCase('02','nested-two-file-patch',12),
  pilotCase('03','fresh-attempt-after-rejection'),pilotCase('04','consent-invalidation'),
  pilotCase('05','apply-after-base-moved'),pilotCase('06','write-without-apply-consent'),
  pilotCase('07','detach-and-reattach'),pilotCase('08','stop-during-inference'),
  pilotCase('09','restart-with-completed-patch'),pilotCase('10','restart-with-unsettled-attempt'),
]);
const CASE_IDS=PILOT_CASES.map(item=>item.id);
const PIN_KEYS=Object.freeze(['objectiveDigest','fixtureDigest','baseRevision','checkSetDigest']);

const MESSAGES=Object.freeze({
  'invalid-input':'The evidence report could not be read.',
  'null-not-allowed':'A value is required here.',
  'unsupported-value':'Only the documented value is supported.',
  'invalid-boolean':'Expected true or false.',
  'invalid-enum':'Expected one of the documented values.',
  'invalid-string':'Expected a bounded identifier or digest in the documented form.',
  'invalid-integer':'Expected a nonnegative bounded integer.',
  'invalid-array':'Expected a dense list of plain data values.',
  'too-many-items':'The list exceeds its documented limit.',
  'invalid-object':'Expected a plain object.',
  'unknown-property':'An undocumented property is present.',
  'invalid-property':'Expected a plain data value.',
  'missing-property':'A documented property is missing.',
  'profile-count':'The report must name exactly two local profiles.',
  'profiles-not-distinct':'The two profiles must differ in identifier and model digest.',
  'unknown-profile':'A row names a profile that the report does not declare.',
  'profile-pin-mismatch':'A row model digest or quant differs from its declared profile.',
  'duplicate-row':'A profile and case appear more than once.',
  'row-missing':'A profile and case have no row. Record absent work as a blocked row.',
  'pair-pin-mismatch':'The two rows of a pair do not share the same objective, fixture, base and check set.',
  'pair-order-conflict':'The two rows of a pair must record different run positions.',
  'duplicate-identity':'A task, receipt, attempt or evidence identifier repeats.',
  'identity-unscoped':'An attempt or evidence identifier is outside its profile and case scope.',
  'evidence-missing':'A row needs at least one evidence identifier.',
  'attempt-chain-broken':'Attempts must form one retry chain in recorded order.',
  'attempt-without-fresh-consent':'Every attempt needs its own fresh one-attempt consent.',
  'interrupted-outcome-claimed-known':'An unchecked attempt cannot claim a known model outcome.',
  'unchecked-patch-decided':'An attempt without a checked patch cannot carry an accept or reject decision.',
  'verdict-without-run':'A patch verdict, checks or digest were recorded without any attempt.',
  'verdict-without-patch':'The last attempt produced no checked patch, so the verdict must be unavailable.',
  'accepted-patch-not-checked':'A patch was accepted without a completed, fully passing check.',
  'checked-without-checks':'A checked attempt must record its checks and patch digest.',
  'verdict-attempt-mismatch':'The patch verdict differs from the last attempt decision.',
  'invalid-checks':'Checks must have a positive total and no more passes than the total.',
  'verdict-reason-mismatch':'The verdict reason does not belong to the verdict.',
  'blocked-with-verdict':'A blocked row cannot carry an accepted or rejected patch verdict.',
  'execution-without-run':'Execution time was recorded without any attempt.',
  'launches-exceed-attempts':'Worker launches exceed recorded attempts.',
  'timing-exceeds-total':'The measured phases and waiting exceed the recorded total.',
  'behavior-evidence-mismatch':'The recorded evidence does not support a pass for this case.',
  'owner-step-duplicate':'An owner first-use step repeats.',
  'owner-acceptance-incomplete':'Owner acceptance needs every first-use step with none blocked.',
  'synthetic-acceptance-claim':'A synthetic fixture cannot supply operator acceptance.',
  'receipt-invalid':'The receipt envelope does not satisfy the receipt export contract.',
  'receipt-mismatch':'The receipt envelope does not match the row.',
});

const TOKEN=/^(?![A-Za-z]:)[A-Za-z0-9][A-Za-z0-9._:+-]{0,119}$/;
const PROFILE_ID=/^[a-z][a-z0-9-]{1,39}$/;
const S={
  token:{t:'str',re:TOKEN},profileId:{t:'str',re:PROFILE_ID},
  hex64:{t:'str',re:/^[a-f0-9]{64}$/},hex40:{t:'str',re:/^[a-f0-9]{40}$/},
  int:{t:'int'},bool:{t:'bool'},
};
const nullable=spec=>({...spec,nullable:true});
const optional=spec=>({...spec,optional:true});
const oneOf=(...v)=>({t:'enum',v});
const exactly=v=>({t:'const',v});
const shape=k=>({t:'obj',k});
const list=(i,max)=>({t:'arr',i,max});

const CHECKS=shape({passed:S.int,total:S.int});
const ATTEMPT=shape({attemptId:S.token,outcome:oneOf(...ATTEMPT_OUTCOMES),modelOutcomeKnown:S.bool,
  retryOf:nullable(S.token),freshConsent:S.bool,decision:oneOf(...DECISIONS)});
const PATCH=shape({verdict:oneOf(...VERDICTS),reason:oneOf(...VERDICT_REASONS),checks:nullable(CHECKS),
  patchDigest:nullable(S.hex64)});
const TIMING=shape({setupMs:nullable(S.int),executionMs:nullable(S.int),reviewMs:nullable(S.int),
  totalMs:nullable(S.int),waitingMs:nullable(S.int)});
const PIN=shape({objectiveDigest:S.hex64,fixtureDigest:S.hex64,baseRevision:S.hex40,checkSetDigest:S.hex64});
const ROW=shape({caseId:oneOf(...CASE_IDS),profileId:S.profileId,position:oneOf(1,2),modelSha256:S.hex64,quant:S.token,
  pin:PIN,taskId:nullable(S.token),receiptId:nullable(S.token),behavior:oneOf(...BEHAVIORS),
  attempts:list(ATTEMPT,LIMITS.attempts),workerLaunches:S.int,patch:PATCH,timing:TIMING,
  interventions:list(oneOf(...FIRST_USE_STEPS),LIMITS.evidence),evidence:list(S.token,LIMITS.evidence),
  receipt:optional({t:'opaque'})});
const PROFILE=shape({profileId:S.profileId,model:S.token,quant:S.token,modelSha256:S.hex64});
const OWNER=shape({firstUse:list(shape({step:oneOf(...FIRST_USE_STEPS),outcome:oneOf(...FIRST_USE_OUTCOMES)}),
  FIRST_USE_STEPS.length),acceptance:oneOf(...OPERATOR_ACCEPTANCE)});
const ROOT=shape({format:exactly(PILOT_FORMAT),formatVersion:exactly(PILOT_VERSION),source:oneOf(...SOURCES),
  profiles:list(PROFILE,2),rows:list(ROW,LIMITS.rows),owner:optional(nullable(OWNER))});

// Reads an own data property without running accessors or consulting the
// prototype chain.
function read(holder,key) {
  const descriptor=Object.getOwnPropertyDescriptor(holder,key);
  return descriptor&&'value' in descriptor&&descriptor.value!==undefined?descriptor:null;
}

function context() {
  const issues=[];
  return {issues,full:()=>issues.length>=LIMITS.issues,
    add(path,code,extra){
      if(issues.length<LIMITS.issues)issues.push(Object.freeze({path,code,message:MESSAGES[code],...extra}));
    }};
}

// Recursion follows the spec, never the input. Paths hold spec keys and indexes
// only, so a diagnostic cannot carry input text.
function walk(value,spec,path,ctx) {
  if(ctx.full())return;
  if(value===null) {
    if(!spec.nullable)ctx.add(path,'null-not-allowed');
    return;
  }
  switch(spec.t) {
    case 'const':
      if(value!==spec.v)ctx.add(path,'unsupported-value');
      return;
    case 'bool':
      if(typeof value!=='boolean')ctx.add(path,'invalid-boolean');
      return;
    case 'enum':
      if((typeof value!=='string'&&typeof value!=='number')||!spec.v.includes(value))ctx.add(path,'invalid-enum');
      return;
    case 'str':
      if(typeof value!=='string'||!spec.re.test(value))ctx.add(path,'invalid-string');
      return;
    case 'int':
      if(!Number.isSafeInteger(value)||value<0||value>LIMITS.maxMs)ctx.add(path,'invalid-integer');
      return;
    case 'opaque':
      return;
    case 'arr': {
      if(!Array.isArray(value))return void ctx.add(path,'invalid-array');
      if(value.length>spec.max)return void ctx.add(path,'too-many-items');
      if(Reflect.ownKeys(value).length!==value.length+1)return void ctx.add(path,'invalid-array');
      for(let index=0;index<value.length;index++) {
        if(ctx.full())return;
        const item=read(value,index);
        if(item)walk(item.value,spec.i,path+'['+index+']',ctx);
        else ctx.add(path+'['+index+']','invalid-array');
      }
      return;
    }
    case 'obj': {
      if(typeof value!=='object'||Array.isArray(value))return void ctx.add(path,'invalid-object');
      const prototype=Object.getPrototypeOf(value);
      if(prototype!==Object.prototype&&prototype!==null)return void ctx.add(path,'invalid-object');
      if(Reflect.ownKeys(value).some(key=>typeof key!=='string'||!Object.hasOwn(spec.k,key)))ctx.add(path,'unknown-property');
      for(const [key,child] of Object.entries(spec.k)) {
        if(ctx.full())return;
        const item=read(value,key);
        if(item)walk(item.value,child,path+'.'+key,ctx);
        else if(Object.hasOwn(value,key))ctx.add(path+'.'+key,'invalid-property');
        else if(!child.optional)ctx.add(path+'.'+key,'missing-property');
      }
      return;
    }
  }
}

// What a pass means for a case, from the evidence sheet. The first-use and
// control exercises beyond these need driver evidence this contract cannot hold.
function behaviorHolds(caseId,row) {
  const last=row.attempts.at(-1);
  switch(caseId) {
    case '01': case '02':
      return last?.outcome==='checked'&&row.patch.checks?.passed===12&&row.patch.checks.total===12;
    case '03': return row.attempts.length>=2&&row.attempts[0].decision==='rejected';
    case '08': return last?.outcome==='stopped';
    case '09': return last?.outcome==='checked';
    case '10': return last?.outcome==='held'||last?.outcome==='interrupted';
    default: return true;
  }
}

function checkReceipt(envelope,row,at) {
  let result;
  try {result=validateReceiptExport(envelope);} catch {result={ok:false};}
  if(!result.ok)return void at('.receipt','receipt-invalid');
  if(!envelope.available)return;
  const run=envelope.run;
  if(run.runId!==row.receiptId||run.attempts.length!==row.attempts.length||run.accepted!==(row.patch.verdict==='accepted'))
    at('.receipt','receipt-mismatch');
}

function checkRow(row,i,profiles,slotOf,state,ctx) {
  const path='$.rows['+i+']';
  const slot=slotOf.get(row.profileId);
  const at=(sub,code)=>ctx.add(path+sub,code,{caseId:row.caseId,...(slot===undefined?{}:{profileSlot:slot})});
  if(slot===undefined)at('.profileId','unknown-profile');
  else {
    const profile=profiles[slot];
    if(row.modelSha256!==profile.modelSha256||row.quant!==profile.quant)at('.modelSha256','profile-pin-mismatch');
    const key=row.caseId+'|'+slot;
    if(state.rows.has(key))at('','duplicate-row');
    else state.rows.set(key,{row,i});
  }
  const claim=(value,sub)=>{
    if(value===null)return;
    if(state.ids.has(value))at(sub,'duplicate-identity');
    else state.ids.add(value);
  };
  const scope=row.profileId+':'+row.caseId+':';
  claim(row.taskId,'.taskId');
  claim(row.receiptId,'.receiptId');
  if(!row.evidence.length)at('.evidence','evidence-missing');
  row.evidence.forEach((id,k)=>{
    if(!id.startsWith(scope))at('.evidence['+k+']','identity-unscoped');
    claim(id,'.evidence['+k+']');
  });
  row.attempts.forEach((attempt,k)=>{
    const sub='.attempts['+k+']';
    if(!attempt.attemptId.startsWith(scope))at(sub+'.attemptId','identity-unscoped');
    claim(attempt.attemptId,sub+'.attemptId');
    if(attempt.retryOf!==(k?row.attempts[k-1].attemptId:null))at(sub+'.retryOf','attempt-chain-broken');
    if(!attempt.freshConsent)at(sub+'.freshConsent','attempt-without-fresh-consent');
    if(attempt.outcome!=='checked'&&attempt.outcome!=='failed'&&attempt.modelOutcomeKnown)
      at(sub+'.modelOutcomeKnown','interrupted-outcome-claimed-known');
    if(attempt.decision!=='none'&&attempt.outcome!=='checked')at(sub+'.decision','unchecked-patch-decided');
  });
  const last=row.attempts.at(-1),patch=row.patch,checks=patch.checks;
  if(checks&&(checks.total<1||checks.passed>checks.total))at('.patch.checks','invalid-checks');
  if(!last) {
    if(patch.verdict!=='unavailable'||checks||patch.patchDigest)at('.patch','verdict-without-run');
    if(row.timing.executionMs!==null)at('.timing.executionMs','execution-without-run');
  } else if(last.outcome==='checked') {
    if(!checks||!patch.patchDigest)at('.patch','checked-without-checks');
    const decision=patch.verdict==='accepted'?'accepted':patch.verdict==='rejected'?'rejected':'none';
    if(last.decision!==decision)at('.patch.verdict','verdict-attempt-mismatch');
    if(patch.verdict==='accepted'&&checks&&checks.passed!==checks.total)at('.patch.verdict','accepted-patch-not-checked');
  } else if(patch.verdict==='accepted')at('.patch.verdict','accepted-patch-not-checked');
  else if(patch.verdict!=='unavailable'||checks||patch.patchDigest)at('.patch','verdict-without-patch');
  const reasonFits=patch.verdict==='accepted'?patch.reason==='checks-passed'
    :patch.verdict==='rejected'?patch.reason==='owner-rejected'||patch.reason==='checks-failed'
    :!['checks-passed','owner-rejected','checks-failed'].includes(patch.reason);
  if(!reasonFits)at('.patch.reason','verdict-reason-mismatch');
  if(row.behavior==='blocked'&&patch.verdict!=='unavailable')at('.behavior','blocked-with-verdict');
  if(row.workerLaunches>row.attempts.length)at('.workerLaunches','launches-exceed-attempts');
  const timing=row.timing;
  if(timing.totalMs!==null&&[timing.setupMs,timing.executionMs,timing.reviewMs,timing.waitingMs]
    .reduce((sum,value)=>sum+(value??0),0)>timing.totalMs)at('.timing.totalMs','timing-exceeds-total');
  if(row.behavior==='pass'&&!behaviorHolds(row.caseId,row))at('.behavior','behavior-evidence-mismatch');
  const receipt=read(row,'receipt');
  if(receipt)checkReceipt(receipt.value,row,at);
}

function checkMeaning(input,ctx) {
  const profiles=input.profiles;
  if(profiles.length!==2)return void ctx.add('$.profiles','profile-count');
  if(profiles[0].profileId===profiles[1].profileId||profiles[0].modelSha256===profiles[1].modelSha256)
    ctx.add('$.profiles','profiles-not-distinct');
  const slotOf=new Map(profiles.map((profile,index)=>[profile.profileId,index]));
  const state={rows:new Map(),ids:new Set()};
  input.rows.forEach((row,i)=>checkRow(row,i,profiles,slotOf,state,ctx));
  for(const item of PILOT_CASES) {
    const pair=[state.rows.get(item.id+'|0'),state.rows.get(item.id+'|1')];
    pair.forEach((found,slot)=>{if(!found)ctx.add('$.rows','row-missing',{caseId:item.id,profileSlot:slot});});
    if(!pair[0]||!pair[1])continue;
    const [first,second]=pair;
    if(PIN_KEYS.some(key=>first.row.pin[key]!==second.row.pin[key]))
      ctx.add('$.rows['+second.i+'].pin','pair-pin-mismatch',{caseId:item.id,profileSlot:1});
    if(first.row.position===second.row.position)
      ctx.add('$.rows['+second.i+'].position','pair-order-conflict',{caseId:item.id,profileSlot:1});
  }
  const owner=read(input,'owner')?.value??null;
  if(owner) {
    const steps=new Set();
    owner.firstUse.forEach((entry,k)=>{
      if(steps.has(entry.step))ctx.add('$.owner.firstUse['+k+']','owner-step-duplicate');
      steps.add(entry.step);
    });
    if(owner.acceptance==='accepted'&&(steps.size!==FIRST_USE_STEPS.length||owner.firstUse.some(entry=>entry.outcome==='blocked')))
      ctx.add('$.owner.acceptance','owner-acceptance-incomplete');
    if(input.source==='synthetic-fixture'&&owner.acceptance!=='unavailable')
      ctx.add('$.owner.acceptance','synthetic-acceptance-claim');
  }
}

// validateMatchedPilotEvidence(input) -> {ok:true, evidence} | {ok:false, issues}
// Never throws for malformed data and never mutates its input. Issues carry a
// path, a fixed code, a fixed message and, for pair problems, the case id and
// profile slot (0 or 1). They never carry input values.
export function validateMatchedPilotEvidence(input) {
  const ctx=context();
  try {
    walk(input,ROOT,'$',ctx);
    if(!ctx.issues.length)checkMeaning(input,ctx);
  } catch {
    return {ok:false,issues:[Object.freeze({path:'$',code:'invalid-input',message:MESSAGES['invalid-input']})]};
  }
  return ctx.issues.length?{ok:false,issues:ctx.issues}:{ok:true,evidence:input};
}

const tally=(values,items,pick)=>Object.fromEntries(values.map(value=>[value,items.filter(item=>pick(item)===value).length]));
const complete=timing=>PHASES.every(key=>timing[key]!==null);

// Why a pair cannot support a timing comparison. Empty means comparable.
function comparisonBlockers(first,second) {
  const reasons=[];
  if(first.behavior!=='pass'||second.behavior!=='pass')reasons.push('behavior-not-passed');
  if(first.patch.verdict!=='accepted'||second.patch.verdict!=='accepted')reasons.push('verdict-not-accepted');
  const [a,b]=[first.patch.checks,second.patch.checks];
  if(!(a&&b&&a.total===b.total&&a.passed===a.total&&b.passed===b.total))reasons.push('checks-not-comparable');
  if(!complete(first.timing)||!complete(second.timing))reasons.push('timing-incomplete');
  return reasons;
}

function deepFreeze(value) {
  if(value&&typeof value==='object'&&!Object.isFrozen(value)) {
    Object.freeze(value);
    for(const child of Object.values(value))deepFreeze(child);
  }
  return value;
}

function buildSummary(input) {
  const synthetic=input.source==='synthetic-fixture';
  const rowsFor=profile=>input.rows.filter(row=>row.profileId===profile.profileId);
  const profiles=input.profiles.map(profile=>{
    const rows=rowsFor(profile),attempts=rows.flatMap(row=>row.attempts);
    return {profileId:profile.profileId,model:profile.model,quant:profile.quant,modelSha256:profile.modelSha256,
      rows:rows.length,behavior:tally(BEHAVIORS,rows,row=>row.behavior),verdicts:tally(VERDICTS,rows,row=>row.patch.verdict),
      attempts:{total:attempts.length,retries:rows.reduce((sum,row)=>sum+Math.max(0,row.attempts.length-1),0),
        outcomes:tally(ATTEMPT_OUTCOMES,attempts,attempt=>attempt.outcome)},
      interventions:rows.reduce((sum,row)=>sum+row.interventions.length,0)};
  });
  const cases=PILOT_CASES.map(item=>{
    const pair=input.profiles.map(profile=>input.rows.find(row=>row.caseId===item.id&&row.profileId===profile.profileId));
    const [first,second]=pair;
    const reasons=comparisonBlockers(first,second);
    const comparable=!reasons.length;
    const deltaMs=comparable?Object.fromEntries(PHASES.map(key=>[key,second.timing[key]-first.timing[key]])):null;
    return {caseId:item.id,name:item.name,requiredChecks:item.requiredChecks,
      rows:pair.map(row=>({profileId:row.profileId,behavior:row.behavior,verdict:row.patch.verdict,reason:row.patch.reason,
        checks:row.patch.checks?{passed:row.patch.checks.passed,total:row.patch.checks.total}:null,
        attempts:row.attempts.length,retries:Math.max(0,row.attempts.length-1),
        attemptOutcomes:row.attempts.map(attempt=>attempt.outcome),
        timing:{setupMs:row.timing.setupMs,executionMs:row.timing.executionMs,reviewMs:row.timing.reviewMs,
          totalMs:row.timing.totalMs,waitingMs:row.timing.waitingMs}})),
      comparison:{comparable,reasons,deltaMs,
        fasterTotal:comparable?(first.timing.totalMs<second.timing.totalMs?first.profileId
          :first.timing.totalMs>second.timing.totalMs?second.profileId:'tie'):null}};
  });
  const comparable=cases.filter(item=>item.comparison.comparable);
  const owner=read(input,'owner')?.value??null;
  const steps=owner?owner.firstUse.map(entry=>({step:entry.step,outcome:entry.outcome})):[];
  const acceptance=owner?owner.acceptance:'unavailable';
  return deepFreeze({
    format:SUMMARY_FORMAT,formatVersion:PILOT_VERSION,evidenceKind:input.source,
    qualification:{realModelEvidence:!synthetic,modelComparison:!synthetic&&comparable.length>0,
      ownerAcceptance:!synthetic&&acceptance==='accepted',notice:synthetic?SYNTHETIC_NOTICE:null},
    profiles,cases,
    pairs:{total:cases.length,comparable:comparable.length,notComparable:cases.length-comparable.length,
      blockers:tally(COMPARISON_BLOCKERS,cases.flatMap(item=>item.comparison.reasons),reason=>reason)},
    performance:{comparablePairs:comparable.length,
      byProfile:comparable.length?input.profiles.map((profile,slot)=>({profileId:profile.profileId,
        ...Object.fromEntries(PHASES.map(key=>[key,comparable.reduce((sum,item)=>sum+item.rows[slot].timing[key],0)]))})):null},
    owner:{firstUse:{supplied:owner!==null,steps,outcomes:tally(FIRST_USE_OUTCOMES,steps,entry=>entry.outcome),
        missingSteps:FIRST_USE_STEPS.filter(step=>!steps.some(entry=>entry.step===step))},
      interventions:profiles.reduce((sum,profile)=>sum+profile.interventions,0),operatorAcceptance:acceptance},
  });
}

// summarizeMatchedPilotEvidence(input) -> {ok:true, summary} | {ok:false, issues}
// An invalid report yields no summary. Blocked, failed, held, stopped and retried
// work stays counted for every row; timing is compared only for comparable pairs.
export function summarizeMatchedPilotEvidence(input) {
  const checked=validateMatchedPilotEvidence(input);
  return checked.ok?{ok:true,summary:buildSummary(input)}:checked;
}

// A complete, valid, clearly synthetic report. It invents every identifier and
// timing, and it never qualifies real model results or owner acceptance.
const hex=(seed,length)=>seed.toString(16).padStart(2,'0').repeat(length/2);
const FIXTURE_PLANS={
  '03':[['checked','rejected'],['checked','accepted']],'04':[],'08':[['stopped','none']],'10':[['held','none']],
};

function fixtureRow(item,profile,slot,caseIndex) {
  const n=caseIndex+1,scope=profile.profileId+':'+item.id+':';
  const plan=FIXTURE_PLANS[item.id]??[['checked','accepted']];
  const attempts=plan.map(([outcome,decision],k)=>({attemptId:scope+'attempt-'+(k+1),outcome,
    modelOutcomeKnown:outcome==='checked',retryOf:k?scope+'attempt-'+k:null,freshConsent:true,decision}));
  const last=attempts.at(-1);
  const verdict=last?.decision==='accepted'?'accepted':last?.decision==='rejected'?'rejected':'unavailable';
  const reason={accepted:'checks-passed',rejected:'owner-rejected'}[verdict]??(last?last.outcome:'not-dispatched');
  const checked=last?.outcome==='checked';
  const setupMs=3000+n*100+slot*250;
  const executionMs=last?(20000+n*500+slot*4000)*attempts.length:null;
  const reviewMs=checked?6000+slot*500:null;
  return {caseId:item.id,profileId:profile.profileId,position:caseIndex%2===slot?1:2,
    modelSha256:profile.modelSha256,quant:profile.quant,
    pin:{objectiveDigest:hex(0x10+n,64),fixtureDigest:hex(0x30+n,64),baseRevision:hex(0x50+n,40),checkSetDigest:hex(0x60,64)},
    taskId:'00000000-0000-4000-8000-'+String(n*10+slot).padStart(12,'0'),
    receiptId:attempts.length?'receipt-'+profile.profileId+'-'+item.id:null,
    behavior:'pass',attempts,workerLaunches:attempts.length,
    patch:{verdict,reason,checks:checked?{passed:12,total:12}:null,patchDigest:checked?hex(0x70+n+slot,64):null},
    timing:{setupMs,executionMs,reviewMs,waitingMs:200,totalMs:setupMs+(executionMs??0)+(reviewMs??0)+1000},
    interventions:[],evidence:[scope+'evidence-1']};
}

export function syntheticMatchedPilotEvidence() {
  const profiles=[
    {profileId:'profile-a',model:'synthetic-model-a',quant:'Q4_K_M',modelSha256:hex(0xa1,64)},
    {profileId:'profile-b',model:'synthetic-model-b',quant:'Q5_K_M',modelSha256:hex(0xb2,64)},
  ];
  const rows=[];
  PILOT_CASES.forEach((item,caseIndex)=>profiles.forEach((profile,slot)=>rows.push(fixtureRow(item,profile,slot,caseIndex))));
  return {format:PILOT_FORMAT,formatVersion:PILOT_VERSION,source:'synthetic-fixture',profiles,rows,owner:null};
}
