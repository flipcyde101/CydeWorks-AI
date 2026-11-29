// Workstation evidence view. Pure, privacy-minimized projection of what the host
// already knows about one task: recovery, commit-bound receipt, Auto Route,
// GitHub reconciliation, pre-launch readiness, maintainer follow-ups and the
// reviewed scratch closeout. The host owns every producer and supplies plain data.
//
// This module reads nothing, writes nothing, spawns nothing and holds no clock.
// It never authorizes dispatch, cleanup, posting or approval. It wires the real
// pure modules and adds only the thin guards they do not provide:
//   github-work-evidence   reconcileGitHubWork, classifyGitHubVerification
//   test-readiness-gate    evaluateTestReadiness
//   maintainer-followups   projectMaintainerFollowups
//   task-file-closeout     buildTaskFileCloseout
//
// Output rules:
//  - Flat fields only. Each section has a `<section>State` token and a fixed
//    `<section>Label` string, so a screen never has to build its own wording.
//  - Only fixed vocabulary, booleans and bounded proven counts. Never task input,
//    request text, ids, claims, owner or repository names, PR numbers, SHAs, digests,
//    runner or command ids, paths, rejection text, comment text or evidence ids.
//  - An input that is absent (undefined or null) is `unavailable`. An input that is
//    present but malformed, oversized or unreadable is `invalid`. Counts are numbers
//    only when proven, otherwise null. No state is ever inferred from absence.
import {types} from 'node:util';
import {classifyGitHubVerification, reconcileGitHubWork} from './github-work-evidence.mjs';
import {evaluateTestReadiness} from './test-readiness-gate.mjs';
import {projectMaintainerFollowups} from './maintainer-followups.mjs';
import {buildTaskFileCloseout} from './task-file-closeout.mjs';

export const evidenceViewVersion = 'workstation-evidence-view/v1';
export const MAX_FOLLOWUP_ROWS = 1000;
export const MAX_READINESS_CHECKS = 256;

const QUEUE_STATES = new Set(['queued', 'running', 'held', 'completed', 'failed', 'cancelled']);
const ATTEMPT_PHASES = new Set(['claimed', 'dispatching', 'settled']);
const ROUTE_DECISIONS = new Set(['recommend', 'wait', 'ask']);
const sha = /^[a-f0-9]{40}$/;
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const forbiddenIds = new Set(['__proto__', 'constructor', 'prototype']);
const codePattern = /^[a-z][a-z_]{0,63}$/;

const absent = value => value === undefined || value === null;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;

function isPlain(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Own enumerable data properties only. A getter is never invoked and reads as missing.
function pick(value, keys) {
  const out = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) out[key] = descriptor.value;
  }
  return out;
}

// {state: 'absent'} | {state: 'invalid'} | {state: 'ok', value: picked copy}
function readRecord(value, keys) {
  if (absent(value)) return {state: 'absent'};
  if (!isPlain(value)) return {state: 'invalid'};
  return {state: 'ok', value: pick(value, keys)};
}

