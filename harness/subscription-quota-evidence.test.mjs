import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DATE_EPOCH_MS,
  PROJECTED_QUOTA_UNITS,
  PROJECTION_LIMITS,
  PROVIDER_USAGE_REPORT_FORMAT,
  PROVIDER_USAGE_REPORT_SCHEMA_VERSION,
  PROVIDER_USAGE_REPORT_V1_CONTRACT,
  QUOTA_OBSERVATION_STATES,
  QUOTA_PROJECTION_VERSION,
  QUOTA_WINDOWS,
  REPORT_QUOTA_UNITS,
  REPORT_WINDOW_STATES,
  canonicalizeQuotaObservations,
  computeQuotaProjectionDigest,
  parseProviderUsageReportV1,
  parseStrictIsoTimestamp,
  percentToBasisPointsDown,
  projectSubscriptionQuotaEvidence,
  projectSubscriptionQuotaEvidenceFromJson,
} from './subscription-quota-evidence.mjs';

const NOW_ISO = '2026-11-27T16:00:00.000Z';
const NOW_MS = Date.UTC(2026, 10, 27, 16, 0, 0, 0);
const OBSERVED_ISO = '2026-11-27T15:59:30.000Z';
const OBSERVED_MS = Date.UTC(2026, 10, 27, 15, 59, 30, 0);
const EXPIRES_ISO = '2026-11-27T16:04:30.000Z';
const EXPIRES_MS = Date.UTC(2026, 10, 27, 16, 4, 30, 0);
const FIVE_HOUR_RESET_ISO = '2026-11-27T19:30:00.000Z';
const FIVE_HOUR_RESET_MS = Date.UTC(2026, 10, 27, 19, 30, 0, 0);
const WEEKLY_RESET_ISO = '2026-12-01T00:00:00.000Z';
const WEEKLY_RESET_MS = Date.UTC(2026, 11, 1, 0, 0, 0, 0);

const BASE_BINDINGS = Object.freeze([
  Object.freeze({
    provider: 'antigravity',
    account: 'synthetic-owner@example.test',
    pool: 'gemini-shared',
    bindingKey: 'qbind_ag_gemini',
  }),
  Object.freeze({
    provider: 'antigravity',
    account: 'synthetic-owner@example.test',
    pool: 'claude-gpt-shared',
    bindingKey: 'qbind_ag_claude_gpt',
  }),
  Object.freeze({
    provider: 'anthropic',
    account: 'synthetic-claude-pro',
    pool: 'default',
    bindingKey: 'qbind_claude_default',
  }),
]);

function makeWindow(overrides = {}) {
  return {
    pool: 'gemini-shared',
    window: 'five-hour',
    unit: 'percent',
    remaining: 34,
    limit: 100,
    resetsAt: FIVE_HOUR_RESET_ISO,
    state: 'fresh',
    ...overrides,
  };
}

function makeAccount(overrides = {}) {
  return {
    provider: 'antigravity',
    account: 'synthetic-owner@example.test',
    quota: {
      observedAt: OBSERVED_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'provider-status-v1',
      windows: [
        makeWindow({ window: 'five-hour', remaining: 100, resetsAt: FIVE_HOUR_RESET_ISO }),
        makeWindow({ window: 'weekly', remaining: 34, resetsAt: WEEKLY_RESET_ISO }),
      ],
    },
    usage: {
      inputTokens: 120_000,
      outputTokens: 45_000,
      cachedTokens: 80_000,
      reasoningTokens: 10_000,
    },
    ...overrides,
  };
}

function makeReport(accounts = [makeAccount()], overrides = {}) {
  return {
    schemaVersion: PROVIDER_USAGE_REPORT_SCHEMA_VERSION,
    format: PROVIDER_USAGE_REPORT_FORMAT,
    reportedAt: '2026-11-27T15:59:59.000Z',
    accounts,
    ...overrides,
  };
}

function assertSafeFailure(result, forbiddenSubstrings = []) {
  assert.equal(result.ok, false);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.projectionVersion, QUOTA_PROJECTION_VERSION);
  assert.equal(result.executionAuthorized, false);
  assert.deepEqual(result.observations, []);
  assert.equal(result.projectionDigest, null);
  assert.ok(Array.isArray(result.issues) && result.issues.length >= 1);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.issues), true);

  const serialized = JSON.stringify(result);
  for (const secret of forbiddenSubstrings) {
    assert.equal(
      serialized.includes(secret),
      false,
      `Failure output leaked caller data substring: ${secret}`
    );
  }
}

test('registered contract constants are frozen and match coordinator interface vocabularies', () => {
  assert.equal(Object.isFrozen(PROVIDER_USAGE_REPORT_V1_CONTRACT), true);
  assert.deepEqual(QUOTA_WINDOWS, ['five-hour', 'weekly']);
  assert.deepEqual(REPORT_QUOTA_UNITS, ['percent', 'basis-points', 'tokens']);
  assert.deepEqual(PROJECTED_QUOTA_UNITS, ['basis-points', 'tokens']);
  assert.deepEqual(REPORT_WINDOW_STATES, ['fresh', 'stale', 'missing', 'conflict', 'exhausted']);
  assert.deepEqual(QUOTA_OBSERVATION_STATES, ['fresh', 'stale', 'missing', 'conflict']);
});

