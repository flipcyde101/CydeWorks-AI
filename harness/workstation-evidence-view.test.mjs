import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evidenceViewVersion, MAX_FOLLOWUP_ROWS, MAX_READINESS_CHECKS, projectWorkstationEvidence
} from './workstation-evidence-view.mjs';

// All values are synthetic. Nothing here names a real repository, person or path.
const now = 1_800_000_000_000;
const head = 'a'.repeat(40);
const otherHead = 'd'.repeat(40);
const checkSetDigest = 'b'.repeat(64);
const environmentDigest = 'c'.repeat(64);
const planDigest = `sha256:${'9'.repeat(64)}`;
const revision = 'e'.repeat(64);
const evidenceDigest = 'f'.repeat(64);

const FIELDS = [
  'version', 'evaluatedAtMs',
  'recoveryState', 'recoveryLabel', 'recoveryQueueState', 'recoveryAttemptPhase',
  'receiptState', 'receiptLabel', 'receiptReason',
  'autoRouteState', 'autoRouteLabel', 'autoRouteRouteId', 'autoRouteRecheckAtMs', 'autoRouteAuthorizes',
  'githubState', 'githubLabel', 'githubReason',
  'readinessState', 'readinessLabel', 'readinessReason', 'readinessRevision', 'readinessObservation',
  'readinessChecks', 'readinessReady', 'readinessUnavailable', 'readinessUnknown', 'readinessStale',
  'followupsState', 'followupsLabel', 'followupsTotal', 'followupsOpen', 'followupsClosed', 'followupsHold',
  'followupsConflict', 'followupsIssues', 'followupsReplyPending', 'followupsCodeChangePending',
  'followupsOwnerDecisionPending',
  'closeoutState', 'closeoutLabel', 'closeoutReason', 'closeoutTotal', 'closeoutKeep',
  'closeoutCleanupCandidates', 'closeoutBlocked', 'closeoutReview',
  'invalidSections', 'unavailableSections', 'ok'
].sort();

const job = (extra = {}) => ({
  id: 'job-1', queueState: 'running', repoId: 20, number: 2033, head, checkSetDigest, environmentDigest, ...extra
});
const task = (phase = 'dispatching') => ({
  id: 'task-secret-id',
  input: 'SECRET INPUT TEXT',
  attempts: [{id: 'attempt-secret', recovery: {claimKey: 'claim-secret'}, execution: {phase}}]
});
const link = (extra = {}) => ({owner: 'Acme', repo: 'widgets', repoId: 20, number: 2033, head, ...extra});
const snapshot = (extra = {}) => ({repoId: 20, number: 2033, head, status: 'open', observedAtMs: now - 1, ...extra});
const receipt = (extra = {}) => ({
  repoId: 20, number: 2033, revision: head, checkSetDigest, environmentDigest, stage: 'tests', nativeExit: 0, ...extra
});
const testPlan = (extra = {}) => ({
  runnerId: 'runner-secret', repoRevision: head, checkSetDigest: planDigest,
  checks: [
    {commandId: 'focused-unit', requires: {git: false, network: false, fixtures: []}},
    {commandId: 'broad-check', requires: {git: true, network: false, fixtures: ['sample-fixture']}}
  ],
  ...extra
});
const observation = (extra = {}) => ({
  source: 'trusted-host', runnerId: 'runner-secret', repoRevision: head, checkSetDigest: planDigest,
  observedAt: now - 1000, capabilities: {git: true, network: false, fixtures: ['sample-fixture']}, ...extra
});
const routing = (extra = {}) => ({decision: 'recommend', recommendedRouteId: 'local-small', executionAuthorized: false, ...extra});

const obligation = (commentId, kind, extra = {}) => ({repoId: 20, number: 2033, commentId, kind, revision, ...extra});
const evidence = (evidenceId, commentId, kind, outcome, extra = {}) => ({
  origin: 'host', evidenceId, repoId: 20, number: 2033, commentId, kind, outcome, digest: evidenceDigest, revision, ...extra
});
const pull = (extra = {}) => ({repoId: 20, number: 2033, head, observedAtMs: now - 1, ...extra});
const followups = () => ({
  pulls: [pull()],
  obligations: [obligation(1, 'reply'), obligation(2, 'code-change')],
  evidence: [evidence('ev-1', 1, 'reply', 'posted')]
});

const verified = path => ({
  containment: {status: 'verified', jobId: 'job-1', path},
  dependency: {status: 'verified', jobId: 'job-1', path}
});
const artifacts = () => [
  {path: 'scratch/out.tmp', jobId: 'job-1', kind: 'scratch', activity: 'inactive', bytes: 10,
    safeDisposable: true, verification: verified('scratch/out.tmp')},
  {path: 'docs/keep.md', jobId: 'job-1', kind: 'source', activity: 'inactive'},
  {path: 'other/leftover.tmp', jobId: 'job-2', kind: 'scratch', activity: 'inactive'}
];

