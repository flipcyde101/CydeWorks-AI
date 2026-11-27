import test from 'node:test';
import assert from 'node:assert/strict';
import { FIELD_PROVENANCE_KEYS } from './connection-contract.mjs';
import { planSubscriptionAutoRoute, REASON_CODES } from './subscription-auto-route.mjs';
import { projectSubscriptionQuotaEvidence } from './subscription-quota-evidence.mjs';
import { recommendSubscriptionRoute } from './subscription-route-recommendation.mjs';

const NOW_ISO = '2026-11-27T16:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const OBSERVED_ISO = '2026-11-27T15:59:00.000Z';
const EXPIRES_MS = NOW_MS + 240_000;
const BINDING = 'projected-gemini';
const FIVE_HOUR = 'five-hour';
const WEEKLY = 'weekly';

function connection() {
  return {
    id: 'route-sub', label: 'Synthetic connection',
    provider: { id: 'synthetic-provider', label: 'Synthetic Provider',
      adapterKind: 'synthetic-external', backendKind: 'remote-provider' },
    model: { id: 'synthetic-model', label: 'synthetic-model', quantization: null,
      identity: { kind: 'provider-model-id', value: 'synthetic-model', verified: true, note: 'Synthetic' } },
    executionRoute: { clientLocation: 'local-process', executionLocation: 'remote-provider',
      dataDestination: 'remote-endpoint', endpoint: 'https://models.synthetic-sub.example/v1',
      transportNote: 'Synthetic HTTPS route', hostPolicyRevision: 'v1', cloudRouting: 'enabled' },
    billingType: 'subscription', billingDetail: 'Synthetic subscription',
    authentication: { status: 'verified', method: 'Synthetic session', detail: 'Synthetic' },
    facts: { softwareDetected: 'yes', connectionConfigured: 'yes', authenticationVerified: 'yes',
      modelReachable: 'yes', capabilitiesVerified: 'yes' },
    capabilities: { structuredJson: 'supported', sourceCitationBrief: 'supported',
      fileChangeProposal: 'supported', toolUseDeniedSafe: 'supported', longContext: 'supported' },
    memory: { modelBytes: null, freeSystemBytes: null },
    permissions: [
      { id: 'read', scope: 'read-only-source', label: 'Read', requiredForConnection: true,
        granted: 'yes', explanation: 'Synthetic' },
      { id: 'egress', scope: 'remote-data-egress', label: 'Egress', requiredForConnection: true,
        granted: 'yes', explanation: 'Synthetic' },
    ],
    quota: { status: 'unknown', label: 'Quota', detail: 'Separate evidence' },
    evidence: { source: 'observed', observedAt: OBSERVED_ISO, ttlMs: 300_000,
      fieldSources: Object.fromEntries(FIELD_PROVENANCE_KEYS.map((key) => [key, 'observed'])),
      fieldObservedAt: Object.fromEntries(FIELD_PROVENANCE_KEYS.map((key) => [key, OBSERVED_ISO])),
      hostVerification: { verifiedByHost: true, inspectorId: 'synthetic-inspector', verifiedAt: OBSERVED_ISO } },
  };
}