test('parity across five-hour and weekly windows for fresh, zero, missing, expired, future, reset, and conflict cases', () => {
  for (const [windowName, resetIso, resetMs, postResetExpiresIso] of [
    ['five-hour', FIVE_HOUR_RESET_ISO, FIVE_HOUR_RESET_MS, '2026-11-27T19:40:00.000Z'],
    ['weekly', WEEKLY_RESET_ISO, WEEKLY_RESET_MS, '2026-12-01T00:10:00.000Z'],
  ]) {
    // 1. Fresh percentage converted downward to integer basis points
    const freshRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [makeWindow({ window: windowName, remaining: 49.879, resetsAt: resetIso })],
          },
        }),
      ]),
      { now: NOW_ISO, bindings: BASE_BINDINGS }
    );
    assert.equal(freshRes.ok, true);
    assert.equal(freshRes.executionAuthorized, false);
    assert.deepEqual(freshRes.observations, [
      {
        bindingKey: 'qbind_ag_gemini',
        window: windowName,
        unit: 'basis-points',
        remaining: 4987,
        limit: 10_000,
        observedAtMs: OBSERVED_MS,
        expiresAtMs: EXPIRES_MS,
        resetsAtMs: resetMs,
        state: 'fresh',
      },
    ]);
    assert.match(freshRes.projectionDigest, /^[a-f0-9]{64}$/);
    assert.equal(computeQuotaProjectionDigest(freshRes.observations), freshRes.projectionDigest);

    // 2. Explicit zero (exhausted window before reset remains fresh observation of 0)
    const zeroRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [
              makeWindow({
                window: windowName,
                remaining: 0,
                resetsAt: resetIso,
                state: 'exhausted',
              }),
            ],
          },
        }),
      ]),
      { now: NOW_MS, bindings: BASE_BINDINGS }
    );
    assert.equal(zeroRes.ok, true);
    assert.equal(zeroRes.observations[0].remaining, 0);
    assert.equal(Object.is(zeroRes.observations[0].remaining, 0), true);
    assert.equal(zeroRes.observations[0].state, 'fresh');

    // 3. Unknown remaining (null) stays missing and distinct from zero
    const missingRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [
              makeWindow({
                window: windowName,
                remaining: null,
                resetsAt: resetIso,
                state: 'missing',
              }),
            ],
          },
        }),
      ]),
      { now: NOW_MS, bindings: BASE_BINDINGS }
    );
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.observations[0].remaining, null);
    assert.equal(missingRes.observations[0].state, 'missing');
    assert.notEqual(missingRes.projectionDigest, zeroRes.projectionDigest);

    // 4. Expired at exact millisecond becomes stale even when report state says fresh
    const expiredRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [makeWindow({ window: windowName, remaining: 34, resetsAt: resetIso })],
          },
        }),
      ]),
      { now: EXPIRES_MS, bindings: BASE_BINDINGS }
    );
    assert.equal(expiredRes.ok, true);
    assert.equal(expiredRes.observations[0].state, 'stale');

    // 5. Elapsed reset at exact millisecond becomes stale even before expiry
    const elapsedResetRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: postResetExpiresIso,
            source: 'cli-probe',
            windows: [
              makeWindow({
                window: windowName,
                remaining: 0,
                resetsAt: resetIso,
                state: 'exhausted',
              }),
            ],
          },
        }),
      ]),
      { now: resetMs, bindings: BASE_BINDINGS }
    );
    assert.equal(elapsedResetRes.ok, true);
    assert.equal(elapsedResetRes.observations[0].state, 'stale');
    assert.equal(elapsedResetRes.observations[0].remaining, 0);

    // 6. Future observation timestamp holds as stale
    const futureRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [makeWindow({ window: windowName, remaining: 80, resetsAt: resetIso })],
          },
        }),
      ]),
      { now: OBSERVED_MS - 1, bindings: BASE_BINDINGS }
    );
    assert.equal(futureRes.ok, true);
    assert.equal(futureRes.observations[0].state, 'stale');

    // 7. Conflicting same-source observations become conflict with nulled values
    const conflictRes = projectSubscriptionQuotaEvidence(
      makeReport([
        makeAccount({
          quota: {
            observedAt: OBSERVED_ISO,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [
              makeWindow({ window: windowName, remaining: 40, resetsAt: resetIso }),
              makeWindow({ window: windowName, remaining: 20, resetsAt: resetIso }),
            ],
          },
        }),
      ]),
      { now: NOW_MS, bindings: BASE_BINDINGS }
    );
    assert.equal(conflictRes.ok, true);
    assert.deepEqual(conflictRes.observations, [
      {
        bindingKey: 'qbind_ag_gemini',
        window: windowName,
        unit: 'basis-points',
        remaining: null,
        limit: null,
        observedAtMs: null,
        expiresAtMs: null,
        resetsAtMs: null,
        state: 'conflict',
      },
    ]);
  }
});

test('percentage downward basis-points conversion avoids IEEE-754 float drift and preserves -0 as 0', () => {
  const cases = [
    [0, 0],
    [-0, 0],
    [100, 10_000],
    [34, 3_400],
    [19.99, 1_999],
    [0.29, 29],
    [57.99, 5_799],
    [34.569, 3_456],
    [99.9999, 9_999],
    [0.01, 1],
    [0.0099, 0],
    [1e-7, 0],
  ];
  for (const [pct, expectedBps] of cases) {
    const actual = percentToBasisPointsDown(pct);
    assert.equal(actual, expectedBps, `pct=${pct}`);
    assert.equal(Object.is(actual, -0), false);
  }
  for (const invalid of [-0.01, -1, 100.0001, 101, NaN, Infinity, -Infinity, '50', null, undefined]) {
    assert.equal(percentToBasisPointsDown(invalid), null);
  }
});