const LABELS = Object.freeze({
  recovery: {
    'in-progress': 'Recovery: attempt running',
    starting: 'Recovery: attempt starting',
    waiting: 'Recovery: waiting in the queue',
    settled: 'Recovery: attempt settled',
    'retry-reviewable': 'Recovery: not dispatched, a retry can be reviewed',
    reconcile: 'Recovery: outcome must be reconciled before any retry',
    unavailable: 'Recovery: not reported',
    invalid: 'Recovery: input not valid'
  },
  receipt: {
    passed: 'Receipt: native tests passed for this commit',
    failed: 'Receipt: native tests failed for this commit',
    'not-run': 'Receipt: tests did not run',
    historical: 'Receipt: belongs to an earlier commit or a finished PR',
    unverified: 'Receipt: not verified for this commit',
    unavailable: 'Receipt: not reported',
    invalid: 'Receipt: input not valid'
  },
  autoRoute: {
    recommend: 'Auto Route: suggestion available, approval still needed',
    wait: 'Auto Route: waiting is suggested',
    ask: 'Auto Route: your decision is needed',
    unavailable: 'Auto Route: no suggestion reported',
    invalid: 'Auto Route: suggestion not valid'
  },
  github: {
    current: 'GitHub: PR head matches the saved job',
    hold: 'GitHub: held until the PR is read again',
    retire: 'GitHub: PR is no longer open',
    unavailable: 'GitHub: not reported',
    invalid: 'GitHub: input not valid'
  },
  readiness: {
    ready: 'Readiness: every check is ready',
    partial: 'Readiness: some checks are ready',
    not_ready: 'Readiness: not ready to launch',
    unavailable: 'Readiness: not reported',
    invalid: 'Readiness: input not valid'
  },
  followups: {
    clear: 'Follow-ups: none pending',
    open: 'Follow-ups: some are pending',
    attention: 'Follow-ups: input needs attention',
    unavailable: 'Follow-ups: not reported',
    invalid: 'Follow-ups: input not valid'
  },
  closeout: {
    clean: 'Closeout: nothing needs review',
    candidates: 'Closeout: cleanup candidates are proposed',
    attention: 'Closeout: items need review',
    unavailable: 'Closeout: not reported',
    invalid: 'Closeout: input not valid'
  }
});

const label = (section, state) => LABELS[section][state] ?? LABELS[section].invalid;

// Recovery uses the host queue state and the last attempt's execution phase only.
// It never reads attempt ids, recovery claims, successor ids or the task input.
function queueStateOf(jobRec) {
  if (jobRec.state !== 'ok') return jobRec.state === 'invalid' ? 'invalid' : 'unavailable';
  const value = jobRec.value.queueState;
  if (value === undefined) return 'unavailable';
  return typeof value === 'string' && QUEUE_STATES.has(value) ? value : 'invalid';
}

function attemptPhaseOf(task) {
  if (absent(task)) return 'unavailable';
  if (!isPlain(task)) return 'invalid';
  const attemptsDescriptor = Object.getOwnPropertyDescriptor(task, 'attempts');
  if (!attemptsDescriptor || !('value' in attemptsDescriptor) || attemptsDescriptor.value === undefined) return 'unavailable';
  const attempts = attemptsDescriptor.value;
  if (!Array.isArray(attempts) || types.isProxy(attempts)) return 'invalid';
  if (attempts.length === 0) return 'none';
  const lastDescriptor = Object.getOwnPropertyDescriptor(attempts, String(attempts.length - 1));
  if (!lastDescriptor || !('value' in lastDescriptor) || !isPlain(lastDescriptor.value)) return 'invalid';
  const executionDescriptor = Object.getOwnPropertyDescriptor(lastDescriptor.value, 'execution');
  if (!executionDescriptor || !('value' in executionDescriptor) || executionDescriptor.value === undefined) return 'unavailable';
  if (!isPlain(executionDescriptor.value)) return 'invalid';
  const phase = pick(executionDescriptor.value, ['phase']).phase;
  return typeof phase === 'string' && ATTEMPT_PHASES.has(phase) ? phase : 'invalid';
}

// An external request that may still be active is never called retryable.
function recoveryStateOf(queue, phase) {
  if (queue === 'invalid' || phase === 'invalid') return 'invalid';
  if (phase === 'dispatching') return queue === 'running' ? 'in-progress' : 'reconcile';
  if (queue === 'unavailable' || phase === 'unavailable') return 'unavailable';
  if (queue === 'running') return phase === 'settled' ? 'in-progress' : 'starting';
  if (queue === 'queued' || queue === 'held') return 'waiting';
  if (queue === 'completed') return phase === 'settled' ? 'settled' : 'reconcile';
  return phase === 'settled' ? 'settled' : 'retry-reviewable';
}

function recoverySection(task, jobRec) {
  const queue = queueStateOf(jobRec);
  const phase = attemptPhaseOf(task);
  const state = recoveryStateOf(queue, phase);
  return {
    recoveryState: state,
    recoveryLabel: label('recovery', state),
    recoveryQueueState: queue,
    recoveryAttemptPhase: phase
  };
}