function fixture() {
  const windows = [
    { pool: 'gemini-shared', window: FIVE_HOUR, usedPercent: 30, remainingPercent: 70,
      remainingTokens: 80_000, limitTokens: 100_000, resetsAt: '2026-11-27T19:30:00.000Z', state: 'fresh' },
    { pool: 'gemini-shared', window: WEEKLY, usedPercent: 50, remainingPercent: 50,
      remainingTokens: 60_000, limitTokens: 100_000, resetsAt: '2026-12-01T00:00:00.000Z', state: 'fresh' },
  ];
  return {
    report: {
      schemaVersion: 1, asOf: NOW_ISO, warnings: [],
      accounts: [{ provider: 'antigravity', account: 'usage-fixture', usage: null,
        quota: { source: 't3-status', observedAt: OBSERVED_ISO, state: 'fresh',
          credits: null, bankedResets: null, windows } }],
    },
    projectionOptions: { bindings: [{ provider: 'antigravity', account: 'usage-fixture',
      pool: 'gemini-shared', bindingKey: BINDING }] },
    plannerInput: {
      nowMs: NOW_MS,
      task: { id: 'task-synthetic', dataClass: 'synthetic-approved', requireLocalOnly: false,
        workMode: 'read-only', requiredCapabilities: ['structuredJson', 'fileChangeProposal'],
        requiredPermissions: ['read-only-source', 'remote-data-egress'],
        allowedBillingTypes: ['subscription'], urgency: 'standard',
        demand: { [FIVE_HOUR]: { 'basis-points': 500, tokens: 20_000 },
          [WEEKLY]: { 'basis-points': 200, tokens: 20_000 } } },
      accountPoolBindings: [{ bindingKey: BINDING, accountId: 'acct-synthetic',
        poolId: 'pool-synthetic', hostApproved: true }],
      routes: [{ routeId: 'route-sub', priority: 1, accountId: 'acct-synthetic',
        poolId: 'pool-synthetic', bindingKey: BINDING, hostApproved: true,
        supportedEfforts: ['low', 'medium', 'high'], estimatedLatencyMs: 400,
        supportsUrgent: true, connection: connection() }],
      reservations: [],
      reservationSnapshot: { verified: true, complete: true, observedAtMs: NOW_MS,
        expiresAtMs: EXPIRES_MS,
        coverage: [{ bindingKey: BINDING, window: FIVE_HOUR }, { bindingKey: BINDING, window: WEEKLY }] },
    },
    unitSelections: [
      { bindingKey: BINDING, window: FIVE_HOUR, unit: 'basis-points' },
      { bindingKey: BINDING, window: WEEKLY, unit: 'basis-points' },
    ],
  };
}

function project(input) {
  return projectSubscriptionQuotaEvidence(input.report, {
    ...input.projectionOptions, now: input.plannerInput.nowMs,
  });
}

function expectedPlan(input, observations) {
  return planSubscriptionAutoRoute({ ...input.plannerInput, observations });
}

test('producer dual-unit evidence reaches W02 through exact host selections and retains the full digest', () => {
  const input = fixture();
  input.plannerInput.observations = [{ forged: 'not-authority' }];
  const before = structuredClone(input);
  const projection = project(input);
  assert.equal(projection.ok, true);
  assert.deepEqual(projection.observations.map((row) => [row.window, row.unit]), [
    [FIVE_HOUR, 'basis-points'], [FIVE_HOUR, 'tokens'],
    [WEEKLY, 'basis-points'], [WEEKLY, 'tokens'],
  ]);
  const selected = projection.observations.filter((row) => row.unit === 'basis-points');
  const { projectionDigest, ...plan } = recommendSubscriptionRoute(input);
  assert.equal(projectionDigest, projection.projectionDigest);
  assert.match(projectionDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan, expectedPlan(input, selected));
  assert.equal(plan.decision, 'recommend');
  assert.equal(plan.recommendedRouteId, 'route-sub');
  assert.equal(plan.executionAuthorized, false);
  assert.equal(plan.approvalBoundary.recommendationGrantsApproval, false);
  assert.equal(plan.approvalBoundary.requiresExplicitApproval, true);
  assert.equal(JSON.stringify(plan).includes('usage-fixture'), false);
  assert.equal(JSON.stringify(plan).includes('gemini-shared'), false);
  assert.deepEqual(input, before);

  const changedAlternate = structuredClone(input);
  changedAlternate.report.accounts[0].quota.windows[0].remainingTokens -= 1;
  const { projectionDigest: changedDigest, ...unchangedPlan } = recommendSubscriptionRoute(changedAlternate);
  assert.notEqual(changedDigest, projectionDigest);
  assert.deepEqual(unchangedPlan, plan);

  input.unitSelections[1].unit = 'tokens';
  const mixed = recommendSubscriptionRoute(input);
  const mixedRows = projection.observations.filter((row) =>
    row.unit === (row.window === FIVE_HOUR ? 'basis-points' : 'tokens'));
  const { projectionDigest: mixedDigest, ...mixedPlan } = mixed;
  assert.deepEqual(mixedPlan, expectedPlan(input, mixedRows));
  assert.equal(mixedPlan.decision, 'recommend');
  assert.equal(mixedDigest, projectionDigest);

  input.unitSelections[0].unit = 'tokens';
  const tokens = recommendSubscriptionRoute(input);
  assert.equal(tokens.decision, 'recommend');
  const { projectionDigest: tokenDigest, ...tokenPlan } = tokens;
  assert.deepEqual(tokenPlan, expectedPlan(input, projection.observations.filter((row) => row.unit === 'tokens')));
  assert.equal(tokenDigest, projectionDigest);
  assert.equal(tokens.projectionDigest, projectionDigest);
  assert.equal(tokens.executionAuthorized, false);
});