test('absent quota on account, empty windows, and requireWindows emit missing rows without coercing to zero', () => {
  const nullQuotaRes = projectSubscriptionQuotaEvidence(
    makeReport([
      makeAccount({
        provider: 'anthropic',
        account: 'synthetic-claude-pro',
        quota: null,
      }),
    ]),
    { now: NOW_MS, bindings: BASE_BINDINGS }
  );
  assert.equal(nullQuotaRes.ok, true);
  assert.deepEqual(nullQuotaRes.observations, [
    {
      bindingKey: 'qbind_claude_default',
      window: 'five-hour',
      unit: 'basis-points',
      remaining: null,
      limit: null,
      observedAtMs: null,
      expiresAtMs: null,
      resetsAtMs: null,
      state: 'missing',
    },
    {
      bindingKey: 'qbind_claude_default',
      window: 'weekly',
      unit: 'basis-points',
      remaining: null,
      limit: null,
      observedAtMs: null,
      expiresAtMs: null,
      resetsAtMs: null,
      state: 'missing',
    },
  ]);

  const emptyReportWithRequired = projectSubscriptionQuotaEvidence(makeReport([]), {
    now: NOW_MS,
    bindings: [
      {
        provider: 'anthropic',
        account: 'synthetic-claude-pro',
        pool: 'default',
        bindingKey: 'qbind_claude_default',
        windows: ['weekly'],
        defaultUnit: 'tokens',
        requireWindows: true,
      },
    ],
  });
  assert.equal(emptyReportWithRequired.ok, true);
  assert.deepEqual(emptyReportWithRequired.observations, [
    {
      bindingKey: 'qbind_claude_default',
      window: 'weekly',
      unit: 'tokens',
      remaining: null,
      limit: null,
      observedAtMs: null,
      expiresAtMs: null,
      resetsAtMs: null,
      state: 'missing',
    },
  ]);
});

test('report timestamps never substitute for missing observation timestamps', () => {
  const res = projectSubscriptionQuotaEvidence(
    makeReport(
      [
        makeAccount({
          quota: {
            observedAt: null,
            expiresAt: EXPIRES_ISO,
            source: 'cli-probe',
            windows: [makeWindow({ window: 'five-hour', remaining: 75 })],
          },
        }),
      ],
      {
        reportedAt: OBSERVED_ISO,
        generatedAt: OBSERVED_ISO,
      }
    ),
    { now: NOW_MS, bindings: BASE_BINDINGS }
  );
  assert.equal(res.ok, true);
  assert.equal(res.observations.length, 1);
  assert.equal(res.observations[0].observedAtMs, null);
  assert.equal(res.observations[0].state, 'missing');
});

test('usage totals, credits, banked resets, and local diagnostics are ignored for routing decisions', () => {
  const sharedUsage = { inputTokens: 0, outputTokens: 0 };
  const reportA = makeReport(
    [
      makeAccount({
        usage: sharedUsage,
        credits: null,
        diagnostic: null,
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          bankedResets: 0,
          credits: null,
          diagnostic: null,
          windows: [
            makeWindow({
              window: 'five-hour',
              remaining: 0,
              limit: 100,
              resetsAt: FIVE_HOUR_RESET_ISO,
              bankedResets: null,
              diagnostic: null,
              state: 'exhausted',
            }),
          ],
        },
      }),
    ],
    { reportedAt: '2026-11-27T15:00:00.000Z', credits: null, diagnostic: null }
  );

  const reportB = makeReport(
    [
      makeAccount({
        usage: {
          inputTokens: 9_500_000,
          outputTokens: 2_400_000,
          costMicros: 48_000_000,
          byModel: [{ model: 'synthetic-x', tokens: 11_900_000 }],
        },
        credits: { balanceMicros: 999_000_000, currency: 'USD' },
        diagnostic: 'local account diagnostic string must stay local',
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          bankedResets: { available: 5, earlyResetAt: '2026-11-27T16:01:00.000Z' },
          credits: { promoUnits: 500 },
          diagnostic: 'local quota diagnostic note',
          windows: [
            makeWindow({
              window: 'five-hour',
              remaining: 0,
              limit: 100,
              resetsAt: FIVE_HOUR_RESET_ISO,
              bankedResets: [{ id: 'bank-1', resetsImmediately: true }],
              diagnostic: 'window local diagnostic text',
              state: 'exhausted',
            }),
          ],
        },
      }),
    ],
    {
      reportedAt: '2026-11-27T15:59:59.999Z',
      credits: { enterprisePoolMicros: 1_000_000_000 },
      diagnostic: 'top-level diagnostic text',
    }
  );

  const projA = projectSubscriptionQuotaEvidence(reportA, { now: NOW_MS, bindings: BASE_BINDINGS });
  const projB = projectSubscriptionQuotaEvidence(reportB, { now: NOW_MS, bindings: BASE_BINDINGS });
  assert.equal(projA.ok, true);
  assert.deepEqual(projA, projB);
  assert.equal(projB.observations[0].remaining, 0);
  assert.equal(projB.observations[0].resetsAtMs, FIVE_HOUR_RESET_MS);
  assert.equal(JSON.stringify(projB).includes('diagnostic'), false);
});

test('incomparable evidence kinds (basis-points vs tokens, and distinct sources) stay separate rows', () => {
  const report = makeReport([
    makeAccount({
      quota: {
        observedAt: OBSERVED_ISO,
        expiresAt: EXPIRES_ISO,
        source: 'provider-api',
        windows: [
          makeWindow({
            pool: 'gemini-shared',
            window: 'five-hour',
            unit: 'percent',
            remaining: 50,
            limit: 100,
            resetsAt: FIVE_HOUR_RESET_ISO,
          }),
          makeWindow({
            pool: 'gemini-shared',
            window: 'five-hour',
            unit: 'tokens',
            remaining: 250_000,
            limit: 500_000,
            resetsAt: FIVE_HOUR_RESET_ISO,
          }),
        ],
      },
    }),
    makeAccount({
      quota: {
        observedAt: '2026-11-27T15:59:45.000Z',
        expiresAt: EXPIRES_ISO,
        source: 'local-cli-status',
        windows: [
          makeWindow({
            pool: 'gemini-shared',
            window: 'five-hour',
            unit: 'basis-points',
            remaining: 4_800,
            limit: 10_000,
            resetsAt: FIVE_HOUR_RESET_ISO,
          }),
        ],
      },
    }),
  ]);

  const res = projectSubscriptionQuotaEvidence(report, { now: NOW_MS, bindings: BASE_BINDINGS });
  assert.equal(res.ok, true);
  assert.equal(res.observations.length, 3);
  assert.deepEqual(
    res.observations.map((r) => [r.unit, r.remaining, r.limit, r.state]),
    [
      ['basis-points', 5_000, 10_000, 'fresh'],
      ['basis-points', 4_800, 10_000, 'fresh'],
      ['tokens', 250_000, 500_000, 'fresh'],
    ]
  );
  // Raw source identifiers never leak into coordinator records.
  assert.equal(JSON.stringify(res).includes('provider-api'), false);
  assert.equal(JSON.stringify(res).includes('local-cli-status'), false);
});

