import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openRecoveryClaims } from './recovery-claims.mjs';
import {
  QUOTA_RECOVERY_CLAIM_VERSION,
  QUOTA_RECOVERY_CONTRACT,
  QUOTA_RECOVERY_MESSAGES,
  QUOTA_RECOVERY_REASONS as R,
  decideQuotaRecovery,
} from './subscription-quota-recovery.mjs';

const EM_DASH = String.fromCodePoint(0x2014);
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const MIN = 60_000;
const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const POLICY_DIGEST = sha('policy-revision-1');
const CHECKPOINT_DIGEST = sha('checkpoint-1');
const SCOPES = ['read-only-source', 'remote-data-egress'];
const ALLOWED = [
  'route-claude', 'route-claude-haiku', 'route-claude-relabeled', 'route-gemini',
  'route-codex', 'route-api', 'route-local',
];

function route(overrides) {
  return {
    routeId: 'route-x',
    accountId: 'acct-x',
    poolId: 'pool-x',
    bindingKey: 'bind-x',
    billingType: 'subscription',
    boundary: 'remote-provider',
    grantedScopes: [...SCOPES],
    evidenceObservedAtMs: NOW - MIN,
    ...overrides,
  };
}

function catalog() {
  return [
    route({ routeId: 'route-claude', accountId: 'acct-claude', poolId: 'pool-claude', bindingKey: 'bind-claude' }),
    // Alias of the exhausted pool: same binding, account and pool as the original.
    route({ routeId: 'route-claude-haiku', accountId: 'acct-claude', poolId: 'pool-claude', bindingKey: 'bind-claude' }),
    // Relabeled alias: a different binding key but the same account and pool labels.
    route({ routeId: 'route-claude-relabeled', accountId: 'acct-claude', poolId: 'pool-claude', bindingKey: 'bind-claude-b' }),
    route({ routeId: 'route-gemini', accountId: 'acct-gemini', poolId: 'pool-gemini', bindingKey: 'bind-gemini' }),
    route({ routeId: 'route-codex', accountId: 'acct-codex', poolId: 'pool-codex', bindingKey: 'bind-codex' }),
    route({
      routeId: 'route-api', accountId: 'acct-api', poolId: 'pool-api', bindingKey: null,
      billingType: 'metered', evidenceObservedAtMs: null,
    }),
    route({
      routeId: 'route-local', accountId: 'acct-local', poolId: 'pool-local', bindingKey: null,
      billingType: 'local', boundary: 'local-process', evidenceObservedAtMs: null,
    }),
  ];
}

// Mirrors the fields of a planner route evaluation that the recovery decision reads.
function evaluation(entry, eligible) {
  return {
    routeId: entry.routeId,
    priority: 0,
    billingType: entry.billingType,
    preQuotaEligible: true,
    quotaEligible: eligible,
    eligible,
    reasonCodes: eligible ? ['ELIGIBLE_SUBSCRIPTION_ROUTE'] : ['QUOTA_WINDOW_EXHAUSTED'],
    windows: entry.billingType === 'subscription'
      ? [
        { window: 'five-hour', bindingKey: entry.bindingKey, eligible },
        { window: 'weekly', bindingKey: entry.bindingKey, eligible },
      ]
      : [],
  };
}

// Mirrors the planner result shape: ranked ids are the eligible routes in planner order.
function plan(ranked, overrides = {}) {
  return {
    decision: ranked.length > 0 ? 'recommend' : 'ask',
    recommendedRouteId: ranked[0] ?? null,
    recheckAtMs: null,
    evaluatedAtMs: NOW,
    executionAuthorized: false,
    rankedRouteIds: [...ranked],
    routeEvaluations: catalog().map((entry) => evaluation(entry, ranked.includes(entry.routeId))),
    poolSummaries: [],
    ...overrides,
  };
}

function makeInput() {
  return {
    nowMs: NOW,
    mode: 'switch-provider',
    task: { taskId: 'task-1', priorAttemptId: 'attempt-1', requiredScopes: [...SCOPES] },
    policy: {
      status: 'active',
      revisionDigest: POLICY_DIGEST,
      savedRevisionDigest: POLICY_DIGEST,
      allowedRouteIds: [...ALLOWED],
      maxEvidenceAgeMs: 5 * MIN,
      maxHoldMs: 6 * 60 * MIN,
      recheckIntervalMs: MIN,
    },
    failure: {
      routeId: 'route-claude',
      accountId: 'acct-claude',
      poolId: 'pool-claude',
      bindingKey: 'bind-claude',
      poolVerified: true,
      observedAtMs: NOW - 10 * MIN,
      resetsAtMs: NOW + 30 * MIN,
    },
    cleanup: {
      taskId: 'task-1',
      attemptId: 'attempt-1',
      verified: true,
      remoteRequest: 'terminal',
      writerReleased: true,
      sideEffects: 'settled',
    },
    checkpoint: {
      digest: CHECKPOINT_DIGEST,
      savedDigest: CHECKPOINT_DIGEST,
      integrityVerified: true,
      writes: 'none',
      transferable: false,
      containsVendorSession: false,
      containsRawSecrets: false,
    },
    plan: plan(['route-gemini']),
    routes: catalog(),
  };
}

function waitInput() {
  const input = makeInput();
  input.mode = 'wait-for-reset';
  input.plan = plan(['route-claude']);
  input.failure.observedAtMs = NOW - 70 * MIN;
  input.failure.resetsAtMs = NOW - 5 * MIN;
  findRoute(input, 'route-claude').evidenceObservedAtMs = NOW - 2 * MIN;
  return input;
}

