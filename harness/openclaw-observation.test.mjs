// Synthetic tests for the read-only OpenClaw observation projection (RB-P10-A).
// Every inspection port here is an in-memory stub. No gateway, protocol, network,
// process or file access is exercised, so these tests do not show real OpenClaw
// protocol support. They show how the projection behaves for the host contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  OBSERVED_STATUSES,
  OPENCLAW_OBSERVATION_BOUNDS,
  OPENCLAW_OBSERVATION_LIMITS,
  OpenClawObservationError,
  createOpenClawObservationPin,
  createOpenClawObserver,
  createOpenClawSessionDescribePort,
  projectOpenClawObservation,
  reconcileOpenClawObservation,
} from './providers/openclaw-observation.mjs';

const NOW = 100_500;
const OBSERVED_AT = 100_000;
const SENTINEL = 'SENTINEL-TOKEN-9f3';

const PIN_INPUT = Object.freeze({
  connectionId: 'conn-local-1',
  kind: 'session',
  externalId: 'session:abc123',
  revocationGeneration: 3,
  dataDestination: 'local-loopback',
  expectedLifecycleRevision: 'rev-1',
});
const ACTIVE = Object.freeze({state: 'active', revocationGeneration: 3, expiresAtMs: null});
const REVOKED = Object.freeze({state: 'revoked', revocationGeneration: 4, expiresAtMs: null});

const mkPin = (overrides = {}) => createOpenClawObservationPin({...PIN_INPUT, ...overrides});

const obsFor = (overrides = {}) => ({
  requestId: 'req-1',
  connectionId: 'conn-local-1',
  externalId: 'session:abc123',
  kind: 'session',
  lifecycleRevision: 'rev-1',
  status: 'running',
  sequence: 5,
  observedAtMs: OBSERVED_AT,
  outcomeAvailable: false,
  ...overrides,
});

const project = (overrides = {}) =>
  projectOpenClawObservation({
    pin: mkPin(),
    scope: ACTIVE,
    observation: obsFor(),
    requestId: 'req-1',
    nowMs: NOW,
    ...overrides,
  });

function makePort(handler) {
  const calls = [];
  const forbidden = [];
  const port = {
    calls,
    forbidden,
    async inspect(request) {
      calls.push(request);
      return handler(request, calls.length);
    },
  };
  for (const name of ['create', 'restart', 'stop', 'execute', 'retry', 'write', 'send']) {
    port[name] = () => {
      forbidden.push(name);
    };
  }
  return port;
}

async function observeOnce({pin = mkPin(), handler, getScope = () => ACTIVE, requestId = 'req-1', now = () => NOW, ...rest} = {}) {
  const port = makePort(handler ?? (request => obsFor({requestId: request.requestId})));
  const observer = createOpenClawObserver({pin, port, getScope, now, requestId, ...rest});
  const projection = await observer.observe();
  return {port, observer, projection};
}

test('pin is validated, frozen and separate from remote observation fields', () => {
  const pin = mkPin();
  assert.equal(Object.isFrozen(pin), true);
  assert.deepEqual({...pin}, {
    formatVersion: 1,
    connectionId: 'conn-local-1',
    kind: 'session',
    externalId: 'session:abc123',
    revocationGeneration: 3,
    dataDestination: 'local-loopback',
    expectedLifecycleRevision: 'rev-1',
  });

  const identityOnly = mkPin({expectedLifecycleRevision: undefined});
  assert.equal(Object.hasOwn(identityOnly, 'expectedLifecycleRevision'), false);
  assert.equal(mkPin({expectedLifecycleRevision: null}).expectedLifecycleRevision, null);

  const {connectionId, ...missingConnection} = PIN_INPUT;
  assert.equal(typeof connectionId, 'string');
  const invalid = [
    null,
    [],
    'pin',
    new Proxy({}, {}),
    missingConnection,
    {...PIN_INPUT, token: SENTINEL},
    {...PIN_INPUT, connectionId: ''},
    {...PIN_INPUT, connectionId: 'has space'},
    {...PIN_INPUT, externalId: 'job..x'},
    {...PIN_INPUT, kind: 'workflow'},
    {...PIN_INPUT, revocationGeneration: -1},
    {...PIN_INPUT, revocationGeneration: 1.5},
    {...PIN_INPUT, revocationGeneration: '3'},
    {...PIN_INPUT, dataDestination: 'unknown'},
    {...PIN_INPUT, dataDestination: 'elsewhere'},
    {...PIN_INPUT, expectedLifecycleRevision: 5},
  ];
  for (const input of invalid) {
    assert.throws(() => createOpenClawObservationPin(input), {name: 'OpenClawObservationError', code: 'INVALID_PIN'});
  }
});