test('provider, account, and pool aliases outside host bindings never reach recommendation input', () => {
  const boundOnly = makeReport([makeAccount()]);
  const withUnboundAliases = makeReport([
    makeAccount({
      provider: 'unconfigured-provider-alias',
      account: 'secret-personal-handle@private.invalid',
      quota: {
        observedAt: OBSERVED_ISO,
        expiresAt: EXPIRES_ISO,
        source: 'cli-probe',
        windows: [makeWindow({ pool: 'private-pool-name', remaining: 90 })],
      },
    }),
    makeAccount(),
    makeAccount({
      provider: 'antigravity',
      account: 'other-unconfigured-seat@private.invalid',
    }),
    makeAccount({
      provider: 'antigravity',
      account: 'synthetic-owner@example.test',
      quota: {
        observedAt: OBSERVED_ISO,
        expiresAt: EXPIRES_ISO,
        source: 'cli-probe',
        windows: [makeWindow({ pool: 'unconfigured-argon-pool', remaining: 0, state: 'exhausted' })],
      },
    }),
  ]);

  const resBound = projectSubscriptionQuotaEvidence(boundOnly, {
    now: NOW_MS,
    bindings: BASE_BINDINGS,
  });
  const resMixed = projectSubscriptionQuotaEvidence(withUnboundAliases, {
    now: NOW_MS,
    bindings: BASE_BINDINGS,
  });

  assert.equal(resMixed.ok, true);
  assert.deepEqual(resMixed, resBound);
  const serialized = JSON.stringify(resMixed);
  for (const leakCandidate of [
    'unconfigured-provider-alias',
    'secret-personal-handle',
    'private.invalid',
    'private-pool-name',
    'other-unconfigured-seat',
    'unconfigured-argon-pool',
    'synthetic-owner@example.test',
  ]) {
    assert.equal(serialized.includes(leakCandidate), false, `Unexpected alias leak: ${leakCandidate}`);
  }
});

test('record-order invariance across accounts, windows, bindings, conflicts, and identical duplicates', () => {
  const acctA = makeAccount({
    provider: 'antigravity',
    account: 'synthetic-owner@example.test',
    quota: {
      observedAt: OBSERVED_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'probe-a',
      windows: [
        makeWindow({ pool: 'gemini-shared', window: 'weekly', remaining: 34, resetsAt: WEEKLY_RESET_ISO }),
        makeWindow({ pool: 'gemini-shared', window: 'five-hour', remaining: 100, resetsAt: FIVE_HOUR_RESET_ISO }),
        makeWindow({ pool: 'claude-gpt-shared', window: 'weekly', remaining: 49, resetsAt: WEEKLY_RESET_ISO }),
      ],
    },
  });
  const acctBConflict1 = makeAccount({
    provider: 'anthropic',
    account: 'synthetic-claude-pro',
    quota: {
      observedAt: OBSERVED_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'claude-cli',
      windows: [
        makeWindow({ pool: 'default', window: 'five-hour', remaining: 80, resetsAt: FIVE_HOUR_RESET_ISO }),
      ],
    },
  });
  const acctBConflict2 = makeAccount({
    provider: 'anthropic',
    account: 'synthetic-claude-pro',
    quota: {
      observedAt: OBSERVED_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'claude-cli',
      windows: [
        makeWindow({ pool: 'default', window: 'five-hour', remaining: 15, resetsAt: FIVE_HOUR_RESET_ISO }),
      ],
    },
  });

  const forward = projectSubscriptionQuotaEvidence(
    makeReport([acctA, acctBConflict1, acctBConflict2, structuredClone(acctA)]),
    { now: NOW_MS, bindings: BASE_BINDINGS }
  );

  const reversedAcctA = structuredClone(acctA);
  reversedAcctA.quota.windows.reverse();
  const backward = projectSubscriptionQuotaEvidence(
    makeReport([acctBConflict2, reversedAcctA, acctBConflict1]),
    { now: NOW_MS, bindings: [...BASE_BINDINGS].reverse() }
  );

  assert.equal(forward.ok, true);
  assert.deepEqual(forward, backward);

  // Every material field in a projected row alters the canonical projection digest.
  const sampleRow = {
    bindingKey: 'qbind_ag_gemini',
    window: 'five-hour',
    unit: 'basis-points',
    remaining: 4_000,
    limit: 8_000,
    observedAtMs: OBSERVED_MS,
    expiresAtMs: EXPIRES_MS,
    resetsAtMs: FIVE_HOUR_RESET_MS,
    state: 'fresh',
  };
  const baseDigest = computeQuotaProjectionDigest([sampleRow]);
  for (const patch of [
    { bindingKey: 'qbind_other' },
    { window: 'weekly' },
    { unit: 'tokens' },
    { remaining: 123 },
    { limit: 9_999 },
    { limit: null },
    { observedAtMs: sampleRow.observedAtMs + 1 },
    { expiresAtMs: sampleRow.expiresAtMs + 1 },
    { resetsAtMs: null },
    { state: 'stale' },
  ]) {
    const mutatedDigest = computeQuotaProjectionDigest([{ ...sampleRow, ...patch }]);
    assert.notEqual(mutatedDigest, baseDigest, JSON.stringify(patch));
  }
});

