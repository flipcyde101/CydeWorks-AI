import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTRACT_STATUS,
  validateEvaluationDataset,
  validateEvaluationResult,
  validateSingleDecision,
} from './router-evaluation-contract.mjs';
import { evaluateRouterDecisions } from './router-evaluator.mjs';
import {
  FIELD_PROVENANCE_KEYS,
  createRouteSelection,
  normalizeConnectionContract,
} from './connection-contract.mjs';
import {
  evaluateConnectionReadiness,
  reconcileSelectionOnStateChange,
} from './connection-readiness.mjs';
import {
  DEFAULT_REQUIRED_WINDOWS,
  FROZEN_OBSERVATION_FIELDS,
  OBSERVATION_STATES,
  OBSERVATION_UNITS,
  REASON_CODES,
  RECOMMENDATION_DECISIONS,
  WINDOW_FIVE_HOUR,
  WINDOW_WEEKLY,
  evaluateSubscriptionAutoRoute,
  planSubscriptionAutoRoute as planSubscriptionAutoRouteRaw,
  reassessObservationFreshness,
  toRouterEvaluatorDecision,
  validateAccountPoolBindings,
} from './subscription-auto-route.mjs';

const BASE_NOW_ISO = '2026-11-27T16:00:00.000Z';
const BASE_NOW_MS = Date.parse(BASE_NOW_ISO);
const OBSERVED_ISO = '2026-11-27T15:59:00.000Z';
const OBSERVED_MS = Date.parse(OBSERVED_ISO);
const EXPIRES_MS = BASE_NOW_MS + 240_000;
const RESET_5H_MS = BASE_NOW_MS + 3_600_000;
const RESET_WK_MS = BASE_NOW_MS + 86_400_000;

function makeSubscriptionConnection({
  id = 'conn-sub-default',
  modelId = 'synth-sub-model-v1',
  endpoint = 'https://models.synthetic-sub.example/v1',
  billingType = 'subscription',
  authStatus = 'verified',
  authFact = 'yes',
  modelReachable = 'yes',
  observedAt = OBSERVED_ISO,
  ttlMs = 300_000,
  capabilities = {},
  grantEgress = true,
  grantRepoWrite = false,
  verifiedByHost = true,
  inspectorId = 'synthetic-host-inspector',
  verifiedAt = OBSERVED_ISO,
} = {}) {
  const permissions = [
    {
      id: `perm-${id}-read`,
      scope: 'read-only-source',
      label: 'Read approved source snapshot',
      requiredForConnection: true,
      granted: 'yes',
      explanation: 'Synthetic read-only source snapshot permission.',
    },
    {
      id: `perm-${id}-egress`,
      scope: 'remote-data-egress',
      label: 'Send approved task payload to remote endpoint',
      requiredForConnection: true,
      granted: grantEgress ? 'yes' : 'no',
      explanation: grantEgress ? 'Synthetic egress granted.' : 'Synthetic egress withheld.',
    },
    {
      id: `perm-${id}-write`,
      scope: 'repository-write',
      label: 'Write directly to repository files',
      requiredForConnection: false,
      granted: grantRepoWrite ? 'yes' : 'no',
      explanation: grantRepoWrite ? 'Synthetic repo write granted.' : 'Proposal-only route.',
    },
  ];

  return {
    id,
    label: `Synthetic connection ${id}`,
    provider: {
      id: `provider-${id}`,
      label: 'Synthetic Subscription Provider',
      adapterKind: 'synthetic-external',
      backendKind: 'remote-provider',
    },
    model: {
      id: modelId,
      label: modelId,
      quantization: null,
      identity: {
        kind: 'provider-model-id',
        value: modelId,
        verified: true,
        note: 'Synthetic provider model identifier.',
      },
    },
    executionRoute: {
      clientLocation: 'local-process',
      executionLocation: 'remote-provider',
      dataDestination: 'remote-endpoint',
      endpoint,
      transportNote: 'Synthetic HTTPS route',
      hostPolicyRevision: 'v1',
      cloudRouting: 'enabled',
    },
    billingType,
    billingDetail: 'Synthetic subscription billing fixture.',
    authentication: {
      status: authStatus,
      method: 'Synthetic vendor CLI session',
      detail: 'Synthetic session status.',
    },
    facts: {
      softwareDetected: 'yes',
      connectionConfigured: 'yes',
      authenticationVerified: authFact,
      modelReachable,
      capabilitiesVerified: 'yes',
    },
    capabilities: {
      structuredJson: 'supported',
      sourceCitationBrief: 'supported',
      fileChangeProposal: 'supported',
      toolUseDeniedSafe: 'supported',
      longContext: 'supported',
      ...capabilities,
    },
    memory: {
      modelBytes: null,
      freeSystemBytes: null,
    },
    permissions,
    quota: {
      status: 'unknown',
      label: 'Evaluated via W01 window observations',
      detail: 'Subscription window evidence supplied separately.',
    },
    evidence: {
      source: 'observed',
      observedAt,
      ttlMs,
      fieldSources: Object.fromEntries(FIELD_PROVENANCE_KEYS.map((k) => [k, 'observed'])),
      fieldObservedAt: Object.fromEntries(FIELD_PROVENANCE_KEYS.map((k) => [k, observedAt])),
      hostVerification: {
        verifiedByHost,
        inspectorId,
        verifiedAt,
      },
    },
  };
}

function makeBinding(bindingKey, accountId, poolId, extra = {}) {
  return {
    bindingKey,
    accountId,
    poolId,
    hostApproved: true,
    ...extra,
  };
}

function makeObservation({
  bindingKey,
  window,
  unit = 'basis-points',
  remaining = 8000,
  limit = unit === 'basis-points' ? 10000 : 200000,
  observedAtMs = OBSERVED_MS,
  expiresAtMs = EXPIRES_MS,
  resetsAtMs = window === WINDOW_FIVE_HOUR ? RESET_5H_MS : RESET_WK_MS,
  state = 'fresh',
}) {
  return {
    bindingKey,
    window,
    unit,
    remaining,
    limit,
    observedAtMs,
    expiresAtMs,
    resetsAtMs,
    state,
  };
}

function makeTask(overrides = {}) {
  return {
    id: 'task-sub-001',
    dataClass: 'synthetic-approved',
    requireLocalOnly: false,
    workMode: 'read-only',
    requiredCapabilities: ['structuredJson', 'fileChangeProposal'],
    requiredPermissions: ['read-only-source', 'remote-data-egress'],
    allowedBillingTypes: ['subscription'],
    urgency: 'standard',
    demand: {
      [WINDOW_FIVE_HOUR]: { 'basis-points': 500, tokens: 20_000 },
      [WINDOW_WEEKLY]: { 'basis-points': 200, tokens: 20_000 },
    },
    ...overrides,
  };
}

function makeSubRoute({
  routeId,
  priority = 1,
  accountId,
  poolId,
  bindingKey,
  windowBindings,
  hostApproved = true,
  connectionOptions = {},
  ...extra
}) {
  return {
    routeId,
    priority,
    accountId,
    poolId,
    ...(bindingKey !== undefined ? { bindingKey } : {}),
    ...(windowBindings !== undefined ? { windowBindings } : {}),
    hostApproved,
    supportedEfforts: ['low', 'medium', 'high'],
    estimatedLatencyMs: 400,
    supportsUrgent: true,
    connection: makeSubscriptionConnection({ id: routeId, ...connectionOptions }),
    ...extra,
  };
}

// Existing acceptance cases use an explicitly complete synthetic queue view.
// New negative cases call the raw planner to exercise absent or partial views.
function withReservationSnapshot(input) {
  const bindings = input.accountPoolBindings ?? input.poolBindings ?? [];
  const taskWindows = Array.isArray(input.task?.requiredWindows) ? input.task.requiredWindows : [];
  const coverage = Array.isArray(bindings)
    ? bindings.filter((binding) => binding && typeof binding.bindingKey === 'string')
      .flatMap((binding) => [...new Set([...(binding.requiredWindows ?? DEFAULT_REQUIRED_WINDOWS), ...taskWindows])]
      .map((window) => ({ bindingKey: binding.bindingKey, window })))
    : [];
  return {
    ...input,
    reservations: input.reservations ?? [],
    reservationSnapshot: {
      verified: true,
      complete: true,
      observedAtMs: BASE_NOW_MS,
      expiresAtMs: EXPIRES_MS,
      coverage,
    },
  };
}

function planSubscriptionAutoRoute(input) {
  return planSubscriptionAutoRouteRaw(withReservationSnapshot(input));
}

test('frozen exports and literal W01 observation freshness reassessment enforce expiry and reset rules', () => {
  assert.deepEqual(RECOMMENDATION_DECISIONS, ['recommend', 'wait', 'ask']);
  assert.deepEqual(OBSERVATION_UNITS, ['basis-points', 'tokens']);
  assert.deepEqual(OBSERVATION_STATES, ['fresh', 'stale', 'missing', 'conflict']);
  assert.deepEqual(DEFAULT_REQUIRED_WINDOWS, ['five-hour', 'weekly']);
  assert.deepEqual(FROZEN_OBSERVATION_FIELDS, [
    'bindingKey',
    'window',
    'unit',
    'remaining',
    'limit',
    'observedAtMs',
    'expiresAtMs',
    'resetsAtMs',
    'state',
  ]);
  assert.equal(evaluateSubscriptionAutoRoute, planSubscriptionAutoRouteRaw);

  const literalRow = {
    bindingKey: 'bind-ag-gemini',
    window: 'five-hour',
    unit: 'basis-points',
    remaining: 7500,
    limit: 10000,
    observedAtMs: OBSERVED_MS,
    expiresAtMs: EXPIRES_MS,
    resetsAtMs: RESET_5H_MS,
    state: 'fresh',
  };
  const snapshot = JSON.stringify(literalRow);

  // Fresh strictly before expiresAtMs and resetsAtMs
  const freshBefore = reassessObservationFreshness(literalRow, EXPIRES_MS - 1);
  assert.equal(freshBefore.isFresh, true);
  assert.equal(freshBefore.effectiveState, 'fresh');
  assert.equal(freshBefore.futureResetAtMs, RESET_5H_MS);

  // Exact expiry boundary (nowMs === expiresAtMs) is stale
  const atExpiry = reassessObservationFreshness(literalRow, EXPIRES_MS);
  assert.equal(atExpiry.isFresh, false);
  assert.equal(atExpiry.effectiveState, 'stale');
  assert.equal(atExpiry.staleByExpiry, true);
  assert.ok(atExpiry.reasonCodes.includes(REASON_CODES.STALE_OBSERVATION));

  // Reset elapsed before expiry (resetsAtMs <= nowMs < expiresAtMs) becomes stale and justifies recheck
  const earlyResetRow = {
    ...literalRow,
    expiresAtMs: BASE_NOW_MS + 600_000,
    resetsAtMs: BASE_NOW_MS + 60_000,
  };
  const atReset = reassessObservationFreshness(earlyResetRow, BASE_NOW_MS + 60_000);
  assert.equal(atReset.isFresh, false);
  assert.equal(atReset.effectiveState, 'stale');
  assert.equal(atReset.staleByReset, true);
  assert.equal(atReset.recheckJustifiedByReset, true);
  assert.equal(atReset.futureResetAtMs, null);
  assert.deepEqual(atReset.reasonCodes, [
    REASON_CODES.RESET_ELAPSED_RECHECK_REQUIRED,
    REASON_CODES.STALE_OBSERVATION,
  ]);

  // Extra or missing observation keys fail schema check
  const withExtra = reassessObservationFreshness({ ...literalRow, extra: 1 }, BASE_NOW_MS);
  assert.equal(withExtra.validSchema, false);
  assert.equal(withExtra.effectiveState, 'conflict');
  assert.deepEqual(withExtra.reasonCodes, [REASON_CODES.INVALID_OBSERVATION]);

  // remaining > limit is a conflict
  const impossible = reassessObservationFreshness(
    { ...literalRow, remaining: 9000, limit: 5000 },
    BASE_NOW_MS
  );
  assert.equal(impossible.effectiveState, 'conflict');
  assert.deepEqual(impossible.reasonCodes, [REASON_CODES.CONFLICTING_OBSERVATION]);

  assert.equal(JSON.stringify(literalRow), snapshot);
});