test('accepted observation yields a frozen static projection with no remote text', () => {
  const projection = project();
  assert.equal(Object.isFrozen(projection), true);
  assert.equal(projection.type, 'openclaw-observation-projection');
  assert.equal(projection.state, 'observed');
  assert.equal(projection.reason, 'observed');
  assert.equal(projection.status, 'running');
  assert.equal(projection.outcome, 'not-applicable');
  assert.equal(projection.lifecycleIdentity, 'matched');
  assert.equal(projection.sequence, 5);
  assert.equal(projection.observedAtMs, OBSERVED_AT);
  assert.equal(projection.evaluatedAtMs, NOW);
  assert.equal(projection.readOnly, true);
  assert.equal(projection.remoteActions, 'none');
  assert.equal(projection.resultDiscarded, false);
  assert.deepEqual({...projection.collected}, {content: false, credentials: false, providerCost: false});
  assert.equal(projection.connectionId, 'conn-local-1');
  assert.equal(projection.externalId, 'session:abc123');
  assert.equal(projection.targetKind, 'session');
  assert.equal(projection.revocationGeneration, 3);
  assert.equal(projection.dataDestination, 'local-loopback');
  assert.deepEqual(Object.keys(projection).sort(), [
    'collected', 'connectionId', 'dataDestination', 'evaluatedAtMs', 'evidence', 'externalId',
    'formatVersion', 'lifecycleIdentity', 'limits', 'observedAtMs', 'outcome', 'readOnly', 'reason',
    'remoteActions', 'resultDiscarded', 'revocationGeneration', 'sequence', 'state', 'status',
    'targetKind', 'type',
  ].sort());
  assert.equal(projection.limits, OPENCLAW_OBSERVATION_LIMITS);
});

test('unknown remote fields and remote status text never reach the projection', () => {
  for (const extra of [{token: SENTINEL}, {content: SENTINEL}, {costUsd: 1.5}, {nested: {a: 1}}]) {
    const rejected = project({observation: {...obsFor(), ...extra}});
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.reason, 'observation-invalid');
    assert.equal(rejected.status, null);
    assert.equal(JSON.stringify(rejected).includes(SENTINEL), false);
  }

  const odd = project({observation: obsFor({status: 'SENTINEL-STATUS-leak'})});
  assert.equal(odd.state, 'observed');
  assert.equal(odd.status, 'unknown');
  assert.equal(odd.outcome, 'unknown');
  assert.equal(JSON.stringify(odd).includes('SENTINEL'), false);

  for (const status of OBSERVED_STATUSES.filter(name => name !== 'unknown')) {
    assert.equal(project({observation: obsFor({status})}).status, status);
  }

  const badShapes = [
    obsFor({sequence: -1}),
    obsFor({sequence: 1.5}),
    obsFor({observedAtMs: '10000'}),
    obsFor({outcomeAvailable: 'yes'}),
    obsFor({status: ''}),
    obsFor({status: 'x'.repeat(33)}),
    obsFor({externalId: 'bad id'}),
    obsFor({lifecycleRevision: 7}),
    'not an object',
    [],
    new Proxy({}, {}),
  ];
  for (const observation of badShapes) {
    assert.equal(project({observation}).reason, 'observation-invalid');
  }
});