test('strict timestamp validation covers leap years, offsets, sub-ms skew, and rejects malformed dates', () => {
  assert.equal(
    parseStrictIsoTimestamp('2024-02-29T23:59:59.123Z'),
    Date.UTC(2024, 1, 29, 23, 59, 59, 123)
  );
  assert.equal(
    parseStrictIsoTimestamp('2000-02-29T00:00:00+00:00'),
    Date.UTC(2000, 1, 29, 0, 0, 0, 0)
  );
  assert.equal(
    parseStrictIsoTimestamp('2026-11-27T09:00:00-07:00'),
    Date.UTC(2026, 10, 27, 16, 0, 0, 0)
  );
  assert.equal(
    parseStrictIsoTimestamp('2026-11-25T06:05:56.7400543Z'),
    Date.UTC(2026, 10, 25, 6, 5, 56, 740)
  );

  for (const badTs of [
    '',
    '2026-11-27',
    '2026-11-27 16:00:00Z',
    '2026-11-27t16:00:00z',
    '2026-11-27T16:00:00',
    '2026-11-27T16:00:00-00:00',
    '2026-02-29T00:00:00Z',
    '2100-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-11-27T24:00:00Z',
    '2026-11-27T16:60:00Z',
    '2026-11-27T16:00:60Z',
    '2026-11-27T16:00:00+24:00',
    '2026-11-27T16:00:00+00:60',
    '1969-12-31T23:59:59Z',
    ' 2026-11-27T16:00:00Z ',
    '2026-11-27T16:00:00.1234567890Z',
    1795795200000,
  ]) {
    assert.equal(parseStrictIsoTimestamp(badTs), null, `Expected null for ${String(badTs)}`);
  }

  // Sub-millisecond future observation skew (.000100Z > .000Z) holds as stale.
  const subMsFuture = projectSubscriptionQuotaEvidence(
    makeReport([
      makeAccount({
        quota: {
          observedAt: '2026-11-27T16:00:00.000100Z',
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ remaining: 50 })],
        },
      }),
    ]),
    { now: '2026-11-27T16:00:00.000Z', bindings: BASE_BINDINGS }
  );
  assert.equal(subMsFuture.ok, true);
  assert.equal(subMsFuture.observations[0].state, 'stale');

  // Expiry preceding observation fails validation safely.
  const invertedExpiry = projectSubscriptionQuotaEvidence(
    makeReport([
      makeAccount({
        quota: {
          observedAt: '2026-11-27T16:05:00.000Z',
          expiresAt: '2026-11-27T16:04:59.999Z',
          source: 'cli-probe',
          windows: [makeWindow({ remaining: 50 })],
        },
      }),
    ]),
    { now: '2026-11-27T16:06:00.000Z', bindings: BASE_BINDINGS }
  );
  assertSafeFailure(invertedExpiry);
});

test('hostile sizes, shapes, accessors, proxies, cycles, prototype keys, and secret sentinels fail safely without echoing data', () => {
  const SENTINEL = 'SENTINEL_SECRET_sk_live_99887766';
  const validOpts = { now: NOW_MS, bindings: BASE_BINDINGS };

  // 1. Non-plain top-level shapes
  for (const badReport of [
    null,
    undefined,
    true,
    42,
    SENTINEL,
    [],
    new Map(),
    new Set(),
    /regex/,
  ]) {
    assertSafeFailure(projectSubscriptionQuotaEvidence(badReport, validOpts), [SENTINEL]);
  }

  // 2. Proxy and revoked Proxy on report, account, quota, usage, options
  const proxiedReport = new Proxy(makeReport(), {
    get() {
      throw new Error(SENTINEL);
    },
  });
  assertSafeFailure(projectSubscriptionQuotaEvidence(proxiedReport, validOpts), [SENTINEL]);

  const revocable = Proxy.revocable(makeReport(), {});
  revocable.revoke();
  assertSafeFailure(projectSubscriptionQuotaEvidence(revocable.proxy, validOpts), [SENTINEL]);

  // 3. Throwing getter on report, quota, window, and ignored usage
  const getterReport = makeReport();
  Object.defineProperty(getterReport, 'accounts', {
    enumerable: true,
    get() {
      throw new Error(SENTINEL);
    },
  });
  assertSafeFailure(projectSubscriptionQuotaEvidence(getterReport, validOpts), [SENTINEL]);

  const getterInUsage = makeReport([
    makeAccount({
      usage: Object.defineProperty({}, 'tokens', {
        enumerable: true,
        get() {
          throw new Error(SENTINEL);
        },
      }),
    }),
  ]);
  assertSafeFailure(projectSubscriptionQuotaEvidence(getterInUsage, validOpts), [SENTINEL]);

  // 4. Prototype keys via JSON and defineProperty, symbols, non-enumerable props, sparse arrays
  assertSafeFailure(
    projectSubscriptionQuotaEvidenceFromJson(
      `{"schemaVersion":1,"__proto__":{"polluted":"${SENTINEL}"},"accounts":[]}`,
      validOpts
    ),
    [SENTINEL]
  );

  const symReport = makeReport([]);
  symReport[Symbol(SENTINEL)] = SENTINEL;
  assertSafeFailure(projectSubscriptionQuotaEvidence(symReport, validOpts), [SENTINEL]);

  const sparseAccounts = new Array(2);
  sparseAccounts[0] = makeAccount();
  assertSafeFailure(
    projectSubscriptionQuotaEvidence(makeReport(sparseAccounts), validOpts),
    [SENTINEL]
  );

  // 5. Cyclic graph inside ignored usage / credits
  const cyclicUsage = { note: 'ok' };
  cyclicUsage.self = cyclicUsage;
  assertSafeFailure(
    projectSubscriptionQuotaEvidence(makeReport([makeAccount({ usage: cyclicUsage })]), validOpts),
    [SENTINEL]
  );

  // 6. Oversized JSON, oversized arrays, oversized strings, deep nesting
  const hugeJson = JSON.stringify({
    schemaVersion: 1,
    diagnostic: 'x'.repeat(PROJECTION_LIMITS.maxRawJsonBytes + 100),
    accounts: [],
  });
  const hugeRes = projectSubscriptionQuotaEvidenceFromJson(hugeJson, validOpts);
  assertSafeFailure(hugeRes);
  assert.equal(hugeRes.reasonCode, 'OVERSIZED_INPUT');

  assertSafeFailure(
    projectSubscriptionQuotaEvidenceFromJson(`{bad json ${SENTINEL}`, validOpts),
    [SENTINEL]
  );

  const tooManyAccounts = Array.from({ length: PROJECTION_LIMITS.maxAccounts + 1 }, () =>
    makeAccount()
  );
  assertSafeFailure(projectSubscriptionQuotaEvidence(makeReport(tooManyAccounts), validOpts));

  let deepCredits = { leaf: 1 };
  for (let i = 0; i < PROJECTION_LIMITS.maxReportDepth + 3; i++) {
    deepCredits = { next: deepCredits };
  }
  assertSafeFailure(
    projectSubscriptionQuotaEvidence(makeReport([], { credits: deepCredits }), validOpts)
  );

  // 7. Malformed field values, secrets in unknown keys/values, remaining > limit, contradictory states
  const badFieldCases = [
    makeReport([], { [SENTINEL]: SENTINEL }),
    makeReport([makeAccount({ provider: `${SENTINEL}\nmultiline` })]),
    makeReport([makeAccount({ account: 'constructor' })]),
    makeReport([
      makeAccount({
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: SENTINEL + ' spaces disallowed',
          windows: [makeWindow()],
        },
      }),
    ]),
    makeReport([
      makeAccount({
        pool: 'pool-a',
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ pool: 'pool-b' })],
        },
      }),
    ]),
    makeReport([
      makeAccount({
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ unit: 'tokens', remaining: 12.5, limit: 100 })],
        },
      }),
    ]),
    makeReport([
      makeAccount({
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ unit: 'tokens', remaining: 500, limit: 400 })],
        },
      }),
    ]),
    makeReport([
      makeAccount({
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ remaining: 10, state: 'exhausted' })],
        },
      }),
    ]),
    makeReport([
      makeAccount({
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ remaining: 0, state: 'missing' })],
        },
      }),
    ]),
  ];

  for (const badCase of badFieldCases) {
    assertSafeFailure(projectSubscriptionQuotaEvidence(badCase, validOpts), [SENTINEL]);
  }

  // 8. Host binding identity enforcement: duplicate bindingKey across pools/accounts or email as bindingKey fails
  assertSafeFailure(
    projectSubscriptionQuotaEvidence(makeReport([]), {
      now: NOW_MS,
      bindings: [
        { provider: 'antigravity', account: 'acct-1', pool: 'pool-1', bindingKey: 'shared_key' },
        { provider: 'antigravity', account: 'acct-1', pool: 'pool-2', bindingKey: 'shared_key' },
      ],
    })
  );
  assertSafeFailure(
    projectSubscriptionQuotaEvidence(makeReport([]), {
      now: NOW_MS,
      bindings: [
        {
          provider: 'antigravity',
          account: SENTINEL,
          pool: 'pool-1',
          bindingKey: `${SENTINEL}@invalid-opaque-key`,
        },
      ],
    }),
    [SENTINEL]
  );
  assertSafeFailure(
    projectSubscriptionQuotaEvidence(makeReport([]), {
      now: MAX_DATE_EPOCH_MS + 1,
      bindings: BASE_BINDINGS,
    })
  );
});