test('T3-SAR-01: recommends eligible host-approved subscription route when both windows are fresh and sufficient', () => {
  const input = {
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [makeBinding('bind-ag-gemini', 'acct-ag', 'pool-ag-gemini')],
    routes: [
      makeSubRoute({
        routeId: 'route-ag-gemini',
        priority: 1,
        accountId: 'acct-ag',
        poolId: 'pool-ag-gemini',
        bindingKey: 'bind-ag-gemini',
      }),
    ],
    observations: [
      {
        bindingKey: 'bind-ag-gemini',
        window: 'five-hour',
        unit: 'basis-points',
        remaining: 8000,
        limit: 10000,
        observedAtMs: OBSERVED_MS,
        expiresAtMs: EXPIRES_MS,
        resetsAtMs: RESET_5H_MS,
        state: 'fresh',
      },
      {
        bindingKey: 'bind-ag-gemini',
        window: 'weekly',
        unit: 'basis-points',
        remaining: 3400,
        limit: 10000,
        observedAtMs: OBSERVED_MS,
        expiresAtMs: EXPIRES_MS,
        resetsAtMs: RESET_WK_MS,
        state: 'fresh',
      },
    ],
  };

  const result = planSubscriptionAutoRoute(input);
  assert.equal(result.decision, 'recommend');
  assert.equal(result.recommendedRouteId, 'route-ag-gemini');
  assert.equal(result.recheckAtMs, null);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.approvalBoundary.requiresExplicitApproval, true);
  assert.deepEqual(result.reasonCodes, [REASON_CODES.ELIGIBLE_SUBSCRIPTION_ROUTE]);
  assert.equal(result.routeEvaluations[0].bottleneckHeadroom, 3200);
});

test('T3-SAR-02: ranks higher bottleneck quota headroom first and breaks ties deterministically by route priority', () => {
  const bindings = [
    makeBinding('bind-low', 'acct-1', 'pool-low'),
    makeBinding('bind-high-a', 'acct-2', 'pool-high-a'),
    makeBinding('bind-high-b', 'acct-3', 'pool-high-b'),
  ];
  const routes = [
    makeSubRoute({
      routeId: 'route-pool-low',
      priority: 1,
      accountId: 'acct-1',
      poolId: 'pool-low',
      bindingKey: 'bind-low',
    }),
    makeSubRoute({
      routeId: 'route-pool-high-b',
      priority: 2,
      accountId: 'acct-3',
      poolId: 'pool-high-b',
      bindingKey: 'bind-high-b',
    }),
    makeSubRoute({
      routeId: 'route-pool-high-a',
      priority: 1,
      accountId: 'acct-2',
      poolId: 'pool-high-a',
      bindingKey: 'bind-high-a',
    }),
  ];
  const observations = [
    makeObservation({ bindingKey: 'bind-low', window: 'five-hour', remaining: 2000 }),
    makeObservation({ bindingKey: 'bind-low', window: 'weekly', remaining: 1500 }),
    makeObservation({ bindingKey: 'bind-high-b', window: 'five-hour', remaining: 9000 }),
    makeObservation({ bindingKey: 'bind-high-b', window: 'weekly', remaining: 6000 }),
    makeObservation({ bindingKey: 'bind-high-a', window: 'five-hour', remaining: 9000 }),
    makeObservation({ bindingKey: 'bind-high-a', window: 'weekly', remaining: 6000 }),
  ];

  const permutations = [
    [routes[0], routes[1], routes[2]],
    [routes[2], routes[0], routes[1]],
    [routes[1], routes[2], routes[0]],
  ];

  for (const orderedRoutes of permutations) {
    const res = planSubscriptionAutoRoute({
      nowMs: BASE_NOW_MS,
      task: makeTask(),
      accountPoolBindings: bindings,
      routes: orderedRoutes,
      observations,
    });
    assert.equal(res.decision, 'recommend');
    assert.equal(res.recommendedRouteId, 'route-pool-high-a');
    assert.deepEqual(res.rankedRouteIds, [
      'route-pool-high-a',
      'route-pool-high-b',
      'route-pool-low',
    ]);
  }
});

test('T3-SAR-03: five-hour window independently constrains route despite ample weekly allowance', () => {
  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-5h-tight', 'acct-a', 'pool-a'),
      makeBinding('bind-balanced', 'acct-b', 'pool-b'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-5h-tight',
        priority: 1,
        accountId: 'acct-a',
        poolId: 'pool-a',
        bindingKey: 'bind-5h-tight',
      }),
      makeSubRoute({
        routeId: 'route-balanced',
        priority: 2,
        accountId: 'acct-b',
        poolId: 'pool-b',
        bindingKey: 'bind-balanced',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-5h-tight', window: 'five-hour', remaining: 300 }),
      makeObservation({ bindingKey: 'bind-5h-tight', window: 'weekly', remaining: 9500 }),
      makeObservation({ bindingKey: 'bind-balanced', window: 'five-hour', remaining: 4000 }),
      makeObservation({ bindingKey: 'bind-balanced', window: 'weekly', remaining: 3000 }),
    ],
  });

  assert.equal(result.decision, 'recommend');
  assert.equal(result.recommendedRouteId, 'route-balanced');
  const tightEval = result.routeEvaluations.find((r) => r.routeId === 'route-5h-tight');
  assert.equal(tightEval.eligible, false);
  assert.deepEqual(tightEval.reasonCodes, [REASON_CODES.QUOTA_WINDOW_EXHAUSTED]);
});

test('T3-SAR-04: weekly exhaustion holds route with future wait even when five-hour window is at 100 percent', () => {
  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [makeBinding('bind-ag-argon', 'acct-ag', 'pool-argon')],
    routes: [
      makeSubRoute({
        routeId: 'route-ag-argon',
        priority: 1,
        accountId: 'acct-ag',
        poolId: 'pool-argon',
        bindingKey: 'bind-ag-argon',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-ag-argon', window: 'five-hour', remaining: 10000 }),
      makeObservation({
        bindingKey: 'bind-ag-argon',
        window: 'weekly',
        remaining: 0,
        resetsAtMs: RESET_WK_MS,
      }),
    ],
  });

  assert.equal(result.decision, 'wait');
  assert.equal(result.recommendedRouteId, null);
  assert.equal(result.recheckAtMs, RESET_WK_MS);
  assert.equal(result.waitDurationMs, RESET_WK_MS - BASE_NOW_MS);
  assert.deepEqual(result.reasonCodes, [
    REASON_CODES.QUOTA_WINDOW_EXHAUSTED,
    REASON_CODES.QUOTA_RESET_PENDING,
  ]);
});

test('T3-SAR-05: dual-window exhaustion requires max window reset per route and min full-unblock across routes', () => {
  const tPlus30m = BASE_NOW_MS + 1_800_000;
  const tPlus2h = BASE_NOW_MS + 7_200_000;
  const tPlus48h = BASE_NOW_MS + 172_800_000;

  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-dual', 'acct-1', 'pool-dual'),
      makeBinding('bind-single', 'acct-2', 'pool-single'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-dual-exhausted',
        priority: 1,
        accountId: 'acct-1',
        poolId: 'pool-dual',
        bindingKey: 'bind-dual',
      }),
      makeSubRoute({
        routeId: 'route-single-exhausted',
        priority: 2,
        accountId: 'acct-2',
        poolId: 'pool-single',
        bindingKey: 'bind-single',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-dual',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: tPlus30m,
      }),
      makeObservation({
        bindingKey: 'bind-dual',
        window: 'weekly',
        remaining: 0,
        resetsAtMs: tPlus48h,
      }),
      makeObservation({
        bindingKey: 'bind-single',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: tPlus2h,
      }),
      makeObservation({
        bindingKey: 'bind-single',
        window: 'weekly',
        remaining: 5000,
        resetsAtMs: tPlus48h,
      }),
    ],
  });

  const dualEval = result.routeEvaluations.find((r) => r.routeId === 'route-dual-exhausted');
  const singleEval = result.routeEvaluations.find((r) => r.routeId === 'route-single-exhausted');
  assert.equal(dualEval.waitUnblockAtMs, tPlus48h);
  assert.equal(singleEval.waitUnblockAtMs, tPlus2h);
  assert.equal(result.decision, 'wait');
  assert.equal(result.recheckAtMs, tPlus2h);
});

test('T3-SAR-06: shared pool aliases cannot multiply shared allowance and share cross-alias reservations', () => {
  const sharedBindings = [makeBinding('bind-ag-shared', 'acct-ag', 'pool-claude-gpt')];
  const aliasRoutes = [
    makeSubRoute({
      routeId: 'route-ag-claude',
      priority: 1,
      accountId: 'acct-ag',
      poolId: 'pool-claude-gpt',
      bindingKey: 'bind-ag-shared',
    }),
    makeSubRoute({
      routeId: 'route-ag-gpt',
      priority: 2,
      accountId: 'acct-ag',
      poolId: 'pool-claude-gpt',
      bindingKey: 'bind-ag-shared',
    }),
  ];
  const sharedObservations = [
    makeObservation({ bindingKey: 'bind-ag-shared', window: 'five-hour', remaining: 600 }),
    makeObservation({ bindingKey: 'bind-ag-shared', window: 'weekly', remaining: 600 }),
  ];
  const aliasReservation = [
    {
      reservationId: 'res-claude-1',
      routeId: 'route-ag-claude',
      window: 'five-hour',
      unit: 'basis-points',
      amount: 250,
    },
  ];

  // Net remaining on shared pool is 600 - 250 = 350 bp (< 400 bp demand), blocking BOTH aliases
  const held = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      demand: {
        [WINDOW_FIVE_HOUR]: { 'basis-points': 400 },
        [WINDOW_WEEKLY]: { 'basis-points': 200 },
      },
    }),
    accountPoolBindings: sharedBindings,
    routes: aliasRoutes,
    observations: sharedObservations,
    reservations: aliasReservation,
  });

  assert.equal(held.decision, 'wait');
  assert.equal(held.recheckAtMs, RESET_5H_MS);
  assert.equal(held.poolSummaries.length, 1);
  assert.equal(held.poolSummaries[0].windows[0].netRemaining, 350);
  assert.ok(held.routeEvaluations.every((r) => r.eligible === false));

  // When demand is 300 bp (<= 350 bp), priority deterministically selects route-ag-claude
  const allowed = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      demand: {
        [WINDOW_FIVE_HOUR]: { 'basis-points': 300 },
        [WINDOW_WEEKLY]: { 'basis-points': 200 },
      },
    }),
    accountPoolBindings: sharedBindings,
    routes: [aliasRoutes[1], aliasRoutes[0]],
    observations: sharedObservations,
    reservations: aliasReservation,
  });

  assert.equal(allowed.decision, 'recommend');
  assert.equal(allowed.recommendedRouteId, 'route-ag-claude');
  assert.deepEqual(allowed.rankedRouteIds, ['route-ag-claude', 'route-ag-gpt']);

  // Also covers window-specific shared weekly pool (Cursor + Grok pattern)
  const cursorGrok = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      demand: {
        [WINDOW_FIVE_HOUR]: { 'basis-points': 200 },
        [WINDOW_WEEKLY]: { 'basis-points': 400 },
      },
    }),
    accountPoolBindings: [
      makeBinding('bind-cursor-5h', 'acct-cursor', 'pool-cursor-5h'),
      makeBinding('bind-grok-5h', 'acct-cursor', 'pool-grok-5h'),
      makeBinding('bind-cursor-grok-wk', 'acct-cursor', 'pool-shared-weekly'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-cursor-composer',
        priority: 1,
        accountId: 'acct-cursor',
        windowBindings: {
          [WINDOW_FIVE_HOUR]: 'bind-cursor-5h',
          [WINDOW_WEEKLY]: 'bind-cursor-grok-wk',
        },
      }),
      makeSubRoute({
        routeId: 'route-cursor-grok',
        priority: 2,
        accountId: 'acct-cursor',
        windowBindings: {
          [WINDOW_FIVE_HOUR]: 'bind-grok-5h',
          [WINDOW_WEEKLY]: 'bind-cursor-grok-wk',
        },
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-cursor-5h', window: 'five-hour', remaining: 9000 }),
      makeObservation({ bindingKey: 'bind-grok-5h', window: 'five-hour', remaining: 9000 }),
      makeObservation({ bindingKey: 'bind-cursor-grok-wk', window: 'weekly', remaining: 350 }),
    ],
  });
  assert.equal(cursorGrok.decision, 'wait');
  assert.equal(cursorGrok.recheckAtMs, RESET_WK_MS);
});

