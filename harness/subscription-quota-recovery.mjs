/**
 * Pure quota-stall recovery decision (first increment of T3-independent Auto Route).
 *
 * This module is a DECISION RECORD ONLY. It is not a live route and has no executor.
 * It performs no I/O, dispatch, authentication, quota reservation, checkpoint transfer,
 * permission change, provider connection, clock read or persistence. Even a `resume`
 * result only describes a successor that a later trusted executor may claim atomically.
 *
 * TRUSTED-SERVER INPUT CONTRACT (decideQuotaRecovery(input)). Every record is closed:
 * unknown, missing, accessor-backed, symbol-keyed or proxied fields yield INVALID_INPUT.
 *   nowMs        required host clock, safe integer epoch milliseconds. Never read from the system.
 *   mode         saved mode: 'switch-provider' | 'wait-for-reset'.
 *   task         { taskId, priorAttemptId, requiredScopes[] }  durable logical task and the
 *                prior attempt the successor would replace, plus the exact auth scopes the
 *                saved job was granted.
 *   policy       { status 'active'|'revoked', revisionDigest, savedRevisionDigest (sha256 hex),
 *                  allowedRouteIds[], maxEvidenceAgeMs, maxHoldMs, recheckIntervalMs }
 *                revisionDigest is the digest of the CURRENT saved policy/job revision;
 *                savedRevisionDigest is the one the prior attempt was bound to. Any difference,
 *                or a revoked status, blocks a successor.
 *   failure      { routeId, accountId, poolId, bindingKey, poolVerified, observedAtMs, resetsAtMs|null }
 *                Original route identity and the exact verified pool identity that hit the limit.
 *                It must equal the catalog entry for routeId. resetsAtMs is the verified reset
 *                time, or null when no reset is known.
 *   cleanup      { taskId, attemptId, verified, remoteRequest, writerReleased, sideEffects }
 *                Already reconciled terminal evidence, never inferred here. Positive only when
 *                verified, remoteRequest is 'terminal' or 'undispatched', writerReleased is true
 *                and sideEffects is 'settled' or 'none'.
 *   checkpoint   { digest, savedDigest, integrityVerified, writes 'none'|'present'|'unknown',
 *                  transferable, containsVendorSession, containsRawSecrets }
 *                writes 'none' replays from immutable input. writes 'present' needs a verified,
 *                transferable checkpoint. A vendor session or raw secret is never transferable.
 *   plan         The unmodified result of the existing planner (planSubscriptionAutoRoute or
 *                recommendSubscriptionRoute). This is the ONLY seam to route eligibility and
 *                order: rankedRouteIds is the candidate order and routeEvaluations[].eligible
 *                is the eligibility. Evaluate the planner with the same injected nowMs so it
 *                can invalidate expired evidence and crossed reset boundaries. This module
 *                does not re-plan, re-rank or evaluate quota.
 *   routes[]     Trusted catalog, one entry per route: { routeId, accountId, poolId, bindingKey|null,
 *                billingType, boundary, grantedScopes[], evidenceObservedAtMs|null }.
 *                evidenceObservedAtMs is the OLDEST observedAtMs among the quota rows that made
 *                the planner rate the route eligible (null for local routes).
 *
 * BEHAVIOR
 *  - Guards run first and a failed guard never yields a successor: policy revoked or changed,
 *    unverified or mismatched pool identity, unknown or pending cleanup, checkpoint integrity,
 *    unsafe checkpoint content, auth scope missing or mismatched.
 *  - switch-provider: walks plan.rankedRouteIds in planner order and selects the first route
 *    that is policy-allowed, planner-eligible, subscription or local, within the same data
 *    boundary, outside the exhausted pool, scope-exact, and backed by fresh evidence. A route
 *    sharing the exhausted pool (same bindingKey, same account and pool, or a plan window on the
 *    failed bindingKey) is excluded and stays excluded after the reset time passes. Metered or
 *    cross-boundary routes are never selected. With no candidate the result is queued (bounded)
 *    or held.
 *  - wait-for-reset: stays on the exact same route. Before a verified reset it queues until that
 *    time. At or after the reset it resumes only on explicit positive same-route planner
 *    eligibility whose evidence was observed at or after the reset. Clock passage alone never
 *    clears the hold.
 *  - Deliberate behavior when no reset is known: positive same-route planner eligibility with
 *    fresh evidence observed STRICTLY AFTER the limit's observedAtMs resumes. Equal or older
 *    evidence, or no evidence, queues (bounded) and then holds.
 *  - Queued results carry recheckAtMs and are bounded by failure.observedAtMs + maxHoldMs.
 *    Past that bound the result is held for an owner decision.
 *
 * ATOMIC CLAIM (resume only). `claim` carries the durable logical task, the prior attempt, the
 * exact policy revision digest and the exact checkpoint digest, so a later executor can verify
 * them against the stored job before dispatch.
 *  - claimKey = sha256(domain, taskId, priorAttemptId) and nothing else. It is stable across
 *    policy and checkpoint revisions, targets, modes, failure facts and clocks, so there is one
 *    claimable key per logical task and prior attempt. Repeated pure decisions are identical and
 *    racing decisions for different targets collide.
 *  - decisionDigest additionally covers the policy digest, checkpoint digest, resume kind,
 *    target identity, target evidence time, reason and failure facts. It identifies one exact
 *    decision for idempotent replay and audit. It is never a uniqueness key.
 * A later executor MUST enforce one successor with a durable UNIQUE(taskId, priorAttemptId)
 * constraint (or insert-if-absent on claimKey), dispatch only if it won the insert, and compare
 * the stored policyRevisionDigest and checkpointDigest before dispatch. This module enforces
 * nothing durable itself.
 */

import { createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';

export const QUOTA_RECOVERY_CONTRACT = 'cydeworks.quota-recovery-decision.v1';
export const QUOTA_RECOVERY_CLAIM_VERSION = 'quota-recovery-claim-v1';
export const QUOTA_RECOVERY_MODES = Object.freeze(['switch-provider', 'wait-for-reset']);
export const QUOTA_RECOVERY_DECISIONS = Object.freeze(['resume', 'queued', 'held']);
export const QUOTA_RECOVERY_RESUME_KINDS = Object.freeze([
  'replay-immutable-input',
  'transfer-verified-checkpoint',
]);

export const QUOTA_RECOVERY_REASONS = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  POLICY_REVOKED: 'POLICY_REVOKED',
  POLICY_REVISION_CHANGED: 'POLICY_REVISION_CHANGED',
  ROUTE_NOT_POLICY_ALLOWED: 'ROUTE_NOT_POLICY_ALLOWED',
  POOL_IDENTITY_UNVERIFIED: 'POOL_IDENTITY_UNVERIFIED',
  FAILURE_IDENTITY_MISMATCH: 'FAILURE_IDENTITY_MISMATCH',
  CLEANUP_UNKNOWN: 'CLEANUP_UNKNOWN',
  CLEANUP_PENDING: 'CLEANUP_PENDING',
  TERMINAL_EVIDENCE_MISMATCH: 'TERMINAL_EVIDENCE_MISMATCH',
  CHECKPOINT_INTEGRITY_FAILED: 'CHECKPOINT_INTEGRITY_FAILED',
  CHECKPOINT_UNSAFE_CONTENT: 'CHECKPOINT_UNSAFE_CONTENT',
  CHECKPOINT_NOT_TRANSFERABLE: 'CHECKPOINT_NOT_TRANSFERABLE',
  CHECKPOINT_WRITES_UNKNOWN: 'CHECKPOINT_WRITES_UNKNOWN',
  AUTH_SCOPE_MISSING: 'AUTH_SCOPE_MISSING',
  AUTH_SCOPE_MISMATCH: 'AUTH_SCOPE_MISMATCH',
  PLAN_INVALID: 'PLAN_INVALID',
  PLAN_STALE: 'PLAN_STALE',
  CANDIDATE_UNKNOWN: 'CANDIDATE_UNKNOWN',
  CANDIDATE_IDENTITY_MISMATCH: 'CANDIDATE_IDENTITY_MISMATCH',
  ORIGINAL_ROUTE_EXCLUDED: 'ORIGINAL_ROUTE_EXCLUDED',
  SAME_POOL_EXCLUDED: 'SAME_POOL_EXCLUDED',
  PAID_ROUTE_EXCLUDED: 'PAID_ROUTE_EXCLUDED',
  BOUNDARY_CHANGED: 'BOUNDARY_CHANGED',
  PLANNER_NOT_ELIGIBLE: 'PLANNER_NOT_ELIGIBLE',
  EVIDENCE_STALE: 'EVIDENCE_STALE',
  NO_SWITCH_CANDIDATE: 'NO_SWITCH_CANDIDATE',
  QUOTA_RESET_PENDING: 'QUOTA_RESET_PENDING',
  RESET_ELAPSED_RECHECK_REQUIRED: 'RESET_ELAPSED_RECHECK_REQUIRED',
  RESET_UNKNOWN_EVIDENCE_REQUIRED: 'RESET_UNKNOWN_EVIDENCE_REQUIRED',
  WAIT_EXCEEDS_BOUND: 'WAIT_EXCEEDS_BOUND',
  HOLD_BOUND_EXHAUSTED: 'HOLD_BOUND_EXHAUSTED',
  SWITCH_PROVIDER_READY: 'SWITCH_PROVIDER_READY',
  SAME_ROUTE_RECHECK_POSITIVE: 'SAME_ROUTE_RECHECK_POSITIVE',
  SAME_ROUTE_POSITIVE_AFTER_LIMIT: 'SAME_ROUTE_POSITIVE_AFTER_LIMIT',
});