test('contradictory null quota and object quota for the same account resolves order-invariantly to conflict', () => {
  const nullEntry = makeAccount({
    provider: 'anthropic',
    account: 'synthetic-claude-pro',
    quota: null,
  });
  const objEntry = makeAccount({
    provider: 'anthropic',
    account: 'synthetic-claude-pro',
    quota: {
      observedAt: OBSERVED_ISO,
      expiresAt: EXPIRES_ISO,
      source: 'claude-cli',
      windows: [
        makeWindow({ pool: 'default', window: 'five-hour', remaining: 50 }),
        makeWindow({ pool: 'default', window: 'weekly', remaining: 75, resetsAt: WEEKLY_RESET_ISO }),
      ],
    },
  });

  const firstOrder = projectSubscriptionQuotaEvidence(makeReport([nullEntry, objEntry]), {
    now: NOW_MS,
    bindings: BASE_BINDINGS,
  });
  const secondOrder = projectSubscriptionQuotaEvidence(makeReport([objEntry, nullEntry]), {
    now: NOW_MS,
    bindings: BASE_BINDINGS,
  });

  assert.equal(firstOrder.ok, true);
  assert.deepEqual(firstOrder, secondOrder);
  assert.equal(firstOrder.observations.length, 2);
  for (const row of firstOrder.observations) {
    assert.equal(row.bindingKey, 'qbind_claude_default');
    assert.equal(row.state, 'conflict');
    assert.equal(row.remaining, null);
    assert.equal(row.limit, null);
  }

  // Pool-scoped null quota on one pool does not taint a sibling pool on the same account.
  const isolatedPoolRes = projectSubscriptionQuotaEvidence(
    makeReport([
      makeAccount({
        provider: 'antigravity',
        account: 'synthetic-owner@example.test',
        pool: 'claude-gpt-shared',
        quota: null,
      }),
      makeAccount({
        provider: 'antigravity',
        account: 'synthetic-owner@example.test',
        quota: {
          observedAt: OBSERVED_ISO,
          expiresAt: EXPIRES_ISO,
          source: 'cli-probe',
          windows: [makeWindow({ pool: 'gemini-shared', window: 'five-hour', remaining: 65 })],
        },
      }),
    ]),
    { now: NOW_MS, bindings: BASE_BINDINGS }
  );
  assert.equal(isolatedPoolRes.ok, true);
  assert.deepEqual(
    isolatedPoolRes.observations.map((r) => [r.bindingKey, r.window, r.state, r.remaining]),
    [
      ['qbind_ag_claude_gpt', 'five-hour', 'missing', null],
      ['qbind_ag_claude_gpt', 'weekly', 'missing', null],
      ['qbind_ag_gemini', 'five-hour', 'fresh', 6_500],
    ]
  );
});