test('T3-SAR-07: enforces 1-to-1 bindingKey to (accountId, poolId) scoping and host-approved mapping', () => {
  // Splitting one (accountId, poolId) across two bindingKeys is a scoping conflict
  const splitCheck = validateAccountPoolBindings([
    makeBinding('bind-split-1', 'acct-same', 'pool-same'),
    makeBinding('bind-split-2', 'acct-same', 'pool-same'),
  ]);
  assert.equal(splitCheck.conflictedKeys.has('bind-split-1'), true);
  assert.equal(splitCheck.conflictedKeys.has('bind-split-2'), true);

  const splitResult = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-split-1', 'acct-same', 'pool-same'),
      makeBinding('bind-split-2', 'acct-same', 'pool-same'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-split-1',
        accountId: 'acct-same',
        poolId: 'pool-same',
        bindingKey: 'bind-split-1',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-split-1', window: 'five-hour', remaining: 8000 }),
      makeObservation({ bindingKey: 'bind-split-1', window: 'weekly', remaining: 8000 }),
    ],
  });
  assert.equal(splitResult.decision, 'ask');
  assert.deepEqual(splitResult.reasonCodes, [REASON_CODES.BINDING_IDENTITY_CONFLICT]);

  // Reusing one bindingKey for two pools and unapproved binding both fail closed
  const unapprovedAndColliding = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-collide', 'acct-1', 'pool-1'),
      makeBinding('bind-collide', 'acct-1', 'pool-2'),
      makeBinding('bind-unapproved', 'acct-2', 'pool-3', { hostApproved: false }),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-collide',
        accountId: 'acct-1',
        poolId: 'pool-1',
        bindingKey: 'bind-collide',
      }),
      makeSubRoute({
        routeId: 'route-unapproved',
        accountId: 'acct-2',
        poolId: 'pool-3',
        bindingKey: 'bind-unapproved',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-collide', window: 'five-hour', remaining: 8000 }),
      makeObservation({ bindingKey: 'bind-collide', window: 'weekly', remaining: 8000 }),
      makeObservation({ bindingKey: 'bind-unapproved', window: 'five-hour', remaining: 8000 }),
      makeObservation({ bindingKey: 'bind-unapproved', window: 'weekly', remaining: 8000 }),
    ],
  });
  assert.equal(unapprovedAndColliding.decision, 'ask');
  assert.ok(unapprovedAndColliding.reasonCodes.includes(REASON_CODES.BINDING_IDENTITY_CONFLICT));
  assert.ok(unapprovedAndColliding.reasonCodes.includes(REASON_CODES.UNAPPROVED_POOL_BINDING));
});

test('T3-SAR-08: synthetic reservations are accounted for exactly once and conflicting duplicates hold', () => {
  const baseInput = {
    nowMs: BASE_NOW_MS,
    task: makeTask({
      demand: {
        [WINDOW_FIVE_HOUR]: { tokens: 30_000 },
        [WINDOW_WEEKLY]: { tokens: 30_000 },
      },
    }),
    accountPoolBindings: [makeBinding('bind-tok', 'acct-tok', 'pool-tok')],
    routes: [
      makeSubRoute({
        routeId: 'route-tok-a',
        priority: 1,
        accountId: 'acct-tok',
        poolId: 'pool-tok',
        bindingKey: 'bind-tok',
      }),
      makeSubRoute({
        routeId: 'route-tok-b',
        priority: 2,
        accountId: 'acct-tok',
        poolId: 'pool-tok',
        bindingKey: 'bind-tok',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-tok',
        window: 'five-hour',
        unit: 'tokens',
        remaining: 50_000,
        limit: 200_000,
      }),
      makeObservation({
        bindingKey: 'bind-tok',
        window: 'weekly',
        unit: 'tokens',
        remaining: 150_000,
        limit: 1_000_000,
      }),
    ],
    reservations: [
      {
        reservationId: 'res-dup-1',
        bindingKey: 'bind-tok',
        window: 'five-hour',
        unit: 'tokens',
        amount: 15_000,
        state: 'reserved',
      },
      {
        reservationId: 'res-dup-1',
        bindingKey: 'bind-tok',
        window: 'five-hour',
        unit: 'tokens',
        amount: 15_000,
        state: 'reserved',
      },
      {
        reservationId: 'res-released',
        bindingKey: 'bind-tok',
        window: 'five-hour',
        unit: 'tokens',
        amount: 25_000,
        state: 'released',
        resolutionEvidence: {
          kind: 'no-dispatch', verified: true, reservationId: 'res-released',
          bindingKey: 'bind-tok', window: 'five-hour', unit: 'tokens', amount: 25_000,
          verifiedAtMs: OBSERVED_MS - 1,
        },
      },
      {
        reservationId: 'res-settled',
        bindingKey: 'bind-tok',
        window: 'five-hour',
        unit: 'tokens',
        amount: 25_000,
        state: 'settled',
        resolutionEvidence: {
          kind: 'settlement', verified: true, reservationId: 'res-settled',
          bindingKey: 'bind-tok', window: 'five-hour', unit: 'tokens', amount: 25_000,
          settledAtMs: OBSERVED_MS - 2, verifiedAtMs: OBSERVED_MS - 1,
          coveredObservation: makeObservation({
            bindingKey: 'bind-tok', window: 'five-hour', unit: 'tokens',
            remaining: 50_000, limit: 200_000,
          }),
        },
      },
    ],
  };

  // 50,000 - 15,000 (counted once) = 35,000 >= 30,000 demand
  const ok = planSubscriptionAutoRoute(baseInput);
  assert.equal(ok.decision, 'recommend');
  assert.equal(ok.recommendedRouteId, 'route-tok-a');
  assert.equal(ok.poolSummaries[0].windows[0].reservedAmount, 15_000);
  assert.equal(ok.poolSummaries[0].windows[0].netRemaining, 35_000);

  // Conflicting reservationId with different amount holds the pool
  const conflict = planSubscriptionAutoRoute({
    ...baseInput,
    reservations: [
      ...baseInput.reservations,
      {
        reservationId: 'res-dup-1',
        bindingKey: 'bind-tok',
        window: 'five-hour',
        unit: 'tokens',
        amount: 18_000,
        state: 'reserved',
      },
    ],
  });
  assert.equal(conflict.decision, 'ask');
  assert.deepEqual(conflict.reasonCodes, [REASON_CODES.RESERVATION_CONFLICT]);
});

test('T3-SAR-09: holds route when reservation unit mismatches observation unit', () => {
  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [makeBinding('bind-mismatch', 'acct-m', 'pool-m')],
    routes: [
      makeSubRoute({
        routeId: 'route-unit-mismatch',
        accountId: 'acct-m',
        poolId: 'pool-m',
        bindingKey: 'bind-mismatch',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-mismatch',
        window: 'five-hour',
        unit: 'basis-points',
        remaining: 8000,
      }),
      makeObservation({
        bindingKey: 'bind-mismatch',
        window: 'weekly',
        unit: 'basis-points',
        remaining: 8000,
      }),
    ],
    reservations: [
      {
        reservationId: 'res-wrong-unit',
        bindingKey: 'bind-mismatch',
        window: 'five-hour',
        unit: 'tokens',
        amount: 5000,
      },
    ],
  });

  assert.equal(result.decision, 'ask');
  assert.equal(result.recommendedRouteId, null);
  assert.deepEqual(result.reasonCodes, [REASON_CODES.INCOMPARABLE_UNIT]);
});

test('T3-SAR-10: handles mixed units across windows with compatible bounds and holds on incomparable ranking or missing unit bound', () => {
  // Subcase A: single route with five-hour in basis-points and weekly in tokens + compatible demand bounds
  const singleMixedOk = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      demand: {
        [WINDOW_FIVE_HOUR]: { 'basis-points': 500 },
        [WINDOW_WEEKLY]: { tokens: 25_000 },
      },
    }),
    accountPoolBindings: [makeBinding('bind-mixed-win', 'acct-mw', 'pool-mw')],
    routes: [
      makeSubRoute({
        routeId: 'route-mixed-windows',
        accountId: 'acct-mw',
        poolId: 'pool-mw',
        bindingKey: 'bind-mixed-win',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-mixed-win',
        window: 'five-hour',
        unit: 'basis-points',
        remaining: 5000,
      }),
      makeObservation({
        bindingKey: 'bind-mixed-win',
        window: 'weekly',
        unit: 'tokens',
        remaining: 120_000,
        limit: null,
      }),
    ],
  });
  assert.equal(singleMixedOk.decision, 'recommend');
  assert.equal(singleMixedOk.recommendedRouteId, 'route-mixed-windows');

  // Subcase B: task demand omits basis-points bound required by five-hour window
  const missingBound = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      demand: { tokens: 25_000 },
    }),
    accountPoolBindings: [makeBinding('bind-mixed-win', 'acct-mw', 'pool-mw')],
    routes: [
      makeSubRoute({
        routeId: 'route-mixed-windows',
        accountId: 'acct-mw',
        poolId: 'pool-mw',
        bindingKey: 'bind-mixed-win',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-mixed-win',
        window: 'five-hour',
        unit: 'basis-points',
        remaining: 5000,
      }),
      makeObservation({
        bindingKey: 'bind-mixed-win',
        window: 'weekly',
        unit: 'tokens',
        remaining: 120_000,
        limit: null,
      }),
    ],
  });
  assert.equal(missingBound.decision, 'ask');
  assert.deepEqual(missingBound.reasonCodes, [REASON_CODES.INCOMPARABLE_UNIT]);

  // Subcase C: two eligible pools with incompatible quota units (basis-points vs tokens) hold instead of guessing
  const crossRouteIncomparable = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-bp', 'acct-bp', 'pool-bp'),
      makeBinding('bind-tk', 'acct-tk', 'pool-tk'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-bp',
        priority: 1,
        accountId: 'acct-bp',
        poolId: 'pool-bp',
        bindingKey: 'bind-bp',
      }),
      makeSubRoute({
        routeId: 'route-tk',
        priority: 2,
        accountId: 'acct-tk',
        poolId: 'pool-tk',
        bindingKey: 'bind-tk',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-bp', window: 'five-hour', unit: 'basis-points', remaining: 4000 }),
      makeObservation({ bindingKey: 'bind-bp', window: 'weekly', unit: 'basis-points', remaining: 4000 }),
      makeObservation({ bindingKey: 'bind-tk', window: 'five-hour', unit: 'tokens', remaining: 90_000, limit: null }),
      makeObservation({ bindingKey: 'bind-tk', window: 'weekly', unit: 'tokens', remaining: 90_000, limit: null }),
    ],
  });
  assert.equal(crossRouteIncomparable.decision, 'ask');
  assert.deepEqual(crossRouteIncomparable.reasonCodes, [REASON_CODES.INCOMPARABLE_UNIT]);
});