test('missing, expired, revoked and invalid scope blocks acceptance and discards the result', () => {
  const cases = [
    [undefined, 'scope-missing'],
    [null, 'scope-missing'],
    [{state: 'missing', revocationGeneration: 3, expiresAtMs: null}, 'scope-missing'],
    [{state: 'revoked', revocationGeneration: 3, expiresAtMs: null}, 'scope-revoked'],
    [{state: 'active', revocationGeneration: 4, expiresAtMs: null}, 'scope-revoked'],
    [{state: 'active', revocationGeneration: 2, expiresAtMs: null}, 'scope-invalid'],
    [{state: 'active', revocationGeneration: 3, expiresAtMs: NOW}, 'scope-expired'],
    [{state: 'active', revocationGeneration: 3, expiresAtMs: NOW - 1}, 'scope-expired'],
    [{state: 'active', revocationGeneration: 3, expiresAtMs: 'soon'}, 'scope-invalid'],
    [{state: 'active', revocationGeneration: 3, extra: 1}, 'scope-invalid'],
    [{state: 'paused', revocationGeneration: 3}, 'scope-invalid'],
    ['active', 'scope-invalid'],
  ];
  for (const [scope, reason] of cases) {
    const projection = project({scope});
    assert.equal(projection.state, 'blocked', reason);
    assert.equal(projection.reason, reason);
    assert.equal(projection.status, null);
    assert.equal(projection.sequence, null);
    assert.equal(projection.resultDiscarded, true);
    assert.equal(projection.remoteActions, 'none');
  }

  const noResult = project({scope: REVOKED, observation: undefined});
  assert.equal(noResult.reason, 'scope-revoked');
  assert.equal(noResult.resultDiscarded, false);

  for (const scope of [
    ACTIVE,
    {state: 'active', revocationGeneration: 3},
    {state: 'active', revocationGeneration: 3, expiresAtMs: NOW + 1},
  ]) {
    assert.equal(project({scope}).state, 'observed');
  }
});

test('wrong binding and changed lifecycle identity are rejected', () => {
  for (const override of [{connectionId: 'conn-other'}, {externalId: 'session:zzz'}, {kind: 'job'}]) {
    const projection = project({observation: obsFor(override)});
    assert.equal(projection.state, 'rejected');
    assert.equal(projection.reason, 'binding-mismatch');
    assert.equal(projection.status, null);
  }

  const changed = project({observation: obsFor({lifecycleRevision: 'rev-2'})});
  assert.equal(changed.reason, 'lifecycle-changed');
  assert.equal(changed.lifecycleIdentity, 'changed');
  assert.equal(changed.state, 'rejected');
  assert.equal(project({observation: obsFor({lifecycleRevision: undefined})}).reason, 'lifecycle-changed');

  const identityOnly = mkPin({expectedLifecycleRevision: undefined});
  assert.equal(project({pin: identityOnly, observation: obsFor({lifecycleRevision: 'rev-9'})}).state, 'observed');

  const requireNone = mkPin({expectedLifecycleRevision: null});
  assert.equal(project({pin: requireNone, observation: obsFor({lifecycleRevision: null})}).state, 'observed');
  assert.equal(project({pin: requireNone, observation: obsFor({lifecycleRevision: 'rev-1'})}).reason, 'lifecycle-changed');
});

test('stale, mismatched and future responses are rejected at the documented bounds', () => {
  assert.equal(project({observation: obsFor({requestId: 'req-0'})}).reason, 'stale-response');

  assert.equal(project({observation: obsFor({observedAtMs: NOW - 30_000})}).state, 'observed');
  assert.equal(project({observation: obsFor({observedAtMs: NOW - 30_001})}).reason, 'stale-observation');
  assert.equal(project({maxAgeMs: 100, observation: obsFor({observedAtMs: NOW - 100})}).state, 'observed');
  assert.equal(project({maxAgeMs: 100, observation: obsFor({observedAtMs: NOW - 101})}).reason, 'stale-observation');

  assert.equal(project({observation: obsFor({observedAtMs: NOW + 5000})}).state, 'observed');
  assert.equal(project({observation: obsFor({observedAtMs: NOW + 5001})}).reason, 'observation-clock-invalid');

  assert.throws(() => project({maxAgeMs: 0}), {code: 'INVALID_OPTIONS'});
  assert.throws(() => project({maxAgeMs: OPENCLAW_OBSERVATION_BOUNDS.maxMaxAgeMs + 1}), {code: 'INVALID_OPTIONS'});
  assert.throws(() => project({nowMs: -1}), {code: 'INVALID_CLOCK'});
  assert.throws(() => project({nowMs: 1.5}), {code: 'INVALID_CLOCK'});
  assert.throws(() => project({requestId: 'bad id'}), {code: 'INVALID_OPTIONS'});
  assert.throws(() => project({pin: {...PIN_INPUT, formatVersion: 1}}), {code: 'INVALID_PIN'});
});