const R = QUOTA_RECOVERY_REASONS;

/** Static, input-independent text for every reason code. */
export const QUOTA_RECOVERY_MESSAGES = Object.freeze({
  [R.INVALID_INPUT]: 'The recovery input is missing, malformed or outside the documented contract.',
  [R.POLICY_REVOKED]: 'The saved policy is revoked, so no successor is allowed.',
  [R.POLICY_REVISION_CHANGED]: 'The saved policy or job revision changed since the prior attempt.',
  [R.ROUTE_NOT_POLICY_ALLOWED]: 'The route is not allowed by the saved policy.',
  [R.POOL_IDENTITY_UNVERIFIED]: 'The exhausted pool identity is not verified.',
  [R.FAILURE_IDENTITY_MISMATCH]: 'The failure identity does not match the original route and pool.',
  [R.CLEANUP_UNKNOWN]: 'Terminal evidence for the prior attempt is missing or unknown.',
  [R.CLEANUP_PENDING]: 'The prior attempt is not yet settled, released or terminal.',
  [R.TERMINAL_EVIDENCE_MISMATCH]: 'Terminal evidence belongs to a different task or attempt.',
  [R.CHECKPOINT_INTEGRITY_FAILED]: 'The checkpoint digest is missing, unverified or does not match.',
  [R.CHECKPOINT_UNSAFE_CONTENT]: 'The checkpoint contains a vendor session or raw secret material.',
  [R.CHECKPOINT_NOT_TRANSFERABLE]: 'The checkpoint has writes and is not a verified transferable checkpoint.',
  [R.CHECKPOINT_WRITES_UNKNOWN]: 'It is unknown whether the prior attempt made writes.',
  [R.AUTH_SCOPE_MISSING]: 'A required auth scope is not granted.',
  [R.AUTH_SCOPE_MISMATCH]: 'Granted auth scopes differ from the saved job scopes.',
  [R.PLAN_INVALID]: 'The planner result is malformed or claims execution authority.',
  [R.PLAN_STALE]: 'Refresh the planner using the current recovery clock.',
  [R.CANDIDATE_UNKNOWN]: 'A planner route is not in the trusted route catalog.',
  [R.CANDIDATE_IDENTITY_MISMATCH]: 'Planner and catalog identities disagree for the route.',
  [R.ORIGINAL_ROUTE_EXCLUDED]: 'The original route cannot be its own switch target.',
  [R.SAME_POOL_EXCLUDED]: 'The route shares the exhausted quota pool.',
  [R.PAID_ROUTE_EXCLUDED]: 'Metered or paid routes are never a silent fallback.',
  [R.BOUNDARY_CHANGED]: 'The route crosses the original data boundary.',
  [R.PLANNER_NOT_ELIGIBLE]: 'The planner did not rate the route eligible.',
  [R.EVIDENCE_STALE]: 'Quota evidence for the route is not fresh enough.',
  [R.NO_SWITCH_CANDIDATE]: 'No eligible policy-allowed route is available to switch to.',
  [R.QUOTA_RESET_PENDING]: 'Waiting on the same route until the verified reset time.',
  [R.RESET_ELAPSED_RECHECK_REQUIRED]: 'The reset time passed but positive same-route evidence is still required.',
  [R.RESET_UNKNOWN_EVIDENCE_REQUIRED]: 'No reset is known and no newer positive same-route evidence exists.',
  [R.WAIT_EXCEEDS_BOUND]: 'The verified reset is later than the allowed hold bound.',
  [R.HOLD_BOUND_EXHAUSTED]: 'The bounded hold is exhausted and needs an owner decision.',
  [R.SWITCH_PROVIDER_READY]: 'An eligible route outside the exhausted pool is ready to claim.',
  [R.SAME_ROUTE_RECHECK_POSITIVE]: 'The same route has positive evidence observed at or after the reset.',
  [R.SAME_ROUTE_POSITIVE_AFTER_LIMIT]: 'The same route has fresh positive evidence newer than the limit.',
});

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TIME_MS = 8_640_000_000_000_000;
const MAX_LIST = 64;
const MAX_SCOPES = 32;
const MAX_WINDOWS = 8;
const MAX_AGE_MS = 86_400_000;
const MAX_HOLD_MS = 2_592_000_000;
const MIN_RECHECK_MS = 1_000;
const POLICY_STATUSES = ['active', 'revoked'];
const PLAN_DECISIONS = ['recommend', 'wait', 'ask'];
const SWITCHABLE_BILLING = ['subscription', 'local'];
const POSITIVE_REMOTE = ['terminal', 'undispatched'];
const POSITIVE_SIDE_EFFECTS = ['settled', 'none'];
const PENDING_REMOTE = 'in-flight';
const PENDING_SIDE_EFFECTS = 'pending';