const JOB_KEYS = ['queueState', 'repoId', 'number', 'head', 'checkSetDigest', 'environmentDigest'];
const LINK_KEYS = ['repoId', 'number', 'head'];
const SNAPSHOT_KEYS = ['repoId', 'number', 'head', 'status', 'observedAtMs'];
const RECEIPT_KEYS = ['repoId', 'number', 'revision', 'checkSetDigest', 'environmentDigest', 'stage', 'nativeExit'];

function expectedIdentity(jobRec) {
  if (jobRec.state !== 'ok') return null;
  const {repoId, number, head, checkSetDigest, environmentDigest} = jobRec.value;
  return {repoId, number, head, checkSetDigest, environmentDigest};
}

// The saved job is the expected identity. The link only has to agree with it.
function linkProblem(linkRec, expected) {
  if (linkRec.state === 'absent') return null;
  if (linkRec.state === 'invalid') return 'github-link-invalid';
  if (!expected) return null;
  const {repoId, number, head} = linkRec.value;
  return repoId === expected.repoId && number === expected.number && head === expected.head
    ? null : 'github-link-mismatch';
}

function githubSection({jobRec, snapshotRec, expected, problem, clockOk, nowMs}) {
  const make = (state, reason = null) => ({githubState: state, githubLabel: label('github', state), githubReason: reason});
  if (jobRec.state === 'invalid' || snapshotRec.state === 'invalid') return make('invalid');
  if (jobRec.state === 'absent' || snapshotRec.state === 'absent') return make('unavailable');
  if (!clockOk) return make('invalid', 'clock-invalid');
  if (problem) return make('hold', problem);
  const result = reconcileGitHubWork(expected, snapshotRec.value, nowMs);
  return make(result.state, result.reason);
}

function receiptSection({jobRec, snapshotRec, receiptRec, expected, problem, clockOk, nowMs}) {
  const make = (state, reason = null) => ({receiptState: state, receiptLabel: label('receipt', state), receiptReason: reason});
  if (jobRec.state === 'invalid' || receiptRec.state === 'invalid') return make('invalid');
  if (jobRec.state === 'absent' || receiptRec.state === 'absent') return make('unavailable');
  if (!clockOk) return make('invalid', 'clock-invalid');
  if (problem) return make('unverified', problem);
  // A missing or malformed snapshot reaches the classifier as null, which it holds
  // as unverified. A receipt is never accepted without a fresh matching readback.
  const snapshot = snapshotRec.state === 'ok' ? snapshotRec.value : null;
  const result = classifyGitHubVerification(expected, snapshot, receiptRec.value, nowMs);
  return make(result.state, result.reason);
}

// Host suggestion only. It never carries approval: anything claiming execution
// authority is rejected, and an unusable route id is dropped, never repaired.
function autoRouteSection(routing) {
  const make = (state, routeId = null, recheckAtMs = null) => ({
    autoRouteState: state,
    autoRouteLabel: label('autoRoute', state),
    autoRouteRouteId: routeId,
    autoRouteRecheckAtMs: recheckAtMs,
    autoRouteAuthorizes: false
  });
  if (absent(routing)) return make('unavailable');
  if (!isPlain(routing)) return make('invalid');
  const {decision, recommendedRouteId, recheckAtMs, executionAuthorized} =
    pick(routing, ['decision', 'recommendedRouteId', 'recheckAtMs', 'executionAuthorized']);
  if (typeof decision !== 'string' || !ROUTE_DECISIONS.has(decision) ||
      (executionAuthorized !== undefined && executionAuthorized !== false)) return make('invalid');
  if (decision === 'recommend') {
    return typeof recommendedRouteId === 'string' && safeId.test(recommendedRouteId) && !forbiddenIds.has(recommendedRouteId)
      ? make('recommend', recommendedRouteId) : make('invalid');
  }
  return make(decision, null, decision === 'wait' && timestamp(recheckAtMs) ? recheckAtMs : null);
}

const noReadinessCounts = {
  readinessChecks: null, readinessReady: null, readinessUnavailable: null, readinessUnknown: null, readinessStale: null
};