test('unavailable outcome is static evidence and never inferred', () => {
  const running = project({observation: obsFor({status: 'running', outcomeAvailable: true})});
  assert.equal(running.outcome, 'not-applicable');
  assert.equal(running.reason, 'observed');

  for (const status of ['succeeded', 'failed', 'cancelled']) {
    const missing = project({observation: obsFor({status, outcomeAvailable: false})});
    assert.equal(missing.state, 'observed');
    assert.equal(missing.reason, 'outcome-unavailable');
    assert.equal(missing.outcome, 'unavailable');
    assert.equal(missing.status, status);

    const present = project({observation: obsFor({status, outcomeAvailable: true})});
    assert.equal(present.reason, 'observed');
    assert.equal(present.outcome, 'available');
  }

  const none = project({observation: undefined});
  assert.equal(none.state, 'unavailable');
  assert.equal(none.reason, 'inspection-unavailable');
  assert.equal(none.status, null);
  assert.equal(none.outcome, 'unknown');
  assert.equal(project({observation: null}).reason, 'inspection-unavailable');
});

test('observer calls the port exactly once with a fixed frozen read-only request', async () => {
  const port = makePort(request => obsFor({requestId: request.requestId}));
  const observer = createOpenClawObserver({pin: mkPin(), port, getScope: () => ACTIVE, now: () => NOW, requestId: 'req-1'});

  const first = observer.observe();
  const second = observer.observe();
  assert.equal(first, second);
  const projection = await first;
  assert.equal(await observer.observe(), projection);

  assert.equal(port.calls.length, 1);
  assert.equal(Object.isFrozen(port.calls[0]), true);
  assert.deepEqual({...port.calls[0]}, {
    operation: 'inspect',
    requestId: 'req-1',
    connectionId: 'conn-local-1',
    targetKind: 'session',
    externalId: 'session:abc123',
  });
  assert.deepEqual(port.forbidden, []);
  assert.equal(projection.state, 'observed');
  assert.equal(projection.remoteActions, 'none');

  assert.throws(() => createOpenClawObserver({pin: mkPin(), port: {}, getScope: () => ACTIVE, now: () => NOW, requestId: 'req-1'}), {code: 'INVALID_OPTIONS'});
  assert.throws(() => createOpenClawObserver({pin: {...PIN_INPUT}, port, getScope: () => ACTIVE, now: () => NOW, requestId: 'req-1'}), {code: 'INVALID_PIN'});
  assert.throws(() => createOpenClawObserver({pin: mkPin(), port, getScope: () => ACTIVE, now: () => NOW, requestId: 'req-1', timeoutMs: 0}), {code: 'INVALID_OPTIONS'});
});

test('port failure, empty result and timeout become unavailable without leaking remote text', async () => {
  const thrown = await observeOnce({handler: () => {
    throw new Error(SENTINEL);
  }});
  assert.equal(thrown.projection.state, 'unavailable');
  assert.equal(thrown.projection.reason, 'inspection-unavailable');
  assert.equal(JSON.stringify(thrown.projection).includes(SENTINEL), false);
  assert.equal(thrown.port.calls.length, 1);

  const empty = await observeOnce({handler: () => undefined});
  assert.equal(empty.projection.reason, 'inspection-unavailable');

  const slow = await observeOnce({handler: () => new Promise(() => {}), timeoutMs: 15});
  assert.equal(slow.projection.state, 'unavailable');
  assert.equal(slow.projection.reason, 'inspection-unavailable');
  assert.equal(slow.port.calls.length, 1);

  const scopeThrows = await observeOnce({getScope: () => {
    throw new Error(SENTINEL);
  }});
  assert.equal(scopeThrows.projection.reason, 'scope-missing');
  assert.equal(scopeThrows.port.calls.length, 0);
  assert.equal(JSON.stringify(scopeThrows.projection).includes(SENTINEL), false);

  const badClock = createOpenClawObserver({
    pin: mkPin(), port: makePort(() => undefined), getScope: () => ACTIVE, now: () => -5, requestId: 'req-1',
  });
  await assert.rejects(badClock.observe(), {code: 'INVALID_CLOCK'});
});