const TOP_KEYS = ['nowMs', 'mode', 'task', 'policy', 'failure', 'cleanup', 'checkpoint', 'plan', 'routes'];
const TASK_KEYS = ['taskId', 'priorAttemptId', 'requiredScopes'];
const POLICY_KEYS = [
  'status', 'revisionDigest', 'savedRevisionDigest', 'allowedRouteIds',
  'maxEvidenceAgeMs', 'maxHoldMs', 'recheckIntervalMs',
];
const FAILURE_KEYS = [
  'routeId', 'accountId', 'poolId', 'bindingKey', 'poolVerified', 'observedAtMs', 'resetsAtMs',
];
const CLEANUP_KEYS = ['taskId', 'attemptId', 'verified', 'remoteRequest', 'writerReleased', 'sideEffects'];
const CHECKPOINT_KEYS = [
  'digest', 'savedDigest', 'integrityVerified', 'writes', 'transferable',
  'containsVendorSession', 'containsRawSecrets',
];
const ROUTE_KEYS = [
  'routeId', 'accountId', 'poolId', 'bindingKey', 'billingType', 'boundary',
  'grantedScopes', 'evidenceObservedAtMs',
];

function isId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value) && !FORBIDDEN_KEYS.has(value);
}

function isTime(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME_MS;
}

function isBoundedInt(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function isDigest(value) {
  return typeof value === 'string' && HEX64_RE.test(value);
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

// Snapshot own enumerable data properties only. Getters, symbols, proxies and
// custom prototypes are rejected so hostile input cannot run code or change mid-read.
function dataRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) {
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const out = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
    out[key] = descriptor.value;
  }
  return out;
}

function exactRecord(value, keys) {
  const record = dataRecord(value);
  if (!record) return null;
  const present = Object.keys(record);
  if (present.length !== keys.length) return null;
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) return null;
  }
  return record;
}

function dataArray(value, max) {
  if (!Array.isArray(value) || utilTypes.isProxy(value) ||
      Object.getPrototypeOf(value) !== Array.prototype || value.length > max) return null;
  if (Reflect.ownKeys(value).length !== value.length + 1) return null;
  const out = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
    out.push(descriptor.value);
  }
  return out;
}

function idList(value, max) {
  const items = dataArray(value, max);
  if (!items) return null;
  const seen = new Set();
  for (const item of items) {
    if (!isId(item) || seen.has(item)) return null;
    seen.add(item);
  }
  return items;
}

function stringOrNull(value) {
  return value === null || typeof value === 'string';
}

function digestOf(parts) {
  return createHash('sha256')
    .update(JSON.stringify([QUOTA_RECOVERY_CLAIM_VERSION, ...parts]), 'utf8')
    .digest('hex');
}

