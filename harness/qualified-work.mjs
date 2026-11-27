import {createHash} from 'node:crypto';

const hash = text => createHash('sha256').update(text).digest('hex');
const date = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000 ? new Date(value).toISOString() : null;
const dispositions = {
  ready: 'draft', starting: 'running', inference: 'running', checking: 'running', stopping: 'running',
  stopped: 'cancelled', failed: 'failed', held: 'interrupted', 'awaiting-pair': 'draft', completed: 'review',
};

function stableId(label, requestId) {
  const hex = hash(label + ':' + requestId);
  return hex.slice(0,8) + '-' + hex.slice(8,12) + '-4' + hex.slice(13,16) + '-a' + hex.slice(17,20) + '-' + hex.slice(20,32);
}

export const qualifiedTaskId = requestId => stableId('qualified-work-task', requestId);

export function authorizeQualifiedApply(task, body) {
  const fail = (status, message) => { throw Object.assign(Error(message), {status}); };
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
      Object.keys(body).sort().join(',') !== 'artifactHash,attemptId,baseRevision,branch,confirmed,version' ||
      body.confirmed !== true) fail(400,'Confirm the accepted patch and local review branch.');
  const run = task?.qualified;
  if (task?.status !== 'accepted' || !run?.apply || run.apply.state === 'blocked' ||
      task.version !== body.version || task.attempts.at(-1)?.id !== body.attemptId ||
      run.patchSha256 !== body.artifactHash || run.baseRevision !== body.baseRevision ||
      run.apply.branch !== body.branch) fail(409,'Refresh Work and review the current accepted patch and destination.');
  return {artifactHash:body.artifactHash,baseRevision:body.baseRevision,branch:body.branch};
}

export function projectCheckedPatchReview(checked) {
  const proof = checked.verification;
  const protectedChecks = proof?.provenanceAuthenticated === true && proof.passed === true &&
    Number.isSafeInteger(proof.totalCases) && proof.totalCases > 0 && proof.passedCases === proof.totalCases
    ? {passed: proof.passedCases, total: proof.totalCases}
    : null;
  return {
    affectedFiles: Array.isArray(checked.patchedFiles) ? [...checked.patchedFiles] : [],
    reproduction: checked.reproducedFromDisposableBase === true && checked.baseUnchanged === true
      ? 'verified'
      : 'unavailable',
    protectedChecks,
  };
}

export function projectQualifiedWork(stage) {
  const ready = stage.phase === 'ready';
  const waitingForReviewer = stage.phase === 'awaiting-pair';
  const completed = stage.phase === 'completed';
  const status = completed && ['accepted','rejected'].includes(stage.decision) ? stage.decision : dispositions[stage.phase];
  if (!status) throw Error('Qualified runner state is unavailable.');

  const source = JSON.stringify({base:stage.baseRevision,files:stage.files});
  const task = {
    id:stage.taskId,title:stage.layout==='nested'?'Repair package measurements':'Repair measurement limits',kind:'change',workflow:'qualified-two-file',status,
    source,sourceHash:hash(source),request:stage.request,filename:'measurement-limits.patch',
    expected:'The host checks the two-file proposal against the protected fixture cases.',
    qualified:stage,attempts:[],events:[],live:null,
  };
  const event = (name, at) => task.events.push({seq:task.events.length+1,event:name,at});
  const started = date(stage.startedAt), ended = date(stage.terminal?.finishedAt);
  event('task.created',started);
  if (!ready) {
    const model = 'qwen3-4b-local', provider = 'opencode', backend = 'llamacpp';
    const attempt = {
      id:stableId('qualified-work-attempt',stage.requestId),model,provider,backend,status,started,ended,
      approvedModelFingerprint:stage.modelSha256,identityKind:'pinned-file-hash',quantization:'Q4_K_M',
      scopeHash:hash(JSON.stringify([task.sourceHash,task.request,task.expected,task.kind,model,provider,backend,stage.modelSha256])),
      usage:null,execution:{phase:completed||waitingForReviewer||stage.phase==='failed'?'settled':stage.phase==='starting'?'claimed':'dispatching'},
      checks:completed?Array.from({length:stage.passedCases},(_,index)=>({name:'Protected case '+(index+1),pass:true})):[],
    };
    if (started && ended && stage.terminal.finishedAt >= stage.startedAt) attempt.elapsedMs = stage.terminal.finishedAt-stage.startedAt;
    if (stage.phase==='held' || stage.phase==='stopped')
      attempt.recovery = {state:'unresolved',evidence:'no-terminal-evidence'};
    task.attempts = [attempt];
    event('attempt.approved_and_started',started);
    if (completed) {
      event('attempt.review',ended);
      if (status!=='review') event('review.'+status,date(stage.reviewedAt));
    } else if(waitingForReviewer) event('attempt.builder_checked',ended);
    else if (status!=='running') event('attempt.'+status,ended);
  }
  task.version = task.events.length;
  return task;
}