const full = () => ({
  task: task(), job: job(), link: link(), snapshot: snapshot(), receipt: receipt(), testPlan: testPlan(),
  observation: observation(), routing: routing(), followups: followups(), artifacts: artifacts(), nowMs: now
});
const view = (overrides = {}) => projectWorkstationEvidence({...full(), ...overrides});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('a complete synthetic input projects every section from proven evidence', () => {
  const result = view();
  assert.equal(result.version, evidenceViewVersion);
  assert.equal(result.evaluatedAtMs, now);
  assert.deepEqual(Object.keys(result).sort(), FIELDS);

  assert.equal(result.recoveryState, 'in-progress');
  assert.equal(result.recoveryQueueState, 'running');
  assert.equal(result.recoveryAttemptPhase, 'dispatching');
  assert.equal(result.receiptState, 'passed');
  assert.equal(result.receiptReason, 'native-tests-passed');
  assert.equal(result.autoRouteState, 'recommend');
  assert.equal(result.autoRouteRouteId, 'local-small');
  assert.equal(result.autoRouteAuthorizes, false);
  assert.equal(result.githubState, 'current');
  assert.equal(result.githubReason, 'github-head-matches');

  assert.equal(result.readinessState, 'ready');
  assert.equal(result.readinessRevision, 'match');
  assert.equal(result.readinessObservation, 'fresh');
  assert.equal(result.readinessReason, null);
  assert.deepEqual([result.readinessChecks, result.readinessReady, result.readinessUnavailable,
    result.readinessUnknown, result.readinessStale], [2, 2, 0, 0, 0]);

  assert.equal(result.followupsState, 'open');
  assert.deepEqual([result.followupsTotal, result.followupsOpen, result.followupsClosed, result.followupsHold,
    result.followupsConflict, result.followupsIssues], [2, 1, 1, 0, 0, 0]);
  assert.deepEqual([result.followupsReplyPending, result.followupsCodeChangePending,
    result.followupsOwnerDecisionPending], [0, 1, 0]);

  assert.equal(result.closeoutState, 'attention');
  assert.deepEqual([result.closeoutTotal, result.closeoutKeep, result.closeoutCleanupCandidates,
    result.closeoutBlocked, result.closeoutReview], [3, 1, 1, 0, 1]);
  assert.equal(result.closeoutReason, null);

  assert.deepEqual([result.invalidSections, result.unavailableSections, result.ok], [0, 0, true]);
});