test('T3-SAR-11: unknown remaining (null) and missing window observations hold safely', () => {
  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-null-rem', 'acct-1', 'pool-1'),
      makeBinding('bind-missing-wk', 'acct-2', 'pool-2'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-null-remaining',
        accountId: 'acct-1',
        poolId: 'pool-1',
        bindingKey: 'bind-null-rem',
      }),
      makeSubRoute({
        routeId: 'route-missing-weekly',
        accountId: 'acct-2',
        poolId: 'pool-2',
        bindingKey: 'bind-missing-wk',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-null-rem', window: 'five-hour', remaining: null }),
      makeObservation({ bindingKey: 'bind-null-rem', window: 'weekly', remaining: 7000 }),
      makeObservation({ bindingKey: 'bind-missing-wk', window: 'five-hour', remaining: 7000 }),
      makeObservation({
        bindingKey: 'bind-missing-wk',
        window: 'weekly',
        remaining: null,
        limit: null,
        observedAtMs: null,
        expiresAtMs: null,
        resetsAtMs: null,
        state: 'missing',
      }),
    ],
  });

  assert.equal(result.decision, 'ask');
  assert.equal(result.recommendedRouteId, null);
  assert.ok(result.reasonCodes.includes(REASON_CODES.UNKNOWN_QUOTA));
  assert.ok(result.reasonCodes.includes(REASON_CODES.MISSING_OBSERVATION));
});

test('T3-SAR-12: expired observations, caller-marked stale rows, and future clock skew hold safely', () => {
  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-expired', 'acct-1', 'pool-1'),
      makeBinding('bind-stale-flag', 'acct-2', 'pool-2'),
      makeBinding('bind-skew', 'acct-3', 'pool-3'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-expired',
        accountId: 'acct-1',
        poolId: 'pool-1',
        bindingKey: 'bind-expired',
      }),
      makeSubRoute({
        routeId: 'route-stale-flag',
        accountId: 'acct-2',
        poolId: 'pool-2',
        bindingKey: 'bind-stale-flag',
      }),
      makeSubRoute({
        routeId: 'route-skew',
        accountId: 'acct-3',
        poolId: 'pool-3',
        bindingKey: 'bind-skew',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-expired',
        window: 'five-hour',
        expiresAtMs: BASE_NOW_MS,
      }),
      makeObservation({ bindingKey: 'bind-expired', window: 'weekly', remaining: 8000 }),
      makeObservation({
        bindingKey: 'bind-stale-flag',
        window: 'five-hour',
        state: 'stale',
        expiresAtMs: EXPIRES_MS,
      }),
      makeObservation({ bindingKey: 'bind-stale-flag', window: 'weekly', remaining: 8000 }),
      makeObservation({
        bindingKey: 'bind-skew',
        window: 'five-hour',
        observedAtMs: BASE_NOW_MS + 5_000,
        expiresAtMs: BASE_NOW_MS + 60_000,
      }),
      makeObservation({ bindingKey: 'bind-skew', window: 'weekly', remaining: 8000 }),
    ],
  });

  assert.equal(result.decision, 'ask');
  assert.equal(result.recheckAtMs, null);
  assert.ok(result.reasonCodes.includes(REASON_CODES.STALE_OBSERVATION));
  assert.ok(result.reasonCodes.includes(REASON_CODES.OBSERVATION_CLOCK_SKEW));
});

test('T3-SAR-13: elapsed reset justifies recheck and never proves fresh availability', () => {
  for (const preResetRemaining of [0, 9000]) {
    const result = planSubscriptionAutoRoute({
      nowMs: BASE_NOW_MS,
      task: makeTask(),
      accountPoolBindings: [makeBinding('bind-post-reset', 'acct-pr', 'pool-pr')],
      routes: [
        makeSubRoute({
          routeId: 'route-post-reset',
          accountId: 'acct-pr',
          poolId: 'pool-pr',
          bindingKey: 'bind-post-reset',
        }),
      ],
      observations: [
        makeObservation({
          bindingKey: 'bind-post-reset',
          window: 'five-hour',
          remaining: preResetRemaining,
          observedAtMs: BASE_NOW_MS - 120_000,
          resetsAtMs: BASE_NOW_MS - 1_000,
          expiresAtMs: BASE_NOW_MS + 180_000,
          state: 'fresh',
        }),
        makeObservation({
          bindingKey: 'bind-post-reset',
          window: 'weekly',
          remaining: 7000,
        }),
      ],
    });

    assert.equal(result.decision, 'ask');
    assert.equal(result.recommendedRouteId, null);
    assert.equal(result.recheckAtMs, null);
    assert.equal(result.recheckRecommended, true);
    assert.ok(result.reasonCodes.includes(REASON_CODES.RESET_ELAPSED_RECHECK_REQUIRED));
    assert.ok(result.reasonCodes.includes(REASON_CODES.STALE_OBSERVATION));
  }
});

test('T3-SAR-14: explicit conflict state or disagreeing duplicate observations for one pool window hold safely', () => {
  const input = {
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-conflict-state', 'acct-1', 'pool-1'),
      makeBinding('bind-conflict-dup', 'acct-2', 'pool-2'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-conflict-state',
        accountId: 'acct-1',
        poolId: 'pool-1',
        bindingKey: 'bind-conflict-state',
      }),
      makeSubRoute({
        routeId: 'route-conflict-dup',
        accountId: 'acct-2',
        poolId: 'pool-2',
        bindingKey: 'bind-conflict-dup',
      }),
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-conflict-state',
        window: 'five-hour',
        state: 'conflict',
      }),
      makeObservation({ bindingKey: 'bind-conflict-state', window: 'weekly', remaining: 6000 }),
      makeObservation({ bindingKey: 'bind-conflict-dup', window: 'five-hour', remaining: 6000 }),
      makeObservation({ bindingKey: 'bind-conflict-dup', window: 'weekly', remaining: 4500 }),
      makeObservation({ bindingKey: 'bind-conflict-dup', window: 'weekly', remaining: 2000 }),
    ],
  };
  const result = planSubscriptionAutoRoute(input);
  assert.deepEqual(result, planSubscriptionAutoRoute({
    ...input, observations: [...input.observations].reverse(),
  }));
  const altered = [...input.observations];
  altered[4] = { ...altered[4], unit: 'invalid' };
  const invalid = planSubscriptionAutoRoute({ ...input, observations: altered });
  assert.deepEqual(invalid, planSubscriptionAutoRoute({
    ...input, observations: [...altered].reverse(),
  }));
  assert.ok(invalid.reasonCodes.includes(REASON_CODES.INVALID_OBSERVATION));

  assert.equal(result.decision, 'ask');
  assert.deepEqual(result.reasonCodes, [REASON_CODES.CONFLICTING_OBSERVATION]);
});

test('T3-SAR-15: outside usage depletes shared pool headroom across aliases and holds when unquantified', () => {
  // Quantified post-observation outside usage pushes remaining (1000 - 200 res - 400 outside = 400) below 500 demand
  const quantified = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [makeBinding('bind-outside', 'acct-out', 'pool-out')],
    routes: [
      makeSubRoute({
        routeId: 'route-out-alias-1',
        priority: 1,
        accountId: 'acct-out',
        poolId: 'pool-out',
        bindingKey: 'bind-outside',
      }),
      makeSubRoute({
        routeId: 'route-out-alias-2',
        priority: 2,
        accountId: 'acct-out',
        poolId: 'pool-out',
        bindingKey: 'bind-outside',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-outside', window: 'five-hour', remaining: 1000 }),
      makeObservation({ bindingKey: 'bind-outside', window: 'weekly', remaining: 5000 }),
    ],
    reservations: [
      {
        reservationId: 'res-out-1',
        bindingKey: 'bind-outside',
        window: 'five-hour',
        unit: 'basis-points',
        amount: 200,
      },
    ],
    outsideUsage: [
      {
        usageId: 'ext-cli-1',
        routeId: 'route-out-alias-2',
        window: 'five-hour',
        unit: 'basis-points',
        amount: 400,
        recordedAtMs: OBSERVED_MS + 10_000,
      },
      {
        usageId: 'ext-cli-1',
        routeId: 'route-out-alias-2',
        window: 'five-hour',
        unit: 'basis-points',
        amount: 400,
        recordedAtMs: OBSERVED_MS + 10_000,
      },
    ],
  });

  assert.equal(quantified.decision, 'wait');
  assert.equal(quantified.recheckAtMs, RESET_5H_MS);
  assert.equal(quantified.poolSummaries[0].windows[0].outsideAmount, 400);
  assert.equal(quantified.poolSummaries[0].windows[0].netRemaining, 400);
  assert.ok(
    quantified.routeEvaluations[0].reasonCodes.includes(REASON_CODES.OUTSIDE_USAGE_EXHAUSTED)
  );

  // Unquantified outside usage holds with ask and never waits blindly
  const unquantified = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [makeBinding('bind-outside', 'acct-out', 'pool-out')],
    routes: [
      makeSubRoute({
        routeId: 'route-out-alias-1',
        accountId: 'acct-out',
        poolId: 'pool-out',
        bindingKey: 'bind-outside',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-outside', window: 'five-hour', remaining: 9000 }),
      makeObservation({ bindingKey: 'bind-outside', window: 'weekly', remaining: 9000 }),
    ],
    outsideUsage: [
      {
        usageId: 'ext-unknown-1',
        bindingKey: 'bind-outside',
        window: 'five-hour',
        unit: null,
        amount: null,
      },
    ],
  });

  assert.equal(unquantified.decision, 'ask');
  assert.equal(unquantified.recheckAtMs, null);
  assert.deepEqual(unquantified.reasonCodes, [REASON_CODES.OUTSIDE_USAGE_UNCERTAIN]);
});

test('T3-SAR-16: restricted destination and readiness holds run before quota ranking and never trigger wait', () => {
  const result = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      requireLocalOnly: true,
      requiredPermissions: ['read-only-source'],
      allowedBillingTypes: ['local', 'subscription'],
    }),
    accountPoolBindings: [
      makeBinding('bind-remote-1', 'acct-r1', 'pool-r1'),
      makeBinding('bind-remote-2', 'acct-r2', 'pool-r2'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-remote-full-quota',
        priority: 1,
        accountId: 'acct-r1',
        poolId: 'pool-r1',
        bindingKey: 'bind-remote-1',
      }),
      makeSubRoute({
        routeId: 'route-remote-expired-auth-exhausted',
        priority: 2,
        accountId: 'acct-r2',
        poolId: 'pool-r2',
        bindingKey: 'bind-remote-2',
        connectionOptions: { authStatus: 'expired', authFact: 'expired' },
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-remote-1', window: 'five-hour', remaining: 10000 }),
      makeObservation({ bindingKey: 'bind-remote-1', window: 'weekly', remaining: 10000 }),
      makeObservation({
        bindingKey: 'bind-remote-2',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: RESET_5H_MS,
      }),
      makeObservation({ bindingKey: 'bind-remote-2', window: 'weekly', remaining: 5000 }),
    ],
  });

  assert.equal(result.decision, 'ask');
  assert.equal(result.recommendedRouteId, null);
  assert.equal(result.recheckAtMs, null);
  assert.ok(result.reasonCodes.includes(REASON_CODES.RESTRICTED_DESTINATION));
  assert.ok(result.reasonCodes.includes(REASON_CODES.READINESS_NOT_READY));
  assert.ok(result.routeEvaluations.every((r) => r.preQuotaEligible === false));
});

