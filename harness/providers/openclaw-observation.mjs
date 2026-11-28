// Read-only OpenClaw observation projection for CydeWorks (RB-P10-A).
//
// Observes exactly one preselected external job or session through a
// host-injected, one-shot inspection port. This module never creates,
// restarts, stops, executes, retries or writes a job or session. It opens no
// connection, reads no files, spawns nothing and reads no credentials. The
// only remote contact is the single `inspect` call the host chose to inject.
//
// Identity comparison: the session identity and lifecycle revision check is
// reused from ../../research/isolated-runner-20261118/expected-session.mjs,
// which is adapted from openclaw/openclaw
// src/gateway/server-methods/agent-expected-session.ts at
// d16017cae3475337964d4dca64bb0b125a1981aa (MIT, notices in
// ../../research/upstream-reuse/openclaw/). No other upstream code is ported.
//
// The describe port below maps the pinned upstream sessions.describe service.
// The host still owns the connection and parsed response. Fixture tests do
// not qualify a live gateway.
//
// Trust boundary: the pin (connection identity, scoped external id, revocation
// generation, data destination) comes from the project. Everything returned by
// the port is untrusted. Remote strings are validated against fixed patterns,
// reduced to fixed codes, and never copied into the projection.

import {types} from 'node:util';
import {DATA_DESTINATIONS} from '../connection-contract.mjs';
import {assertExpectedExistingSession} from '../../research/isolated-runner-20261118/expected-session.mjs';

export const OPENCLAW_OBSERVATION_ID = 'openclaw-observation-v1';
export const OBSERVATION_KINDS = Object.freeze(['job', 'session']);
export const OBSERVED_STATUSES = Object.freeze(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'unknown']);

export const OPENCLAW_OBSERVATION_BOUNDS = Object.freeze({
  defaultMaxAgeMs: 30000,
  maxMaxAgeMs: 3600000,
  futureSkewMs: 5000,
  defaultTimeoutMs: 5000,
  maxTimeoutMs: 60000,
  maxClockMs: 8640000000000000,
});

export const OPENCLAW_OBSERVATION_LIMITS = Object.freeze([
  'Fixture tests use injected responses. A live OpenClaw gateway is required to qualify the sessions.describe integration.',
  'Read-only projection. This module never creates, restarts, stops, executes, retries or writes a job or session, and it cannot verify that the injected port behaves the same way.',
  'Remote strings, content, credentials and provider cost are never copied into the projection. Unknown remote fields make the observation invalid.',
  'Scope state, expiry and revocation generation come from the host. This module does not refresh, extend or revoke scope.',
  'State is in memory only. The host must persist the last adopted projection to survive a restart.',
  'The timeout bounds this module waiting for the port. It does not cancel the underlying remote request.',
  'The lifecycle identity comparison is adapted from the OpenClaw expected-session check. The live field names and revision semantics are unverified.',
]);

const COLLECTED = Object.freeze({content: false, credentials: false, providerCost: false});
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

const REASONS = Object.freeze({
  'observed': {state: 'observed', message: 'Read-only observation matched the pinned identity.'},
  'outcome-unavailable': {state: 'observed', message: 'The external work reached a terminal status but no outcome is available to CydeWorks.'},
  'scope-missing': {state: 'blocked', message: 'No scope is available for this connection, so no observation was accepted.'},
  'scope-revoked': {state: 'blocked', message: 'The scope was revoked, so no observation was accepted.'},
  'scope-expired': {state: 'blocked', message: 'The scope has expired, so no observation was accepted.'},
  'scope-invalid': {state: 'blocked', message: 'The scope state is invalid or older than the pinned revocation generation.'},
  'inspection-unavailable': {state: 'unavailable', message: 'The inspection port returned no usable result. Status is unknown.'},
  'observation-invalid': {state: 'rejected', message: 'The observation did not match the accepted shape and was discarded.'},
  'stale-response': {state: 'rejected', message: 'The response did not answer this request and was discarded.'},
  'binding-mismatch': {state: 'rejected', message: 'The observation named a different connection, kind or external id than the pin.'},
  'lifecycle-changed': {state: 'rejected', message: 'The external identity or lifecycle revision changed from the pinned value.'},
  'stale-observation': {state: 'rejected', message: 'The observation is older than the allowed age and was discarded.'},
  'observation-clock-invalid': {state: 'rejected', message: 'The observation timestamp is ahead of the host clock and was discarded.'},
});