test('an unselected window or binding keeps its mixed-unit ambiguity', () => {
  const input = fixture();
  input.unitSelections.pop();
  const projection = project(input);
  const observations = projection.observations.filter((row) =>
    row.window !== FIVE_HOUR || row.unit === 'basis-points');
  const { projectionDigest, ...plan } = recommendSubscriptionRoute(input);
  assert.equal(projectionDigest, projection.projectionDigest);
  assert.deepEqual(plan, expectedPlan(input, observations));
  assert.equal(plan.decision, 'ask');
  assert.ok(plan.reasonCodes.includes(REASON_CODES.CONFLICTING_OBSERVATION));

  const other = structuredClone(input.report.accounts[0]);
  other.account = 'other-fixture';
  input.report.accounts.push(other);
  input.projectionOptions.bindings.push({ provider: 'antigravity', account: 'other-fixture',
    pool: 'gemini-shared', bindingKey: 'other-binding' });
  input.unitSelections = [
    { bindingKey: 'other-binding', window: FIVE_HOUR, unit: 'basis-points' },
    { bindingKey: BINDING, window: WEEKLY, unit: 'basis-points' },
  ];
  const otherBinding = recommendSubscriptionRoute(input);
  assert.equal(otherBinding.decision, 'ask');
  assert.ok(otherBinding.reasonCodes.includes(REASON_CODES.CONFLICTING_OBSERVATION));
  assert.equal(recommendSubscriptionRoute({ ...input, unitSelections: [] }).decision, 'ask');
});

test('exhausted, absent, stale, and conflicting selected units never fall back to a usable alternate', () => {
  const exhausted = fixture();
  Object.assign(exhausted.report.accounts[0].quota.windows[0], { usedPercent: 100, remainingPercent: 0 });
  const exhaustedResult = recommendSubscriptionRoute(exhausted);
  assert.notEqual(exhaustedResult.decision, 'recommend');
  assert.ok(exhaustedResult.reasonCodes.includes(REASON_CODES.QUOTA_WINDOW_EXHAUSTED));
  assert.equal(exhaustedResult.poolSummaries[0].windows.find((row) => row.window === FIVE_HOUR).rawRemaining, 0);

  const absent = fixture();
  Object.assign(absent.report.accounts[0].quota.windows[0], { remainingTokens: null, limitTokens: null });
  absent.unitSelections[0].unit = 'tokens';
  const absentResult = recommendSubscriptionRoute(absent);
  assert.equal(absentResult.decision, 'ask');
  assert.ok(absentResult.reasonCodes.includes(REASON_CODES.MISSING_OBSERVATION));

  const stale = fixture();
  const freshWindow = stale.report.accounts[0].quota.windows[0];
  const oldAccount = structuredClone(stale.report.accounts[0]);
  Object.assign(freshWindow, { remainingTokens: null, limitTokens: null });
  oldAccount.quota.source = 'provider-export';
  oldAccount.quota.observedAt = '2026-11-27T15:50:00.000Z';
  oldAccount.quota.windows = [oldAccount.quota.windows[0]];
  Object.assign(oldAccount.quota.windows[0], { usedPercent: null, remainingPercent: null });
  stale.report.accounts.push(oldAccount);
  stale.unitSelections[0].unit = 'tokens';
  const staleResult = recommendSubscriptionRoute(stale);
  assert.equal(staleResult.decision, 'ask');
  assert.ok(staleResult.reasonCodes.includes(REASON_CODES.STALE_OBSERVATION));

  const conflicted = fixture();
  const duplicate = structuredClone(conflicted.report.accounts[0]);
  duplicate.quota.windows[0].remainingTokens += 1;
  conflicted.report.accounts.push(duplicate);
  conflicted.unitSelections[0].unit = 'tokens';
  const conflictResult = recommendSubscriptionRoute(conflicted);
  assert.equal(conflictResult.decision, 'ask');
  assert.ok(conflictResult.reasonCodes.includes(REASON_CODES.CONFLICTING_OBSERVATION));
  assert.equal(project(conflicted).observations.find((row) => row.window === FIVE_HOUR && row.unit === 'tokens').state, 'conflict');
});