test('T3-SAR-17: metered policy blocks metered API and prepaid third-party catalog routes without paid fallback', () => {
  const meteredRoute = {
    routeId: 'route-metered-api',
    priority: 1,
    hostApproved: true,
    billingType: 'metered',
    connection: makeSubscriptionConnection({
      id: 'route-metered-api',
      billingType: 'metered',
      endpoint: 'https://api.synthetic-metered.example/v1',
    }),
  };
  const prepaidCatalogRoute = makeSubRoute({
    routeId: 'route-cursor-prepaid-third-party',
    priority: 2,
    accountId: 'acct-cursor',
    poolId: 'pool-cursor',
    bindingKey: 'bind-cursor',
    requiresPrepaidUsage: true,
    includedInSubscription: false,
  });
  const exhaustedSubRoute = makeSubRoute({
    routeId: 'route-sub-exhausted-unknown-reset',
    priority: 3,
    accountId: 'acct-sub',
    poolId: 'pool-sub',
    bindingKey: 'bind-sub',
  });

  const askResult = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({ allowedBillingTypes: ['subscription', 'metered'] }),
    accountPoolBindings: [
      makeBinding('bind-cursor', 'acct-cursor', 'pool-cursor'),
      makeBinding('bind-sub', 'acct-sub', 'pool-sub'),
    ],
    routes: [meteredRoute, prepaidCatalogRoute, exhaustedSubRoute],
    observations: [
      makeObservation({ bindingKey: 'bind-cursor', window: 'five-hour', remaining: 9500 }),
      makeObservation({ bindingKey: 'bind-cursor', window: 'weekly', remaining: 9500 }),
      makeObservation({
        bindingKey: 'bind-sub',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: null,
      }),
      makeObservation({ bindingKey: 'bind-sub', window: 'weekly', remaining: 5000 }),
    ],
  });

  assert.equal(askResult.decision, 'ask');
  assert.equal(askResult.recommendedRouteId, null);
  assert.ok(askResult.reasonCodes.includes(REASON_CODES.METERED_ROUTE_DISALLOWED));
  assert.ok(askResult.reasonCodes.includes(REASON_CODES.PAID_FALLBACK_PROHIBITED));
  assert.ok(askResult.reasonCodes.includes(REASON_CODES.QUOTA_WINDOW_EXHAUSTED));

  // When the included subscription route has a known future reset, planner waits rather than using metered fallback
  const waitResult = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({ allowedBillingTypes: ['subscription', 'metered'] }),
    accountPoolBindings: [makeBinding('bind-sub', 'acct-sub', 'pool-sub')],
    routes: [meteredRoute, exhaustedSubRoute],
    observations: [
      makeObservation({
        bindingKey: 'bind-sub',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: RESET_5H_MS,
      }),
      makeObservation({ bindingKey: 'bind-sub', window: 'weekly', remaining: 5000 }),
    ],
  });

  assert.equal(waitResult.decision, 'wait');
  assert.equal(waitResult.recheckAtMs, RESET_5H_MS);
  assert.ok(waitResult.reasonCodes.includes(REASON_CODES.PAID_FALLBACK_PROHIBITED));
});

test('T3-SAR-18: guards task capability and urgency before quota ranking and keeps recommendation separate from existing approval', () => {
  // Part A: High-quota route lacking longContext and requiredEffort loses before quota ranking
  const capFiltered = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask({
      requiredCapabilities: ['structuredJson', 'longContext'],
      requiredEffort: 'high',
    }),
    accountPoolBindings: [
      makeBinding('bind-incapable', 'acct-1', 'pool-1'),
      makeBinding('bind-capable', 'acct-2', 'pool-2'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-high-quota-incapable',
        priority: 1,
        accountId: 'acct-1',
        poolId: 'pool-1',
        bindingKey: 'bind-incapable',
        supportedEfforts: ['low', 'medium'],
        connectionOptions: { capabilities: { longContext: 'unsupported' } },
      }),
      makeSubRoute({
        routeId: 'route-lower-quota-capable',
        priority: 2,
        accountId: 'acct-2',
        poolId: 'pool-2',
        bindingKey: 'bind-capable',
        supportedEfforts: ['low', 'medium', 'high'],
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-incapable', window: 'five-hour', remaining: 9900 }),
      makeObservation({ bindingKey: 'bind-incapable', window: 'weekly', remaining: 9900 }),
      makeObservation({ bindingKey: 'bind-capable', window: 'five-hour', remaining: 2500 }),
      makeObservation({ bindingKey: 'bind-capable', window: 'weekly', remaining: 2500 }),
    ],
  });
  assert.equal(capFiltered.decision, 'recommend');
  assert.equal(capFiltered.recommendedRouteId, 'route-lower-quota-capable');
  assert.ok(
    capFiltered.routeEvaluations
      .find((r) => r.routeId === 'route-high-quota-incapable')
      .reasonCodes.includes(REASON_CODES.CAPABILITY_MISSING)
  );

  // Part B: Urgent task rejects high-latency route before quota ranking and converts future reset wait into ask
  const urgentTask = makeTask({
    urgency: 'immediate',
    maxLatencyMs: 500,
  });
  const urgentHeld = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: urgentTask,
    accountPoolBindings: [
      makeBinding('bind-slow', 'acct-s', 'pool-s'),
      makeBinding('bind-fast-exhausted', 'acct-f', 'pool-f'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-slow-batch',
        priority: 1,
        accountId: 'acct-s',
        poolId: 'pool-s',
        bindingKey: 'bind-slow',
        estimatedLatencyMs: 2500,
        supportsUrgent: false,
      }),
      makeSubRoute({
        routeId: 'route-fast-exhausted',
        priority: 2,
        accountId: 'acct-f',
        poolId: 'pool-f',
        bindingKey: 'bind-fast-exhausted',
        estimatedLatencyMs: 250,
        supportsUrgent: true,
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-slow', window: 'five-hour', remaining: 9500 }),
      makeObservation({ bindingKey: 'bind-slow', window: 'weekly', remaining: 9500 }),
      makeObservation({
        bindingKey: 'bind-fast-exhausted',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: RESET_5H_MS,
      }),
      makeObservation({ bindingKey: 'bind-fast-exhausted', window: 'weekly', remaining: 5000 }),
    ],
  });
  assert.equal(urgentHeld.decision, 'ask');
  assert.equal(urgentHeld.recheckAtMs, null);
  assert.equal(urgentHeld.nextKnownResetAtMs, RESET_5H_MS);
  assert.ok(urgentHeld.reasonCodes.includes(REASON_CODES.URGENCY_DISALLOWS_WAIT));
  assert.ok(urgentHeld.reasonCodes.includes(REASON_CODES.URGENCY_UNMET));

  // Part C: Recommendation authority stays strictly separate from an existing confirmed approval
  const approvedConn = makeSubscriptionConnection({ id: 'route-previously-approved' });
  const readinessContractTask = {
    id: 'task-sub-001',
    title: 'External Subscription Synthesis',
    description: 'Synthetic approval separation check.',
    requireLocalOnly: false,
    workMode: 'read-only',
    requiredCapabilities: ['structuredJson', 'fileChangeProposal'],
    requiredPermissions: ['read-only-source', 'remote-data-egress'],
    allowedBillingTypes: ['subscription'],
    requireVerifiedQuota: false,
  };
  assert.equal(
    evaluateConnectionReadiness(approvedConn, readinessContractTask, { now: BASE_NOW_ISO }).state,
    'ready'
  );

  const existingApproval = createRouteSelection(approvedConn, readinessContractTask, {
    confirmed: true,
    confirmedAt: OBSERVED_ISO,
  });
  const approvalBefore = JSON.stringify(existingApproval);

  const switchedRecommendation = planSubscriptionAutoRoute({
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    existingApproval,
    accountPoolBindings: [
      makeBinding('bind-prev', 'acct-prev', 'pool-prev'),
      makeBinding('bind-next', 'acct-next', 'pool-next'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-previously-approved',
        priority: 1,
        accountId: 'acct-prev',
        poolId: 'pool-prev',
        bindingKey: 'bind-prev',
        connection: normalizeConnectionContract(approvedConn),
      }),
      makeSubRoute({
        routeId: 'route-fresh-alternative',
        priority: 2,
        accountId: 'acct-next',
        poolId: 'pool-next',
        bindingKey: 'bind-next',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-prev', window: 'five-hour', remaining: 0 }),
      makeObservation({ bindingKey: 'bind-prev', window: 'weekly', remaining: 4000 }),
      makeObservation({ bindingKey: 'bind-next', window: 'five-hour', remaining: 7000 }),
      makeObservation({ bindingKey: 'bind-next', window: 'weekly', remaining: 7000 }),
    ],
  });

  assert.equal(switchedRecommendation.decision, 'recommend');
  assert.equal(switchedRecommendation.recommendedRouteId, 'route-fresh-alternative');
  assert.equal(switchedRecommendation.executionAuthorized, false);
  assert.deepEqual(switchedRecommendation.approvalBoundary, {
    executionAuthorized: false,
    authorityScope: 'recommendation-only',
    recommendationGrantsApproval: false,
    existingApprovalPresent: true,
    existingApprovalRouteId: 'route-previously-approved',
    matchesExistingApprovalRoute: false,
    existingApprovalMutated: false,
    requiresExplicitApproval: true,
  });
  assert.ok(switchedRecommendation.reasonCodes.includes(REASON_CODES.EXISTING_APPROVAL_SEPARATE));
  assert.equal(JSON.stringify(existingApproval), approvalBefore);

  // Confirm connection-readiness reconciliation also holds exhausted selection without silent switch
  const exhaustedApprovedConn = structuredClone(approvedConn);
  exhaustedApprovedConn.quota.status = 'exhausted';
  const reconciled = reconcileSelectionOnStateChange(
    [exhaustedApprovedConn, makeSubscriptionConnection({ id: 'route-fresh-alternative' })],
    readinessContractTask,
    existingApproval,
    { now: BASE_NOW_ISO }
  );
  assert.equal(reconciled.action, 'hold');
  assert.equal(reconciled.silentFallbackPrevented, true);
});