test('revoke before the call never reaches the port', async () => {
  const {port, projection} = await observeOnce({getScope: () => REVOKED});
  assert.equal(port.calls.length, 0);
  assert.equal(projection.state, 'blocked');
  assert.equal(projection.reason, 'scope-revoked');
  assert.equal(projection.resultDiscarded, false);
  assert.deepEqual(port.forbidden, []);
});

test('revocation before scheduled observation prevents the port call', async () => {
  let scope = ACTIVE;
  const port = makePort(() => obsFor());
  const observer = createOpenClawObserver({
    pin: mkPin(), port, getScope: () => scope, now: () => NOW, requestId: 'req-1',
  });
  const pending = observer.observe();
  scope = REVOKED;
  assert.equal(observer.observe(), pending);
  const projection = await pending;
  assert.equal(port.calls.length, 0);
  assert.equal(projection.state, 'blocked');
  assert.equal(projection.reason, 'scope-revoked');
  assert.equal(projection.resultDiscarded, false);
});

test('revoke before the result discards the result and adopts nothing', async () => {
  let reads = 0;
  const {port, projection} = await observeOnce({getScope: () => (++reads === 1 ? ACTIVE : REVOKED)});
  assert.equal(reads, 2);
  assert.equal(port.calls.length, 1);
  assert.equal(projection.state, 'blocked');
  assert.equal(projection.reason, 'scope-revoked');
  assert.equal(projection.resultDiscarded, true);
  assert.equal(projection.status, null);
  assert.equal(projection.sequence, null);
  assert.equal(projection.observedAtMs, null);
  assert.deepEqual(port.forbidden, []);

  const decision = reconcileOpenClawObservation(null, projection);
  assert.equal(decision.decision, 'blocked');
  assert.equal(decision.adopt, false);
  assert.equal(decision.emit, false);

  let expiryReads = 0;
  const expiring = await observeOnce({
    getScope: () => (++expiryReads === 1 ? ACTIVE : {state: 'active', revocationGeneration: 3, expiresAtMs: NOW}),
  });
  assert.equal(expiring.projection.reason, 'scope-expired');
  assert.equal(expiring.projection.resultDiscarded, true);
});

test('reconcile adopts, dedupes and refuses regressions without any remote action', () => {
  const running5 = project();
  const running6 = project({observation: obsFor({sequence: 6})});
  const done7 = project({observation: obsFor({sequence: 7, status: 'succeeded', outcomeAvailable: true})});

  const initial = reconcileOpenClawObservation(null, running5);
  assert.deepEqual({...initial}, {
    type: 'openclaw-observation-reconciliation',
    decision: 'initial', adopt: true, emit: true, reason: 'observed',
    retained: 'none', remoteActions: 'none', duplicateAction: false,
  });

  const unchanged = reconcileOpenClawObservation(running5, project());
  assert.equal(unchanged.decision, 'unchanged');
  assert.equal(unchanged.adopt, false);
  assert.equal(unchanged.emit, false);
  assert.equal(unchanged.retained, 'prior');

  const quiet = reconcileOpenClawObservation(running5, running6);
  assert.equal(quiet.decision, 'advanced');
  assert.equal(quiet.adopt, true);
  assert.equal(quiet.emit, false);

  const finished = reconcileOpenClawObservation(running6, done7);
  assert.equal(finished.decision, 'advanced');
  assert.equal(finished.adopt, true);
  assert.equal(finished.emit, true);

  const again = reconcileOpenClawObservation(done7, project({observation: obsFor({sequence: 7, status: 'succeeded', outcomeAvailable: true})}));
  assert.equal(again.decision, 'unchanged');
  assert.equal(again.emit, false);

  const stale = reconcileOpenClawObservation(running6, project({observation: obsFor({sequence: 4})}));
  assert.equal(stale.decision, 'stale');
  assert.equal(stale.adopt, false);
  assert.equal(stale.reason, 'stale-sequence');

  const conflict = reconcileOpenClawObservation(running5, project({observation: obsFor({sequence: 5, status: 'queued'})}));
  assert.equal(conflict.decision, 'rejected');
  assert.equal(conflict.reason, 'sequence-conflict');

  for (const next of [
    project({observation: obsFor({sequence: 8, status: 'running'})}),
    project({observation: obsFor({sequence: 8, status: 'failed', outcomeAvailable: true})}),
    project({observation: obsFor({sequence: 8, status: 'succeeded', outcomeAvailable: false})}),
  ]) {
    const regression = reconcileOpenClawObservation(done7, next);
    assert.equal(regression.decision, 'rejected');
    assert.equal(regression.reason, 'terminal-regression');
    assert.equal(regression.adopt, false);
  }

  const blocked = reconcileOpenClawObservation(running5, project({scope: REVOKED}));
  assert.equal(blocked.decision, 'blocked');
  assert.equal(blocked.retained, 'prior');
  const unavailable = reconcileOpenClawObservation(running5, project({observation: undefined}));
  assert.equal(unavailable.decision, 'unavailable');
  const rejected = reconcileOpenClawObservation(running5, project({observation: obsFor({connectionId: 'conn-other'})}));
  assert.equal(rejected.decision, 'rejected');
  assert.equal(rejected.reason, 'binding-mismatch');

  const otherPin = mkPin({externalId: 'session:other'});
  const other = project({pin: otherPin, observation: obsFor({externalId: 'session:other'})});
  assert.equal(other.state, 'observed');
  const mismatch = reconcileOpenClawObservation(running5, other);
  assert.equal(mismatch.decision, 'rejected');
  assert.equal(mismatch.reason, 'pin-mismatch');

  for (const decision of [initial, unchanged, quiet, finished, again, stale, conflict, blocked, unavailable, rejected, mismatch]) {
    assert.equal(Object.isFrozen(decision), true);
    assert.equal(decision.remoteActions, 'none');
    assert.equal(decision.duplicateAction, false);
  }
});