function parseInput(input) {
  const top = exactRecord(input, TOP_KEYS);
  if (!top || !isTime(top.nowMs) || !QUOTA_RECOVERY_MODES.includes(top.mode)) return null;

  const task = exactRecord(top.task, TASK_KEYS);
  const requiredScopes = task ? idList(task.requiredScopes, MAX_SCOPES) : null;
  if (!task || !requiredScopes || !isId(task.taskId) || !isId(task.priorAttemptId)) return null;

  const policy = exactRecord(top.policy, POLICY_KEYS);
  const allowedRouteIds = policy ? idList(policy.allowedRouteIds, MAX_LIST) : null;
  if (!policy || !allowedRouteIds || !POLICY_STATUSES.includes(policy.status) ||
      !isDigest(policy.revisionDigest) || !isDigest(policy.savedRevisionDigest) ||
      !isBoundedInt(policy.maxEvidenceAgeMs, 1, MAX_AGE_MS) ||
      !isBoundedInt(policy.maxHoldMs, 1, MAX_HOLD_MS) ||
      !isBoundedInt(policy.recheckIntervalMs, MIN_RECHECK_MS, MAX_AGE_MS)) return null;

  const failure = exactRecord(top.failure, FAILURE_KEYS);
  if (!failure || !isId(failure.routeId) || !isId(failure.accountId) || !isId(failure.poolId) ||
      !isId(failure.bindingKey) || typeof failure.poolVerified !== 'boolean' ||
      !isTime(failure.observedAtMs) || failure.observedAtMs > top.nowMs ||
      (failure.resetsAtMs !== null &&
        (!isTime(failure.resetsAtMs) || failure.resetsAtMs <= failure.observedAtMs))) return null;

  const cleanup = exactRecord(top.cleanup, CLEANUP_KEYS);
  if (!cleanup || !stringOrNull(cleanup.taskId) || !stringOrNull(cleanup.attemptId) ||
      typeof cleanup.verified !== 'boolean' || typeof cleanup.writerReleased !== 'boolean' ||
      typeof cleanup.remoteRequest !== 'string' || typeof cleanup.sideEffects !== 'string') return null;

  const checkpoint = exactRecord(top.checkpoint, CHECKPOINT_KEYS);
  if (!checkpoint || !stringOrNull(checkpoint.digest) || !stringOrNull(checkpoint.savedDigest) ||
      typeof checkpoint.writes !== 'string' ||
      ['integrityVerified', 'transferable', 'containsVendorSession', 'containsRawSecrets']
        .some((key) => typeof checkpoint[key] !== 'boolean')) return null;

  const routeItems = dataArray(top.routes, MAX_LIST);
  if (!routeItems) return null;
  const routes = new Map();
  for (const item of routeItems) {
    const route = exactRecord(item, ROUTE_KEYS);
    const grantedScopes = route ? idList(route.grantedScopes, MAX_SCOPES) : null;
    if (!route || !grantedScopes || !isId(route.routeId) || !isId(route.accountId) ||
        !isId(route.poolId) || !(route.bindingKey === null || isId(route.bindingKey)) ||
        !isId(route.billingType) || !isId(route.boundary) ||
        !(route.evidenceObservedAtMs === null || isTime(route.evidenceObservedAtMs)) ||
        routes.has(route.routeId)) return null;
    routes.set(route.routeId, Object.freeze({
      routeId: route.routeId,
      accountId: route.accountId,
      poolId: route.poolId,
      bindingKey: route.bindingKey,
      billingType: route.billingType,
      boundary: route.boundary,
      grantedScopes,
      evidenceObservedAtMs: route.evidenceObservedAtMs,
    }));
  }

  return {
    nowMs: top.nowMs,
    mode: top.mode,
    task: { taskId: task.taskId, priorAttemptId: task.priorAttemptId, requiredScopes },
    policy: {
      status: policy.status,
      revisionDigest: policy.revisionDigest,
      savedRevisionDigest: policy.savedRevisionDigest,
      allowedRouteIds,
      maxEvidenceAgeMs: policy.maxEvidenceAgeMs,
      maxHoldMs: policy.maxHoldMs,
      recheckIntervalMs: policy.recheckIntervalMs,
    },
    failure: {
      routeId: failure.routeId,
      accountId: failure.accountId,
      poolId: failure.poolId,
      bindingKey: failure.bindingKey,
      poolVerified: failure.poolVerified,
      observedAtMs: failure.observedAtMs,
      resetsAtMs: failure.resetsAtMs,
    },
    cleanup: {
      taskId: cleanup.taskId,
      attemptId: cleanup.attemptId,
      verified: cleanup.verified,
      remoteRequest: cleanup.remoteRequest,
      writerReleased: cleanup.writerReleased,
      sideEffects: cleanup.sideEffects,
    },
    checkpoint: {
      digest: checkpoint.digest,
      savedDigest: checkpoint.savedDigest,
      integrityVerified: checkpoint.integrityVerified,
      writes: checkpoint.writes,
      transferable: checkpoint.transferable,
      containsVendorSession: checkpoint.containsVendorSession,
      containsRawSecrets: checkpoint.containsRawSecrets,
    },
    rawPlan: top.plan,
    routes,
  };
}