test('same-unit conflicting source rows remain visible to the planner', () => {
  const input = fixture();
  const duplicate = structuredClone(input.report.accounts[0]);
  duplicate.quota.source = 'provider-export';
  duplicate.quota.windows[0].remainingPercent = 60;
  duplicate.quota.windows[0].usedPercent = 40;
  input.report.accounts.push(duplicate);
  const projected = project(input);
  assert.equal(projected.observations.filter((row) => row.window === FIVE_HOUR && row.unit === 'basis-points').length, 2);
  const result = recommendSubscriptionRoute(input);
  assert.equal(result.decision, 'ask');
  assert.ok(result.reasonCodes.includes(REASON_CODES.CONFLICTING_OBSERVATION));
});

test('unknown selected quota never becomes available and malformed evidence holds the entire bridge', () => {
  const unknown = fixture();
  const window = unknown.report.accounts[0].quota.windows[0];
  Object.assign(window, { state: 'unknown', usedPercent: null, remainingPercent: null,
    remainingTokens: null, limitTokens: null });
  const unknownResult = recommendSubscriptionRoute(unknown);
  assert.equal(unknownResult.decision, 'ask');
  assert.notEqual(unknownResult.recommendedRouteId, 'route-sub');

  const invalid = fixture();
  invalid.report.accounts[0].account = 'private-account-sentinel';
  invalid.report.accounts[0].quota.windows[0].remainingTokens = -1;
  invalid.plannerInput.observations = [{ private: 'forged-observation-sentinel' }];
  const result = recommendSubscriptionRoute(invalid);
  assert.equal(result.decision, 'ask');
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.projectionDigest, null);
  assert.deepEqual(result.reasonCodes, ['INVALID_SUBSCRIPTION_ROUTE_INPUT']);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('private-account-sentinel'), false);
  assert.equal(serialized.includes('forged-observation-sentinel'), false);

  for (const selectedUnit of ['basis-points', 'tokens']) {
    const malformedUnit = fixture();
    malformedUnit.unitSelections[0].unit = selectedUnit;
    malformedUnit.report.accounts[0].quota.windows[0].remainingTokens = -1;
    assert.deepEqual(recommendSubscriptionRoute(malformedUnit), result);
  }
});

test('malformed or duplicate unit policies return the same private static hold', () => {
  const input = fixture();
  const valid = input.unitSelections[0];
  const sparse = new Array(1);
  let getterRead = false;
  const getter = { bindingKey: BINDING, window: FIVE_HOUR,
    get unit() { getterRead = true; throw new Error('private'); } };
  const cases = [
    null, {}, sparse, [null], [valid, valid], [valid, { ...valid, unit: 'tokens' }],
    [{ ...valid, unit: 'percent' }], [{ ...valid, bindingKey: 'private-binding-sentinel' }],
    [{ ...valid, window: 'monthly' }], [{ bindingKey: BINDING, window: FIVE_HOUR }],
    [{ ...valid, extra: 'private-extra-sentinel' }], [getter],
  ];
  const invalidResults = cases.map((unitSelections) => recommendSubscriptionRoute({ ...input, unitSelections }));
  for (const result of invalidResults) {
    assert.deepEqual(result, invalidResults[0]);
    assert.equal(result.decision, 'ask');
    assert.equal(result.executionAuthorized, false);
    assert.equal(result.projectionDigest, null);
    assert.equal(JSON.stringify(result).includes('private'), false);
  }
  assert.equal(getterRead, false);
  input.projectionOptions.bindings[0].windows = [FIVE_HOUR];
  input.unitSelections = [{ bindingKey: BINDING, window: WEEKLY, unit: 'basis-points' }];
  assert.deepEqual(recommendSubscriptionRoute(input), invalidResults[0]);
});