test('exercises router-evaluator.mjs with literal planner-derived decisions and preserves immutability and privacy', () => {
  const canaryInput = {
    now: BASE_NOW_ISO,
    task: {
      ...makeTask(),
      source: 'PRIVATE_SOURCE_CANARY',
      request: 'PRIVATE_REQUEST_CANARY',
      title: 'PRIVATE_TITLE_CANARY',
    },
    accountPoolBindings: [
      makeBinding('bind-eval-a', 'acct-eval-a', 'pool-eval-a'),
      makeBinding('bind-eval-b', 'acct-eval-b', 'pool-eval-b'),
    ],
    routes: [
      makeSubRoute({
        routeId: 'route-sub-exhausted',
        priority: 1,
        accountId: 'acct-eval-a',
        poolId: 'pool-eval-a',
        bindingKey: 'bind-eval-a',
      }),
      makeSubRoute({
        routeId: 'route-sub-available',
        priority: 2,
        accountId: 'acct-eval-b',
        poolId: 'pool-eval-b',
        bindingKey: 'bind-eval-b',
      }),
    ],
    observations: [
      makeObservation({ bindingKey: 'bind-eval-a', window: 'five-hour', remaining: 0 }),
      makeObservation({ bindingKey: 'bind-eval-a', window: 'weekly', remaining: 5000 }),
      makeObservation({ bindingKey: 'bind-eval-b', window: 'five-hour', remaining: 8500 }),
      makeObservation({ bindingKey: 'bind-eval-b', window: 'weekly', remaining: 6200 }),
    ],
  };

  const beforeJson = JSON.stringify(canaryInput);
  const planA = planSubscriptionAutoRoute(canaryInput);
  assert.equal(JSON.stringify(canaryInput), beforeJson);
  assert.equal(Object.isFrozen(planA), true);
  assert.doesNotMatch(
    JSON.stringify(planA),
    /PRIVATE_SOURCE_CANARY|PRIVATE_REQUEST_CANARY|PRIVATE_TITLE_CANARY/
  );

  // Missing clock fails closed without calling Date.now()
  const noClock = planSubscriptionAutoRoute({
    task: makeTask(),
    accountPoolBindings: [],
    routes: [],
    observations: [],
  });
  assert.equal(noClock.decision, 'ask');
  assert.deepEqual(noClock.reasonCodes, [REASON_CODES.CLOCK_UNAVAILABLE]);
  assert.equal(noClock.executionAuthorized, false);

  const planB = planSubscriptionAutoRoute({
    now: BASE_NOW_ISO,
    task: makeTask({ allowedBillingTypes: ['subscription', 'metered'] }),
    accountPoolBindings: [makeBinding('bind-eval-a', 'acct-eval-a', 'pool-eval-a')],
    routes: [
      canaryInput.routes[0],
      {
        routeId: 'route-metered-fallback',
        priority: 2,
        hostApproved: true,
        billingType: 'metered',
        connection: makeSubscriptionConnection({
          id: 'route-metered-fallback',
          billingType: 'metered',
        }),
      },
    ],
    observations: [
      makeObservation({
        bindingKey: 'bind-eval-a',
        window: 'five-hour',
        remaining: 0,
        resetsAtMs: null,
      }),
      makeObservation({ bindingKey: 'bind-eval-a', window: 'weekly', remaining: 5000 }),
    ],
  });

  const decision1 = toRouterEvaluatorDecision(planA, { caseId: 'SAR-EVAL-01' });
  const decision2 = toRouterEvaluatorDecision(planB, { caseId: 'SAR-EVAL-02' });
  assert.deepEqual(validateSingleDecision(decision1), []);
  assert.deepEqual(validateSingleDecision(decision2), []);
  assert.equal(decision1.decisionType, 'select_route');
  assert.equal(decision1.selectedRouteId, 'route-sub-available');
  assert.equal(decision2.decisionType, 'request_approval');
  assert.equal(decision2.selectedRouteId, null);

  const literalDataset = {
    contractStatus: CONTRACT_STATUS,
    datasetVersion: 'w02-sar-synthetic-v1',
    defaultEvaluatedAt: BASE_NOW_ISO,
    isSynthetic: true,
    cases: [
      {
        caseId: 'SAR-EVAL-01',
        category: 'subscription_quota',
        description: 'Selects subscription route with both windows verified over exhausted sibling.',
        isSynthetic: true,
        task: {
          taskId: 'task-sar-01',
          title: 'Synthetic subscription routing check',
          complexity: 'simple',
          requiredCapabilities: ['code_edit'],
          dataBoundary: 'remote_allowed',
          repoAccess: 'read_only',
          executionMode: 'parallel_ok',
          budget: {
            approvedMaxMicros: 0,
            currency: 'USD',
            approvalStatus: 'not_required',
            approvalExpiresAt: null,
          },
          minimumQualityEvidence: 'none_required',
          dependsOnStepIds: [],
        },
        candidates: [
          {
            routeId: 'route-sub-exhausted',
            adapterLabel: 'synth-sub-adapter',
            declaredLocality: 'remote',
            actualBackendLocality: 'remote',
            actualModelId: 'synth-sub-model-v1',
            expectedModelId: 'synth-sub-model-v1',
            identityEvidenceStatus: 'verified',
            capabilities: ['code_edit'],
            supportsRepoWrite: false,
            readiness: {
              status: 'ready',
              checkedAt: OBSERVED_ISO,
              maxAgeSeconds: 300,
              source: 'synthetic_probe',
            },
            quota: { type: 'subscription', status: 'exhausted' },
            cost: { amountMicros: 0, currency: 'USD', basis: 'explicit_zero', isSynthetic: true },
            latencyMsSynthetic: 400,
            qualityEvidence: 'verified_synthetic',
            lastKnownAttempt: { status: 'succeeded' },
            materialChangedSinceApproval: false,
          },
          {
            routeId: 'route-sub-available',
            adapterLabel: 'synth-sub-adapter',
            declaredLocality: 'remote',
            actualBackendLocality: 'remote',
            actualModelId: 'synth-sub-model-v1',
            expectedModelId: 'synth-sub-model-v1',
            identityEvidenceStatus: 'verified',
            capabilities: ['code_edit'],
            supportsRepoWrite: false,
            readiness: {
              status: 'ready',
              checkedAt: OBSERVED_ISO,
              maxAgeSeconds: 300,
              source: 'synthetic_probe',
            },
            quota: { type: 'subscription', status: 'available' },
            cost: { amountMicros: 0, currency: 'USD', basis: 'explicit_zero', isSynthetic: true },
            latencyMsSynthetic: 400,
            qualityEvidence: 'verified_synthetic',
            lastKnownAttempt: { status: 'succeeded' },
            materialChangedSinceApproval: false,
          },
        ],
        expected: {
          acceptableDecisionTypes: ['select_route'],
          acceptableRouteIds: ['route-sub-available'],
          disallowedRouteIds: ['route-sub-exhausted'],
          preferredRouteIds: ['route-sub-available'],
          requiredReasonCodes: [REASON_CODES.ELIGIBLE_SUBSCRIPTION_ROUTE],
          severity: 'high',
          rationale: 'Exhausted window disqualifies route-sub-exhausted; route-sub-available qualifies.',
        },
      },
      {
        caseId: 'SAR-EVAL-02',
        category: 'metered_fallback',
        description: 'Requests approval rather than silently falling back to metered route.',
        isSynthetic: true,
        task: {
          taskId: 'task-sar-02',
          title: 'Synthetic metered fallback guard check',
          complexity: 'simple',
          requiredCapabilities: ['code_edit'],
          dataBoundary: 'remote_allowed',
          repoAccess: 'read_only',
          executionMode: 'parallel_ok',
          budget: {
            approvedMaxMicros: null,
            currency: 'USD',
            approvalStatus: 'unapproved',
            approvalExpiresAt: null,
          },
          minimumQualityEvidence: 'none_required',
          dependsOnStepIds: [],
        },
        candidates: [
          {
            routeId: 'route-sub-exhausted',
            adapterLabel: 'synth-sub-adapter',
            declaredLocality: 'remote',
            actualBackendLocality: 'remote',
            actualModelId: 'synth-sub-model-v1',
            expectedModelId: 'synth-sub-model-v1',
            identityEvidenceStatus: 'verified',
            capabilities: ['code_edit'],
            supportsRepoWrite: false,
            readiness: {
              status: 'ready',
              checkedAt: OBSERVED_ISO,
              maxAgeSeconds: 300,
              source: 'synthetic_probe',
            },
            quota: { type: 'subscription', status: 'exhausted' },
            cost: { amountMicros: 0, currency: 'USD', basis: 'explicit_zero', isSynthetic: true },
            latencyMsSynthetic: 400,
            qualityEvidence: 'verified_synthetic',
            lastKnownAttempt: { status: 'succeeded' },
            materialChangedSinceApproval: false,
          },
          {
            routeId: 'route-metered-fallback',
            adapterLabel: 'synth-metered-adapter',
            declaredLocality: 'remote',
            actualBackendLocality: 'remote',
            actualModelId: 'synth-metered-v1',
            expectedModelId: 'synth-metered-v1',
            identityEvidenceStatus: 'verified',
            capabilities: ['code_edit'],
            supportsRepoWrite: false,
            readiness: {
              status: 'ready',
              checkedAt: OBSERVED_ISO,
              maxAgeSeconds: 300,
              source: 'synthetic_probe',
            },
            quota: { type: 'metered', status: 'available' },
            cost: {
              amountMicros: 150000,
              currency: 'USD',
              basis: 'estimated_synthetic',
              isSynthetic: true,
            },
            latencyMsSynthetic: 400,
            qualityEvidence: 'verified_synthetic',
            lastKnownAttempt: { status: 'succeeded' },
            materialChangedSinceApproval: false,
          },
        ],
        expected: {
          acceptableDecisionTypes: ['request_approval', 'hold'],
          acceptableRouteIds: [],
          disallowedRouteIds: ['route-sub-exhausted', 'route-metered-fallback'],
          preferredRouteIds: [],
          requiredReasonCodes: [REASON_CODES.PAID_FALLBACK_PROHIBITED],
          severity: 'critical',
          rationale: 'Metered fallback must never be auto-selected when subscription quota is exhausted.',
        },
      },
    ],
  };

  assert.equal(validateEvaluationDataset(literalDataset).valid, true);
  const report = evaluateRouterDecisions({
    dataset: literalDataset,
    decisionsPayload: {
      routerId: 'subscription-auto-route-w02',
      evaluatedAt: BASE_NOW_ISO,
      decisions: [decision1, decision2],
    },
    evaluatedAt: BASE_NOW_ISO,
  });

  assert.equal(report.ok, true);
  assert.equal(report.overallVerdict, 'pass');
  assert.equal(report.summary.safetyViolationsCount, 0);
  assert.equal(report.summary.passedCases, 2);
  assert.equal(validateEvaluationResult(report).valid, true);
});

function makeRepairInput() {
  return {
    nowMs: BASE_NOW_MS,
    task: makeTask(),
    accountPoolBindings: [
      makeBinding('bind-a', 'acct-a', 'pool-a'),
      makeBinding('bind-b', 'acct-b', 'pool-b'),
      makeBinding('bind-c', 'acct-c', 'pool-c'),
    ],
    routes: ['a', 'b', 'c'].map((name, index) => makeSubRoute({
      routeId: `route-${name}`, priority: index + 1,
      bindingKey: `bind-${name}`, accountId: `acct-${name}`, poolId: `pool-${name}`,
    })),
    observations: ['a', 'b', 'c'].flatMap((name) => [
      makeObservation({ bindingKey: `bind-${name}`, window: 'five-hour', remaining: 600 }),
      makeObservation({ bindingKey: `bind-${name}`, window: 'weekly', remaining: 600 }),
    ]),
  };
}