// Reads only the planner fields this module relies on. Extra planner fields are ignored.
function parsePlan(rawPlan) {
  const plan = dataRecord(rawPlan);
  if (!plan || !PLAN_DECISIONS.includes(plan.decision) || !isTime(plan.evaluatedAtMs) ||
      plan.executionAuthorized !== false) return null;
  const ranked = idList(plan.rankedRouteIds, MAX_LIST);
  if (!ranked || (ranked.length > 0 && plan.decision !== 'recommend')) return null;
  const items = dataArray(plan.routeEvaluations, MAX_LIST);
  if (!items) return null;

  const evaluations = new Map();
  for (const item of items) {
    const record = dataRecord(item);
    if (!record || typeof record.eligible !== 'boolean') return null;
    if (!isId(record.routeId)) continue;
    if (evaluations.has(record.routeId)) return null;
    const windows = dataArray(record.windows, MAX_WINDOWS);
    if (!windows) return null;
    const bindingKeys = [];
    for (const rawWindow of windows) {
      const window = dataRecord(rawWindow);
      if (!window) return null;
      bindingKeys.push(isId(window.bindingKey) ? window.bindingKey : null);
    }
    evaluations.set(record.routeId, {
      eligible: record.eligible,
      billingType: isId(record.billingType) ? record.billingType : null,
      bindingKeys,
    });
  }
  return { evaluatedAtMs: plan.evaluatedAtMs, ranked, evaluations };
}

function isFresh(observedAtMs, nowMs, maxAgeMs) {
  return isTime(observedAtMs) && observedAtMs <= nowMs && nowMs - observedAtMs <= maxAgeMs;
}

// Exact scope-set equality: a successor must neither lack nor gain permissions.
function scopeProblem(requiredScopes, grantedScopes) {
  if (requiredScopes.some((scope) => !grantedScopes.includes(scope))) return R.AUTH_SCOPE_MISSING;
  if (grantedScopes.some((scope) => !requiredScopes.includes(scope))) return R.AUTH_SCOPE_MISMATCH;
  return null;
}

// Checks a planner-eligible route's identity and quota evidence freshness.
function routeProblem(entry, evaluation, nowMs, maxAgeMs) {
  if (!evaluation || evaluation.eligible !== true) return R.PLANNER_NOT_ELIGIBLE;
  if (evaluation.billingType !== entry.billingType) return R.CANDIDATE_IDENTITY_MISMATCH;
  if (entry.billingType === 'subscription') {
    if (entry.bindingKey === null || evaluation.bindingKeys.length === 0 ||
        evaluation.bindingKeys.some((key) => key !== entry.bindingKey)) {
      return R.CANDIDATE_IDENTITY_MISMATCH;
    }
    if (!isFresh(entry.evidenceObservedAtMs, nowMs, maxAgeMs)) return R.EVIDENCE_STALE;
    return null;
  }
  if (entry.bindingKey !== null || evaluation.bindingKeys.length !== 0) {
    return R.CANDIDATE_IDENTITY_MISMATCH;
  }
  return null;
}

function outcome(spec) {
  const reasonCodes = [spec.reason];
  for (const extra of spec.extraReasons ?? []) {
    if (!reasonCodes.includes(extra)) reasonCodes.push(extra);
  }
  const message = QUOTA_RECOVERY_MESSAGES[spec.reason];
  return deepFreeze({
    contract: QUOTA_RECOVERY_CONTRACT,
    scope: 'decision-record-only',
    decision: spec.decision,
    mode: spec.mode ?? null,
    reasonCode: spec.reason,
    reasonCodes,
    message,
    error: spec.decision === 'held' ? { code: spec.reason, message } : null,
    evaluatedAtMs: spec.nowMs ?? null,
    recheckAtMs: spec.recheckAtMs ?? null,
    holdDeadlineMs: spec.holdDeadlineMs ?? null,
    successor: spec.successor ?? null,
    claim: spec.claim ?? null,
    rejectedCandidates: spec.rejected ?? [],
    executionAuthorized: false,
    dispatchAuthorized: false,
    authorityGranted: false,
    reservationCreated: false,
    checkpointTransferred: false,
    permissionsChanged: false,
  });
}