test('one durable successor wins across two connections and a restart', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cydeworks-recovery-'));
  const path = join(scratch, 'workspace.sqlite');
  let firstDb;
  let nextDb;
  try {
    firstDb = new DatabaseSync(path);
    nextDb = new DatabaseSync(path);
    const first = openRecoveryClaims(firstDb);
    const next = openRecoveryClaims(nextDb);
    assert.equal(first.get('task-1', 'attempt-1'), null);
    const won = first.claim(makeInput());
    assert.equal(won.won, true);
    assert.equal(won.state, 'claimed');
    assert.match(won.record.successorId, /^[a-f0-9-]{36}$/);
    assert.equal(won.record.routeId, 'route-gemini');
    assert.equal(won.record.recordedAtMs, NOW);
    const alternative = makeInput();
    alternative.plan = plan(['route-codex']);
    assert.deepEqual(next.claim(alternative), {state: 'claimed', won: false, record: won.record});
    assert.equal(next.beginDispatch(alternative, won.record.successorId).won, false);
    assert.equal(next.beginDispatch(makeInput(), 'wrong-successor').won, false);
    firstDb.close();
    firstDb = new DatabaseSync(path);
    const afterRestart = openRecoveryClaims(firstDb);
    const refreshed = makeInput();
    refreshed.nowMs += 6 * MIN;
    refreshed.plan.evaluatedAtMs = refreshed.nowMs;
    assert.equal(afterRestart.beginDispatch(refreshed, won.record.successorId).state, 'queued');
    findRoute(refreshed, 'route-gemini').evidenceObservedAtMs = refreshed.nowMs;
    const dispatched = afterRestart.beginDispatch(refreshed, won.record.successorId);
    assert.equal(dispatched.won, true);
    assert.equal(dispatched.state, 'dispatching');
    assert.equal(dispatched.record.successorId, won.record.successorId);
    assert.notEqual(dispatched.record.decisionDigest, won.record.decisionDigest);
    assert.deepEqual(afterRestart.claim(makeInput()), {...dispatched, won: false});
    assert.deepEqual(afterRestart.beginDispatch(makeInput(), won.record.successorId), {...dispatched, won: false});
    assert.deepEqual(afterRestart.cancel('task-1', 'attempt-1', NOW), {...dispatched, won: false});
  } finally {
    try { firstDb?.close(); } finally {
      try { nextDb?.close(); } finally { rmSync(scratch, {recursive: true, force: true}); }
    }
  }
});

test('holds and waits never claim a successor and cancelled recovery cannot restart', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const journal = openRecoveryClaims(db);
    const incomplete = makeInput();
    incomplete.cleanup.verified = false;
    assert.deepEqual(journal.claim(incomplete), {state: 'held', reason: R.CLEANUP_UNKNOWN, recheckAtMs: null});
    const waiting = makeInput();
    waiting.mode = 'wait-for-reset';
    assert.deepEqual(journal.claim(waiting), {state: 'queued', reason: R.QUOTA_RESET_PENDING, recheckAtMs: NOW + 30 * MIN});
    assert.equal(journal.get('task-1', 'attempt-1'), null);
    const cancellation = journal.cancel('task-1', 'attempt-1', NOW);
    assert.equal(cancellation.won, true);
    assert.equal(cancellation.record.successorId, null);
    assert.deepEqual(journal.claim(makeInput()), {state: 'cancelled', won: false, record: cancellation.record});

    const other = makeInput();
    other.task.priorAttemptId = 'attempt-2';
    other.cleanup.attemptId = 'attempt-2';
    const claimed = journal.claim(other);
    assert.equal(claimed.won, true);
    const stopped = journal.cancel('task-1', 'attempt-2', NOW);
    assert.equal(stopped.won, true);
    assert.equal(stopped.state, 'cancelled');
    assert.equal(stopped.record.successorId, claimed.record.successorId);
    assert.deepEqual(journal.beginDispatch(other, claimed.record.successorId), {...stopped, won: false});
    assert.throws(() => journal.beginDispatch(other, 'invalid id'), /identity/);
    assert.throws(() => journal.cancel('task-1', 'attempt-2', -1), /clock/);
    assert.throws(() => journal.get('invalid id', 'attempt-2'), /identity/);
    assert.equal(journal.cancel('task-1', 'attempt-3', 0).record.recordedAtMs, 0);
    const maxClock = 8_640_000_000_000_000;
    assert.equal(journal.cancel('task-1', 'attempt-4', maxClock).record.recordedAtMs, maxClock);
  } finally { db.close(); }
});

test('a caller transaction cannot roll back a recorded launch right', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const journal = openRecoveryClaims(db);
    db.exec('BEGIN');
    assert.throws(() => journal.claim(makeInput()), /transaction/i);
    db.exec('ROLLBACK');
    const {record} = journal.claim(makeInput());
    db.exec('BEGIN');
    assert.throws(() => journal.beginDispatch(makeInput(), record.successorId), /transaction/i);
    db.exec('ROLLBACK');
    assert.equal(journal.get('task-1', 'attempt-1').state, 'claimed');
    assert.equal(journal.beginDispatch(makeInput(), record.successorId).won, true);
  } finally { db.close(); }
});

test('an elapsed recovery deadline holds even an eligible route in either mode', () => {
  for (const input of [makeInput(), waitInput()]) {
    input.policy.maxHoldMs = input.nowMs - input.failure.observedAtMs;
    assertHeld(decideQuotaRecovery(input), R.HOLD_BOUND_EXHAUSTED);
  }
});

test('recovery rejects malformed IDs and accepts exact clock and policy boundaries', () => {
  for (const taskId of ['invalid id', 'constructor']) {
    const input = makeInput();
    input.task.taskId = taskId;
    input.cleanup.taskId = taskId;
    assertHeld(decideQuotaRecovery(input), R.INVALID_INPUT);
  }

  const earliest = makeInput();
  earliest.failure.observedAtMs = 0;
  assertHeld(decideQuotaRecovery(earliest), R.HOLD_BOUND_EXHAUSTED);

  const latest = makeInput();
  latest.nowMs = 8_640_000_000_000_000;
  latest.plan.evaluatedAtMs = latest.nowMs;
  assertHeld(decideQuotaRecovery(latest), R.HOLD_BOUND_EXHAUSTED);

  for (const limit of [1, 86_400_000]) {
    const policyBound = makeInput();
    policyBound.policy.maxEvidenceAgeMs = limit;
    findRoute(policyBound, 'route-gemini').evidenceObservedAtMs = policyBound.nowMs;
    assert.equal(decideQuotaRecovery(policyBound).decision, 'resume');
  }
});

function findRoute(input, routeId) {
  return input.routes.find((entry) => entry.routeId === routeId);
}

function findEvaluation(input, routeId) {
  return input.plan.routeEvaluations.find((entry) => entry.routeId === routeId);
}

function assertNoSuccessor(result) {
  assert.notEqual(result.decision, 'resume');
  assert.equal(result.successor, null);
  assert.equal(result.claim, null);
}

function assertNoAuthority(result) {
  for (const flag of [
    'executionAuthorized', 'dispatchAuthorized', 'authorityGranted',
    'reservationCreated', 'checkpointTransferred', 'permissionsChanged',
  ]) {
    assert.equal(result[flag], false, flag);
  }
}

function assertHeld(result, reason) {
  assert.equal(result.decision, 'held');
  assert.equal(result.reasonCode, reason);
  assert.deepEqual(result.error, { code: reason, message: QUOTA_RECOVERY_MESSAGES[reason] });
  assertNoSuccessor(result);
  assertNoAuthority(result);
}