const ERROR_MESSAGES = Object.freeze({
  INVALID_PIN: 'OpenClaw observation pin is invalid.',
  INVALID_OPTIONS: 'OpenClaw observation options are invalid.',
  INVALID_CLOCK: 'OpenClaw observation clock produced an invalid timestamp.',
  INVALID_PROJECTION: 'OpenClaw reconciliation accepts only projections issued by this module.',
});

export class OpenClawObservationError extends Error {
  constructor(code) {
    const known = Object.hasOwn(ERROR_MESSAGES, code) ? code : 'INVALID_OPTIONS';
    super(ERROR_MESSAGES[known]);
    this.name = 'OpenClawObservationError';
    this.code = known;
  }

  toJSON() {
    return {name: this.name, code: this.code, message: this.message};
  }
}

const fail = code => {
  throw new OpenClawObservationError(code);
};

const ISSUED_PINS = new WeakSet();
const ISSUED_PROJECTIONS = new WeakMap();

const isId = value => typeof value === 'string' && ID_PATTERN.test(value) && !value.includes('..');
const isCount = value => Number.isSafeInteger(value) && value >= 0;

// Plain data records only: no proxies, accessors, symbols, extra keys or odd prototypes.
function readRecord(value, allowedKeys) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length > allowedKeys.length) return null;
  const out = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || !allowedKeys.includes(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    out[key] = descriptor.value;
  }
  return out;
}

const PIN_KEYS = ['connectionId', 'kind', 'externalId', 'revocationGeneration', 'dataDestination', 'expectedLifecycleRevision'];

// The pin is project-provided and never derived from a remote observation.
// expectedLifecycleRevision: omit or undefined to compare identity only, null to
// require "no revision", or an id string to require that exact revision.
export function createOpenClawObservationPin(input) {
  const r = readRecord(input, PIN_KEYS);
  if (!r) fail('INVALID_PIN');
  const revision = r.expectedLifecycleRevision;
  if (
    !isId(r.connectionId) ||
    !OBSERVATION_KINDS.includes(r.kind) ||
    !isId(r.externalId) ||
    !isCount(r.revocationGeneration) ||
    !DATA_DESTINATIONS.includes(r.dataDestination) ||
    r.dataDestination === 'unknown' ||
    (revision !== undefined && revision !== null && !isId(revision))
  ) {
    fail('INVALID_PIN');
  }
  const pin = {
    formatVersion: 1,
    connectionId: r.connectionId,
    kind: r.kind,
    externalId: r.externalId,
    revocationGeneration: r.revocationGeneration,
    dataDestination: r.dataDestination,
  };
  if (revision !== undefined) pin.expectedLifecycleRevision = revision;
  Object.freeze(pin);
  ISSUED_PINS.add(pin);
  return pin;
}

const SCOPE_KEYS = ['state', 'revocationGeneration', 'expiresAtMs'];

// Host-supplied scope: {state: 'active'|'revoked'|'missing', revocationGeneration, expiresAtMs}.
// Returns a reason code when observation must not be accepted, otherwise null.
function evaluateScope(pin, scope, nowMs) {
  const r = readRecord(scope, SCOPE_KEYS);
  if (!r) return scope === undefined || scope === null ? 'scope-missing' : 'scope-invalid';
  if (r.state === 'missing') return 'scope-missing';
  if (r.state !== 'active' && r.state !== 'revoked') return 'scope-invalid';
  if (!isCount(r.revocationGeneration)) return 'scope-invalid';
  if (r.expiresAtMs !== undefined && r.expiresAtMs !== null && !isCount(r.expiresAtMs)) return 'scope-invalid';
  if (r.state === 'revoked' || r.revocationGeneration > pin.revocationGeneration) return 'scope-revoked';
  if (r.revocationGeneration < pin.revocationGeneration) return 'scope-invalid';
  if (r.expiresAtMs !== undefined && r.expiresAtMs !== null && nowMs >= r.expiresAtMs) return 'scope-expired';
  return null;
}