test('one validated planner clock controls both freshness checks', () => {
  const input = fixture();
  input.projectionOptions.maxAgeSeconds = 60;
  const stale = recommendSubscriptionRoute(input);
  assert.equal(stale.decision, 'ask');
  assert.ok(stale.reasonCodes.includes(REASON_CODES.STALE_OBSERVATION));
  assert.equal(stale.evaluatedAtMs, NOW_MS);

  input.plannerInput.nowMs = NOW_MS - 1;
  input.plannerInput.reservationSnapshot.observedAtMs = NOW_MS - 1;
  const fresh = recommendSubscriptionRoute(input);
  assert.equal(fresh.decision, 'recommend');
  assert.equal(fresh.evaluatedAtMs, NOW_MS - 1);
  assert.equal(fresh.projectionDigest, project(input).projectionDigest);
  assert.notEqual(fresh.projectionDigest, stale.projectionDigest);

  for (const clock of [undefined, null, -1, 1.5, Number.NaN, '2026-11-27T16:00:00.000Z']) {
    const bad = structuredClone(input);
    bad.plannerInput.nowMs = clock;
    assert.equal(recommendSubscriptionRoute(bad).projectionDigest, null);
    assert.equal(recommendSubscriptionRoute(bad).executionAuthorized, false);
  }
  assert.equal(recommendSubscriptionRoute({ ...input,
    projectionOptions: { ...input.projectionOptions, nowMs: NOW_MS } }).projectionDigest, null);
  assert.equal(recommendSubscriptionRoute({ ...input,
    projectionOptions: { ...input.projectionOptions, now: NOW_ISO } }).projectionDigest, null);
  assert.equal(recommendSubscriptionRoute({ ...input,
    plannerInput: { ...input.plannerInput, now: NOW_ISO } }).projectionDigest, null);
  assert.equal(recommendSubscriptionRoute({ ...input,
    projectionOptions: { ...input.projectionOptions, nowMs: NOW_MS - 1 } }).decision, 'recommend');
});

test('planner readiness, queue, and existing approval gates remain in force', () => {
  const ignoredObservations = fixture();
  Object.defineProperty(ignoredObservations.plannerInput, 'observations', {
    enumerable: true, get() { throw new Error('untrusted observations must not be read'); },
  });
  assert.equal(recommendSubscriptionRoute(ignoredObservations).decision, 'recommend');

  const restricted = fixture();
  restricted.plannerInput.task.requireLocalOnly = true;
  const destinationHold = recommendSubscriptionRoute(restricted);
  assert.equal(destinationHold.decision, 'ask');
  assert.ok(destinationHold.reasonCodes.includes(REASON_CODES.RESTRICTED_DESTINATION));

  const unverifiedQueue = fixture();
  delete unverifiedQueue.plannerInput.reservationSnapshot;
  const queueHold = recommendSubscriptionRoute(unverifiedQueue);
  assert.equal(queueHold.decision, 'ask');
  assert.ok(queueHold.reasonCodes.includes(REASON_CODES.RESERVATION_SNAPSHOT_UNVERIFIED));

  const approved = fixture();
  approved.plannerInput.existingApproval = { routeId: 'route-sub' };
  const recommendation = recommendSubscriptionRoute(approved);
  assert.equal(recommendation.decision, 'recommend');
  assert.equal(recommendation.approvalBoundary.existingApprovalPresent, true);
  assert.equal(recommendation.approvalBoundary.matchesExistingApprovalRoute, true);
  assert.equal(recommendation.executionAuthorized, false);
  assert.equal(recommendation.approvalBoundary.executionAuthorized, false);
});