test('canonicalizeQuotaObservations rejects malformed rows cleanly', () => {
  assert.throws(() => canonicalizeQuotaObservations(null), TypeError);
  assert.throws(
    () =>
      canonicalizeQuotaObservations([
        {
          bindingKey: 'qbind_1',
          window: 'five-hour',
          unit: 'basis-points',
          remaining: 20_000,
          limit: 10_000,
          observedAtMs: OBSERVED_MS,
          expiresAtMs: EXPIRES_MS,
          resetsAtMs: FIVE_HOUR_RESET_MS,
          state: 'fresh',
        },
      ]),
    TypeError
  );
});


test('projects the registered Provider Usage v1 envelope without copying forecasts or account labels', () => {
  const report = producerReport();
  const original = JSON.stringify(report);
  const result = projectSubscriptionQuotaEvidence(report, {now: NOW_MS, bindings: PRODUCER_BINDINGS});
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(result.observations.map(row => [row.window, row.unit, row.remaining, row.limit,
    row.observedAtMs, row.expiresAtMs, row.state]), [
    ['five-hour', 'basis-points', 4987, 10000, OBSERVED_MS, EXPIRES_MS, 'fresh'],
    ['weekly', 'tokens', 0, 25000, OBSERVED_MS, EXPIRES_MS, 'fresh'],
  ]);
  assert.equal(result.executionAuthorized, false);
  assert.equal(JSON.stringify(result).includes('usage-fixture'), false);
  assert.equal(JSON.stringify(result).includes('history_unavailable'), false);
  assert.equal(JSON.stringify(report), original);
  assert.deepEqual(projectSubscriptionQuotaEvidenceFromJson(original, {now: NOW_MS, bindings: PRODUCER_BINDINGS}), result);
});

test('producer quota expires at host cutoff and ignores the fresh report clock', () => {
  const report = producerReport();
  const shortPolicy = {bindings: PRODUCER_BINDINGS, maxAgeSeconds: 30, now: NOW_MS};
  const stale = projectSubscriptionQuotaEvidence(report, shortPolicy);
  assert.equal(stale.ok, true);
  assert.ok(stale.observations.every(row => row.state === 'stale' && row.expiresAtMs === NOW_MS));
  const fresh = projectSubscriptionQuotaEvidence(report, {...shortPolicy, now: NOW_MS - 1});
  assert.ok(fresh.observations.every(row => row.state === 'fresh'));
  assertSafeFailure(projectSubscriptionQuotaEvidence(report, {...shortPolicy, maxAgeSeconds: 86_401}));

  report.accounts[0].quota.windows[0].state = 'unknown';
  report.accounts[0].quota.windows[0].usedPercent = null;
  report.accounts[0].quota.windows[0].remainingPercent = null;
  const unknown = projectSubscriptionQuotaEvidence(report, {...shortPolicy, now: NOW_MS - 1});
  assert.equal(unknown.ok, true);
  assert.equal(unknown.observations[0].state, 'missing');
  assert.equal(unknown.observations[0].remaining, null);
});

test('enforces host age limits and rejects incomplete producer envelopes', () => {
  const report = producerReport();
  const options = {now: OBSERVED_MS, bindings: PRODUCER_BINDINGS};
  for (const maxAgeSeconds of [1, 86_400]) {
    const value = projectSubscriptionQuotaEvidence(report, {...options, maxAgeSeconds});
    assert.equal(value.ok, true, JSON.stringify(value.issues));
    assert.ok(value.observations.every(row => row.expiresAtMs === OBSERVED_MS + maxAgeSeconds * 1000));
  }
  for (const maxAgeSeconds of [0, 1.5, 86_401]) {
    assertSafeFailure(projectSubscriptionQuotaEvidence(report, {...options, maxAgeSeconds}));
  }
  for (const name of ['asOf', 'warnings']) {
    const incomplete = {...makeReport(), [name]: report[name]};
    assertSafeFailure(projectSubscriptionQuotaEvidence(incomplete, {...options, bindings: BASE_BINDINGS}));
  }
  for (const extra of [{expiresAt: EXPIRES_ISO}, {pool: 'gemini-shared'}]) {
    const mixed = producerReport();
    Object.assign(mixed.accounts[0].quota, extra);
    assertSafeFailure(projectSubscriptionQuotaEvidence(mixed, options));
  }
  const noObservation = producerReport();
  noObservation.accounts[0].quota.observedAt = null;
  const unknown = projectSubscriptionQuotaEvidence(noObservation, options);
  assert.equal(unknown.ok, true, JSON.stringify(unknown.issues));
  assert.ok(unknown.observations.every(row => row.state === 'missing' && row.expiresAtMs === null));
});

test('keeps both kinds of quota evidence from one producer window', () => {
  const report = producerReport();
  const window = report.accounts[0].quota.windows[0];
  window.remainingTokens = 720;
  window.limitTokens = 900;
  for (const defaultUnit of ['basis-points', 'tokens']) {
    const result = projectSubscriptionQuotaEvidence(report, {
      now: NOW_MS, bindings: PRODUCER_BINDINGS.map(binding => ({...binding, defaultUnit})),
    });
    assert.equal(result.ok, true, JSON.stringify(result.issues));
    assert.deepEqual(result.observations.filter(row => row.window === 'five-hour')
      .map(row => [row.unit, row.remaining, row.limit]), [
      ['basis-points', 4987, 10000], ['tokens', 720, 900],
    ]);
  }
});

test('conflicting tokens do not erase consistent percent evidence from the same pool and window', () => {
  const report = producerReport();
  const window = report.accounts[0].quota.windows[0];
  window.remainingTokens = 720;
  window.limitTokens = 900;
  const other = structuredClone(report.accounts[0]);
  other.quota.windows[0].remainingTokens = 721;
  report.accounts.push(other);
  const options = {now: NOW_MS, bindings: PRODUCER_BINDINGS};
  const result = projectSubscriptionQuotaEvidence(report, options);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(result.observations.filter(row => row.window === 'five-hour')
    .map(row => [row.unit, row.state, row.remaining]), [
    ['basis-points', 'fresh', 4987], ['tokens', 'conflict', null],
  ]);
  assert.deepEqual(projectSubscriptionQuotaEvidence({...report, accounts: [...report.accounts].reverse()}, options), result);
});