const OBSERVATION_KEYS = [
  'requestId', 'connectionId', 'externalId', 'kind', 'lifecycleRevision',
  'status', 'sequence', 'observedAtMs', 'outcomeAvailable',
];

function readObservation(value) {
  const r = readRecord(value, OBSERVATION_KEYS);
  if (!r) return null;
  if (!isId(r.requestId) || !isId(r.connectionId) || !isId(r.externalId) || !OBSERVATION_KINDS.includes(r.kind)) return null;
  if (r.lifecycleRevision !== undefined && r.lifecycleRevision !== null && !isId(r.lifecycleRevision)) return null;
  if (typeof r.status !== 'string' || r.status.length === 0 || r.status.length > 32) return null;
  if (!isCount(r.sequence) || !isCount(r.observedAtMs) || typeof r.outcomeAvailable !== 'boolean') return null;
  return {
    requestId: r.requestId,
    connectionId: r.connectionId,
    externalId: r.externalId,
    kind: r.kind,
    lifecycleRevision: r.lifecycleRevision ?? null,
    status: r.status,
    sequence: r.sequence,
    observedAtMs: r.observedAtMs,
    outcomeAvailable: r.outcomeAvailable,
  };
}

function readNowMs(value) {
  if (!isCount(value) || value > OPENCLAW_OBSERVATION_BOUNDS.maxClockMs) fail('INVALID_CLOCK');
  return value;
}

function readBoundedMs(value, fallback, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) fail('INVALID_OPTIONS');
  return value;
}

function build(pin, nowMs, code, extra = {}) {
  const reason = REASONS[code];
  const accepted = reason.state === 'observed';
  const obs = accepted ? extra.obs : null;
  const projection = Object.freeze({
    formatVersion: 1,
    type: 'openclaw-observation-projection',
    readOnly: true,
    remoteActions: 'none',
    connectionId: pin.connectionId,
    targetKind: pin.kind,
    externalId: pin.externalId,
    revocationGeneration: pin.revocationGeneration,
    dataDestination: pin.dataDestination,
    state: reason.state,
    reason: code,
    evidence: Object.freeze({code, message: reason.message}),
    status: accepted ? extra.status : null,
    outcome: accepted ? extra.outcome : 'unknown',
    lifecycleIdentity: accepted ? 'matched' : code === 'lifecycle-changed' ? 'changed' : 'unchecked',
    sequence: accepted ? obs.sequence : null,
    observedAtMs: accepted ? obs.observedAtMs : null,
    evaluatedAtMs: nowMs,
    resultDiscarded: extra.resultDiscarded === true,
    collected: COLLECTED,
    limits: OPENCLAW_OBSERVATION_LIMITS,
  });
  ISSUED_PROJECTIONS.set(projection, pin.expectedLifecycleRevision);
  return projection;
}

// Pure projection of one untrusted observation against the pin and current host scope.
// Scope is checked first: a blocked scope discards any result without reading it.
export function projectOpenClawObservation({pin, scope, observation, requestId, nowMs, maxAgeMs} = {}) {
  if (!ISSUED_PINS.has(pin)) fail('INVALID_PIN');
  if (!isId(requestId)) fail('INVALID_OPTIONS');
  const now = readNowMs(nowMs);
  const maxAge = readBoundedMs(maxAgeMs, OPENCLAW_OBSERVATION_BOUNDS.defaultMaxAgeMs, OPENCLAW_OBSERVATION_BOUNDS.maxMaxAgeMs);

  const received = observation !== undefined && observation !== null;
  const scopeCode = evaluateScope(pin, scope, now);
  if (scopeCode) return build(pin, now, scopeCode, {resultDiscarded: received});
  if (!received) return build(pin, now, 'inspection-unavailable');

  const obs = readObservation(observation);
  if (!obs) return build(pin, now, 'observation-invalid');
  if (obs.requestId !== requestId) return build(pin, now, 'stale-response');
  if (obs.connectionId !== pin.connectionId || obs.kind !== pin.kind || obs.externalId !== pin.externalId) {
    return build(pin, now, 'binding-mismatch');
  }

  const constraint = {sessionId: pin.externalId};
  if (Object.hasOwn(pin, 'expectedLifecycleRevision')) constraint.lifecycleRevision = pin.expectedLifecycleRevision;
  try {
    assertExpectedExistingSession({
      constraint,
      entry: {sessionId: obs.externalId, lifecycleRevision: obs.lifecycleRevision},
      message: 'lifecycle identity changed',
    });
  } catch {
    return build(pin, now, 'lifecycle-changed');
  }

  if (obs.observedAtMs > now + OPENCLAW_OBSERVATION_BOUNDS.futureSkewMs) return build(pin, now, 'observation-clock-invalid');
  if (now - obs.observedAtMs > maxAge) return build(pin, now, 'stale-observation');

  const status = OBSERVED_STATUSES.includes(obs.status) ? obs.status : 'unknown';
  const terminal = TERMINAL_STATUSES.has(status);
  const outcome = terminal ? (obs.outcomeAvailable ? 'available' : 'unavailable') : status === 'unknown' ? 'unknown' : 'not-applicable';
  const code = terminal && !obs.outcomeAvailable ? 'outcome-unavailable' : 'observed';
  return build(pin, now, code, {obs, status, outcome});
}