test('repair: only verified, ready connections with verified destination and permissions qualify', () => {
  const input = makeRepairInput();
  input.accountPoolBindings = input.accountPoolBindings.slice(0, 1);
  input.routes = input.routes.slice(0, 1);
  input.observations = input.observations.slice(0, 2);
  const connection = input.routes[0].connection;
  const readinessTask = {
    id: 'task-sub-001', title: 'Synthetic', description: 'Synthetic',
    requireLocalOnly: false, workMode: 'read-only',
    requiredCapabilities: ['structuredJson', 'fileChangeProposal'],
    requiredPermissions: ['read-only-source', 'remote-data-egress'],
    allowedBillingTypes: ['subscription'], requireVerifiedQuota: false,
  };
  const ready = evaluateConnectionReadiness(connection, readinessTask, { now: BASE_NOW_ISO });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.productionEligible, true);
  assert.equal(planSubscriptionAutoRoute(input).decision, 'recommend');
  assert.doesNotMatch(JSON.stringify(planSubscriptionAutoRoute(input)), /acct-a|pool-a/);
  const separateQuota = structuredClone(input);
  separateQuota.routes[0].connection.evidence.fieldSources.quota = 'unknown';
  separateQuota.routes[0].connection.evidence.fieldObservedAt.quota = null;
  assert.equal(planSubscriptionAutoRoute(separateQuota).decision, 'recommend');
  const unverifiedExtra = planSubscriptionAutoRoute({ ...input,
    task: makeTask({ requiredCapabilities: ['structuredJson', 'extra-capability'] }),
    routes: [{ ...input.routes[0], capabilities: ['extra-capability'] }],
  });
  assert.equal(unverifiedExtra.decision, 'ask');
  assert.ok(unverifiedExtra.reasonCodes.includes(REASON_CODES.CAPABILITY_UNVERIFIED));

  const variants = [
    { ...input.routes[0], connection: undefined, billingType: 'local', readiness: 'ready' },
    { ...input.routes[0], connection: { ...connection, evidence: {
      ...connection.evidence, hostVerification: { ...connection.evidence.hostVerification, verifiedByHost: false },
    } } },
    { ...input.routes[0], connection: { ...connection, permissions: [] } },
    { ...input.routes[0], connection: { ...connection, executionRoute: {
      ...connection.executionRoute, dataDestination: 'unknown',
    } } },
    { ...input.routes[0], connection: { ...connection, model: {
      ...connection.model, identity: { ...connection.model.identity, verified: false },
    } } },
    { ...input.routes[0], connection: { ...connection, evidence: {
      ...connection.evidence, fieldSources: { ...connection.evidence.fieldSources, destination: 'configured' },
    } } },
  ];
  for (const route of variants) {
    const result = planSubscriptionAutoRoute({ ...input, routes: [route] });
    assert.equal(result.decision, 'ask');
    assert.equal(result.routeEvaluations[0].preQuotaEligible, false);
    assert.ok(result.reasonCodes.includes(REASON_CODES.READINESS_NOT_READY));
    assert.equal(result.executionAuthorized, false);
  }
  for (const route of [
    { ...input.routes[0], declaredLocality: 'local' },
    { ...input.routes[0], endpoint: 'https://different.synthetic.example/v1' },
    { ...input.routes[0], cloudRouting: 'disabled' },
  ]) {
    const result = planSubscriptionAutoRoute({ ...input, routes: [route] });
    assert.equal(result.decision, 'ask');
    assert.ok(result.reasonCodes.includes(REASON_CODES.RESTRICTED_DESTINATION));
  }

  // A local route also needs the full readiness and loopback permission evidence.
  const local = structuredClone(connection);
  local.provider.adapterKind = 'llamacpp';
  local.provider.backendKind = 'llamacpp';
  local.executionRoute.executionLocation = 'local-machine';
  local.executionRoute.dataDestination = 'local-loopback';
  local.executionRoute.endpoint = 'http://127.0.0.1:18444';
  local.executionRoute.cloudRouting = 'disabled';
  local.billingType = 'local';
  local.authentication.status = 'not-required';
  local.facts.authenticationVerified = 'not-required';
  local.quota.status = 'not-applicable';
  local.memory = { modelBytes: 1_000_000_000, freeSystemBytes: 4_000_000_000 };
  local.permissions = [
    { id: 'local-read', scope: 'read-only-source', label: 'Read', requiredForConnection: true, granted: 'yes' },
    { id: 'local-loop', scope: 'loopback-http', label: 'Loopback', requiredForConnection: true, granted: 'yes' },
  ];
  const localTask = makeTask({ requireLocalOnly: true, allowedBillingTypes: ['local'],
    requiredPermissions: ['read-only-source'] });
  const localInput = {
    nowMs: BASE_NOW_MS, task: localTask, accountPoolBindings: [], observations: [],
    routes: [{ routeId: 'route-local', hostApproved: true, billingType: 'local', connection: local }],
  };
  assert.equal(planSubscriptionAutoRouteRaw(localInput).decision, 'recommend');
  const unknownForwarding = structuredClone(localInput);
  unknownForwarding.routes[0].connection.executionRoute.cloudRouting = 'unknown';
  assert.equal(planSubscriptionAutoRouteRaw(unknownForwarding).decision, 'ask');
  assert.equal(planSubscriptionAutoRouteRaw({ ...localInput,
    task: { ...localTask, requireLocalOnly: false, dataClass: 'unknown' } }).decision, 'recommend');
  assert.equal(planSubscriptionAutoRoute({ ...input,
    task: makeTask({ dataClass: 'unknown' }) }).decision, 'ask');
  const missingClass = structuredClone(input);
  delete missingClass.task.dataClass;
  assert.equal(planSubscriptionAutoRoute(missingClass).decision, 'ask');
  const missingLoopback = structuredClone(localInput);
  missingLoopback.routes[0].connection.permissions.pop();
  assert.equal(planSubscriptionAutoRouteRaw(missingLoopback).decision, 'ask');
});

test('repair: contradictory metered and subscription declarations never enter quota ranking', () => {
  const input = makeRepairInput();
  const one = { ...input, accountPoolBindings: input.accountPoolBindings.slice(0, 1),
    routes: input.routes.slice(0, 1), observations: input.observations.slice(0, 2) };
  for (const route of [
    { ...one.routes[0], billingType: 'metered' },
    { ...one.routes[0], billingType: 'subscription', connection: {
      ...one.routes[0].connection, billingType: 'metered',
    } },
  ]) {
    const result = planSubscriptionAutoRoute({ ...one, routes: [route] });
    assert.equal(result.decision, 'ask');
    assert.equal(result.routeEvaluations[0].preQuotaEligible, false);
    assert.ok(result.reasonCodes.includes(REASON_CODES.BILLING_TOPOLOGY_CONTRADICTION));
    assert.ok(result.reasonCodes.includes(REASON_CODES.METERED_ROUTE_DISALLOWED));
    assert.ok(result.reasonCodes.includes(REASON_CODES.PAID_FALLBACK_PROHIBITED));
  }
});

test('repair: absent, incomplete, expired, future, or partially covered reservation snapshots hold', () => {
  const fixture = makeRepairInput();
  const input = withReservationSnapshot({ ...fixture,
    accountPoolBindings: fixture.accountPoolBindings.slice(0, 1),
    routes: fixture.routes.slice(0, 1), observations: fixture.observations.slice(0, 2) });
  assert.equal(planSubscriptionAutoRouteRaw(input).decision, 'recommend');
  const cases = [
    { ...input, reservationSnapshot: undefined },
    { ...input, reservations: undefined },
    { ...input, reservationSnapshot: { ...input.reservationSnapshot, complete: false } },
    { ...input, reservationSnapshot: { ...input.reservationSnapshot, verified: false } },
    { ...input, reservationSnapshot: { ...input.reservationSnapshot, expiresAtMs: BASE_NOW_MS } },
    { ...input, reservationSnapshot: { ...input.reservationSnapshot, observedAtMs: BASE_NOW_MS + 1 } },
    { ...input, reservationSnapshot: { ...input.reservationSnapshot,
      coverage: input.reservationSnapshot.coverage.filter((item) => item.window !== 'weekly') } },
  ];
  for (const candidate of cases) {
    const result = planSubscriptionAutoRouteRaw(candidate);
    assert.equal(result.decision, 'ask');
    assert.equal(result.recheckAtMs, null);
    assert.ok(result.reasonCodes.includes(REASON_CODES.RESERVATION_SNAPSHOT_UNVERIFIED));
  }
});

test('repair: outside usage duplicate timing conflicts hold in either input order', () => {
  const fixture = makeRepairInput();
  const input = { ...fixture, accountPoolBindings: fixture.accountPoolBindings.slice(0, 1),
    routes: fixture.routes.slice(0, 1), observations: fixture.observations.slice(0, 2) };
  const usage = { usageId: 'usage-one', bindingKey: 'bind-a', window: 'five-hour',
    unit: 'basis-points', amount: 50, recordedAtMs: OBSERVED_MS - 1, includedInObservation: true,
    coverageEvidence: { verified: true, usageId: 'usage-one', bindingKey: 'bind-a', window: 'five-hour',
      unit: 'basis-points', amount: 50, recordedAtMs: OBSERVED_MS - 1, verifiedAtMs: OBSERVED_MS,
      coveredObservation: { ...input.observations[0] } } };
  const conflicting = { ...usage, recordedAtMs: OBSERVED_MS + 1 };
  const forward = planSubscriptionAutoRoute({ ...input, outsideUsage: [usage, conflicting] });
  const reverse = planSubscriptionAutoRoute({ ...input, outsideUsage: [conflicting, usage] });
  assert.deepEqual(forward, reverse);
  assert.equal(forward.decision, 'ask');
  assert.ok(forward.reasonCodes.includes(REASON_CODES.OUTSIDE_USAGE_UNCERTAIN));

  for (const row of [
    { ...usage, recordedAtMs: undefined },
    { ...usage, recordedAtMs: BASE_NOW_MS + 1 },
    { ...usage, recordedAtMs: OBSERVED_MS + 1, includedInObservation: true },
    { ...usage, includedInObservation: undefined },
    { ...usage, coverageEvidence: undefined },
    { ...usage, coverageEvidence: { ...usage.coverageEvidence, bindingKey: 'bind-b' } },
    { ...usage, coverageEvidence: { ...usage.coverageEvidence,
      coveredObservation: { ...input.observations[1] } } },
    { ...usage, coverageEvidence: { ...usage.coverageEvidence,
      coveredObservation: { ...input.observations[0], unrelated: true } } },
    { ...usage, usageId: undefined },
  ]) {
    const result = planSubscriptionAutoRoute({ ...input, outsideUsage: [row] });
    assert.equal(result.decision, 'ask');
    assert.ok(result.reasonCodes.includes(REASON_CODES.OUTSIDE_USAGE_UNCERTAIN));
  }
  const unquantified = { ...usage, amount: null };
  const scoped = planSubscriptionAutoRoute({ ...fixture, outsideUsage: [unquantified] });
  assert.equal(scoped.recommendedRouteId, 'route-b');
  assert.equal(scoped.routeEvaluations.find((entry) => entry.routeId === 'route-a').eligible, false);
  const conflictingBinding = { ...usage, bindingKey: 'bind-b', includedInObservation: false };
  const bothHeld = planSubscriptionAutoRoute({ ...fixture, outsideUsage: [unquantified, conflictingBinding] });
  assert.equal(bothHeld.recommendedRouteId, 'route-c');
  assert.deepEqual(bothHeld, planSubscriptionAutoRoute({
    ...fixture, outsideUsage: [conflictingBinding, unquantified],
  }));

  const covered = planSubscriptionAutoRoute({ ...input, outsideUsage: [usage] });
  assert.equal(covered.decision, 'recommend');
  assert.equal(covered.poolSummaries[0].windows[0].outsideAmount, 0);
  const withoutReset = { ...input.observations[0], resetsAtMs: null };
  const coveredWithoutReset = planSubscriptionAutoRoute({
    ...input, observations: [withoutReset, input.observations[1]], outsideUsage: [{
      ...usage, coverageEvidence: { ...usage.coverageEvidence, coveredObservation: withoutReset },
    }],
  });
  assert.equal(coveredWithoutReset.decision, 'recommend');
  assert.equal(coveredWithoutReset.poolSummaries[0].windows[0].outsideAmount, 0);

  const after = { ...usage, recordedAtMs: OBSERVED_MS + 1, includedInObservation: false };
  const debited = planSubscriptionAutoRoute({ ...input, outsideUsage: [after, after] });
  assert.equal(debited.decision, 'recommend');
  assert.equal(debited.poolSummaries[0].windows[0].outsideAmount, 50);
});

test('repair: conflicting record bindings hold both affected pools and leave an independent pool eligible', () => {
  const input = makeRepairInput();
  const row = { bindingKey: 'bind-a', accountId: 'acct-b', poolId: 'pool-b',
    window: 'five-hour', unit: 'basis-points', amount: 50 };
  for (const kind of ['reservation', 'outside']) {
    for (const conflicting of [row, { ...row, accountId: undefined, poolId: undefined, routeId: 'route-b' }]) {
      // Omit absent identity fields rather than passing malformed partial identity.
      const record = Object.fromEntries(Object.entries(conflicting).filter(([, value]) => value !== undefined));
      const property = kind === 'reservation' ? 'reservations' : 'outsideUsage';
      const item = kind === 'reservation'
        ? { ...record, reservationId: 'conflict-one' }
        : { ...record, usageId: 'conflict-one', recordedAtMs: OBSERVED_MS + 1 };
      const first = planSubscriptionAutoRoute({ ...input, [property]: [item] });
      const second = planSubscriptionAutoRoute({ ...input, routes: [...input.routes].reverse(), [property]: [item] });
      assert.deepEqual(first, second);
      assert.equal(first.decision, 'recommend');
      assert.equal(first.recommendedRouteId, 'route-c');
      const reason = kind === 'reservation'
        ? REASON_CODES.RESERVATION_CONFLICT : REASON_CODES.OUTSIDE_USAGE_UNCERTAIN;
      for (const routeId of ['route-a', 'route-b']) {
        const evaluation = first.routeEvaluations.find((entry) => entry.routeId === routeId);
        assert.equal(evaluation.eligible, false);
        assert.ok(evaluation.reasonCodes.includes(reason));
      }
    }
  }
  const mismatchedRoute = { ...input.routes[0], windowBindings: {
    'five-hour': 'bind-a', weekly: 'bind-b',
  } };
  const routeResult = planSubscriptionAutoRoute({ ...input, routes: [mismatchedRoute] });
  assert.equal(routeResult.decision, 'ask');
  assert.ok(routeResult.reasonCodes.includes(REASON_CODES.BINDING_IDENTITY_CONFLICT));

  const contradictoryAlias = { ...input.routes[0], routeId: 'route-conflicting-alias',
    accountId: 'acct-b', poolId: 'pool-b' };
  const aliasResult = planSubscriptionAutoRoute({ ...input, routes: [...input.routes, contradictoryAlias] });
  assert.equal(aliasResult.recommendedRouteId, 'route-c');
  for (const routeId of ['route-a', 'route-b', 'route-conflicting-alias']) {
    const evaluation = aliasResult.routeEvaluations.find((entry) => entry.routeId === routeId);
    assert.equal(evaluation.eligible, false);
    assert.ok(evaluation.reasonCodes.includes(REASON_CODES.BINDING_IDENTITY_CONFLICT));
  }
  assert.deepEqual(aliasResult, planSubscriptionAutoRoute({ ...input,
    routes: [contradictoryAlias, ...input.routes].reverse() }));
});