test('the explicit host age cap also applies to legacy evidence', () => {
  const options = {now: NOW_MS, bindings: BASE_BINDINGS, maxAgeSeconds: 30};
  const capped = projectSubscriptionQuotaEvidence(makeReport(), options);
  assert.equal(capped.ok, true, JSON.stringify(capped.issues));
  assert.ok(capped.observations.every(row => row.state === 'stale' && row.expiresAtMs === NOW_MS));
  const report = makeReport();
  delete report.accounts[0].quota.expiresAt;
  const uncapped = {now: NOW_MS, bindings: BASE_BINDINGS};
  const absent = projectSubscriptionQuotaEvidence(report, uncapped);
  assert.equal(absent.ok, true, JSON.stringify(absent.issues));
  assert.ok(absent.observations.every(row => row.state === 'missing' && row.expiresAtMs === null));
  report.accounts[0].quota.expiresAt = undefined;
  assert.deepEqual(projectSubscriptionQuotaEvidence(report, uncapped), absent);
  const derived = projectSubscriptionQuotaEvidence(report, {...options, now: NOW_MS - 1});
  assert.equal(derived.ok, true, JSON.stringify(derived.issues));
  assert.ok(derived.observations.every(row => row.state === 'fresh' && row.expiresAtMs === NOW_MS));
});

test('same-source raw percentages that floor to the same basis points conflict in either order', () => {
  const report = producerReport();
  const matching = structuredClone(report.accounts[0]);
  matching.quota.windows[0].remainingPercent = 49.871;
  report.accounts.push(matching);
  const options = {now: NOW_MS, bindings: PRODUCER_BINDINGS};
  const forward = projectSubscriptionQuotaEvidence(report, options);
  assert.equal(forward.ok, true);
  assert.equal(forward.observations[0].state, 'conflict');
  assert.equal(forward.observations[0].remaining, null);
  assert.deepEqual(projectSubscriptionQuotaEvidence({...report, accounts: [...report.accounts].reverse()}, options), forward);
});

test('matches producer rounding and requires a registered quota source', () => {
  const report = producerReport();
  const window = report.accounts[0].quota.windows[0];
  window.usedPercent = 8.21;
  window.remainingPercent = 92.29;
  const options = {now: NOW_MS, bindings: PRODUCER_BINDINGS};
  const projected = projectSubscriptionQuotaEvidence(report, options);
  assert.equal(projected.ok, true, JSON.stringify(projected.issues));
  assert.equal(projected.observations[0].remaining, 9229);
  for (const source of ['unregistered-source', 'codex-app-server', 'antigravity-cli']) {
    report.accounts[0].quota.source = source;
    assertSafeFailure(projectSubscriptionQuotaEvidence(report, options), [source]);
  }
});

test('projects direct Claude Code limits only for its registered account', () => {
  const report = producerReport();
  const [entry] = report.accounts;
  entry.provider = 'claude';
  entry.account = 'default';
  entry.quota.source = 'claude-code';
  entry.quota.windows = entry.quota.windows.slice(0, 2).map((window, index) => ({
    ...window, pool: 'claude', usedPercent: index ? 14 : 100,
    remainingPercent: index ? 86 : 0, remainingTokens: null, limitTokens: null,
  }));
  const options = {now: NOW_MS, bindings: [{
    provider: 'claude', account: 'default', pool: 'claude', bindingKey: 'projected-claude',
  }]};
  const projected = projectSubscriptionQuotaEvidence(report, options);
  assert.equal(projected.ok, true, JSON.stringify(projected.issues));
  assert.deepEqual(projected.observations.map(row => [row.window, row.remaining, row.state]), [
    ['five-hour', 0, 'fresh'], ['weekly', 8600, 'fresh'],
  ]);
  entry.account = 'another-account';
  assertSafeFailure(projectSubscriptionQuotaEvidence(report, options), ['another-account']);
});

test('equivalent legacy percentage and basis-points observations deduplicate', () => {
  const first = makeAccount();
  const second = structuredClone(first);
  const [window] = second.quota.windows;
  window.unit = 'basis-points';
  window.remaining = 10_000;
  window.limit = 10_000;
  const options = {now: NOW_MS, bindings: BASE_BINDINGS};
  assert.deepEqual(projectSubscriptionQuotaEvidence(makeReport([first, second]), options),
    projectSubscriptionQuotaEvidence(makeReport([first]), options));
});

const PRODUCER_BINDINGS = [{
  provider: 'antigravity', account: 'usage-fixture', pool: 'gemini-shared', bindingKey: 'projected-gemini',
}];

function producerReport() {
  return {
    schemaVersion: 1, asOf: NOW_ISO, warnings: ['cache_stale'],
    accounts: [{
      provider: 'antigravity', account: 'usage-fixture', usage: null,
      quota: {
        source: 't3-status', observedAt: OBSERVED_ISO, state: 'fresh',
        credits: null, bankedResets: null,
        windows: [
          {pool: 'gemini-shared', window: 'five-hour', usedPercent: 50.121, remainingPercent: 49.879,
            remainingTokens: null, limitTokens: null, resetsAt: FIVE_HOUR_RESET_ISO, state: 'fresh',
            forecast: {status: 'history_unavailable'}},
          {pool: 'gemini-shared', window: 'weekly', usedPercent: null, remainingPercent: null,
            remainingTokens: 0, limitTokens: 25000, resetsAt: WEEKLY_RESET_ISO, state: 'fresh'},
          {pool: 'gemini-shared', window: 'monthly', usedPercent: null, remainingPercent: null,
            remainingTokens: null, limitTokens: null, resetsAt: null, state: 'unknown'},
        ],
      },
    }],
  };
}