const samePin = (a, b) =>
  a.connectionId === b.connectionId &&
  a.targetKind === b.targetKind &&
  a.externalId === b.externalId &&
  a.revocationGeneration === b.revocationGeneration &&
  a.dataDestination === b.dataDestination &&
  ISSUED_PROJECTIONS.get(a) === ISSUED_PROJECTIONS.get(b);

// Decide what the host may adopt and emit. `prior` is the last adopted projection
// (or null). Nothing here triggers a remote action: `emit` only tells the host to
// record one evidence event, and it is true at most once per distinct change.
export function reconcileOpenClawObservation(prior, next) {
  if (!ISSUED_PROJECTIONS.has(next)) fail('INVALID_PROJECTION');
  if (prior !== null && prior !== undefined && (!ISSUED_PROJECTIONS.has(prior) || prior.state !== 'observed')) {
    fail('INVALID_PROJECTION');
  }
  const base = prior ? prior : null;
  const decide = (decision, adopt, emit, reason) => Object.freeze({
    type: 'openclaw-observation-reconciliation',
    decision,
    adopt,
    emit,
    reason,
    retained: base ? 'prior' : 'none',
    remoteActions: 'none',
    duplicateAction: false,
  });

  if (base && !samePin(base, next)) return decide('rejected', false, false, 'pin-mismatch');
  if (next.state === 'blocked') return decide('blocked', false, false, next.reason);
  if (next.state === 'unavailable') return decide('unavailable', false, false, next.reason);
  if (next.state === 'rejected') return decide('rejected', false, false, next.reason);
  if (!base) return decide('initial', true, true, next.reason);

  if (next.sequence < base.sequence) return decide('stale', false, false, 'stale-sequence');
  if (
    TERMINAL_STATUSES.has(base.status) &&
    (next.status !== base.status || (base.outcome === 'available' && next.outcome !== 'available'))
  ) {
    return decide('rejected', false, false, 'terminal-regression');
  }
  const changed = next.status !== base.status || next.outcome !== base.outcome;
  if (next.sequence === base.sequence) {
    return changed ? decide('rejected', false, false, 'sequence-conflict') : decide('unchanged', false, false, 'duplicate-observation');
  }
  return decide('advanced', true, changed, next.reason);
}