test('reconcile keeps distinct lifecycle constraints separate without exposing them', () => {
  const prior = project();
  for (const revision of ['rev-2', null, undefined]) {
    const next = project({
      pin: mkPin({expectedLifecycleRevision: revision}),
      observation: obsFor({lifecycleRevision: revision ?? null, sequence: 6}),
    });
    assert.equal(next.state, 'observed');
    assert.equal(Object.hasOwn(next, 'expectedLifecycleRevision'), false);
    const result = reconcileOpenClawObservation(prior, next);
    assert.equal(result.reason, 'pin-mismatch');
    assert.equal(result.adopt, false);
    assert.equal(result.emit, false);
  }
  const matching = project({pin: mkPin(), observation: obsFor({sequence: 6})});
  assert.equal(reconcileOpenClawObservation(prior, matching).decision, 'advanced');
});

test('reconcile accepts only projections issued by the module and only observed priors', () => {
  const forged = {...project()};
  assert.throws(() => reconcileOpenClawObservation(null, forged), {name: 'OpenClawObservationError', code: 'INVALID_PROJECTION'});
  assert.throws(() => reconcileOpenClawObservation(forged, project()), {code: 'INVALID_PROJECTION'});
  assert.throws(() => reconcileOpenClawObservation(project({scope: REVOKED}), project()), {code: 'INVALID_PROJECTION'});
  assert.throws(() => reconcileOpenClawObservation(null, null), {code: 'INVALID_PROJECTION'});
  assert.equal(new OpenClawObservationError('nope').code, 'INVALID_OPTIONS');
  assert.equal(new OpenClawObservationError('INVALID_PIN').toJSON().code, 'INVALID_PIN');
});