test('the view is flat, frozen, labelled, deterministic and leaves its inputs alone', () => {
  const input = deepFreeze(full());
  const before = JSON.stringify(input);
  const first = projectWorkstationEvidence(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(projectWorkstationEvidence(input), first);
  assert.ok(Object.isFrozen(first));
  for (const value of Object.values(first)) assert.ok(value === null || typeof value !== 'object');
  const prefixes = {recovery: 'Recovery', receipt: 'Receipt', autoRoute: 'Auto Route', github: 'GitHub',
    readiness: 'Readiness', followups: 'Follow-ups', closeout: 'Closeout'};
  for (const [section, prefix] of Object.entries(prefixes)) {
    assert.ok(first[`${section}Label`].startsWith(`${prefix}: `), section);
  }
  assert.ok(!JSON.stringify(first).includes('\u2014'));
});

test('no task input, id, claim, owner, number, digest, path or free text reaches the view', () => {
  const dirty = {
    ...full(),
    routing: routing({reasons: ['ROUTE REASON TEXT'], message: 'ROUTE MESSAGE TEXT'}),
    artifacts: [
      ...artifacts(),
      {path: 'logs/blocked.tmp', jobId: 'job-1', kind: 'scratch', activity: 'inactive',
        previousRejection: {reason: 'REJECTION TEXT FROM TOOL', evidenceRef: 'rej-1'}}
    ]
  };
  const text = JSON.stringify(projectWorkstationEvidence(dirty));
  for (const secret of [
    'SECRET INPUT TEXT', 'task-secret-id', 'attempt-secret', 'claim-secret', 'Acme', 'widgets', head, otherHead,
    checkSetDigest, environmentDigest, planDigest, revision, evidenceDigest, 'runner-secret', 'focused-unit',
    'broad-check', 'sample-fixture', 'scratch/out.tmp', 'docs/keep.md', 'other/leftover.tmp', 'logs/blocked.tmp',
    'ev-1', 'job-1', 'job-2', 'ob1:', 'rej-1', 'REJECTION TEXT FROM TOOL', 'ROUTE REASON TEXT', 'ROUTE MESSAGE TEXT'
  ]) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.equal(projectWorkstationEvidence(dirty).closeoutBlocked, 1);
});

test('absent inputs are unavailable, never inferred, and are not invalid', () => {
  const result = projectWorkstationEvidence({nowMs: now});
  assert.deepEqual(Object.keys(result).sort(), FIELDS);
  for (const section of ['recovery', 'receipt', 'autoRoute', 'github', 'readiness', 'followups', 'closeout']) {
    assert.equal(result[`${section}State`], 'unavailable', section);
  }
  assert.equal(result.recoveryQueueState, 'unavailable');
  assert.equal(result.recoveryAttemptPhase, 'unavailable');
  assert.equal(result.autoRouteRouteId, null);
  assert.equal(result.autoRouteAuthorizes, false);
  for (const key of ['readinessChecks', 'followupsTotal', 'followupsOpen', 'closeoutTotal', 'closeoutReview']) {
    assert.equal(result[key], null, key);
  }
  assert.deepEqual([result.invalidSections, result.unavailableSections, result.ok], [0, 7, true]);
  const nulls = projectWorkstationEvidence({task: null, job: null, link: null, snapshot: null, receipt: null,
    testPlan: null, observation: null, routing: null, followups: null, artifacts: null, nowMs: now});
  assert.deepEqual(nulls, result);
});

test('calling with no argument uses the real clock and still reports unavailable', () => {
  const result = projectWorkstationEvidence();
  assert.ok(Number.isSafeInteger(result.evaluatedAtMs));
  assert.equal(result.unavailableSections, 7);
  assert.equal(result.ok, true);
});

test('recovery is derived only from queue state and the last attempt phase', () => {
  const cases = [
    ['running', 'dispatching', 'in-progress'], ['running', 'claimed', 'starting'], ['running', 'settled', 'in-progress'],
    ['queued', 'dispatching', 'reconcile'], ['held', 'dispatching', 'reconcile'],
    ['failed', 'dispatching', 'reconcile'], ['cancelled', 'dispatching', 'reconcile'],
    ['completed', 'dispatching', 'reconcile'],
    ['failed', 'claimed', 'retry-reviewable'], ['cancelled', 'claimed', 'retry-reviewable'],
    ['failed', 'settled', 'settled'], ['cancelled', 'settled', 'settled'], ['completed', 'settled', 'settled'],
    ['completed', 'claimed', 'reconcile'],
    ['queued', 'settled', 'waiting'], ['queued', 'claimed', 'waiting'], ['held', 'claimed', 'waiting']
  ];
  for (const [queueState, phase, expected] of cases) {
    const result = view({job: job({queueState}), task: task(phase)});
    assert.equal(result.recoveryState, expected, `${queueState}/${phase}`);
    assert.equal(result.recoveryQueueState, queueState);
    assert.equal(result.recoveryAttemptPhase, phase);
  }
});

test('a task with no attempt yet has phase none and is never marked reconcile', () => {
  const empty = {attempts: []};
  assert.equal(view({task: empty, job: job({queueState: 'queued'})}).recoveryState, 'waiting');
  assert.equal(view({task: empty, job: job({queueState: 'running'})}).recoveryState, 'starting');
  assert.equal(view({task: empty, job: job({queueState: 'failed'})}).recoveryState, 'retry-reviewable');
  assert.equal(view({task: empty, job: job({queueState: 'failed'})}).recoveryAttemptPhase, 'none');
  assert.equal(view({task: empty, job: job({queueState: 'completed'})}).recoveryState, 'reconcile');
});

test('recovery fails closed: unknown dispatch is reconcile, missing data is unavailable, bad data is invalid', () => {
  // A possibly active external request is never called retryable, even with no queue state.
  assert.equal(view({job: job({queueState: undefined}), task: task('dispatching')}).recoveryState, 'reconcile');
  assert.equal(view({job: undefined, task: task('dispatching')}).recoveryState, 'reconcile');
  assert.equal(view({job: job({queueState: undefined}), task: task('settled')}).recoveryState, 'unavailable');
  assert.equal(view({task: undefined, job: job({queueState: 'failed'})}).recoveryState, 'unavailable');
  // An attempt without an execution record is unknown, not safe to retry.
  const noExecution = {attempts: [{id: 'attempt-secret'}]};
  const result = view({task: noExecution, job: job({queueState: 'failed'})});
  assert.equal(result.recoveryAttemptPhase, 'unavailable');
  assert.equal(result.recoveryState, 'unavailable');

  const invalid = [
    {job: job({queueState: 'bogus'})},
    {task: task('bogus')},
    {task: 'task'},
    {task: {attempts: 'nope'}},
    {task: {attempts: [null]}},
    {task: {attempts: [{execution: 'settled'}]}},
    {task: {attempts: new Array(1)}},
    {job: 'job'},
    {job: []}
  ];
  for (const override of invalid) {
    const out = view(override);
    assert.equal(out.recoveryState, 'invalid', JSON.stringify(override));
    assert.equal(out.ok, false);
  }
});

test('getters and proxies are never invoked or trusted', () => {
  let touched = 0;
  const trap = () => { touched += 1; throw new Error('getter invoked'); };
  const getterJob = Object.defineProperty(job(), 'queueState', {get: trap, enumerable: true});
  const getterSnapshot = Object.defineProperty(snapshot(), 'head', {get: trap, enumerable: true});
  const getterExecution = {attempts: [{execution: Object.defineProperty({}, 'phase', {get: trap, enumerable: true})}]};
  const result = view({job: getterJob, snapshot: getterSnapshot, task: getterExecution});
  assert.equal(touched, 0);
  assert.equal(result.recoveryQueueState, 'unavailable');
  assert.equal(result.recoveryAttemptPhase, 'invalid');
  assert.equal(result.githubState, 'hold');
  assert.equal(result.githubReason, 'github-readback-unverified');

  const proxied = view({job: new Proxy(job(), {}), snapshot: new Proxy(snapshot(), {}), routing: new Proxy(routing(), {})});
  assert.equal(proxied.githubState, 'invalid');
  assert.equal(proxied.receiptState, 'invalid');
  assert.equal(proxied.autoRouteState, 'invalid');
});

test('GitHub reconciliation reports only state and a fixed reason', () => {
  assert.deepEqual([view().githubState, view().githubReason], ['current', 'github-head-matches']);
  const moved = view({snapshot: snapshot({head: otherHead})});
  assert.deepEqual([moved.githubState, moved.githubReason], ['hold', 'github-head-changed']);
  for (const status of ['closed', 'merged', 'superseded']) {
    const out = view({snapshot: snapshot({status})});
    assert.deepEqual([out.githubState, out.githubReason], ['retire', status]);
  }
  for (const stale of [snapshot({observedAtMs: now - 60_000}), snapshot({observedAtMs: now + 1}),
    snapshot({repoId: 21}), snapshot({status: 'unknown'}), snapshot({head: 'short'})]) {
    const out = view({snapshot: stale});
    assert.deepEqual([out.githubState, out.githubReason], ['hold', 'github-readback-unverified']);
  }
  assert.equal(view({snapshot: undefined}).githubState, 'unavailable');
  assert.equal(view({job: undefined}).githubState, 'unavailable');
  assert.equal(view({snapshot: []}).githubState, 'invalid');
  assert.equal(view({snapshot: 'open'}).githubState, 'invalid');
});

test('the link must agree with the saved job or the PR is held', () => {
  assert.equal(view({link: undefined}).githubState, 'current');
  for (const bad of [link({head: otherHead}), link({repoId: 21}), link({number: 9})]) {
    const out = view({link: bad});
    assert.deepEqual([out.githubState, out.githubReason], ['hold', 'github-link-mismatch']);
    assert.deepEqual([out.receiptState, out.receiptReason], ['unverified', 'github-link-mismatch']);
  }
  const malformed = view({link: 'link'});
  assert.deepEqual([malformed.githubState, malformed.githubReason], ['hold', 'github-link-invalid']);
  assert.deepEqual([malformed.receiptState, malformed.receiptReason], ['unverified', 'github-link-invalid']);
});

test('receipt classification is bound to the exact commit, checks and fresh readback', () => {
  const pairs = [
    [receipt(), 'passed', 'native-tests-passed'],
    [receipt({nativeExit: 1}), 'failed', 'native-tests-failed'],
    [receipt({stage: 'setup', nativeExit: 1}), 'not-run', 'setup-failed'],
    [receipt({stage: 'tests', nativeExit: undefined}), 'not-run', 'no-native-test-result'],
    [receipt({revision: otherHead}), 'historical', 'tested-revision-changed'],
    [receipt({checkSetDigest: 'e'.repeat(64)}), 'unverified', 'verification-scope-changed'],
    [receipt({environmentDigest: 'e'.repeat(64)}), 'unverified', 'verification-scope-changed'],
    [receipt({number: 2034}), 'unverified', 'verification-receipt-missing-or-unverified'],
    [receipt({repoId: 21}), 'unverified', 'verification-receipt-missing-or-unverified'],
    [receipt({revision: 'short'}), 'unverified', 'verification-receipt-missing-or-unverified']
  ];
  for (const [input, state, reason] of pairs) {
    const out = view({receipt: input});
    assert.deepEqual([out.receiptState, out.receiptReason], [state, reason], JSON.stringify(input));
  }
});

test('a passing receipt is never shown as passed without a current matching PR head', () => {
  const moved = view({snapshot: snapshot({head: otherHead})});
  assert.deepEqual([moved.receiptState, moved.receiptReason], ['historical', 'github-head-changed']);
  const merged = view({snapshot: snapshot({status: 'merged'})});
  assert.deepEqual([merged.receiptState, merged.receiptReason], ['historical', 'merged']);
  for (const unusable of [undefined, null, [], 'open', snapshot({observedAtMs: now - 60_000})]) {
    const out = view({snapshot: unusable});
    assert.deepEqual([out.receiptState, out.receiptReason], ['unverified', 'github-readback-unverified'], String(unusable));
  }
});

test('an absent receipt or job is unavailable and a malformed one is invalid', () => {
  assert.equal(view({receipt: undefined}).receiptState, 'unavailable');
  assert.equal(view({receipt: null}).receiptState, 'unavailable');
  assert.equal(view({job: undefined}).receiptState, 'unavailable');
  for (const bad of ['passed', [], 7, new Proxy(receipt(), {})]) {
    assert.equal(view({receipt: bad}).receiptState, 'invalid');
  }
  assert.equal(view({job: 'job'}).receiptState, 'invalid');
  assert.equal(view({job: job({head: 'short'})}).receiptState, 'unverified');
});

test('a bad clock holds every time-dependent section as invalid and leaves the rest alone', () => {
  for (const bad of [-1, 1.5, NaN, Infinity, '1800000000000', null]) {
    const out = projectWorkstationEvidence({...full(), nowMs: bad});
    // null is not a default trigger, so it is a bad clock like the others.
    assert.equal(out.evaluatedAtMs, null, String(bad));
    for (const section of ['receipt', 'github', 'readiness', 'followups']) {
      assert.equal(out[`${section}State`], 'invalid', `${section} ${String(bad)}`);
    }
    assert.equal(out.githubReason, 'clock-invalid');
    assert.equal(out.recoveryState, 'in-progress');
    assert.equal(out.autoRouteState, 'recommend');
    assert.equal(out.closeoutState, 'attention');
    assert.equal(out.ok, false);
  }
});

test('Auto Route uses a safe host suggestion and never carries authority', () => {
  const recommend = view();
  assert.deepEqual([recommend.autoRouteState, recommend.autoRouteRouteId, recommend.autoRouteAuthorizes],
    ['recommend', 'local-small', false]);
  assert.equal(view({routing: {decision: 'recommend', recommendedRouteId: 'route:2.b'}}).autoRouteRouteId, 'route:2.b');

  const wait = view({routing: routing({decision: 'wait', recommendedRouteId: 'local-small', recheckAtMs: now + 5000})});
  assert.deepEqual([wait.autoRouteState, wait.autoRouteRouteId, wait.autoRouteRecheckAtMs], ['wait', null, now + 5000]);
  for (const recheckAtMs of [undefined, -1, 1.5, '5', NaN]) {
    assert.equal(view({routing: routing({decision: 'wait', recheckAtMs})}).autoRouteRecheckAtMs, null);
  }
  const ask = view({routing: routing({decision: 'ask', recommendedRouteId: 'local-small', recheckAtMs: now})});
  assert.deepEqual([ask.autoRouteState, ask.autoRouteRouteId, ask.autoRouteRecheckAtMs], ['ask', null, null]);
  // A recheck time only means something for a wait.
  assert.equal(view({routing: routing({recheckAtMs: now})}).autoRouteRecheckAtMs, null);
});

test('an unsafe, missing or unknown suggestion is invalid and its route is dropped', () => {
  for (const recommendedRouteId of ['has space', '../x', '', 5, null, undefined, '__proto__', 'constructor',
    'prototype', 'x'.repeat(65), '-leading', 'C:\\path', 'a\u2014b']) {
    const out = view({routing: routing({recommendedRouteId})});
    assert.deepEqual([out.autoRouteState, out.autoRouteRouteId], ['invalid', null], String(recommendedRouteId));
  }
  for (const decision of [undefined, 'auto-run', 'RECOMMEND', 'run', 1, null]) {
    assert.equal(view({routing: routing({decision})}).autoRouteState, 'invalid', String(decision));
  }
  for (const executionAuthorized of [true, 1, 'yes', null, {}]) {
    const out = view({routing: routing({executionAuthorized})});
    assert.deepEqual([out.autoRouteState, out.autoRouteRouteId, out.autoRouteAuthorizes], ['invalid', null, false]);
  }
  assert.equal(view({routing: routing({executionAuthorized: undefined})}).autoRouteState, 'recommend');
  for (const bad of ['recommend', [], 4]) assert.equal(view({routing: bad}).autoRouteState, 'invalid');
  assert.equal(view({routing: undefined}).autoRouteState, 'unavailable');
});

test('readiness counts proven checks and downgrades what the host did not observe', () => {
  const partial = view({observation: observation({capabilities: {git: false, network: false, fixtures: ['sample-fixture']}})});
  assert.equal(partial.readinessState, 'partial');
  assert.deepEqual([partial.readinessChecks, partial.readinessReady, partial.readinessUnavailable,
    partial.readinessUnknown, partial.readinessStale], [2, 1, 1, 0, 0]);

  const stale = view({observation: observation({observedAt: now - 5 * 60 * 1000 - 1})});
  assert.deepEqual([stale.readinessState, stale.readinessObservation, stale.readinessReason], ['not_ready', 'stale', 'observation-stale']);
  assert.deepEqual([stale.readinessReady, stale.readinessStale, stale.readinessChecks], [0, 2, 2]);

  const missing = view({observation: undefined});
  assert.deepEqual([missing.readinessState, missing.readinessObservation, missing.readinessReason],
    ['not_ready', 'missing', 'observation-missing']);
  assert.deepEqual([missing.readinessReady, missing.readinessUnknown], [0, 2]);

  const untrusted = view({observation: observation({source: 'agent'})});
  assert.deepEqual([untrusted.readinessState, untrusted.readinessObservation, untrusted.readinessReason],
    ['not_ready', 'invalid', 'observation-invalid']);

  const wrongRunner = view({observation: observation({runnerId: 'another-runner'})});
  assert.deepEqual([wrongRunner.readinessObservation, wrongRunner.readinessReason, wrongRunner.readinessReady],
    ['mismatched', 'observation-mismatched', 0]);

  const unreported = view({observation: observation({capabilities: {network: false}})});
  assert.equal(unreported.readinessState, 'partial');
  assert.deepEqual([unreported.readinessReady, unreported.readinessUnknown], [1, 1]);
});

test('readiness is bound to the job commit and unbound or moved plans are not ready', () => {
  const moved = view({testPlan: testPlan({repoRevision: otherHead}), observation: observation({repoRevision: otherHead})});
  assert.deepEqual([moved.readinessState, moved.readinessRevision, moved.readinessReason],
    ['not_ready', 'mismatch', 'revision-mismatch']);
  assert.equal(moved.readinessObservation, 'fresh');
  for (const key of ['readinessChecks', 'readinessReady', 'readinessUnavailable', 'readinessUnknown', 'readinessStale']) {
    assert.equal(moved[key], null, key);
  }
  for (const unbound of [view({job: undefined}), view({job: job({head: undefined})}), view({job: job({head: 'short'})}),
    view({job: 'job'})]) {
    assert.deepEqual([unbound.readinessState, unbound.readinessRevision, unbound.readinessReason, unbound.readinessChecks],
      ['not_ready', 'unknown', 'revision-unknown', null]);
  }
});

test('readiness plans that are missing, malformed, oversized or unreadable fail closed', () => {
  assert.equal(view({testPlan: undefined}).readinessState, 'unavailable');
  assert.equal(view({testPlan: null}).readinessState, 'unavailable');
  const checks = count => Array.from({length: count}, (_, index) =>
    ({commandId: `check-${index}`, requires: {git: false, network: false, fixtures: []}}));
  const unreadable = Object.defineProperty({runnerId: 'r', repoRevision: head, checkSetDigest: planDigest}, 'checks',
    {get() { throw new Error('unreadable'); }, enumerable: true});
  for (const bad of ['plan', [], testPlan({checks: []}), testPlan({runnerId: ''}), testPlan({repoRevision: 'short'}),
    testPlan({checkSetDigest: 'nope'}), testPlan({checks: checks(MAX_READINESS_CHECKS + 1)}), unreadable,
    new Proxy(testPlan(), {})]) {
    const out = view({testPlan: bad});
    assert.equal(out.readinessState, 'invalid');
    assert.equal(out.readinessReason, 'plan-invalid');
    assert.equal(out.readinessChecks, null);
  }
  assert.equal(view({testPlan: testPlan({checks: checks(MAX_READINESS_CHECKS)}), observation: undefined}).readinessChecks,
    MAX_READINESS_CHECKS);
});

test('an unreadable observation cannot throw or count as ready', () => {
  const unreadable = Object.defineProperty({...observation()}, 'capabilities',
    {get() { throw new Error('unreadable'); }, enumerable: true});
  const out = view({observation: unreadable});
  assert.equal(out.readinessState, 'invalid');
  assert.equal(out.readinessChecks, null);
  assert.equal(view({observation: 'ready'}).readinessState, 'not_ready');
  assert.equal(view({observation: 'ready'}).readinessObservation, 'invalid');
});

test('maintainer follow-up counts are separate by state and by kind', () => {
  const input = {
    pulls: [pull()],
    obligations: [obligation(1, 'reply'), obligation(2, 'code-change'), obligation(3, 'owner-decision'),
      obligation(4, 'reply')],
    evidence: [evidence('ev-3', 3, 'owner-decision', 'accepted'), evidence('ev-1', 1, 'reply', 'posted')]
  };
  const out = view({followups: input});
  assert.equal(out.followupsState, 'open');
  assert.deepEqual([out.followupsTotal, out.followupsOpen, out.followupsClosed, out.followupsHold, out.followupsConflict,
    out.followupsIssues], [4, 2, 2, 0, 0, 0]);
  assert.deepEqual([out.followupsReplyPending, out.followupsCodeChangePending, out.followupsOwnerDecisionPending], [1, 1, 0]);
});

test('a reply or a stale commit never closes a code change obligation', () => {
  const codeOnly = {pulls: [pull()], obligations: [obligation(2, 'code-change')]};
  const replied = view({followups: {...codeOnly, evidence: [evidence('ev-r', 2, 'reply', 'posted')]}});
  assert.equal(replied.followupsOpen, 1);
  assert.equal(replied.followupsIssues, 1);
  assert.equal(replied.followupsState, 'open');

  const old = evidence('ev-old', 2, 'code-change', 'pushed', {head: otherHead});
  const stale = view({followups: {...codeOnly, evidence: [old]}});
  assert.deepEqual([stale.followupsOpen, stale.followupsClosed, stale.followupsState], [1, 0, 'open']);

  const current = evidence('ev-new', 2, 'code-change', 'pushed', {head});
  const closed = view({followups: {...codeOnly, evidence: [current]}});
  assert.deepEqual([closed.followupsOpen, closed.followupsClosed, closed.followupsState, closed.followupsCodeChangePending],
    [0, 1, 'clear', 0]);
});

test('code change work without a fresh PR readback is held, not closed', () => {
  const evidenceList = [evidence('ev-new', 2, 'code-change', 'pushed', {head})];
  for (const pulls of [[], [pull({observedAtMs: now - 60_000})], [pull({head: 'short'})]]) {
    const out = view({followups: {pulls, obligations: [obligation(2, 'code-change')], evidence: evidenceList}});
    assert.deepEqual([out.followupsHold, out.followupsClosed, out.followupsState, out.followupsCodeChangePending],
      [1, 0, 'open', 1]);
    assert.ok(out.followupsIssues >= 1);
  }
});

test('conflicting obligation revisions are counted as a conflict, not silently resolved', () => {
  const out = view({followups: {
    pulls: [pull()],
    obligations: [obligation(1, 'reply'), obligation(1, 'reply', {revision: 'd'.repeat(64)})],
    evidence: []
  }});
  assert.deepEqual([out.followupsConflict, out.followupsOpen, out.followupsState, out.followupsReplyPending], [1, 0, 'open', 1]);
  assert.equal(out.followupsIssues, 1);
});

test('closed follow-ups with ignored input are attention, and nothing pending is clear', () => {
  const clear = view({followups: {pulls: [pull()], obligations: [obligation(1, 'reply')],
    evidence: [evidence('ev-1', 1, 'reply', 'posted')]}});
  assert.deepEqual([clear.followupsState, clear.followupsTotal, clear.followupsClosed, clear.followupsIssues], ['clear', 1, 1, 0]);

  const noisy = view({followups: {pulls: [pull()], obligations: [obligation(1, 'reply')],
    evidence: [evidence('ev-1', 1, 'reply', 'posted'), {junk: true}]}});
  assert.deepEqual([noisy.followupsState, noisy.followupsClosed, noisy.followupsIssues], ['attention', 1, 1]);

  const empty = view({followups: {}});
  assert.deepEqual([empty.followupsState, empty.followupsTotal, empty.followupsIssues], ['clear', 0, 0]);
  assert.equal(empty.followupsReplyPending, 0);
});

test('malformed, oversized or dropped follow-up input is invalid with no counts', () => {
  const row = () => ({repoId: 20, number: 2033, commentId: 1, kind: 'reply', revision});
  const tooMany = Array.from({length: MAX_FOLLOWUP_ROWS + 1}, () => row());
  for (const bad of ['followups', [], 7, new Proxy(followups(), {}),
    {obligations: 'nope'}, {obligations: {}}, {pulls: 'nope'}, {evidence: 4},
    {obligations: tooMany}, {pulls: tooMany}, {evidence: tooMany},
    {obligations: [{repoId: 20}]}, {obligations: [null]}, {obligations: [row(), {kind: 'reply'}]}]) {
    const out = view({followups: bad});
    assert.equal(out.followupsState, 'invalid', JSON.stringify(bad)?.slice(0, 40));
    assert.equal(out.followupsTotal, null);
    assert.equal(out.followupsReplyPending, null);
    assert.equal(out.ok, false);
  }
  assert.equal(view({followups: undefined}).followupsState, 'unavailable');
  assert.equal(view({followups: {obligations: Array.from({length: MAX_FOLLOWUP_ROWS}, (_, index) =>
    ({...row(), commentId: index + 1})), pulls: [pull()]}}).followupsTotal, MAX_FOLLOWUP_ROWS);
});

test('closeout reports only counts and the stable proposal buckets', () => {
  const clean = view({artifacts: []});
  assert.deepEqual([clean.closeoutState, clean.closeoutTotal, clean.closeoutKeep, clean.closeoutCleanupCandidates,
    clean.closeoutBlocked, clean.closeoutReview], ['clean', 0, 0, 0, 0, 0]);

  const keepOnly = view({artifacts: [{path: 'docs/keep.md', jobId: 'job-1', kind: 'source', activity: 'inactive'}]});
  assert.deepEqual([keepOnly.closeoutState, keepOnly.closeoutKeep], ['clean', 1]);

  const candidateOnly = view({artifacts: [artifacts()[0]]});
  assert.deepEqual([candidateOnly.closeoutState, candidateOnly.closeoutCleanupCandidates, candidateOnly.closeoutTotal],
    ['candidates', 1, 1]);

  const unverified = view({artifacts: [{...artifacts()[0], verification: undefined}]});
  assert.deepEqual([unverified.closeoutState, unverified.closeoutCleanupCandidates, unverified.closeoutReview],
    ['attention', 0, 1]);

  const blocked = view({artifacts: [{path: 'x/blocked.tmp', jobId: 'job-1', kind: 'scratch', activity: 'inactive',
    previousRejection: {reason: 'denied', evidenceRef: 'rej-1'}}]});
  assert.deepEqual([blocked.closeoutState, blocked.closeoutBlocked, blocked.closeoutCleanupCandidates], ['attention', 1, 0]);

  const active = view({artifacts: [{...artifacts()[0], activity: 'active'}]});
  assert.deepEqual([active.closeoutState, active.closeoutCleanupCandidates, active.closeoutReview], ['attention', 0, 1]);
});

test('closeout rejects a malformed inventory whole, with a stable code and no counts', () => {
  const cases = [
    [[{path: '../escape.tmp', jobId: 'job-1', kind: 'scratch'}], 'path_traversal'],
    [[{path: 'C:/x.tmp', jobId: 'job-1', kind: 'scratch'}], 'path_drive'],
    [[{path: 'a/b.tmp', jobId: 'job-1', kind: 'scratch'}, {path: 'A/B.tmp', jobId: 'job-1', kind: 'scratch'}], 'path_duplicate'],
    [[{path: 'a.tmp', jobId: 'job-1', kind: 'mystery'}], 'kind_invalid'],
    [[null], 'artifact_invalid'],
    [{}, 'artifacts_invalid'],
    ['artifacts', 'artifacts_invalid'],
    [new Array(1001), 'artifacts_too_many']
  ];
  for (const [bad, code] of cases) {
    const out = view({artifacts: bad});
    assert.deepEqual([out.closeoutState, out.closeoutReason, out.closeoutTotal, out.closeoutReview], ['invalid', code, null, null]);
    assert.equal(out.ok, false);
  }
  const noId = view({job: job({id: undefined}), artifacts: []});
  assert.deepEqual([noId.closeoutState, noId.closeoutReason], ['invalid', 'job_id_invalid']);
  assert.equal(view({job: 'job'}).closeoutState, 'invalid');
  assert.equal(view({job: undefined}).closeoutState, 'unavailable');
  assert.equal(view({artifacts: undefined}).closeoutState, 'unavailable');
});

test('a section failing never changes the others', () => {
  const broken = view({job: 'job', snapshot: 'snapshot', routing: 'route', followups: 'f', artifacts: 'a', testPlan: 'p'});
  assert.equal(broken.invalidSections >= 5, true);
  assert.equal(broken.ok, false);
  const healthy = view({routing: 'route'});
  assert.equal(healthy.autoRouteState, 'invalid');
  assert.deepEqual([healthy.recoveryState, healthy.receiptState, healthy.githubState, healthy.readinessState,
    healthy.followupsState, healthy.closeoutState], ['in-progress', 'passed', 'current', 'ready', 'open', 'attention']);
  assert.deepEqual([healthy.invalidSections, healthy.unavailableSections, healthy.ok], [1, 0, false]);
});