// One-shot observer. The port is called at most once per observer, with a fixed
// frozen read-only request. A new observer (new requestId) represents a reconnect
// to the same pinned identity; compare its projection with reconcileOpenClawObservation.
//
// port.inspect(request) must resolve to an observation record with exactly the keys
// in OBSERVATION_KEYS, or to null/undefined when nothing is available. Only `inspect`
// is ever read from the port. getScope() returns the current host scope and is read
// before the call and again after the result, so a revoke before the result discards it.
export function createOpenClawObserver({pin, port, getScope, now, requestId, maxAgeMs, timeoutMs} = {}) {
  if (!ISSUED_PINS.has(pin)) fail('INVALID_PIN');
  if (port === null || typeof port !== 'object' || typeof port.inspect !== 'function') fail('INVALID_OPTIONS');
  if (typeof getScope !== 'function' || typeof now !== 'function' || !isId(requestId)) fail('INVALID_OPTIONS');
  const inspect = port.inspect;
  const maxAge = readBoundedMs(maxAgeMs, OPENCLAW_OBSERVATION_BOUNDS.defaultMaxAgeMs, OPENCLAW_OBSERVATION_BOUNDS.maxMaxAgeMs);
  const timeout = readBoundedMs(timeoutMs, OPENCLAW_OBSERVATION_BOUNDS.defaultTimeoutMs, OPENCLAW_OBSERVATION_BOUNDS.maxTimeoutMs);

  const readScope = () => {
    try {
      return getScope();
    } catch {
      return undefined;
    }
  };

  async function run() {
    const startedAt = readNowMs(now());
    const before = readScope();
    if (evaluateScope(pin, before, startedAt)) {
      return projectOpenClawObservation({pin, scope: before, observation: undefined, requestId, nowMs: startedAt, maxAgeMs: maxAge});
    }

    const request = Object.freeze({
      operation: 'inspect',
      requestId,
      connectionId: pin.connectionId,
      targetKind: pin.kind,
      externalId: pin.externalId,
    });
    let observation;
    let timer;
    try {
      observation = await Promise.race([
        Promise.resolve(inspect.call(port, request)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('inspection timed out')), timeout);
        }),
      ]);
    } catch {
      observation = undefined;
    } finally {
      clearTimeout(timer);
    }

    const finishedAt = readNowMs(now());
    const after = readScope();
    return projectOpenClawObservation({pin, scope: after, observation, requestId, nowMs: finishedAt, maxAgeMs: maxAge});
  }

  let pending = null;
  return Object.freeze({observe: () => (pending ??= Promise.resolve().then(run))});
}


function ownJsonField(record, key) {
  if (record === null || typeof record !== 'object' || types.isProxy(record) || Array.isArray(record)) return undefined;
  const prototype = Object.getPrototypeOf(record);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

// The host supplies a response-decoded client bound to this connection. This
// port calls a single metadata method. The observer owns scope, time and
// lifecycle reconciliation. No message or result content is retained.
export function createOpenClawSessionDescribePort({pin, sessionKey, request} = {}) {
  if (!ISSUED_PINS.has(pin) || pin.kind !== 'session' || !isId(pin.expectedLifecycleRevision)) fail('INVALID_PIN');
  if (!isId(sessionKey) || !/^agent:[a-z0-9][a-z0-9_-]*:[a-z0-9][a-z0-9._:-]*$/.test(sessionKey) ||
      typeof request !== 'function') fail('INVALID_OPTIONS');
  const params = Object.freeze({
    key: sessionKey,
    includeLastMessage: false,
    includeDerivedTitles: false,
    includeNativeSubagents: false,
  });
  return Object.freeze({
    async inspect(input) {
      const r = readRecord(input, ['operation', 'connectionId', 'targetKind', 'externalId', 'requestId']);
      if (!r || r.operation !== 'inspect' || r.connectionId !== pin.connectionId ||
          r.targetKind !== pin.kind || r.externalId !== pin.externalId || !isId(r.requestId)) return null;
      const result = await request('sessions.describe', params);
      const row = ownJsonField(result, 'session');
      if (ownJsonField(row, 'key') !== sessionKey) return null;

      const externalId = ownJsonField(row, 'sessionId');
      const lifecycleRevision = ownJsonField(row, 'lifecycleRevision');
      const observedAtMs = ownJsonField(row, 'snapshotAt');
      if (!isId(externalId) || !isId(lifecycleRevision) || !isCount(observedAtMs) ||
          observedAtMs > OPENCLAW_OBSERVATION_BOUNDS.maxClockMs) return null;

      const wireStatus = ownJsonField(row, 'status');
      // A terminal status describes one run, and another can follow on
      // the same session. Keep this projection limited to active work.
      const status = wireStatus === 'queued' || wireStatus === 'running' ? wireStatus : 'unknown';
      return Object.freeze({
        requestId: r.requestId,
        connectionId: pin.connectionId,
        kind: 'session',
        externalId,
        lifecycleRevision,
        status,
        sequence: observedAtMs,
        observedAtMs,
        outcomeAvailable: false,
      });
    },
  });
}