function assertQueued(result, reason, recheckAtMs) {
  assert.equal(result.decision, 'queued');
  assert.equal(result.reasonCode, reason);
  assert.equal(result.error, null);
  assert.equal(result.recheckAtMs, recheckAtMs);
  assertNoSuccessor(result);
  assertNoAuthority(result);
}

test('switch-provider resumes on the first planner-ranked eligible route and binds an atomic claim', () => {
  const result = decideQuotaRecovery(makeInput());
  assert.equal(result.contract, QUOTA_RECOVERY_CONTRACT);
  assert.equal(result.scope, 'decision-record-only');
  assert.equal(result.decision, 'resume');
  assert.equal(result.mode, 'switch-provider');
  assert.equal(result.reasonCode, R.SWITCH_PROVIDER_READY);
  assert.deepEqual(result.reasonCodes, [R.SWITCH_PROVIDER_READY]);
  assert.equal(result.message, QUOTA_RECOVERY_MESSAGES[R.SWITCH_PROVIDER_READY]);
  assert.equal(result.error, null);
  assert.equal(result.evaluatedAtMs, NOW);
  assert.equal(result.recheckAtMs, null);
  assert.deepEqual(result.successor, {
    routeId: 'route-gemini',
    accountId: 'acct-gemini',
    poolId: 'pool-gemini',
    bindingKey: 'bind-gemini',
    billingType: 'subscription',
    boundary: 'remote-provider',
    sameRoute: false,
  });
  // The uniqueness key hashes only the domain, logical task and prior attempt.
  const claimKey = sha(JSON.stringify([QUOTA_RECOVERY_CLAIM_VERSION, 'claim-key', 'task-1', 'attempt-1']));
  assert.equal(result.claim.claimKey, claimKey);
  assert.match(result.claim.decisionDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(result.claim.decisionDigest, result.claim.claimKey);
  assert.deepEqual({ ...result.claim, claimKey: null, decisionDigest: null }, {
    version: QUOTA_RECOVERY_CLAIM_VERSION,
    claimKey: null,
    decisionDigest: null,
    taskId: 'task-1',
    priorAttemptId: 'attempt-1',
    policyRevisionDigest: POLICY_DIGEST,
    checkpointDigest: CHECKPOINT_DIGEST,
    resumeFrom: 'replay-immutable-input',
    mode: 'switch-provider',
    failedRouteId: 'route-claude',
    failedBindingKey: 'bind-claude',
    targetRouteId: 'route-gemini',
    targetAccountId: 'acct-gemini',
    targetPoolId: 'pool-gemini',
    targetBindingKey: 'bind-gemini',
    sameRoute: false,
  });
  assertNoAuthority(result);
  // A raw secret or vendor session field never appears in a decision.
  assert.equal(JSON.stringify(result).includes('"checkpointTransferred":true'), false);
});

test('switch order follows the planner ranking, not the catalog or alphabetical order', () => {
  const input = makeInput();
  input.plan = plan(['route-codex', 'route-gemini']);
  const result = decideQuotaRecovery(input);
  assert.equal(result.decision, 'resume');
  assert.equal(result.successor.routeId, 'route-codex');
  assert.equal(result.claim.targetBindingKey, 'bind-codex');
});

test('a route that is planner-eligible but not in the planner ranking is never selected', () => {
  const input = makeInput();
  input.plan = plan([], { decision: 'ask' });
  findEvaluation(input, 'route-gemini').eligible = true;
  const result = decideQuotaRecovery(input);
  assertQueued(result, R.NO_SWITCH_CANDIDATE, NOW + MIN);
  assert.deepEqual(result.rejectedCandidates, []);
});

test('a verified transferable checkpoint with writes resumes by transfer decision only', () => {
  const input = makeInput();
  input.checkpoint.writes = 'present';
  input.checkpoint.transferable = true;
  const result = decideQuotaRecovery(input);
  assert.equal(result.decision, 'resume');
  assert.equal(result.claim.resumeFrom, 'transfer-verified-checkpoint');
  assert.equal(result.claim.checkpointDigest, CHECKPOINT_DIGEST);
  // The decision records intent only. Nothing is transferred or authorized.
  assert.equal(result.checkpointTransferred, false);
  assertNoAuthority(result);
});

test('checkpoint integrity, content and write state gate every successor', () => {
  const cases = [
    ['digest differs from the saved digest', (c) => { c.savedDigest = sha('other'); }, R.CHECKPOINT_INTEGRITY_FAILED],
    ['integrity not verified', (c) => { c.integrityVerified = false; }, R.CHECKPOINT_INTEGRITY_FAILED],
    ['digest and saved digest both null', (c) => { c.digest = null; c.savedDigest = null; }, R.CHECKPOINT_INTEGRITY_FAILED],
    ['digest is not a sha256 hex string', (c) => { c.digest = 'abc'; c.savedDigest = 'abc'; }, R.CHECKPOINT_INTEGRITY_FAILED],
    ['vendor session inside the checkpoint', (c) => { c.containsVendorSession = true; }, R.CHECKPOINT_UNSAFE_CONTENT],
    ['raw secrets inside the checkpoint', (c) => { c.containsRawSecrets = true; }, R.CHECKPOINT_UNSAFE_CONTENT],
    ['writes present but not transferable', (c) => { c.writes = 'present'; c.transferable = false; }, R.CHECKPOINT_NOT_TRANSFERABLE],
    ['writes unknown', (c) => { c.writes = 'unknown'; }, R.CHECKPOINT_WRITES_UNKNOWN],
    ['writes value unrecognized', (c) => { c.writes = 'maybe'; }, R.CHECKPOINT_WRITES_UNKNOWN],
  ];
  for (const [name, change, reason] of cases) {
    for (const mode of ['switch-provider', 'wait-for-reset']) {
      const input = mode === 'wait-for-reset' ? waitInput() : makeInput();
      change(input.checkpoint);
      assertHeld(decideQuotaRecovery(input), reason);
    }
    assert.ok(name.length > 0);
  }
  // Unsafe content is refused even when the attempt made no writes.
  const noWrites = makeInput();
  noWrites.checkpoint.writes = 'none';
  noWrites.checkpoint.containsRawSecrets = true;
  assertHeld(decideQuotaRecovery(noWrites), R.CHECKPOINT_UNSAFE_CONTENT);
});

test('wait-for-reset queues on the same route until the verified reset, ignoring early positive evidence', () => {
  const input = waitInput();
  input.failure.resetsAtMs = NOW + 20 * MIN;
  // Fresh, planner-positive evidence observed before the reset cannot clear the hold.
  findRoute(input, 'route-claude').evidenceObservedAtMs = NOW - MIN;
  const result = decideQuotaRecovery(input);
  assertQueued(result, R.QUOTA_RESET_PENDING, NOW + 20 * MIN);
  assert.equal(result.mode, 'wait-for-reset');
  assert.equal(result.holdDeadlineMs, input.failure.observedAtMs + input.policy.maxHoldMs);
});

test('wait-for-reset resumes the same route on positive evidence observed at or after the reset', () => {
  for (const evidenceAt of [NOW - 5 * MIN, NOW - 2 * MIN]) {
    const input = waitInput();
    findRoute(input, 'route-claude').evidenceObservedAtMs = evidenceAt;
    const result = decideQuotaRecovery(input);
    assert.equal(result.decision, 'resume');
    assert.equal(result.reasonCode, R.SAME_ROUTE_RECHECK_POSITIVE);
    assert.equal(result.successor.routeId, 'route-claude');
    assert.equal(result.successor.sameRoute, true);
    assert.equal(result.claim.sameRoute, true);
    assert.equal(result.claim.targetBindingKey, 'bind-claude');
    assert.equal(result.claim.mode, 'wait-for-reset');
    assertNoAuthority(result);
  }
});

test('clock passage alone never clears a wait hold', () => {
  // Reset elapsed, but no positive same-route planner eligibility.
  const noEligibility = waitInput();
  noEligibility.plan = plan([]);
  assertQueued(decideQuotaRecovery(noEligibility), R.RESET_ELAPSED_RECHECK_REQUIRED, NOW + MIN);

  // Fresh, planner-positive capacity observed before the reset does not count after it.
  const beforeReset = waitInput();
  beforeReset.failure.resetsAtMs = NOW - MIN;
  findRoute(beforeReset, 'route-claude').evidenceObservedAtMs = NOW - 2 * MIN;
  assertQueued(decideQuotaRecovery(beforeReset), R.RESET_ELAPSED_RECHECK_REQUIRED, NOW + MIN);

  // Capacity whose evidence expired by the freshness bound does not count either.
  const expired = waitInput();
  findRoute(expired, 'route-claude').evidenceObservedAtMs = NOW - 5 * MIN - 1;
  assertQueued(decideQuotaRecovery(expired), R.RESET_ELAPSED_RECHECK_REQUIRED, NOW + MIN);

  // After the reset but older than the freshness bound.
  const stale = waitInput();
  stale.failure.resetsAtMs = NOW - 20 * MIN;
  findRoute(stale, 'route-claude').evidenceObservedAtMs = NOW - 10 * MIN;
  assertQueued(decideQuotaRecovery(stale), R.RESET_ELAPSED_RECHECK_REQUIRED, NOW + MIN);

  // A stale planner result is not positive evidence.
  const stalePlan = waitInput();
  stalePlan.plan.evaluatedAtMs = NOW - 6 * MIN;
  assertQueued(decideQuotaRecovery(stalePlan), R.PLAN_STALE, NOW + MIN);
});

test('wait-for-reset never switches routes even when another route is eligible', () => {
  const input = waitInput();
  input.plan = plan(['route-gemini']);
  const result = decideQuotaRecovery(input);
  assertQueued(result, R.RESET_ELAPSED_RECHECK_REQUIRED, NOW + MIN);
});

test('without a known reset only fresh positive evidence strictly after the limit observation resumes', () => {
  const base = () => {
    const input = waitInput();
    input.failure.resetsAtMs = null;
    input.failure.observedAtMs = NOW - 4 * MIN;
    return input;
  };

  const newer = base();
  findRoute(newer, 'route-claude').evidenceObservedAtMs = NOW - 4 * MIN + 1;
  const resumed = decideQuotaRecovery(newer);
  assert.equal(resumed.decision, 'resume');
  assert.equal(resumed.reasonCode, R.SAME_ROUTE_POSITIVE_AFTER_LIMIT);
  assert.equal(resumed.successor.sameRoute, true);

  const equal = base();
  findRoute(equal, 'route-claude').evidenceObservedAtMs = NOW - 4 * MIN;
  assertQueued(decideQuotaRecovery(equal), R.RESET_UNKNOWN_EVIDENCE_REQUIRED, NOW + MIN);

  const older = base();
  findRoute(older, 'route-claude').evidenceObservedAtMs = NOW - 4 * MIN - 1_000;
  assertQueued(decideQuotaRecovery(older), R.RESET_UNKNOWN_EVIDENCE_REQUIRED, NOW + MIN);

  const notPositive = base();
  notPositive.plan = plan([]);
  assertQueued(decideQuotaRecovery(notPositive), R.RESET_UNKNOWN_EVIDENCE_REQUIRED, NOW + MIN);
});

test('queued waits are bounded and then held for an owner decision', () => {
  const tooFar = waitInput();
  tooFar.failure.resetsAtMs = NOW + 7 * 60 * MIN;
  assertHeld(decideQuotaRecovery(tooFar), R.WAIT_EXCEEDS_BOUND);

  const exhausted = waitInput();
  exhausted.policy.maxHoldMs = 60 * MIN; // deadline is 10 minutes before now
  exhausted.plan = plan([]);
  assertHeld(decideQuotaRecovery(exhausted), R.HOLD_BOUND_EXHAUSTED);

  const switchExhausted = makeInput();
  switchExhausted.policy.maxHoldMs = 10 * MIN; // deadline equals now
  switchExhausted.plan = plan([]);
  assertHeld(decideQuotaRecovery(switchExhausted), R.HOLD_BOUND_EXHAUSTED);

  // The recheck time is clamped to the hold deadline.
  const clamp = makeInput();
  clamp.policy.maxHoldMs = 10 * MIN + 30_000;
  clamp.plan = plan([]);
  const clamped = decideQuotaRecovery(clamp);
  assertQueued(clamped, R.NO_SWITCH_CANDIDATE, NOW + 30_000);
  assert.equal(clamped.holdDeadlineMs, NOW + 30_000);
});

test('wait-for-reset honors policy, billing and exact scopes on the original route', () => {
  const notAllowed = waitInput();
  notAllowed.policy.allowedRouteIds = ['route-gemini'];
  assertHeld(decideQuotaRecovery(notAllowed), R.ROUTE_NOT_POLICY_ALLOWED);

  const paid = waitInput();
  findRoute(paid, 'route-claude').billingType = 'metered';
  assertHeld(decideQuotaRecovery(paid), R.PAID_ROUTE_EXCLUDED);

  const missing = waitInput();
  findRoute(missing, 'route-claude').grantedScopes = ['read-only-source'];
  assertHeld(decideQuotaRecovery(missing), R.AUTH_SCOPE_MISSING);

  const widened = waitInput();
  findRoute(widened, 'route-claude').grantedScopes = [...SCOPES, 'repository-write'];
  assertHeld(decideQuotaRecovery(widened), R.AUTH_SCOPE_MISMATCH);
});

test('switch capacity whose evidence expired is skipped even when the planner rates it eligible', () => {
  const input = makeInput();
  input.plan = plan(['route-gemini', 'route-codex']);
  findRoute(input, 'route-gemini').evidenceObservedAtMs = NOW - 10 * MIN;
  const result = decideQuotaRecovery(input);
  assert.equal(result.decision, 'resume');
  assert.equal(result.successor.routeId, 'route-codex');

  const onlyStale = makeInput();
  findRoute(onlyStale, 'route-gemini').evidenceObservedAtMs = NOW - 10 * MIN;
  const queued = decideQuotaRecovery(onlyStale);
  assertQueued(queued, R.NO_SWITCH_CANDIDATE, NOW + MIN);
  assert.deepEqual(queued.rejectedCandidates, [{ routeId: 'route-gemini', reasonCode: R.EVIDENCE_STALE }]);
  assert.deepEqual(queued.reasonCodes, [R.NO_SWITCH_CANDIDATE, R.EVIDENCE_STALE]);

  const future = makeInput();
  findRoute(future, 'route-gemini').evidenceObservedAtMs = NOW + 1;
  assert.equal(decideQuotaRecovery(future).rejectedCandidates[0].reasonCode, R.EVIDENCE_STALE);

  const stalePlan = makeInput();
  stalePlan.plan.evaluatedAtMs = NOW - 6 * MIN;
  assertQueued(decideQuotaRecovery(stalePlan), R.PLAN_STALE, NOW + MIN);

  const crossedReset = makeInput();
  crossedReset.plan.evaluatedAtMs = NOW - 5_000;
  assertQueued(decideQuotaRecovery(crossedReset), R.PLAN_STALE, NOW + MIN);

  const futurePlan = makeInput();
  futurePlan.plan.evaluatedAtMs = NOW + 1;
  assertQueued(decideQuotaRecovery(futurePlan), R.PLAN_STALE, NOW + MIN);
});

test('same-pool aliases are excluded for switch mode, including after the reset time', () => {
  const input = makeInput();
  input.failure.resetsAtMs = NOW - MIN; // reset has elapsed
  input.policy.allowedRouteIds.push('route-sneaky');
  input.routes.push(route({
    routeId: 'route-sneaky', accountId: 'acct-sneaky', poolId: 'pool-sneaky', bindingKey: 'bind-sneaky',
  }));
  input.plan = plan(['route-claude', 'route-claude-haiku', 'route-claude-relabeled', 'route-sneaky', 'route-gemini']);
  // The sneaky route's planner windows reference the exhausted binding.
  input.plan.routeEvaluations.push({
    ...evaluation(findRoute(input, 'route-sneaky'), true),
    windows: [{ window: 'five-hour', bindingKey: 'bind-claude', eligible: true }],
  });
  const result = decideQuotaRecovery(input);
  assert.equal(result.decision, 'resume');
  assert.equal(result.successor.routeId, 'route-gemini');

  const onlyAliases = makeInput();
  onlyAliases.failure.resetsAtMs = NOW - MIN;
  onlyAliases.plan = plan(['route-claude', 'route-claude-haiku', 'route-claude-relabeled']);
  const queued = decideQuotaRecovery(onlyAliases);
  assertQueued(queued, R.NO_SWITCH_CANDIDATE, NOW + MIN);
  assert.deepEqual(queued.rejectedCandidates, [
    { routeId: 'route-claude', reasonCode: R.ORIGINAL_ROUTE_EXCLUDED },
    { routeId: 'route-claude-haiku', reasonCode: R.SAME_POOL_EXCLUDED },
    { routeId: 'route-claude-relabeled', reasonCode: R.SAME_POOL_EXCLUDED },
  ]);

  const windowAlias = makeInput();
  windowAlias.policy.allowedRouteIds.push('route-sneaky');
  windowAlias.routes.push(route({
    routeId: 'route-sneaky', accountId: 'acct-sneaky', poolId: 'pool-sneaky', bindingKey: 'bind-sneaky',
  }));
  windowAlias.plan = plan([]);
  windowAlias.plan.decision = 'recommend';
  windowAlias.plan.rankedRouteIds = ['route-sneaky'];
  windowAlias.plan.routeEvaluations.push({
    ...evaluation(findRoute(windowAlias, 'route-sneaky'), true),
    windows: [{ window: 'five-hour', bindingKey: 'bind-claude', eligible: true }],
  });
  const aliasResult = decideQuotaRecovery(windowAlias);
  assert.deepEqual(aliasResult.rejectedCandidates, [{ routeId: 'route-sneaky', reasonCode: R.SAME_POOL_EXCLUDED }]);
});

test('no silent metered, unknown-billing or cross-boundary fallback even when the planner rates it eligible', () => {
  const input = makeInput();
  input.plan = plan(['route-api', 'route-local']);
  const result = decideQuotaRecovery(input);
  assertQueued(result, R.NO_SWITCH_CANDIDATE, NOW + MIN);
  assert.deepEqual(result.rejectedCandidates, [
    { routeId: 'route-api', reasonCode: R.PAID_ROUTE_EXCLUDED },
    { routeId: 'route-local', reasonCode: R.BOUNDARY_CHANGED },
  ]);

  const unknownBilling = makeInput();
  findRoute(unknownBilling, 'route-gemini').billingType = 'unknown';
  unknownBilling.plan = plan(['route-gemini']);
  findEvaluation(unknownBilling, 'route-gemini').billingType = 'unknown';
  assert.equal(
    decideQuotaRecovery(unknownBilling).rejectedCandidates[0].reasonCode,
    R.PAID_ROUTE_EXCLUDED
  );

  const crossBoundary = makeInput();
  findRoute(crossBoundary, 'route-gemini').boundary = 'local-process';
  assert.equal(
    decideQuotaRecovery(crossBoundary).rejectedCandidates[0].reasonCode,
    R.BOUNDARY_CHANGED
  );

  // A later eligible same-boundary subscription route is still selected over the skipped ones.
  const withGemini = makeInput();
  withGemini.plan = plan(['route-api', 'route-local', 'route-gemini']);
  assert.equal(decideQuotaRecovery(withGemini).successor.routeId, 'route-gemini');
});

test('a local route is selectable only inside the original data boundary', () => {
  const input = makeInput();
  findRoute(input, 'route-local').boundary = 'remote-provider';
  input.plan = plan(['route-local']);
  const result = decideQuotaRecovery(input);
  assert.equal(result.decision, 'resume');
  assert.equal(result.successor.routeId, 'route-local');
  assert.equal(result.successor.billingType, 'local');
  assert.equal(result.claim.targetBindingKey, null);
});

test('known cleanup resumes and unknown, pending or mismatched cleanup never does', () => {
  const positives = [
    { remoteRequest: 'terminal', writerReleased: true, sideEffects: 'settled' },
    { remoteRequest: 'terminal', writerReleased: true, sideEffects: 'none' },
    { remoteRequest: 'undispatched', writerReleased: true, sideEffects: 'none' },
    { remoteRequest: 'undispatched', writerReleased: true, sideEffects: 'settled' },
  ];
  for (const patch of positives) {
    const input = makeInput();
    Object.assign(input.cleanup, patch);
    assert.equal(decideQuotaRecovery(input).decision, 'resume', JSON.stringify(patch));
  }

  const unknown = [
    { verified: false },
    { remoteRequest: 'unknown' },
    { remoteRequest: 'whatever' },
    { sideEffects: 'unknown' },
    { sideEffects: 'whatever' },
    { remoteRequest: 'in-flight', sideEffects: 'unknown' },
  ];
  for (const patch of unknown) {
    for (const input of [makeInput(), waitInput()]) {
      Object.assign(input.cleanup, patch);
      assertHeld(decideQuotaRecovery(input), R.CLEANUP_UNKNOWN);
    }
  }

  const pending = [
    { remoteRequest: 'in-flight' },
    { writerReleased: false },
    { sideEffects: 'pending' },
  ];
  for (const patch of pending) {
    for (const input of [makeInput(), waitInput()]) {
      Object.assign(input.cleanup, patch);
      assertHeld(decideQuotaRecovery(input), R.CLEANUP_PENDING);
    }
  }

  const otherAttempt = makeInput();
  otherAttempt.cleanup.attemptId = 'attempt-0';
  assertHeld(decideQuotaRecovery(otherAttempt), R.TERMINAL_EVIDENCE_MISMATCH);
  const otherTask = makeInput();
  otherTask.cleanup.taskId = 'task-0';
  assertHeld(decideQuotaRecovery(otherTask), R.TERMINAL_EVIDENCE_MISMATCH);
  const noIdentity = makeInput();
  noIdentity.cleanup.taskId = null;
  noIdentity.cleanup.attemptId = null;
  assertHeld(decideQuotaRecovery(noIdentity), R.TERMINAL_EVIDENCE_MISMATCH);

  const missingEvidence = makeInput();
  delete missingEvidence.cleanup;
  assertHeld(decideQuotaRecovery(missingEvidence), R.INVALID_INPUT);
});

test('restrictive policy never yields a successor outside the allowed routes', () => {
  const none = makeInput();
  none.policy.allowedRouteIds = [];
  const noneResult = decideQuotaRecovery(none);
  assertQueued(noneResult, R.NO_SWITCH_CANDIDATE, NOW + MIN);
  assert.deepEqual(noneResult.rejectedCandidates, [
    { routeId: 'route-gemini', reasonCode: R.ROUTE_NOT_POLICY_ALLOWED },
  ]);

  const partial = makeInput();
  partial.plan = plan(['route-gemini', 'route-codex']);
  partial.policy.allowedRouteIds = ['route-codex'];
  const partialResult = decideQuotaRecovery(partial);
  assert.equal(partialResult.successor.routeId, 'route-codex');
});

test('auth scopes must match exactly for a switch target', () => {
  const missing = makeInput();
  findRoute(missing, 'route-gemini').grantedScopes = ['read-only-source'];
  const missingResult = decideQuotaRecovery(missing);
  assertQueued(missingResult, R.NO_SWITCH_CANDIDATE, NOW + MIN);
  assert.deepEqual(missingResult.rejectedCandidates, [
    { routeId: 'route-gemini', reasonCode: R.AUTH_SCOPE_MISSING },
  ]);

  const widened = makeInput();
  findRoute(widened, 'route-gemini').grantedScopes = [...SCOPES, 'repository-write'];
  assert.equal(decideQuotaRecovery(widened).rejectedCandidates[0].reasonCode, R.AUTH_SCOPE_MISMATCH);

  const noScopes = makeInput();
  findRoute(noScopes, 'route-gemini').grantedScopes = [];
  assert.equal(decideQuotaRecovery(noScopes).rejectedCandidates[0].reasonCode, R.AUTH_SCOPE_MISSING);

  const reordered = makeInput();
  findRoute(reordered, 'route-gemini').grantedScopes = [...SCOPES].reverse();
  assert.equal(decideQuotaRecovery(reordered).decision, 'resume');
});

test('pool and route provenance must be verified and consistent', () => {
  const unverified = makeInput();
  unverified.failure.poolVerified = false;
  assertHeld(decideQuotaRecovery(unverified), R.POOL_IDENTITY_UNVERIFIED);

  for (const field of ['accountId', 'poolId', 'bindingKey']) {
    const input = makeInput();
    input.failure[field] = 'other-identity';
    assertHeld(decideQuotaRecovery(input), R.FAILURE_IDENTITY_MISMATCH);
  }

  const ghost = makeInput();
  ghost.failure.routeId = 'route-ghost';
  assertHeld(decideQuotaRecovery(ghost), R.FAILURE_IDENTITY_MISMATCH);

  const bindingDrift = makeInput();
  findEvaluation(bindingDrift, 'route-gemini').windows[0].bindingKey = 'bind-other';
  assert.equal(
    decideQuotaRecovery(bindingDrift).rejectedCandidates[0].reasonCode,
    R.CANDIDATE_IDENTITY_MISMATCH
  );

  const billingDrift = makeInput();
  findEvaluation(billingDrift, 'route-gemini').billingType = 'local';
  assert.equal(
    decideQuotaRecovery(billingDrift).rejectedCandidates[0].reasonCode,
    R.CANDIDATE_IDENTITY_MISMATCH
  );

  const notEligible = makeInput();
  findEvaluation(notEligible, 'route-gemini').eligible = false;
  assert.equal(
    decideQuotaRecovery(notEligible).rejectedCandidates[0].reasonCode,
    R.PLANNER_NOT_ELIGIBLE
  );

  const unknownRoute = makeInput();
  unknownRoute.plan.rankedRouteIds = ['route-unlisted'];
  assert.deepEqual(decideQuotaRecovery(unknownRoute).rejectedCandidates, [
    { routeId: 'route-unlisted', reasonCode: R.CANDIDATE_UNKNOWN },
  ]);
});

test('a malformed or authority-claiming planner result is refused', () => {
  const authority = makeInput();
  authority.plan.executionAuthorized = true;
  assertHeld(decideQuotaRecovery(authority), R.PLAN_INVALID);

  const askWithRanking = makeInput();
  askWithRanking.plan.decision = 'ask';
  assertHeld(decideQuotaRecovery(askWithRanking), R.PLAN_INVALID);

  const missingPlan = makeInput();
  missingPlan.plan = null;
  assertHeld(decideQuotaRecovery(missingPlan), R.PLAN_INVALID);

  const duplicate = makeInput();
  duplicate.plan.routeEvaluations.push({ ...findEvaluation(duplicate, 'route-gemini') });
  assertHeld(decideQuotaRecovery(duplicate), R.PLAN_INVALID);

  const waitMalformed = waitInput();
  waitMalformed.plan = { decision: 'recommend' };
  assertHeld(decideQuotaRecovery(waitMalformed), R.PLAN_INVALID);
});

test('changed or revoked policy revisions block a successor', () => {
  const changed = makeInput();
  changed.policy.revisionDigest = sha('policy-revision-2');
  assertHeld(decideQuotaRecovery(changed), R.POLICY_REVISION_CHANGED);

  const changedWait = waitInput();
  changedWait.policy.revisionDigest = sha('policy-revision-2');
  assertHeld(decideQuotaRecovery(changedWait), R.POLICY_REVISION_CHANGED);

  const revoked = makeInput();
  revoked.policy.status = 'revoked';
  assertHeld(decideQuotaRecovery(revoked), R.POLICY_REVOKED);

  const revokedWait = waitInput();
  revokedWait.policy.status = 'revoked';
  assertHeld(decideQuotaRecovery(revokedWait), R.POLICY_REVOKED);

  // Revocation wins over a simultaneous revision change.
  const both = makeInput();
  both.policy.status = 'revoked';
  both.policy.revisionDigest = sha('policy-revision-2');
  assertHeld(decideQuotaRecovery(both), R.POLICY_REVOKED);
});

test('repeated pure decisions are identical and stable across clocks, with single-claim keys', () => {
  const first = decideQuotaRecovery(makeInput());
  const second = decideQuotaRecovery(makeInput());
  assert.deepEqual(first, second);
  assert.deepEqual(first.claim, second.claim);

  const later = makeInput();
  later.nowMs = NOW + 30_000;
  later.plan.evaluatedAtMs = later.nowMs;
  const laterResult = decideQuotaRecovery(later);
  assert.equal(laterResult.decision, 'resume');
  assert.equal(laterResult.evaluatedAtMs, NOW + 30_000);
  assert.equal(laterResult.claim.claimKey, first.claim.claimKey);
  assert.equal(laterResult.claim.decisionDigest, first.claim.decisionDigest);

  // A racing decision for a different target shares the claim key but not the decision digest.
  const rival = makeInput();
  rival.plan = plan(['route-codex']);
  const rivalResult = decideQuotaRecovery(rival);
  assert.equal(rivalResult.successor.routeId, 'route-codex');
  assert.equal(rivalResult.claim.claimKey, first.claim.claimKey);
  assert.notEqual(rivalResult.claim.decisionDigest, first.claim.decisionDigest);

  // Only the logical task and the prior attempt change the uniqueness key.
  const otherAttempt = makeInput();
  otherAttempt.task.priorAttemptId = 'attempt-2';
  otherAttempt.cleanup.attemptId = 'attempt-2';
  assert.notEqual(decideQuotaRecovery(otherAttempt).claim.claimKey, first.claim.claimKey);

  const otherTask = makeInput();
  otherTask.task.taskId = 'task-2';
  otherTask.cleanup.taskId = 'task-2';
  assert.notEqual(decideQuotaRecovery(otherTask).claim.claimKey, first.claim.claimKey);

  // Wait-mode and switch-mode claims for one attempt collide on the same claim key.
  const waitResult = decideQuotaRecovery(waitInput());
  assert.equal(waitResult.decision, 'resume');
  assert.equal(waitResult.claim.claimKey, first.claim.claimKey);
});

test('claimKey is stable across policy, checkpoint, mode, target and evidence for one task and prior attempt', () => {
  const baseline = decideQuotaRecovery(makeInput());
  assert.equal(baseline.decision, 'resume');

  const revisions = [
    ['policy revision', (input) => {
      input.policy.revisionDigest = sha('policy-revision-2');
      input.policy.savedRevisionDigest = sha('policy-revision-2');
    }, (claim) => claim.policyRevisionDigest === sha('policy-revision-2')],
    ['checkpoint revision', (input) => {
      input.checkpoint.digest = sha('checkpoint-2');
      input.checkpoint.savedDigest = sha('checkpoint-2');
    }, (claim) => claim.checkpointDigest === sha('checkpoint-2')],
    ['resume kind', (input) => {
      input.checkpoint.writes = 'present';
      input.checkpoint.transferable = true;
    }, (claim) => claim.resumeFrom === 'transfer-verified-checkpoint'],
    ['target route', (input) => { input.plan = plan(['route-codex']); },
      (claim) => claim.targetRouteId === 'route-codex'],
    ['target evidence time', (input) => {
      findRoute(input, 'route-gemini').evidenceObservedAtMs = NOW - 2 * MIN;
    }, () => true],
    ['failure reset time', (input) => { input.failure.resetsAtMs = NOW + 45 * MIN; }, () => true],
    ['failure observation time', (input) => { input.failure.observedAtMs = NOW - 20 * MIN; }, () => true],
  ];
  const digests = new Set([baseline.claim.decisionDigest]);
  for (const [name, change, check] of revisions) {
    const input = makeInput();
    change(input);
    const result = decideQuotaRecovery(input);
    assert.equal(result.decision, 'resume', name);
    // One logical task and prior attempt keeps one uniqueness key under any revision.
    assert.equal(result.claim.claimKey, baseline.claim.claimKey, name);
    assert.equal(result.claim.taskId, 'task-1', name);
    assert.equal(result.claim.priorAttemptId, 'attempt-1', name);
    // The exact revision and context are carried in the payload and the decision digest.
    assert.ok(check(result.claim), name);
    assert.notEqual(result.claim.decisionDigest, baseline.claim.decisionDigest, name);
    assert.equal(digests.has(result.claim.decisionDigest), false, name);
    digests.add(result.claim.decisionDigest);
  }

  // Switch and wait decisions for one attempt share the key and differ in the decision digest.
  const waitResult = decideQuotaRecovery(waitInput());
  assert.equal(waitResult.decision, 'resume');
  assert.equal(waitResult.claim.claimKey, baseline.claim.claimKey);
  assert.equal(digests.has(waitResult.claim.decisionDigest), false);

  // A different logical task or prior attempt is a different key.
  const otherAttempt = makeInput();
  otherAttempt.task.priorAttemptId = 'attempt-9';
  otherAttempt.cleanup.attemptId = 'attempt-9';
  assert.notEqual(decideQuotaRecovery(otherAttempt).claim.claimKey, baseline.claim.claimKey);
  const otherTask = makeInput();
  otherTask.task.taskId = 'task-9';
  otherTask.cleanup.taskId = 'task-9';
  assert.notEqual(decideQuotaRecovery(otherTask).claim.claimKey, baseline.claim.claimKey);
});

test('decisions are frozen and the input is never mutated', () => {
  const input = makeInput();
  const snapshot = structuredClone(input);
  const result = decideQuotaRecovery(input);
  assert.deepEqual(input, snapshot);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.claim));
  assert.ok(Object.isFrozen(result.successor));
  assert.ok(Object.isFrozen(result.reasonCodes));
  assert.throws(() => { result.claim.claimKey = 'x'; }, TypeError);
  assert.throws(() => { result.reasonCodes.push('x'); }, TypeError);

  const queued = decideQuotaRecovery(waitInput());
  assert.ok(Object.isFrozen(queued));
});