function evaluate(input) {
  const v = parseInput(input);
  if (!v) return outcome({ decision: 'held', reason: R.INVALID_INPUT });

  const { nowMs, mode, task, policy, failure, cleanup, checkpoint, routes } = v;
  const holdDeadlineMs = failure.observedAtMs + policy.maxHoldMs;

  const hold = (reason, extra = {}) =>
    outcome({ decision: 'held', reason, mode, nowMs, holdDeadlineMs, ...extra });

  // Bounded queue: never unbounded, and past the bound only an owner decision remains.
  const queue = (reason, wantAtMs, extra = {}) => {
    if (wantAtMs !== null && wantAtMs > holdDeadlineMs) return hold(R.WAIT_EXCEEDS_BOUND);
    const recheckAtMs = wantAtMs ?? Math.min(nowMs + policy.recheckIntervalMs, holdDeadlineMs);
    return outcome({ decision: 'queued', reason, mode, nowMs, holdDeadlineMs, recheckAtMs, ...extra });
  };

  // 1. Policy: revoked or changed since the prior attempt.
  if (policy.status !== 'active') return hold(R.POLICY_REVOKED);
  if (policy.revisionDigest !== policy.savedRevisionDigest) return hold(R.POLICY_REVISION_CHANGED);
  if (nowMs >= holdDeadlineMs) return hold(R.HOLD_BOUND_EXHAUSTED);

  // 2. Original route and exact verified pool identity.
  if (failure.poolVerified !== true) return hold(R.POOL_IDENTITY_UNVERIFIED);
  const original = routes.get(failure.routeId);
  if (!original || original.accountId !== failure.accountId || original.poolId !== failure.poolId ||
      original.bindingKey !== failure.bindingKey) return hold(R.FAILURE_IDENTITY_MISMATCH);

  // 3. Reconciled terminal evidence for the prior attempt.
  if (cleanup.taskId !== task.taskId || cleanup.attemptId !== task.priorAttemptId) {
    return hold(R.TERMINAL_EVIDENCE_MISMATCH);
  }
  const remoteKnown = POSITIVE_REMOTE.includes(cleanup.remoteRequest) || cleanup.remoteRequest === PENDING_REMOTE;
  const effectsKnown = POSITIVE_SIDE_EFFECTS.includes(cleanup.sideEffects) || cleanup.sideEffects === PENDING_SIDE_EFFECTS;
  if (cleanup.verified !== true || !remoteKnown || !effectsKnown) return hold(R.CLEANUP_UNKNOWN);
  if (cleanup.remoteRequest === PENDING_REMOTE || cleanup.writerReleased !== true ||
      cleanup.sideEffects === PENDING_SIDE_EFFECTS) return hold(R.CLEANUP_PENDING);

  // 4. Checkpoint integrity and transferability.
  if (!isDigest(checkpoint.digest) || checkpoint.digest !== checkpoint.savedDigest ||
      checkpoint.integrityVerified !== true) return hold(R.CHECKPOINT_INTEGRITY_FAILED);
  if (checkpoint.containsVendorSession || checkpoint.containsRawSecrets) {
    return hold(R.CHECKPOINT_UNSAFE_CONTENT);
  }
  let resumeFrom;
  if (checkpoint.writes === 'none') {
    resumeFrom = 'replay-immutable-input';
  } else if (checkpoint.writes === 'present') {
    if (checkpoint.transferable !== true) return hold(R.CHECKPOINT_NOT_TRANSFERABLE);
    resumeFrom = 'transfer-verified-checkpoint';
  } else {
    return hold(R.CHECKPOINT_WRITES_UNKNOWN);
  }

  const resume = (reason, target) => {
    // Uniqueness identity: the logical task and the prior attempt ONLY. A policy or
    // checkpoint revision must never mint a second claimable key for the same attempt.
    const claimKey = digestOf(['claim-key', task.taskId, task.priorAttemptId]);
    // Everything else is bound by the decision digest, never by the uniqueness key.
    const decisionDigest = digestOf([
      'decision', claimKey, policy.revisionDigest, checkpoint.digest, mode, resumeFrom,
      target.routeId, target.accountId, target.poolId, target.bindingKey,
      target.evidenceObservedAtMs, reason, failure.routeId, failure.bindingKey,
      failure.observedAtMs, failure.resetsAtMs,
    ]);
    return outcome({
      decision: 'resume',
      reason,
      mode,
      nowMs,
      holdDeadlineMs,
      successor: {
        routeId: target.routeId,
        accountId: target.accountId,
        poolId: target.poolId,
        bindingKey: target.bindingKey,
        billingType: target.billingType,
        boundary: target.boundary,
        sameRoute: target.routeId === failure.routeId,
      },
      claim: {
        version: QUOTA_RECOVERY_CLAIM_VERSION,
        claimKey,
        decisionDigest,
        taskId: task.taskId,
        priorAttemptId: task.priorAttemptId,
        policyRevisionDigest: policy.revisionDigest,
        checkpointDigest: checkpoint.digest,
        resumeFrom,
        mode,
        failedRouteId: failure.routeId,
        failedBindingKey: failure.bindingKey,
        targetRouteId: target.routeId,
        targetAccountId: target.accountId,
        targetPoolId: target.poolId,
        targetBindingKey: target.bindingKey,
        sameRoute: target.routeId === failure.routeId,
      },
    });
  };

  if (mode === 'wait-for-reset') {
    if (!policy.allowedRouteIds.includes(original.routeId)) return hold(R.ROUTE_NOT_POLICY_ALLOWED);
    if (original.billingType !== 'subscription') return hold(R.PAID_ROUTE_EXCLUDED);
    const scope = scopeProblem(task.requiredScopes, original.grantedScopes);
    if (scope) return hold(scope);

    // A known, future reset needs no planner result: just wait for that exact time.
    if (failure.resetsAtMs !== null && nowMs < failure.resetsAtMs) {
      return queue(R.QUOTA_RESET_PENDING, failure.resetsAtMs);
    }

    const plan = parsePlan(v.rawPlan);
    if (!plan) return hold(R.PLAN_INVALID);
    if (plan.evaluatedAtMs !== nowMs) return queue(R.PLAN_STALE, null);

    const problem = routeProblem(original, plan.evaluations.get(original.routeId), nowMs, policy.maxEvidenceAgeMs);
    const observedAtMs = original.evidenceObservedAtMs;
    const afterLimit = problem === null && (failure.resetsAtMs !== null
      ? observedAtMs >= failure.resetsAtMs
      : observedAtMs > failure.observedAtMs);
    if (afterLimit) {
      return resume(
        failure.resetsAtMs !== null ? R.SAME_ROUTE_RECHECK_POSITIVE : R.SAME_ROUTE_POSITIVE_AFTER_LIMIT,
        original
      );
    }
    return queue(
      failure.resetsAtMs !== null ? R.RESET_ELAPSED_RECHECK_REQUIRED : R.RESET_UNKNOWN_EVIDENCE_REQUIRED,
      null
    );
  }

  // switch-provider
  const plan = parsePlan(v.rawPlan);
  if (!plan) return hold(R.PLAN_INVALID);
  if (plan.evaluatedAtMs !== nowMs) return queue(R.PLAN_STALE, null);

  const rejected = [];
  for (const routeId of plan.ranked) {
    const entry = routes.get(routeId);
    const evaluation = plan.evaluations.get(routeId);
    let problem = null;
    if (!entry) {
      problem = R.CANDIDATE_UNKNOWN;
    } else if (routeId === original.routeId) {
      problem = R.ORIGINAL_ROUTE_EXCLUDED;
    } else if (!policy.allowedRouteIds.includes(routeId)) {
      problem = R.ROUTE_NOT_POLICY_ALLOWED;
    } else if (!SWITCHABLE_BILLING.includes(entry.billingType)) {
      problem = R.PAID_ROUTE_EXCLUDED;
    } else if (entry.boundary !== original.boundary) {
      problem = R.BOUNDARY_CHANGED;
    } else if ((entry.bindingKey !== null && entry.bindingKey === failure.bindingKey) ||
        (entry.accountId === failure.accountId && entry.poolId === failure.poolId) ||
        (evaluation && evaluation.bindingKeys.includes(failure.bindingKey))) {
      problem = R.SAME_POOL_EXCLUDED;
    } else {
      problem = scopeProblem(task.requiredScopes, entry.grantedScopes) ??
        routeProblem(entry, evaluation, nowMs, policy.maxEvidenceAgeMs);
    }
    if (problem === null) return resume(R.SWITCH_PROVIDER_READY, entry);
    rejected.push({ routeId, reasonCode: problem });
  }

  return queue(R.NO_SWITCH_CANDIDATE, null, {
    rejected,
    extraReasons: rejected.map((item) => item.reasonCode),
  });
}

/**
 * Decide whether a quota-stalled attempt may be recovered. Pure and total: it never
 * throws, never reads a clock and never mutates its input. See the module header for
 * the input contract and the shape of the frozen result.
 */
export function decideQuotaRecovery(input) {
  try {
    return evaluate(input);
  } catch {
    return outcome({ decision: 'held', reason: R.INVALID_INPUT });
  }
}
