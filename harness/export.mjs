import {sanitizeOpenCodeUsage} from './opencode-usage.mjs';

const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const duration=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
const provider=value=>['fixture','ollama','opencode'].includes(value)?value:'other';
const evidence=value=>['synthetic','provider reported','OpenCode reported'].includes(value)?value:'unavailable';
const status=value=>['draft','running','review','accepted','rejected','failed','cancelled','interrupted'].includes(value)?value:'unknown';

function minimalAttempt(attempt) {
  const recorded=attempt.usage;
  const safeOpenCode=sanitizeOpenCodeUsage(recorded);
  const usage=safeOpenCode ?? (recorded?.evidence==='OpenCode reported' && recorded.steps
    ? {evidence:'OpenCode reported'} : recorded);
  return {
    provider:provider(attempt.provider),status:status(attempt.status),elapsedMs:duration(attempt.elapsedMs),
    usage:{evidence:evidence(usage?.evidence),semantics:usage?.evidence==='OpenCode reported'?'opencode-engine-defined'
      :usage?.evidence==='provider reported'?'provider-defined':'unavailable',input:count(usage?.input),
      output:count(usage?.output),cached:count(usage?.cached),cacheWrite:count(usage?.cacheWrite),reasoning:count(usage?.reasoning),
      generationMs:duration(usage?.generationMs),loadMs:duration(usage?.loadMs),promptMs:duration(usage?.promptMs),
      ...(safeOpenCode?.steps?{steps:safeOpenCode.steps}:{})},
  };
}

const pick=(record,fields)=>Object.fromEntries(fields.filter(field=>Object.hasOwn(record??{},field)).map(field=>[field,record[field]]));
const taskFields=['id','version','kind','title','status','filename','sourceHash','model'];
const attemptFields=['id','provider','backend','model','status','started','ended','elapsedMs','scopeHash','approvedRouteRevision','observedRouteRevision',
  'approvedModelDigest','approvedModelFingerprint','modelDigest','modelFingerprint','identityKind','quantization'];
const auditEventFields=['seq','at','event'];
const auditAttemptFields=['id','provider','backend','model','started','scopeHash','approvedRouteRevision','approvedModelDigest','approvedModelFingerprint'];

export function taskAuditMetadata(task) {
  return {...pick(task,['id','title','sourceHash']),
    attempts:(Array.isArray(task.attempts)?task.attempts:[]).map(attempt=>pick(attempt,auditAttemptFields)),
    events:(Array.isArray(task.events)?task.events:[])
      .filter(row=>/^(review\.|proposal\.operator_edited$|task\.(copied_as_draft|archived|restored)$)/.test(row?.event)).map(row=>pick(row,auditEventFields))};
}

export function exportTask(task,mode='minimal') {
  if (mode==='standard') {
    return {schema:1,mode,task:{...pick(task,taskFields),
      ...(Array.isArray(task.events)?{events:task.events.map(event=>pick(event,auditEventFields))}:{}),
      attempts:task.attempts.map(attempt=>({...pick(attempt,attemptFields),usage:minimalAttempt(attempt).usage,
        ...(attempt.execution?{execution:pick(attempt.execution,['phase','claimedAt','dispatchedAt'])}:{}),
        ...(Array.isArray(attempt.operatorEdits)?{operatorEdits:attempt.operatorEdits.map(edit=>pick(edit,['previousHash','artifactHash','at']))}:{}),
        ...(Array.isArray(attempt.checks)?{checks:attempt.checks.map(check=>pick(check,['name','pass']))}:{})}))}};
  }
  if (mode!=='minimal') throw Object.assign(Error('Choose a supported export mode.'),{status:400});
  return {schema:2,mode,task:{
    kind:['brief','change'].includes(task.kind)?task.kind:'other',status:status(task.status),
    attempts:task.attempts.map(minimalAttempt),
  }};
}