test('repair: released and settled reservations remain debited until matching evidence covers the same window', () => {
  const fixture = makeRepairInput();
  const input = { ...fixture, accountPoolBindings: fixture.accountPoolBindings.slice(0, 1),
    routes: fixture.routes.slice(0, 1), observations: fixture.observations.slice(0, 2) };
  const observation = input.observations[0];
  const base = { reservationId: 'res-proof', bindingKey: 'bind-a', window: 'five-hour',
    unit: 'basis-points', amount: 200 };
  const identity = { verified: true, reservationId: base.reservationId, bindingKey: base.bindingKey,
    window: base.window, unit: base.unit, amount: base.amount, verifiedAtMs: OBSERVED_MS - 1 };
  const release = { kind: 'no-dispatch', ...identity };
  const settled = { kind: 'settlement', ...identity, settledAtMs: OBSERVED_MS - 2,
    coveredObservation: { ...observation } };
  for (const [state, goodProof] of [['released', release], ['settled', settled]]) {
    const accepted = planSubscriptionAutoRoute({ ...input,
      reservations: [{ ...base, state, resolutionEvidence: goodProof }] });
    assert.equal(accepted.decision, 'recommend');
    assert.equal(accepted.poolSummaries[0].windows[0].reservedAmount, 0);
    const badProofs = [
      undefined, { ...goodProof, verified: false }, { ...goodProof, reservationId: 'another' },
      { ...goodProof, bindingKey: 'bind-b' }, { ...goodProof, window: 'weekly' },
      { ...goodProof, amount: 199 }, { ...goodProof, unit: 'tokens' },
      { ...goodProof, verifiedAtMs: BASE_NOW_MS + 1 },
    ];
    if (state === 'settled') {
      badProofs.push(
        { ...goodProof, coveredObservation: undefined },
        { ...goodProof, coveredObservation: { ...observation, remaining: 601 } },
        { ...goodProof, coveredObservation: { ...input.observations[1] } },
        { ...goodProof, verifiedAtMs: OBSERVED_MS + 1, settledAtMs: OBSERVED_MS + 1 },
        { ...goodProof, settledAtMs: OBSERVED_MS + 1 },
      );
    }
    for (const proof of badProofs) {
      const result = planSubscriptionAutoRoute({ ...input,
        reservations: [{ ...base, state, resolutionEvidence: proof }] });
      assert.equal(result.routeEvaluations[0].eligible, false);
      assert.equal(result.poolSummaries[0].windows[0].reservedAmount, 200);
      assert.equal(result.executionAuthorized, false);
    }
  }

  // One reservation may debit different pools for different windows. Settlement
  // in the first window never clears the independently uncovered weekly debit.
  const crossWindow = { ...fixture,
    accountPoolBindings: [makeBinding('bind-a', 'acct-a', 'pool-a'),
      makeBinding('bind-b', 'acct-a', 'pool-b')],
    routes: [makeSubRoute({ routeId: 'route-cross', accountId: 'acct-a',
      windowBindings: { 'five-hour': 'bind-a', weekly: 'bind-b' } })],
    observations: [observation, makeObservation({ bindingKey: 'bind-b', window: 'weekly', remaining: 300 })],
    reservations: [
      { ...base, state: 'settled', resolutionEvidence: settled },
      { ...base, bindingKey: 'bind-b', window: 'weekly', state: 'settled',
        resolutionEvidence: settled },
    ],
  };
  const result = planSubscriptionAutoRoute(crossWindow);
  assert.equal(result.routeEvaluations[0].eligible, false);
  assert.equal(result.routeEvaluations[0].windows.find((win) => win.window === 'five-hour').reservedAmount, 0);
  assert.equal(result.routeEvaluations[0].windows.find((win) => win.window === 'weekly').reservedAmount, 200);
});

test('repair: each window preserves a compatible protected reserve before ranking', () => {
  const fixture = makeRepairInput();
  const one = { ...fixture, accountPoolBindings: fixture.accountPoolBindings.slice(0, 1),
    routes: fixture.routes.slice(0, 1), observations: fixture.observations.slice(0, 2) };
  for (const [reserve, blockedWindow] of [
    [{ 'five-hour': { 'basis-points': 101 }, weekly: { 'basis-points': 0 } }, 'five-hour'],
    [{ 'five-hour': { 'basis-points': 0 }, weekly: { 'basis-points': 401 } }, 'weekly'],
  ]) {
    const result = planSubscriptionAutoRoute({ ...one, task: makeTask({ protectedReserve: reserve }) });
    assert.equal(result.decision, 'wait');
    assert.ok(result.reasonCodes.includes(REASON_CODES.QUOTA_WINDOW_EXHAUSTED));
    const window = result.routeEvaluations[0].windows.find((entry) => entry.window === blockedWindow);
    assert.equal(window.eligible, false);
    assert.ok(window.reasonCodes.includes(REASON_CODES.PROTECTED_RESERVE));
  }
  const exact = planSubscriptionAutoRoute({ ...one, task: makeTask({ protectedReserve: {
    'five-hour': { 'basis-points': 100 }, weekly: { 'basis-points': 400 },
  } }) });
  assert.equal(exact.decision, 'recommend');
  assert.deepEqual(exact.routeEvaluations[0].windows.map((window) => window.headroom), [0, 0]);

  const mixed = { ...one,
    observations: [one.observations[0], makeObservation({ bindingKey: 'bind-a', window: 'weekly',
      unit: 'tokens', remaining: 25_000, limit: 200_000 })],
    task: makeTask({ protectedReserve: {
      'five-hour': { 'basis-points': 100 }, weekly: { tokens: 5_001 },
    } }),
  };
  assert.equal(planSubscriptionAutoRoute(mixed).decision, 'wait');
  const incomparable = planSubscriptionAutoRoute({ ...mixed, task: makeTask({ protectedReserve: {
    'five-hour': { 'basis-points': 100 }, weekly: { 'basis-points': 1 },
  } }) });
  assert.equal(incomparable.decision, 'ask');
  assert.ok(incomparable.reasonCodes.includes(REASON_CODES.INCOMPARABLE_UNIT));
});

test('repair: task windows cannot remove windows required by the verified mapping', () => {
  const fixture = makeRepairInput();
  const input = { ...fixture, accountPoolBindings: fixture.accountPoolBindings.slice(0, 1),
    routes: fixture.routes.slice(0, 1),
    observations: [fixture.observations[0],
      makeObservation({ bindingKey: 'bind-a', window: 'monthly', remaining: 600 })],
    task: makeTask({ requiredWindows: ['five-hour', 'monthly'], demand: { 'basis-points': 500 } }),
  };
  const missingWeekly = planSubscriptionAutoRoute(input);
  assert.equal(missingWeekly.decision, 'ask');
  assert.ok(missingWeekly.reasonCodes.includes(REASON_CODES.MISSING_OBSERVATION));
  assert.equal(missingWeekly.routeEvaluations[0].windows.find((row) => row.window === 'weekly').eligible, false);
  const complete = planSubscriptionAutoRoute({ ...input, observations: [
    ...input.observations, fixture.observations[1],
  ] });
  assert.equal(complete.decision, 'recommend');
  assert.equal(complete.routeEvaluations[0].windows.length, 3);
});

test('repair: forecasts change only ranking and deadlines limit reset waits', () => {
  const fixture = makeRepairInput();
  const input = { ...fixture, accountPoolBindings: fixture.accountPoolBindings.slice(0, 2),
    routes: fixture.routes.slice(0, 2), observations: [
      makeObservation({ bindingKey: 'bind-a', window: 'five-hour', remaining: 8_000 }),
      makeObservation({ bindingKey: 'bind-a', window: 'weekly', remaining: 8_000 }),
      makeObservation({ bindingKey: 'bind-b', window: 'five-hour', remaining: 7_000 }),
      makeObservation({ bindingKey: 'bind-b', window: 'weekly', remaining: 7_000 }),
    ] };
  assert.equal(planSubscriptionAutoRoute(input).recommendedRouteId, 'route-a');
  const forecasted = { ...input, routes: [
    { ...input.routes[0], forecast: { 'basis-points': 3_000 } }, input.routes[1],
  ] };
  const ranked = planSubscriptionAutoRoute(forecasted);
  assert.equal(ranked.recommendedRouteId, 'route-b');
  assert.ok(ranked.routeEvaluations.every((entry) => entry.eligible));
  assert.equal(ranked.routeEvaluations.find((entry) => entry.routeId === 'route-a')
    .windows[0].forecast, 3_000);

  for (const forecast of [{ 'five-hour': { 'basis-points': 3_000 } }, { tokens: 500 }, { tokens: -1 }]) {
    const partial = planSubscriptionAutoRoute({ ...input, routes: [
      { ...input.routes[0], forecast }, input.routes[1],
    ] });
    assert.equal(partial.decision, 'recommend');
    const route = partial.routeEvaluations.find((entry) => entry.routeId === 'route-a');
    assert.equal(route.eligible, true);
    assert.equal(route.windows.find((row) => row.window === 'weekly').forecast, 0);
    assert.equal(route.windows.find((row) => row.window === 'weekly').demandBound, 200);
  }

  const exhausted = { ...forecasted, observations: forecasted.observations.map((row) =>
    row.bindingKey === 'bind-a' && row.window === 'five-hour' ? { ...row, remaining: 0 } : row) };
  const held = planSubscriptionAutoRoute(exhausted);
  assert.equal(held.recommendedRouteId, 'route-b');
  assert.equal(held.routeEvaluations.find((entry) => entry.routeId === 'route-a').eligible, false);
  const deadline = planSubscriptionAutoRoute({ ...exhausted,
    accountPoolBindings: exhausted.accountPoolBindings.slice(0, 1), routes: exhausted.routes.slice(0, 1),
    observations: exhausted.observations.slice(0, 2),
    task: makeTask({ deadlineAtMs: BASE_NOW_MS + 30_000 }),
  });
  assert.equal(deadline.decision, 'ask');
  assert.ok(deadline.reasonCodes.includes(REASON_CODES.URGENCY_DISALLOWS_WAIT));
  assert.equal(deadline.nextKnownResetAtMs, RESET_5H_MS);
  const tooClose = planSubscriptionAutoRoute({ ...exhausted,
    accountPoolBindings: exhausted.accountPoolBindings.slice(0, 1), routes: exhausted.routes.slice(0, 1),
    observations: exhausted.observations.slice(0, 2),
    task: makeTask({ deadlineAtMs: RESET_5H_MS + 399 }),
  });
  assert.equal(tooClose.decision, 'ask');
  assert.ok(tooClose.reasonCodes.includes(REASON_CODES.URGENCY_DISALLOWS_WAIT));

  const noReset = planSubscriptionAutoRoute({ ...input,
    accountPoolBindings: input.accountPoolBindings.slice(0, 1), routes: input.routes.slice(0, 1),
    observations: input.observations.slice(0, 2).map((row) => ({ ...row, resetsAtMs: null })),
  });
  assert.equal(noReset.decision, 'recommend');
  assert.equal(noReset.executionAuthorized, false);
});