test('local recommendations remain unchanged with valid report input', () => {
  const input = fixture();
  const local = connection();
  local.provider.adapterKind = 'llamacpp';
  local.provider.backendKind = 'llamacpp';
  Object.assign(local.executionRoute, { executionLocation: 'local-machine', dataDestination: 'local-loopback',
    endpoint: 'http://127.0.0.1:18444', cloudRouting: 'disabled' });
  local.billingType = 'local';
  local.authentication.status = 'not-required';
  local.facts.authenticationVerified = 'not-required';
  local.quota.status = 'not-applicable';
  local.memory = { modelBytes: 1_000_000_000, freeSystemBytes: 4_000_000_000 };
  local.permissions = [
    { id: 'local-read', scope: 'read-only-source', label: 'Read', requiredForConnection: true, granted: 'yes' },
    { id: 'local-loop', scope: 'loopback-http', label: 'Loopback', requiredForConnection: true, granted: 'yes' },
  ];
  input.plannerInput = { nowMs: NOW_MS,
    task: { ...input.plannerInput.task, requireLocalOnly: true, allowedBillingTypes: ['local'],
      requiredPermissions: ['read-only-source'] },
    accountPoolBindings: [], routes: [{ routeId: 'route-local', hostApproved: true,
      billingType: 'local', connection: local }],
  };
  input.unitSelections = [];
  const projected = project(input);
  const { projectionDigest, ...plan } = recommendSubscriptionRoute(input);
  assert.deepEqual(plan, expectedPlan(input, projected.observations));
  assert.equal(plan.decision, 'recommend');
  assert.equal(plan.recommendedRouteId, 'route-local');
  assert.equal(plan.executionAuthorized, false);
  assert.equal(projectionDigest, projected.projectionDigest);
});


test('malformed inputs always return a fixed hold with no approval authority', () => {
  const expected = {
    decision: 'ask',
    recommendedRouteId: null,
    recheckAtMs: null,
    waitDurationMs: null,
    recheckRecommended: false,
    executionAuthorized: false,
    approvalBoundary: {
      executionAuthorized: false,
      authorityScope: 'recommendation-only',
      recommendationGrantsApproval: false,
      existingApprovalPresent: null,
      existingApprovalRouteId: null,
      matchesExistingApprovalRoute: false,
      existingApprovalMutated: false,
      requiresExplicitApproval: true,
    },
    reasonCodes: ['INVALID_SUBSCRIPTION_ROUTE_INPUT'],
    rankedRouteIds: [],
    routeEvaluations: [],
    poolSummaries: [],
    projectionDigest: null,
  };
  const badReport = { ...fixture(), report: null };
  for (const input of [undefined, null, 0, [], badReport]) {
    assert.deepEqual(recommendSubscriptionRoute(input), expected);
  }

  let inspections = 0;
  const wrapped = new Proxy(fixture(), {
    getPrototypeOf() {
      inspections++;
      return Object.prototype;
    },
  });
  assert.deepEqual(recommendSubscriptionRoute(wrapped), expected);
  assert.equal(inspections, 0);
});

test('the bridge accepts ordinary and null-prototype host records only', () => {
  const input = fixture();
  const wrap = (record) => Object.assign(Object.create(null), record);
  const expected = recommendSubscriptionRoute(input);
  assert.equal(expected.decision, 'recommend');
  assert.deepEqual(recommendSubscriptionRoute(wrap({
    ...input,
    plannerInput: wrap(input.plannerInput),
    projectionOptions: wrap(input.projectionOptions),
    unitSelections: input.unitSelections.map(wrap),
  })), expected);

  const callableRecord = () => {};
  delete callableRecord.name;
  delete callableRecord.length;
  Object.setPrototypeOf(callableRecord, null);
  Object.assign(callableRecord, input);
  assert.equal(recommendSubscriptionRoute(callableRecord).projectionDigest, null);

  const customPrototype = Object.assign(Object.create({ inherited: true }), input);
  assert.equal(recommendSubscriptionRoute(customPrototype).projectionDigest, null);
});
