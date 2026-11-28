const idPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const shaPattern = /^[a-f0-9]{40}$/;
const capabilities = ['git-process', 'network', 'staged-fixtures', 'windows', 'browser', 'writable-scratch'];
const actionKinds = ['reply', 'code', 'decision'];
const runnerMaxAgeMs = 60_000;
const observedStates = ['available', 'unavailable', 'unknown'];
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && idPattern.test(value);
const isSha = value => typeof value === 'string' && shaPattern.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const shortText = (value, limit) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value);

function boundedList(value, limit, predicate, key) {
  return Array.isArray(value) && value.length <= limit && value.every(predicate) &&
    new Set(value.map(key)).size === value.length;
}

function readiness(data, nowMs) {
  const {plan, runner} = data;
  if (!plainObject(plan) || !isSha(plan.revision) || !isId(plan.runnerId) ||
      !boundedList(plan.checks, 32, item => isId(item?.id) &&
        boundedList(item.requires, capabilities.length, need => capabilities.includes(need), need => need), item => item.id) ||
      !plan.checks.length || !count(plan.minScratchBytes) || !plainObject(runner) ||
      runner.id !== plan.runnerId || !count(runner.observedAtMs) || !count(nowMs) ||
      !plainObject(runner.capabilities) ||
      Object.entries(runner.capabilities).some(([key, value]) => !capabilities.includes(key) || !observedStates.includes(value)) ||
      !(runner.freeScratchBytes === null || count(runner.freeScratchBytes))) return null;

  const fresh = nowMs >= runner.observedAtMs && nowMs - runner.observedAtMs < runnerMaxAgeMs;
  const known = need => fresh ? runner.capabilities[need] : 'unknown';
  const checks = plan.checks.map(check => {
    const missing = check.requires.filter(need => known(need) === 'unavailable');
    const unknown = check.requires.filter(need => !known(need) || known(need) === 'unknown');
    return {id: check.id, state: missing.length ? 'blocked' : unknown.length ? 'unknown' : 'ready', missing, unknown};
  });
  const storage = plan.minScratchBytes === 0 ? 'ready' : (!fresh || runner.freeScratchBytes === null) ? 'unknown' :
    runner.freeScratchBytes < plan.minScratchBytes ? 'blocked' : 'ready';
  const states = [fresh ? 'ready' : 'unknown', storage, ...checks.map(check => check.state)];
  return {
    revision: plan.revision, runnerId: runner.id, checks, storage, observedAtMs: runner.observedAtMs,
    observation: fresh ? 'fresh' : 'unverified-clock',
    state: states.includes('blocked') ? 'blocked' : states.includes('unknown') ? 'unknown' : 'ready',
  };
}

function followup(data) {
  const {commentId, currentHead, actions, observations} = data;
  if (!isId(commentId) || !isSha(currentHead) ||
      !boundedList(actions, 3, kind => actionKinds.includes(kind), kind => kind) || !actions.length ||
      !boundedList(observations, 3, item => actions.includes(item?.kind) &&
        item.commentId === commentId && isId(item.reference) &&
        (item.kind === 'code' ? isSha(item.revision) : item.revision === undefined), item => item.kind)) return null;
  return {
    commentId, currentHead,
    actions: actions.map(kind => {
      const item = observations.find(item => item.kind === kind);
      if (!item) return {kind, state: 'pending'};
      const state = kind === 'code' && item.revision !== currentHead ? 'historical' : 'completed';
      return {kind, state, reference: item.reference, ...(kind === 'code' ? {revision: item.revision} : {})};
    }),
  };
}

function relativePath(value) {
  return shortText(value, 260) && value.split('/').every(part =>
    /^[a-zA-Z0-9._ -]{1,100}$/.test(part) && part !== '.' && part !== '..' &&
    !/[ .]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

function closeout(data) {
  const {scratchId, files} = data;
  if (!isId(scratchId) || !boundedList(files, 128, item =>
      relativePath(item?.path) && isId(item.provenance) && count(item.bytes) &&
      (item.purpose === 'disposable' || item.purpose === 'evidence') &&
      ['released', 'active', 'unknown'].includes(item.dependency) &&
      ['confirmed-contained', 'unverified'].includes(item.containment) &&
      (item.rejection === undefined || (shortText(item.rejection?.reason, 400) && isId(item.rejection.reference))),
      item => item.path.toLowerCase())) return null;
  const sortedPaths = files.map(item => item.path.toLowerCase()).sort();
  if (sortedPaths.some(path => sortedPaths.some(other => other.startsWith(path + '/')))) return null;
  if (!count(files.reduce((total, item) => total + item.bytes, 0))) return null;

  const entries = files.map(({path, provenance, bytes, purpose, dependency, containment, rejection}) => {
    if (rejection) return {path, provenance, bytes, disposition: 'blocked', rejection: {
      reason: rejection.reason, reference: rejection.reference,
    }};
    const reason = purpose === 'evidence' ? 'evidence' : dependency !== 'released' ? 'dependency-' + dependency :
      containment !== 'confirmed-contained' ? 'containment-unverified' : null;
    return {path, provenance, bytes, disposition: reason ? 'retain' : 'cleanup-candidate', ...(reason ? {reason} : {})};
  });
  const totals = {'retain': 0, 'cleanup-candidate': 0, 'blocked': 0};
  for (const entry of entries) totals[entry.disposition] += entry.bytes;
  return {scratchId, entries, bytes: totals};
}

// These reports interpret supplied observations. They never read a task path,
// launch a check, resolve a real GitHub thread, or authorize cleanup.
export function evaluateWorkLifecycle(input, nowMs = Date.now()) {
  if (!plainObject(input) || input.schemaVersion !== 1) return {ok: false, reason: 'invalid-record'};
  const evaluate = new Map([['readiness', readiness], ['followup', followup], ['closeout', closeout]]).get(input.kind);
  const report = evaluate?.(input, nowMs);
  return report ? {ok: true, scope: 'submitted-observations', executionAuthorized: false, kind: input.kind, report} :
    {ok: false, reason: 'invalid-record'};
}