test('malformed input yields a static INVALID_INPUT hold and never throws', () => {
  const throwing = makeInput();
  Object.defineProperty(throwing, 'nowMs', {
    enumerable: true,
    get() { throw new Error('getter must not run'); },
  });
  const symbolKey = makeInput();
  symbolKey[Symbol('extra')] = true;
  const customProto = Object.create({ inherited: true });
  Object.assign(customProto, makeInput());

  const cases = [
    undefined, null, 'text', 42, [], {},
    throwing,
    symbolKey,
    customProto,
    new Proxy(makeInput(), {}),
    (() => { const input = makeInput(); input.extra = true; return input; })(),
    (() => { const input = makeInput(); delete input.plan; return input; })(),
    (() => { const input = makeInput(); delete input.nowMs; return input; })(),
    (() => { const input = makeInput(); input.nowMs = 'now'; return input; })(),
    (() => { const input = makeInput(); input.nowMs = 1.5; return input; })(),
    (() => { const input = makeInput(); input.nowMs = -1; return input; })(),
    (() => { const input = makeInput(); input.mode = 'metered-fallback'; return input; })(),
    (() => { const input = makeInput(); input.task.extra = 1; return input; })(),
    (() => { const input = makeInput(); input.task.requiredScopes = ['a', 'a']; return input; })(),
    (() => { const input = makeInput(); input.policy.revisionDigest = POLICY_DIGEST.toUpperCase(); return input; })(),
    (() => { const input = makeInput(); input.policy.maxEvidenceAgeMs = 0; return input; })(),
    (() => { const input = makeInput(); input.policy.recheckIntervalMs = 10; return input; })(),
    (() => { const input = makeInput(); input.policy.status = 'paused'; return input; })(),
    (() => { const input = makeInput(); input.failure.observedAtMs = NOW + 1; return input; })(),
    (() => { const input = makeInput(); input.failure.resetsAtMs = input.failure.observedAtMs; return input; })(),
    (() => { const input = makeInput(); input.failure.poolVerified = 'yes'; return input; })(),
    (() => { const input = makeInput(); input.routes.push({ ...input.routes[0] }); return input; })(),
    (() => { const input = makeInput(); input.routes = 'routes'; return input; })(),
    (() => { const input = makeInput(); input.routes[0].extra = true; return input; })(),
    (() => { const input = makeInput(); input.routes[0].evidenceObservedAtMs = '5'; return input; })(),
  ];
  for (const input of cases) {
    const result = decideQuotaRecovery(input);
    assertHeld(result, R.INVALID_INPUT);
    assert.equal(result.message, QUOTA_RECOVERY_MESSAGES[R.INVALID_INPUT]);
    assert.equal(result.evaluatedAtMs, null);
  }
});