function readinessSection({testPlan, observation, jobRec, clockOk, nowMs}) {
  const make = (state, fields = {}) => ({
    readinessState: state,
    readinessLabel: label('readiness', state),
    readinessReason: null,
    readinessRevision: 'unknown',
    readinessObservation: 'not_evaluated',
    ...noReadinessCounts,
    ...fields
  });
  if (absent(testPlan)) return make('unavailable');
  if (!isPlain(testPlan)) return make('invalid', {readinessReason: 'plan-invalid'});
  if (!clockOk) return make('invalid', {readinessReason: 'clock-invalid'});
  let result;
  try {
    if (Array.isArray(testPlan.checks) && testPlan.checks.length > MAX_READINESS_CHECKS) {
      return make('invalid', {readinessReason: 'plan-invalid'});
    }
    result = evaluateTestReadiness({plan: testPlan, observation, now: () => nowMs});
  } catch {
    return make('invalid', {readinessReason: 'plan-invalid'});
  }
  if (!result.plan.valid) return make('invalid', {readinessReason: 'plan-invalid'});

  const observationState = result.observation.state;
  const head = jobRec.state === 'ok' && typeof jobRec.value.head === 'string' && sha.test(jobRec.value.head)
    ? jobRec.value.head : null;
  const revision = head === null ? 'unknown' : result.plan.repoRevision === head ? 'match' : 'mismatch';
  // Readiness only counts for the commit the saved job is bound to.
  if (revision !== 'match') {
    return make('not_ready', {
      readinessReason: revision === 'unknown' ? 'revision-unknown' : 'revision-mismatch',
      readinessRevision: revision,
      readinessObservation: observationState
    });
  }
  return make(result.status, {
    readinessReason: observationState === 'fresh' ? null : `observation-${observationState}`,
    readinessRevision: revision,
    readinessObservation: observationState,
    readinessChecks: result.checks.length,
    readinessReady: result.summary.ready,
    readinessUnavailable: result.summary.unavailable,
    readinessUnknown: result.summary.unknown,
    readinessStale: result.summary.stale
  });
}

const FOLLOWUP_KINDS = [['reply', 'Reply'], ['code-change', 'CodeChange'], ['owner-decision', 'OwnerDecision']];
const noFollowupCounts = {
  followupsTotal: null, followupsOpen: null, followupsClosed: null, followupsHold: null, followupsConflict: null,
  followupsIssues: null, followupsReplyPending: null, followupsCodeChangePending: null, followupsOwnerDecisionPending: null
};

// Counts come from the host's own obligations and evidence. They are not
// narrowed to this task here, so the host should supply this task's feed.
function followupsSection(followups, clockOk, nowMs) {
  const make = (state, fields = {}) => ({
    followupsState: state, followupsLabel: label('followups', state), ...noFollowupCounts, ...fields
  });
  if (absent(followups)) return make('unavailable');
  if (!isPlain(followups) || !clockOk) return make('invalid');
  const {pulls, obligations, evidence} = pick(followups, ['pulls', 'obligations', 'evidence']);
  for (const list of [pulls, obligations, evidence]) {
    if (list !== undefined && (!Array.isArray(list) || types.isProxy(list) || list.length > MAX_FOLLOWUP_ROWS)) {
      return make('invalid');
    }
  }
  let view;
  try {
    view = projectMaintainerFollowups({nowMs, pulls, obligations, evidence});
  } catch {
    return make('invalid');
  }
  // A dropped or unreadable obligation would undercount the total, so it fails closed.
  if (view.issues.some(issue => issue.code === 'input-invalid' || issue.code === 'obligation-invalid')) {
    return make('invalid');
  }
  const pending = {};
  for (const [kind, name] of FOLLOWUP_KINDS) {
    pending[`followups${name}Pending`] = view.obligations.filter(row => row.kind === kind && row.state !== 'closed').length;
  }
  const {summary} = view;
  const state = summary.open + summary.hold + summary.conflict > 0 ? 'open' : view.issues.length > 0 ? 'attention' : 'clear';
  return make(state, {
    followupsTotal: summary.total,
    followupsOpen: summary.open,
    followupsClosed: summary.closed,
    followupsHold: summary.hold,
    followupsConflict: summary.conflict,
    followupsIssues: view.issues.length,
    ...pending
  });
}