test('reconnect to the same identity never duplicates actions or events', async () => {
  const pin = mkPin();
  const ports = [];
  let adopted = null;
  let emitted = 0;
  const decisions = [];

  const step = async (requestId, overrides) => {
    const {port, projection} = await observeOnce({
      pin,
      requestId,
      handler: request => obsFor({requestId: request.requestId, ...overrides}),
    });
    ports.push(port);
    const decision = reconcileOpenClawObservation(adopted, projection);
    decisions.push(decision.decision);
    if (decision.adopt) adopted = projection;
    if (decision.emit) emitted += 1;
    return decision;
  };

  assert.equal((await step('req-1', {sequence: 5})).decision, 'initial');
  // Reconnect reporting the same state: nothing to adopt or emit.
  assert.equal((await step('req-2', {sequence: 5})).decision, 'unchanged');
  // Reconnect after the work finished: adopted and emitted once.
  assert.equal((await step('req-3', {sequence: 6, status: 'succeeded', outcomeAvailable: true})).decision, 'advanced');
  // Another reconnect replays the same terminal state: no duplicate event.
  assert.equal((await step('req-4', {sequence: 6, status: 'succeeded', outcomeAvailable: true})).decision, 'unchanged');
  // A late response from before the finish arrives after reconnect: stale, ignored.
  assert.equal((await step('req-5', {sequence: 5})).decision, 'stale');
  // A reconnect that lands on a recreated session is rejected, never adopted.
  assert.equal((await step('req-6', {sequence: 7, lifecycleRevision: 'rev-2'})).decision, 'rejected');

  assert.deepEqual(decisions, ['initial', 'unchanged', 'advanced', 'unchanged', 'stale', 'rejected']);
  assert.equal(emitted, 2);
  assert.equal(adopted.sequence, 6);
  assert.equal(adopted.status, 'succeeded');
  for (const port of ports) {
    assert.equal(port.calls.length, 1);
    assert.deepEqual(port.forbidden, []);
  }
  assert.deepEqual(ports.map(port => port.calls[0].requestId), ['req-1', 'req-2', 'req-3', 'req-4', 'req-5', 'req-6']);
});

test('a response for another request is discarded even when everything else matches', async () => {
  const {projection} = await observeOnce({handler: () => obsFor({requestId: 'req-old'})});
  assert.equal(projection.state, 'rejected');
  assert.equal(projection.reason, 'stale-response');
  assert.equal(projection.status, null);
});