test('errors are fixed static text that never echoes input values', () => {
  const input = makeInput();
  input.failure.bindingKey = 'bind-private-value';
  const result = decideQuotaRecovery(input);
  assertHeld(result, R.FAILURE_IDENTITY_MISMATCH);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('bind-private-value'), false);
  assert.equal(serialized.includes('acct-claude'), false);

  for (const code of Object.keys(R)) {
    assert.equal(R[code], code);
    assert.equal(typeof QUOTA_RECOVERY_MESSAGES[code], 'string');
    assert.ok(QUOTA_RECOVERY_MESSAGES[code].length > 0);
    assert.equal(QUOTA_RECOVERY_MESSAGES[code].includes(EM_DASH), false);
  }
  assert.deepEqual(Object.keys(QUOTA_RECOVERY_MESSAGES).sort(), Object.keys(R).sort());
  assert.ok(Object.isFrozen(R));
  assert.ok(Object.isFrozen(QUOTA_RECOVERY_MESSAGES));
});

test('no result ever grants dispatch, auth, reservation, transfer or permission changes', () => {
  const inputs = [
    makeInput(), waitInput(),
    (() => { const input = makeInput(); input.plan = plan([]); return input; })(),
    (() => { const input = waitInput(); input.failure.resetsAtMs = NOW + 20 * MIN; return input; })(),
    (() => { const input = makeInput(); input.policy.status = 'revoked'; return input; })(),
    null,
  ];
  for (const input of inputs) assertNoAuthority(decideQuotaRecovery(input));
});

test('the module stays a pure decision record with no I/O, clock, executor or em dash', () => {
  const source = readFileSync(new URL('./subscription-quota-recovery.mjs', import.meta.url), 'utf8');
  const imports = source.match(/^import .+$/gm) ?? [];
  assert.equal(imports.length, 2);
  for (const line of imports) assert.match(line, /node:crypto|node:util/);
  assert.doesNotMatch(
    source,
    /Date\.now|new Date|Math\.random|process\.|fetch\(|setTimeout|setInterval|node:fs|node:child_process|node:net|node:http|import\(/
  );
  assert.equal(source.includes(EM_DASH), false);
  const testSource = readFileSync(new URL('./subscription-quota-recovery.test.mjs', import.meta.url), 'utf8');
  assert.equal(testSource.includes(EM_DASH), false);
});