const noCloseoutCounts = {
  closeoutTotal: null, closeoutKeep: null, closeoutCleanupCandidates: null, closeoutBlocked: null, closeoutReview: null
};

// A candidate is only a proposal. Paths, rejection text and evidence refs stay out.
function closeoutSection(jobRec, artifacts) {
  const make = (state, reason = null, fields = {}) => ({
    closeoutState: state, closeoutLabel: label('closeout', state), closeoutReason: reason, ...noCloseoutCounts, ...fields
  });
  if (jobRec.state === 'invalid') return make('invalid');
  if (jobRec.state === 'absent' || absent(artifacts)) return make('unavailable');
  let closeout;
  try {
    closeout = buildTaskFileCloseout({job: {id: jobRec.value.id}, artifacts});
  } catch (error) {
    const code = typeof error?.code === 'string' && codePattern.test(error.code) ? error.code : 'closeout_invalid';
    return make('invalid', code);
  }
  const {counts} = closeout;
  const state = counts.blocked > 0 || counts.review > 0 ? 'attention' : counts.cleanupCandidates > 0 ? 'candidates' : 'clean';
  return make(state, null, {
    closeoutTotal: counts.total,
    closeoutKeep: counts.keep,
    closeoutCleanupCandidates: counts.cleanupCandidates,
    closeoutBlocked: counts.blocked,
    closeoutReview: counts.review
  });
}

// Expected input shapes (all plain objects, host-produced):
//   task        {attempts: [{execution: {phase: 'claimed' | 'dispatching' | 'settled'}}]}
//   job         {id, queueState, repoId, number, head, checkSetDigest, environmentDigest}
//   link        {repoId, number, head}                       (must agree with job)
//   snapshot    {repoId, number, head, status, observedAtMs}  (fresh host GitHub readback)
//   receipt     {repoId, number, revision, checkSetDigest, environmentDigest, stage, nativeExit}
//   testPlan    {runnerId, repoRevision, checkSetDigest, checks: [{commandId, requires}]}
//   observation {source: 'trusted-host', observedAt, runnerId, repoRevision, checkSetDigest, capabilities}
//   routing     {decision: 'recommend' | 'wait' | 'ask', recommendedRouteId?, recheckAtMs?, executionAuthorized?: false}
//   followups   {pulls, obligations, evidence}                (maintainer-followups inputs)
//   artifacts   [task-file-closeout artifact descriptors]
export function projectWorkstationEvidence({
  task, job, link, snapshot, receipt, testPlan, observation, routing, followups, artifacts, nowMs = Date.now()
} = {}) {
  const clockOk = timestamp(nowMs);
  const jobRec = readRecord(job, ['id', ...JOB_KEYS]);
  const linkRec = readRecord(link, LINK_KEYS);
  const snapshotRec = readRecord(snapshot, SNAPSHOT_KEYS);
  const receiptRec = readRecord(receipt, RECEIPT_KEYS);
  const expected = expectedIdentity(jobRec);
  const problem = linkProblem(linkRec, expected);
  const github = {jobRec, snapshotRec, expected, problem, clockOk, nowMs};

  const view = {
    version: evidenceViewVersion,
    evaluatedAtMs: clockOk ? nowMs : null,
    ...recoverySection(task, jobRec),
    ...receiptSection({...github, receiptRec}),
    ...autoRouteSection(routing),
    ...githubSection(github),
    ...readinessSection({testPlan, observation, jobRec, clockOk, nowMs}),
    ...followupsSection(followups, clockOk, nowMs),
    ...closeoutSection(jobRec, artifacts)
  };
  const states = ['recovery', 'receipt', 'autoRoute', 'github', 'readiness', 'followups', 'closeout']
    .map(section => view[`${section}State`]);
  view.invalidSections = states.filter(state => state === 'invalid').length;
  view.unavailableSections = states.filter(state => state === 'unavailable').length;
  view.ok = view.invalidSections === 0;
  return Object.freeze(view);
}