test('limits state the synthetic evidence boundary and the module source stays inert', () => {
  assert.equal(Object.isFrozen(OPENCLAW_OBSERVATION_LIMITS), true);
  assert.equal(Object.isFrozen(OPENCLAW_OBSERVATION_BOUNDS), true);
  assert.equal(OPENCLAW_OBSERVATION_LIMITS.some(entry => /Fixture tests use injected responses/.test(entry)), true);
  assert.equal(OPENCLAW_OBSERVATION_LIMITS.some(entry => /live OpenClaw gateway is required/.test(entry)), true);
  assert.equal(OPENCLAW_OBSERVATION_LIMITS.some(entry => /never creates, restarts, stops, executes, retries or writes/.test(entry)), true);
  assert.equal(OPENCLAW_OBSERVATION_LIMITS.some(entry => /does not cancel the underlying remote request/.test(entry)), true);

  const source = readFileSync(new URL('./providers/openclaw-observation.mjs', import.meta.url), 'utf8');
  assert.equal(/node:(?:http|https|net|tls|dgram|dns|child_process|fs|worker_threads)/.test(source), false);
  assert.equal(/\bfetch\s*\(|process\.env|WebSocket|XMLHttpRequest/.test(source), false);
  assert.equal(source.includes(String.fromCharCode(0x2014)), false);
  const testSource = readFileSync(new URL('./openclaw-observation.test.mjs', import.meta.url), 'utf8');
  assert.equal(testSource.includes(String.fromCharCode(0x2014)), false);
});


const SESSION_KEY = 'agent:main:qualification';
const describeRow = Object.freeze({
  key: SESSION_KEY,
  sessionId: PIN_INPUT.externalId,
  lifecycleRevision: PIN_INPUT.expectedLifecycleRevision,
  status: 'running',
  snapshotAt: OBSERVED_AT,
});
const describeRequest = Object.freeze({
  operation: 'inspect', connectionId: PIN_INPUT.connectionId,
  targetKind: 'session', externalId: PIN_INPUT.externalId, requestId: 'req-1',
});

test('OpenClaw uses one exact sessions.describe call and returns only bounded session evidence', async () => {
  const pin = mkPin();
  const requests = [];
  const row = {...describeRow};
  Object.defineProperty(row, 'lastMessagePreview', {get() { assert.fail('unexpected content read'); }});
  row.label = SENTINEL;
  const port = createOpenClawSessionDescribePort({
    pin, sessionKey: SESSION_KEY, request: async (...args) => {
      requests.push(args);
      return {session: row};
    },
  });
  const actual = await port.inspect(describeRequest);
  assert.deepEqual(requests, [['sessions.describe', {
    key: SESSION_KEY, includeLastMessage: false, includeDerivedTitles: false, includeNativeSubagents: false,
  }]]);
  assert.equal(Object.isFrozen(requests[0][1]), true);
  assert.equal(JSON.stringify(actual).includes(SENTINEL), false);
  assert.deepEqual(actual, obsFor({sequence: OBSERVED_AT}));
  assert.equal((await port.inspect({...describeRequest, operation: 'stop'})), null);
  assert.equal((await port.inspect({...describeRequest, externalId: 'unapproved-id'})), null);
  assert.equal(requests.length, 1);
});

test('OpenClaw describes only an explicitly pinned session and refuses unverifiable snapshots', async () => {
  const pin = mkPin();
  const request = async () => ({session: describeRow});
  assert.throws(() => createOpenClawSessionDescribePort({pin: mkPin({kind: 'job'}), sessionKey: SESSION_KEY, request}), {code: 'INVALID_PIN'});
  assert.throws(() => createOpenClawSessionDescribePort({pin: mkPin({expectedLifecycleRevision: undefined}), sessionKey: SESSION_KEY, request}), {code: 'INVALID_PIN'});
  assert.throws(() => createOpenClawSessionDescribePort({pin, sessionKey: 'global', request}), {code: 'INVALID_OPTIONS'});
  const accessor = Object.defineProperty({...describeRow}, 'snapshotAt', {get() { assert.fail('unexpected getter call'); }});
  const hiddenId = Object.defineProperty({...describeRow}, 'sessionId', {enumerable: false});
  const arrayRecord = Object.setPrototypeOf(Object.assign([], describeRow), null);
  const proxy = new Proxy({...describeRow}, {getPrototypeOf() { assert.fail('unexpected proxy trap'); }});
  const exotic = Object.assign(Object.create({unexpected: true}), describeRow);
  for (const session of [
    hiddenId, arrayRecord, proxy, exotic,
    null, {...describeRow, key: 'agent:main:wrong'}, {...describeRow, snapshotAt: undefined},
    {...describeRow, snapshotAt: '100000'}, {...describeRow, lifecycleRevision: undefined},
    {...describeRow, sessionId: 'bad/id'}, accessor,
  ]) {
    const port = createOpenClawSessionDescribePort({pin, sessionKey: SESSION_KEY, request: async () => ({session})});
    assert.equal(await port.inspect(describeRequest), null);
  }
  const plainNullPrototype = Object.assign(Object.create(null), describeRow);
  const port = createOpenClawSessionDescribePort({
    pin, sessionKey: SESSION_KEY, request: async () => Object.assign(Object.create(null), {session: plainNullPrototype}),
  });
  assert.deepEqual(await port.inspect(describeRequest), obsFor({sequence: OBSERVED_AT}));
});

test('OpenClaw reconnect uses the gateway sampling time and leaves outcomes and unrelated data unavailable', async () => {
  const pin = mkPin();
  const read = async (requestId, row) => {
    const port = createOpenClawSessionDescribePort({pin, sessionKey: SESSION_KEY, request: async () => ({session: row})});
    return createOpenClawObserver({pin, port, getScope: () => ACTIVE, now: () => NOW, requestId}).observe();
  };
  const first = await read('req-1', describeRow);
  const same = await read('req-2', describeRow);
  assert.equal(reconcileOpenClawObservation(first, same).decision, 'unchanged');
  const stale = await read('req-3', {...describeRow, snapshotAt: OBSERVED_AT - 1});
  assert.equal(reconcileOpenClawObservation(first, stale).decision, 'stale');
  const changed = await read('req-4', {...describeRow, lifecycleRevision: 'rev-2'});
  assert.equal(changed.reason, 'lifecycle-changed');
  const different = await read('req-5', {...describeRow, sessionId: 'session:other'});
  assert.equal(different.reason, 'binding-mismatch');
  const finished = await read('req-6', {...describeRow, status: 'done', snapshotAt: OBSERVED_AT + 1});
  assert.equal(finished.status, 'unknown');
  assert.equal(finished.outcome, 'unknown');
  const resumed = await read('req-8', {...describeRow, snapshotAt: OBSERVED_AT + 2});
  assert.equal(reconcileOpenClawObservation(finished, resumed).decision, 'advanced');
  const unknown = await read('req-7', {...describeRow, status: 'constructor'});
  assert.equal(unknown.status, 'unknown');
});
