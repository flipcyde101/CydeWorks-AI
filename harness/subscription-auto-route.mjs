/**
 * Pure subscription-aware route recommendation planner (W02).
 *
 * Evaluates candidate routes deterministically using an explicitly injected clock,
 * host-approved readiness (via connection-readiness.mjs), one-to-one account-to-pool
 * bindings, compatible task demand bounds, synthetic reservations, outside usage,
 * and literal W01 quota observation rows.
 *
 * Safety invariants:
 * - Zero I/O, client connection, source dispatch, quota reservation, paid fallback,
 *   or settings mutation.
 * - Recommendation authority is strictly separate from any existing approval
 *   (executionAuthorized is always false).
 * - Guard order runs restricted destinations, metered policy, task capability,
 *   urgency, and readiness/binding checks strictly before quota evaluation and ranking.
 * - Both required windows independently constrain a subscription route.
 * - Shared pool allowances are evaluated once per pool and never multiplied across aliases.
 * - Active reservations and outside usage are accounted for once per pool window in matching units.
 * - Elapsed resets invalidate pre-reset freshness and justify rechecking without proving availability.
 *
 * Synthetic queue input uses reservations plus a reservationSnapshot containing
 * verified, complete, observedAtMs, expiresAtMs, and explicit bindingKey/window
 * coverage. An inactive reservation keeps its debit unless resolutionEvidence
 * verifies the matching identity and no-dispatch, or matches settlement to the
 * exact fresh W01 coveredObservation. Outside usage claiming observation
 * inclusion likewise needs matching verified coverageEvidence.
 * task.protectedReserve and route.forecast use demand-bound units per window.
 * Forecasts affect ranking only; a reserve reduces capacity before eligibility.
 */

import {
  BILLING_TYPES,
  CAPABILITY_KEYS,
  PERMISSION_SCOPES,
  WORK_MODES,
  classifyEndpointUrl,
  parseStrictIsoTimestamp,
} from './connection-contract.mjs';
import { evaluateConnectionReadiness } from './connection-readiness.mjs';

export const RECOMMENDATION_DECISIONS = Object.freeze(['recommend', 'wait', 'ask']);
export const OBSERVATION_UNITS = Object.freeze(['basis-points', 'tokens']);
export const OBSERVATION_STATES = Object.freeze(['fresh', 'stale', 'missing', 'conflict']);

export const WINDOW_FIVE_HOUR = 'five-hour';
export const WINDOW_WEEKLY = 'weekly';
export const DEFAULT_REQUIRED_WINDOWS = Object.freeze([WINDOW_FIVE_HOUR, WINDOW_WEEKLY]);

export const TASK_URGENCIES = Object.freeze(['flexible', 'standard', 'urgent', 'immediate']);
export const ACTIVE_RESERVATION_STATES = Object.freeze([
  'active',
  'reserved',
  'dispatching',
  'cancellation-unsettled',
]);
export const INACTIVE_RESERVATION_STATES = Object.freeze(['released', 'settled']);

export const FROZEN_OBSERVATION_FIELDS = Object.freeze([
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

export const REASON_CODES = Object.freeze({
  ELIGIBLE_SUBSCRIPTION_ROUTE: 'ELIGIBLE_SUBSCRIPTION_ROUTE',
  ELIGIBLE_LOCAL_ROUTE: 'ELIGIBLE_LOCAL_ROUTE',
  CLOCK_UNAVAILABLE: 'CLOCK_UNAVAILABLE',
  INVALID_PLANNER_INPUT: 'INVALID_PLANNER_INPUT',
  NO_CANDIDATE_ROUTES: 'NO_CANDIDATE_ROUTES',
  RESTRICTED_DESTINATION: 'RESTRICTED_DESTINATION',
  METERED_ROUTE_DISALLOWED: 'METERED_ROUTE_DISALLOWED',
  PAID_FALLBACK_PROHIBITED: 'PAID_FALLBACK_PROHIBITED',
  BILLING_TYPE_DISALLOWED: 'BILLING_TYPE_DISALLOWED',
  BILLING_TOPOLOGY_CONTRADICTION: 'BILLING_TOPOLOGY_CONTRADICTION',
  CAPABILITY_MISSING: 'CAPABILITY_MISSING',
  CAPABILITY_UNVERIFIED: 'CAPABILITY_UNVERIFIED',
  PERMISSION_UNGRANTED: 'PERMISSION_UNGRANTED',
  URGENCY_UNMET: 'URGENCY_UNMET',
  URGENCY_DISALLOWS_WAIT: 'URGENCY_DISALLOWS_WAIT',
  READINESS_NOT_READY: 'READINESS_NOT_READY',
  UNAPPROVED_POOL_BINDING: 'UNAPPROVED_POOL_BINDING',
  BINDING_IDENTITY_CONFLICT: 'BINDING_IDENTITY_CONFLICT',
  INVALID_OBSERVATION: 'INVALID_OBSERVATION',
  MISSING_OBSERVATION: 'MISSING_OBSERVATION',
  STALE_OBSERVATION: 'STALE_OBSERVATION',
  OBSERVATION_CLOCK_SKEW: 'OBSERVATION_CLOCK_SKEW',
  RESET_ELAPSED_RECHECK_REQUIRED: 'RESET_ELAPSED_RECHECK_REQUIRED',
  CONFLICTING_OBSERVATION: 'CONFLICTING_OBSERVATION',
  UNKNOWN_QUOTA: 'UNKNOWN_QUOTA',
  INCOMPARABLE_UNIT: 'INCOMPARABLE_UNIT',
  RESERVATION_CONFLICT: 'RESERVATION_CONFLICT',
  RESERVATION_SNAPSHOT_UNVERIFIED: 'RESERVATION_SNAPSHOT_UNVERIFIED',
  PROTECTED_RESERVE: 'PROTECTED_RESERVE',
  OUTSIDE_USAGE_UNCERTAIN: 'OUTSIDE_USAGE_UNCERTAIN',
  OUTSIDE_USAGE_EXHAUSTED: 'OUTSIDE_USAGE_EXHAUSTED',
  QUOTA_WINDOW_EXHAUSTED: 'QUOTA_WINDOW_EXHAUSTED',
  QUOTA_RESET_PENDING: 'QUOTA_RESET_PENDING',
  EXISTING_APPROVAL_SEPARATE: 'EXISTING_APPROVAL_SEPARATE',
});

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const BASIS_POINTS_MAX = 10_000;
const MAX_ISO_MS = 8_640_000_000_000_000;
const CAPABILITY_KEY_SET = new Set(CAPABILITY_KEYS);
const PERMISSION_SCOPE_SET = new Set(PERMISSION_SCOPES);
const OBSERVATION_FIELD_SET = new Set(FROZEN_OBSERVATION_FIELDS);
const ACTIVE_RESERVATION_SET = new Set(ACTIVE_RESERVATION_STATES);
const INACTIVE_RESERVATION_SET = new Set(INACTIVE_RESERVATION_STATES);

const DESTINATION_READINESS_CODES = new Set([
  'BACKEND_UNKNOWN',
  'CLOUD_ROUTING_ENABLED',
  'CLOUD_ROUTING_INVALID_FOR_OLLAMA',
  'CLOUD_ROUTING_UNKNOWN',
  'LOCAL_ONLY_DESTINATION_UNVERIFIED',
  'DESTINATION_UNKNOWN',
  'TOPOLOGY_CONTRADICTION',
  'LOCAL_ONLY_REJECTS_REMOTE_DESTINATION',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value) && !FORBIDDEN_IDS.has(value);
}

function isNonNegativeSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function safeAdd(a, b) {
  if (!isNonNegativeSafeInt(a) || !isNonNegativeSafeInt(b)) return null;
  const sum = a + b;
  return Number.isSafeInteger(sum) ? normalizeZero(sum) : null;
}

function deepFreeze(target) {
  if (target === null || typeof target !== 'object') return target;
  Object.freeze(target);
  for (const key of Object.keys(target)) {
    deepFreeze(target[key]);
  }
  return target;
}

function uniqueOrdered(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item === 'string' && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function parseInjectedClockMs(nowMsInput, nowInput) {
  let fromMs = null;
  let hasMs = false;
  if (nowMsInput !== undefined) {
    hasMs = true;
    if (!isNonNegativeSafeInt(nowMsInput) || nowMsInput > MAX_ISO_MS) {
      return null;
    }
    fromMs = normalizeZero(nowMsInput);
  }

  let fromNow = null;
  let hasNow = false;
  if (nowInput !== undefined) {
    hasNow = true;
    if (isNonNegativeSafeInt(nowInput) && nowInput <= MAX_ISO_MS) {
      fromNow = normalizeZero(nowInput);
    } else if (typeof nowInput === 'string') {
      const parsed = parseStrictIsoTimestamp(nowInput);
      if (parsed === null || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_ISO_MS) {
        return null;
      }
      fromNow = normalizeZero(parsed);
    } else {
      return null;
    }
  }

  if (!hasMs && !hasNow) return null;
  if (hasMs && hasNow && fromMs !== fromNow) return null;
  return hasMs ? fromMs : fromNow;
}

function hasExactObservationKeys(row) {
  const keys = Object.keys(row);
  if (keys.length !== FROZEN_OBSERVATION_FIELDS.length) return false;
  for (const key of keys) {
    if (!OBSERVATION_FIELD_SET.has(key)) return false;
  }
  return true;
}

function sameObservationFields(a, b) {
  for (const key of FROZEN_OBSERVATION_FIELDS) {
    if (!Object.is(normalizeZero(a[key]), normalizeZero(b[key]))) {
      return false;
    }
  }
  return true;
}

function copyObservationReference(value) {
  if (!isPlainObject(value) || !hasExactObservationKeys(value) ||
      !FROZEN_OBSERVATION_FIELDS.every((field) => value[field] === null ||
        ['string', 'number'].includes(typeof value[field]))) return null;
  return Object.fromEntries(FROZEN_OBSERVATION_FIELDS.map((field) => [field, value[field]]));
}

function matchesAssessedObservation(reference, obs) {
  return reference !== null && obs !== null && sameObservationFields(reference, {
    bindingKey: obs.bindingKey, window: obs.window, unit: obs.unit, remaining: obs.remaining,
    limit: obs.limit, observedAtMs: obs.observedAtMs, expiresAtMs: obs.expiresAtMs,
    resetsAtMs: obs.resetsAtMs, state: obs.reportedState,
  });
}

/**
 * Reassesses one literal W01 observation row against both expiry and known reset
 * using an explicitly injected clock. Never mutates the input row.
 */
export function reassessObservationFreshness(row, nowInput) {
  const nowMs = parseInjectedClockMs(undefined, nowInput);

  if (!isPlainObject(row) || !hasExactObservationKeys(row)) {
    return deepFreeze({
      validSchema: false,
      bindingKey: isSafeId(row?.bindingKey) ? row.bindingKey : null,
      window: isSafeId(row?.window) ? row.window : null,
      unit: OBSERVATION_UNITS.includes(row?.unit) ? row.unit : null,
      remaining: null,
      limit: null,
      observedAtMs: null,
      expiresAtMs: null,
      resetsAtMs: null,
      reportedState: OBSERVATION_STATES.includes(row?.state) ? row.state : null,
      effectiveState: 'conflict',
      isFresh: false,
      staleByExpiry: false,
      staleByReset: false,
      recheckJustifiedByReset: false,
      futureResetAtMs: null,
      reasonCodes: [REASON_CODES.INVALID_OBSERVATION],
    });
  }

  const validFields =
    isSafeId(row.bindingKey) &&
    isSafeId(row.window) &&
    OBSERVATION_UNITS.includes(row.unit) &&
    (row.remaining === null || isNonNegativeSafeInt(row.remaining)) &&
    (row.limit === null || isNonNegativeSafeInt(row.limit)) &&
    (row.observedAtMs === null || isNonNegativeSafeInt(row.observedAtMs)) &&
    (row.expiresAtMs === null || isNonNegativeSafeInt(row.expiresAtMs)) &&
    (row.resetsAtMs === null || isNonNegativeSafeInt(row.resetsAtMs)) &&
    OBSERVATION_STATES.includes(row.state);

  if (!validFields) {
    return deepFreeze({
      validSchema: false,
      bindingKey: isSafeId(row.bindingKey) ? row.bindingKey : null,
      window: isSafeId(row.window) ? row.window : null,
      unit: OBSERVATION_UNITS.includes(row.unit) ? row.unit : null,
      remaining: null,
      limit: null,
      observedAtMs: null,
      expiresAtMs: null,
      resetsAtMs: null,
      reportedState: OBSERVATION_STATES.includes(row.state) ? row.state : null,
      effectiveState: 'conflict',
      isFresh: false,
      staleByExpiry: false,
      staleByReset: false,
      recheckJustifiedByReset: false,
      futureResetAtMs: null,
      reasonCodes: [REASON_CODES.INVALID_OBSERVATION],
    });
  }

  const remaining = row.remaining === null ? null : normalizeZero(row.remaining);
  const limit = row.limit === null ? null : normalizeZero(row.limit);
  const observedAtMs = row.observedAtMs === null ? null : normalizeZero(row.observedAtMs);
  const expiresAtMs = row.expiresAtMs === null ? null : normalizeZero(row.expiresAtMs);
  const resetsAtMs = row.resetsAtMs === null ? null : normalizeZero(row.resetsAtMs);

  const basisPointsOutOfRange =
    row.unit === 'basis-points' &&
    ((remaining !== null && remaining > BASIS_POINTS_MAX) ||
      (limit !== null && limit > BASIS_POINTS_MAX));
  const remainingExceedsLimit = remaining !== null && limit !== null && remaining > limit;

  if (basisPointsOutOfRange || remainingExceedsLimit) {
    return deepFreeze({
      validSchema: true,
      bindingKey: row.bindingKey,
      window: row.window,
      unit: row.unit,
      remaining,
      limit,
      observedAtMs,
      expiresAtMs,
      resetsAtMs,
      reportedState: row.state,
      effectiveState: 'conflict',
      isFresh: false,
      staleByExpiry: false,
      staleByReset: false,
      recheckJustifiedByReset: false,
      futureResetAtMs: null,
      reasonCodes: [REASON_CODES.CONFLICTING_OBSERVATION],
    });
  }

  if (nowMs === null) {
    return deepFreeze({
      validSchema: true,
      bindingKey: row.bindingKey,
      window: row.window,
      unit: row.unit,
      remaining,
      limit,
      observedAtMs,
      expiresAtMs,
      resetsAtMs,
      reportedState: row.state,
      effectiveState: 'stale',
      isFresh: false,
      staleByExpiry: false,
      staleByReset: false,
      recheckJustifiedByReset: false,
      futureResetAtMs: null,
      reasonCodes: [REASON_CODES.CLOCK_UNAVAILABLE],
    });
  }

  if (row.state === 'conflict') {
    return deepFreeze({
      validSchema: true,
      bindingKey: row.bindingKey,
      window: row.window,
      unit: row.unit,
      remaining,
      limit,
      observedAtMs,
      expiresAtMs,
      resetsAtMs,
      reportedState: row.state,
      effectiveState: 'conflict',
      isFresh: false,
      staleByExpiry: false,
      staleByReset: false,
      recheckJustifiedByReset: false,
      futureResetAtMs: null,
      reasonCodes: [REASON_CODES.CONFLICTING_OBSERVATION],
    });
  }

  if (row.state === 'missing') {
    return deepFreeze({
      validSchema: true,
      bindingKey: row.bindingKey,
      window: row.window,
      unit: row.unit,
      remaining,
      limit,
      observedAtMs,
      expiresAtMs,
      resetsAtMs,
      reportedState: row.state,
      effectiveState: 'missing',
      isFresh: false,
      staleByExpiry: false,
      staleByReset: false,
      recheckJustifiedByReset: false,
      futureResetAtMs: null,
      reasonCodes: [REASON_CODES.MISSING_OBSERVATION],
    });
  }

  const reasonCodes = [];
  const futureSkew = observedAtMs !== null && observedAtMs > nowMs;
  const missingTimestamps = observedAtMs === null || expiresAtMs === null;
  const invalidExpiryBounds = !missingTimestamps && expiresAtMs <= observedAtMs;
  const expired = !missingTimestamps && nowMs >= expiresAtMs;
  const resetElapsed = resetsAtMs !== null && nowMs >= resetsAtMs;
  const resetAtOrBeforeObserved =
    resetsAtMs !== null && observedAtMs !== null && resetsAtMs <= observedAtMs;

  if (futureSkew) {
    reasonCodes.push(REASON_CODES.OBSERVATION_CLOCK_SKEW, REASON_CODES.STALE_OBSERVATION);
  }
  if (missingTimestamps || invalidExpiryBounds || expired || row.state === 'stale') {
    reasonCodes.push(REASON_CODES.STALE_OBSERVATION);
  }
  if (resetElapsed || resetAtOrBeforeObserved) {
    reasonCodes.push(REASON_CODES.RESET_ELAPSED_RECHECK_REQUIRED, REASON_CODES.STALE_OBSERVATION);
  }

  const dedupedReasons = uniqueOrdered(reasonCodes);
  const isFresh = dedupedReasons.length === 0 && row.state === 'fresh';
  const futureResetAtMs =
    resetsAtMs !== null && resetsAtMs > nowMs && !futureSkew ? resetsAtMs : null;

  return deepFreeze({
    validSchema: true,
    bindingKey: row.bindingKey,
    window: row.window,
    unit: row.unit,
    remaining,
    limit,
    observedAtMs,
    expiresAtMs,
    resetsAtMs,
    reportedState: row.state,
    effectiveState: isFresh ? 'fresh' : 'stale',
    isFresh,
    staleByExpiry: Boolean(expired || invalidExpiryBounds || missingTimestamps),
    staleByReset: Boolean(resetElapsed || resetAtOrBeforeObserved),
    recheckJustifiedByReset: Boolean(resetElapsed && !futureSkew),
    futureResetAtMs,
    reasonCodes: dedupedReasons,
  });
}

function normalizeRequiredWindows(rawWindows) {
  if (rawWindows === undefined) {
    return { valid: true, windows: [...DEFAULT_REQUIRED_WINDOWS] };
  }
  if (!Array.isArray(rawWindows) || rawWindows.length < 2 || rawWindows.length > 8) {
    return { valid: false, windows: [...DEFAULT_REQUIRED_WINDOWS] };
  }
  const seen = new Set();
  const out = [];
  for (const item of rawWindows) {
    if (!isSafeId(item)) {
      return { valid: false, windows: [...DEFAULT_REQUIRED_WINDOWS] };
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  if (out.length < 2) {
    return { valid: false, windows: [...DEFAULT_REQUIRED_WINDOWS] };
  }
  return { valid: true, windows: out };
}

/**
 * Validates host-approved account-to-pool mappings and enforces strict 1-to-1
 * identity scoping between bindingKey and (accountId, poolId).
 */
export function validateAccountPoolBindings(rawBindings) {
  if (!Array.isArray(rawBindings)) {
    return {
      validList: false,
      byBindingKey: new Map(),
      byIdentity: new Map(),
      conflictedKeys: new Set(),
      conflictedIdentities: new Set(),
    };
  }

  const byBindingKey = new Map();
  const byIdentity = new Map();
  const conflictedKeys = new Set();
  const conflictedIdentities = new Set();

  for (const item of rawBindings) {
    if (!isPlainObject(item)) {
      return {
        validList: false,
        byBindingKey,
        byIdentity,
        conflictedKeys,
        conflictedIdentities,
      };
    }

    const { bindingKey, accountId, poolId } = item;
    const hostApproved = item.hostApproved === undefined ? false : item.hostApproved;
    const reqWin = normalizeRequiredWindows(item.requiredWindows);
    if (
      !isSafeId(bindingKey) ||
      !isSafeId(accountId) ||
      !isSafeId(poolId) ||
      typeof hostApproved !== 'boolean' ||
      !reqWin.valid
    ) {
      if (isSafeId(bindingKey)) conflictedKeys.add(bindingKey);
      if (isSafeId(accountId) && isSafeId(poolId)) {
        conflictedIdentities.add(`${accountId}\0${poolId}`);
      }
      continue;
    }

    const identityKey = `${accountId}\0${poolId}`;
    const record = {
      bindingKey,
      accountId,
      poolId,
      identityKey,
      hostApproved,
      requiredWindows: reqWin.windows,
    };

    const existingForKey = byBindingKey.get(bindingKey);
    if (existingForKey) {
      const identical =
        existingForKey.identityKey === record.identityKey &&
        existingForKey.hostApproved === record.hostApproved &&
        JSON.stringify(existingForKey.requiredWindows) === JSON.stringify(record.requiredWindows);
      if (!identical) {
        conflictedKeys.add(bindingKey);
        conflictedIdentities.add(existingForKey.identityKey);
        conflictedIdentities.add(identityKey);
      }
    } else {
      byBindingKey.set(bindingKey, record);
    }

    const existingKeyForIdentity = byIdentity.get(identityKey);
    if (existingKeyForIdentity !== undefined && existingKeyForIdentity !== bindingKey) {
      conflictedIdentities.add(identityKey);
      conflictedKeys.add(existingKeyForIdentity);
      conflictedKeys.add(bindingKey);
    } else {
      byIdentity.set(identityKey, bindingKey);
    }
  }

  return {
    validList: true,
    byBindingKey,
    byIdentity,
    conflictedKeys,
    conflictedIdentities,
  };
}

function normalizeDemandBounds(rawDemand) {
  if (rawDemand === undefined || rawDemand === null) {
    return { valid: true, present: false, byWindow: new Map(), sharedByUnit: new Map() };
  }
  if (!isPlainObject(rawDemand)) {
    return { valid: false, present: false, byWindow: new Map(), sharedByUnit: new Map() };
  }

  const byWindow = new Map();
  const sharedByUnit = new Map();
  let anyBound = false;

  for (const key of Object.keys(rawDemand)) {
    if (FORBIDDEN_IDS.has(key)) {
      return { valid: false, present: false, byWindow: new Map(), sharedByUnit: new Map() };
    }
    const val = rawDemand[key];
    if (OBSERVATION_UNITS.includes(key)) {
      if (isNonNegativeSafeInt(val)) {
        sharedByUnit.set(key, normalizeZero(val));
        anyBound = true;
      } else {
        return { valid: false, present: false, byWindow: new Map(), sharedByUnit: new Map() };
      }
    } else if (isSafeId(key) && isPlainObject(val)) {
      const unitMap = new Map();
      const unitKeys = Object.keys(val);
      if (unitKeys.length === 0) {
        return { valid: false, present: false, byWindow: new Map(), sharedByUnit: new Map() };
      }
      for (const uKey of unitKeys) {
        if (!OBSERVATION_UNITS.includes(uKey) || !isNonNegativeSafeInt(val[uKey])) {
          return { valid: false, present: false, byWindow: new Map(), sharedByUnit: new Map() };
        }
        unitMap.set(uKey, normalizeZero(val[uKey]));
        anyBound = true;
      }
      byWindow.set(key, unitMap);
    } else {
      return { valid: false, present: false, byWindow: new Map(), sharedByUnit: new Map() };
    }
  }

  return { valid: true, present: anyBound, byWindow, sharedByUnit };
}

function resolveWindowDemand(demandInfo, windowName, unit) {
  const winMap = demandInfo.byWindow.get(windowName);
  if (winMap && winMap.has(unit)) {
    return { ok: true, amount: winMap.get(unit) };
  }
  if (demandInfo.sharedByUnit.has(unit)) {
    return { ok: true, amount: demandInfo.sharedByUnit.get(unit) };
  }
  return { ok: false, amount: null };
}

function normalizePlannerTask(rawTask) {
  if (!isPlainObject(rawTask)) {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  const taskId = isSafeId(rawTask.id)
    ? rawTask.id
    : isSafeId(rawTask.taskId)
      ? rawTask.taskId
      : null;
  if (!taskId) {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  let requireLocalOnly = null;
  if (typeof rawTask.requireLocalOnly === 'boolean') {
    requireLocalOnly = rawTask.requireLocalOnly;
  } else if (rawTask.dataBoundary === 'local_only') {
    requireLocalOnly = true;
  } else if (rawTask.dataBoundary === 'remote_allowed') {
    requireLocalOnly = false;
  }
  if (
    requireLocalOnly === null ||
    (rawTask.dataBoundary !== undefined &&
      rawTask.dataBoundary !== 'local_only' &&
      rawTask.dataBoundary !== 'remote_allowed') ||
    (typeof rawTask.requireLocalOnly === 'boolean' &&
      rawTask.dataBoundary !== undefined &&
      ((rawTask.requireLocalOnly && rawTask.dataBoundary !== 'local_only') ||
        (!rawTask.requireLocalOnly && rawTask.dataBoundary !== 'remote_allowed')))
  ) {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }
  // Missing or unknown classification cannot be sent to a remote destination,
  // even if the task otherwise permits remote routes.
  if (typeof rawTask.dataClass !== 'string' || rawTask.dataClass.trim() === '' ||
      rawTask.dataClass.trim().toLowerCase() === 'unknown') {
    requireLocalOnly = true;
  }

  let workMode = 'read-only';
  if (rawTask.workMode !== undefined) {
    if (!WORK_MODES.includes(rawTask.workMode)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    workMode = rawTask.workMode;
  } else if (rawTask.repoAccess !== undefined) {
    if (rawTask.repoAccess === 'read_only') workMode = 'read-only';
    else if (rawTask.repoAccess === 'repo_write') workMode = 'repository-write';
    else return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  const requiredCapabilities = [];
  if (rawTask.requiredCapabilities !== undefined) {
    if (!Array.isArray(rawTask.requiredCapabilities) || rawTask.requiredCapabilities.length > 64) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    for (const cap of rawTask.requiredCapabilities) {
      if (!isSafeId(cap)) {
        return { valid: false, reasonCode: REASON_CODES.CAPABILITY_MISSING };
      }
      if (!requiredCapabilities.includes(cap)) requiredCapabilities.push(cap);
    }
  }

  const requiredPermissions = [];
  if (rawTask.requiredPermissions !== undefined) {
    if (!Array.isArray(rawTask.requiredPermissions) || rawTask.requiredPermissions.length > 32) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    for (const perm of rawTask.requiredPermissions) {
      if (typeof perm !== 'string' || !PERMISSION_SCOPE_SET.has(perm)) {
        return { valid: false, reasonCode: REASON_CODES.PERMISSION_UNGRANTED };
      }
      if (!requiredPermissions.includes(perm)) requiredPermissions.push(perm);
    }
  }

  let allowedBillingTypes = ['subscription'];
  if (rawTask.allowedBillingTypes !== undefined) {
    if (
      !Array.isArray(rawTask.allowedBillingTypes) ||
      rawTask.allowedBillingTypes.some((b) => typeof b !== 'string' || !BILLING_TYPES.includes(b) || b === 'unknown')
    ) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    allowedBillingTypes = uniqueOrdered(rawTask.allowedBillingTypes);
  }

  let requiredEffort = null;
  if (rawTask.requiredEffort !== undefined && rawTask.requiredEffort !== null) {
    if (!isSafeId(rawTask.requiredEffort)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    requiredEffort = rawTask.requiredEffort;
  }

  let urgency = 'standard';
  if (rawTask.urgency !== undefined) {
    if (!TASK_URGENCIES.includes(rawTask.urgency)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    urgency = rawTask.urgency;
  }

  let maxWaitMs = null;
  if (rawTask.maxWaitMs !== undefined && rawTask.maxWaitMs !== null) {
    if (!isNonNegativeSafeInt(rawTask.maxWaitMs)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    maxWaitMs = normalizeZero(rawTask.maxWaitMs);
  } else if (urgency === 'urgent' || urgency === 'immediate') {
    maxWaitMs = 0;
  }

  const allowWait =
    rawTask.allowWait === undefined
      ? urgency !== 'urgent' && urgency !== 'immediate'
      : Boolean(rawTask.allowWait);
  if (rawTask.allowWait !== undefined && typeof rawTask.allowWait !== 'boolean') {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  let maxLatencyMs = null;
  if (rawTask.maxLatencyMs !== undefined && rawTask.maxLatencyMs !== null) {
    if (!isNonNegativeSafeInt(rawTask.maxLatencyMs)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    maxLatencyMs = normalizeZero(rawTask.maxLatencyMs);
  }

  const requireKnownLatency = rawTask.requireKnownLatency === true;

  let allowedDestinations = null;
  if (rawTask.allowedDestinations !== undefined && rawTask.allowedDestinations !== null) {
    if (!Array.isArray(rawTask.allowedDestinations)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    const cleanAllowed = [];
    for (const ep of rawTask.allowedDestinations) {
      const cls = classifyEndpointUrl(ep);
      if (cls.kind !== 'loopback' && cls.kind !== 'remote') {
        return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
      }
      cleanAllowed.push(cls.canonicalEndpoint);
    }
    allowedDestinations = new Set(cleanAllowed);
  }

  const restrictedDestinations = new Set();
  if (rawTask.restrictedDestinations !== undefined && rawTask.restrictedDestinations !== null) {
    if (!Array.isArray(rawTask.restrictedDestinations)) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    for (const ep of rawTask.restrictedDestinations) {
      const cls = classifyEndpointUrl(ep);
      if (cls.canonicalEndpoint) restrictedDestinations.add(cls.canonicalEndpoint);
    }
  }

  const reqWin = normalizeRequiredWindows(rawTask.requiredWindows);
  if (!reqWin.valid) {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  const demand = normalizeDemandBounds(rawTask.demand ?? rawTask.demandBounds);
  if (!demand.valid) {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  // An omitted reserve means no reserve was configured. Once configured, every
  // required window needs a bound in the same unit as its observation.
  const protectedReserve = normalizeDemandBounds(rawTask.protectedReserve);
  if (!protectedReserve.valid || (rawTask.protectedReserve != null && !protectedReserve.present)) {
    return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
  }

  let deadlineAtMs = null;
  if (rawTask.deadlineAtMs !== undefined && rawTask.deadlineAtMs !== null) {
    if (!isNonNegativeSafeInt(rawTask.deadlineAtMs) || rawTask.deadlineAtMs > MAX_ISO_MS) {
      return { valid: false, reasonCode: REASON_CODES.INVALID_PLANNER_INPUT };
    }
    deadlineAtMs = rawTask.deadlineAtMs;
  }

  return {
    valid: true,
    taskId,
    requireLocalOnly,
    workMode,
    requiredCapabilities,
    connectionCapabilityKeys: requiredCapabilities.filter((cap) => CAPABILITY_KEY_SET.has(cap)),
    extraCapabilities: requiredCapabilities.filter((cap) => !CAPABILITY_KEY_SET.has(cap)),
    requiredPermissions,
    allowedBillingTypes,
    requiredEffort,
    urgency,
    allowWait,
    maxWaitMs,
    maxLatencyMs,
    requireKnownLatency,
    allowedDestinations,
    restrictedDestinations,
    requiredWindows: reqWin.windows,
    demand,
    protectedReserve,
    deadlineAtMs,
  };
}

function extractExistingApprovalRouteId(existingApproval) {
  if (!isPlainObject(existingApproval)) return null;
  if (isSafeId(existingApproval.routeId)) return existingApproval.routeId;
  if (isSafeId(existingApproval.connectionId)) return existingApproval.connectionId;
  return null;
}

function buildApprovalBoundary(existingApproval, recommendedRouteId) {
  const hasApproval = existingApproval !== null && existingApproval !== undefined;
  const existingApprovalRouteId = extractExistingApprovalRouteId(existingApproval);
  return {
    executionAuthorized: false,
    authorityScope: 'recommendation-only',
    recommendationGrantsApproval: false,
    existingApprovalPresent: hasApproval,
    existingApprovalRouteId,
    matchesExistingApprovalRoute:
      recommendedRouteId !== null &&
      existingApprovalRouteId !== null &&
      recommendedRouteId === existingApprovalRouteId,
    existingApprovalMutated: false,
    requiresExplicitApproval: true,
  };
}

function resolveRoutePoolBindings(route, taskRequiredWindows, bindingsIndex) {
  const routeAccountId = isSafeId(route.accountId) ? route.accountId : null;
  const hasSingleKey = route.bindingKey !== undefined && route.bindingKey !== null;
  const hasWindowMap = route.windowBindings !== undefined && route.windowBindings !== null;

  if (route.accountId != null && routeAccountId === null) {
    return {
      ok: false,
      reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
      windowToBindingKey: new Map(),
      requiredWindows: taskRequiredWindows,
    };
  }

  if (!hasSingleKey && !hasWindowMap) {
    return {
      ok: false,
      reasonCodes: [REASON_CODES.UNAPPROVED_POOL_BINDING],
      windowToBindingKey: new Map(),
      requiredWindows: taskRequiredWindows,
    };
  }

  if (hasSingleKey && !isSafeId(route.bindingKey)) {
    return {
      ok: false,
      reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
      windowToBindingKey: new Map(),
      requiredWindows: taskRequiredWindows,
    };
  }

  if (hasWindowMap && !isPlainObject(route.windowBindings)) {
    return {
      ok: false,
      reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
      windowToBindingKey: new Map(),
      requiredWindows: taskRequiredWindows,
    };
  }
  if (hasWindowMap && Object.entries(route.windowBindings).some(
    ([win, key]) => !isSafeId(win) || !isSafeId(key) || (hasSingleKey && key !== route.bindingKey)
  )) {
    return {
      ok: false,
      reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
      windowToBindingKey: new Map(),
      requiredWindows: taskRequiredWindows,
    };
  }

  // A task may add a constraint, but cannot omit a window required by a
  // verified mapping. Include requirements from every explicitly named pool.
  const requiredWindows = [...taskRequiredWindows];
  const namedKeys = [
    ...(hasSingleKey ? [route.bindingKey] : []),
    ...(hasWindowMap ? Object.values(route.windowBindings) : []),
  ];
  for (const key of namedKeys) {
    const binding = bindingsIndex.byBindingKey.get(key);
    if (binding) {
      for (const win of binding.requiredWindows) {
        if (!requiredWindows.includes(win)) requiredWindows.push(win);
      }
    }
  }

  const windowToBindingKey = new Map();
  let inferredAccountId = routeAccountId;

  for (const win of requiredWindows) {
    const key =
      hasWindowMap && Object.hasOwn(route.windowBindings, win)
        ? route.windowBindings[win]
        : hasSingleKey
          ? route.bindingKey
          : null;

    if (hasSingleKey && hasWindowMap && Object.hasOwn(route.windowBindings, win) && key !== route.bindingKey) {
      return {
        ok: false,
        reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
        windowToBindingKey: new Map(),
        requiredWindows,
      };
    }

    if (!isSafeId(key)) {
      return {
        ok: false,
        reasonCodes: [REASON_CODES.UNAPPROVED_POOL_BINDING],
        windowToBindingKey: new Map(),
        requiredWindows,
      };
    }

    if (bindingsIndex.conflictedKeys.has(key)) {
      return {
        ok: false,
        reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
        windowToBindingKey: new Map(),
        requiredWindows,
      };
    }

    const binding = bindingsIndex.byBindingKey.get(key);
    if (!binding || binding.hostApproved !== true) {
      return {
        ok: false,
        reasonCodes: [REASON_CODES.UNAPPROVED_POOL_BINDING],
        windowToBindingKey: new Map(),
        requiredWindows,
      };
    }

    if (bindingsIndex.conflictedIdentities.has(binding.identityKey)) {
      return {
        ok: false,
        reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
        windowToBindingKey: new Map(),
        requiredWindows,
      };
    }

    if (inferredAccountId !== null && binding.accountId !== inferredAccountId) {
      return {
        ok: false,
        reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
        windowToBindingKey: new Map(),
        requiredWindows,
      };
    }
    inferredAccountId = binding.accountId;

    if (route.poolId !== undefined && route.poolId !== null) {
      if (!isSafeId(route.poolId) || binding.poolId !== route.poolId) {
        return {
          ok: false,
          reasonCodes: [REASON_CODES.BINDING_IDENTITY_CONFLICT],
          windowToBindingKey: new Map(),
          requiredWindows,
        };
      }
    }

    windowToBindingKey.set(win, key);
  }

  return {
    ok: true,
    reasonCodes: [],
    accountId: inferredAccountId,
    windowToBindingKey,
    requiredWindows,
  };
}

function indexObservations(rawObservations, nowMs) {
  if (!Array.isArray(rawObservations)) {
    return { validList: false, byPoolWindow: new Map(), allBindingKeys: new Set() };
  }

  const grouped = new Map();
  const allBindingKeys = new Set();

  for (const rawRow of rawObservations) {
    if (!isPlainObject(rawRow)) {
      return { validList: false, byPoolWindow: new Map(), allBindingKeys };
    }
    const assessed = reassessObservationFreshness(rawRow, nowMs);
    if (!assessed.bindingKey || !assessed.window) {
      return { validList: false, byPoolWindow: new Map(), allBindingKeys };
    }
    allBindingKeys.add(assessed.bindingKey);
    const mapKey = `${assessed.bindingKey}\0${assessed.window}`;
    const existing = grouped.get(mapKey);
    if (!existing) {
      grouped.set(mapKey, {
        rawRow,
        assessed,
        conflictedDuplicate: !assessed.validSchema,
        hasInvalidRow: !assessed.validSchema,
      });
    } else if (!assessed.validSchema || !sameObservationFields(existing.rawRow, rawRow)) {
      existing.conflictedDuplicate = true;
      existing.hasInvalidRow ||= !assessed.validSchema;
    }
  }

  const byPoolWindow = new Map();
  for (const [mapKey, entry] of grouped.entries()) {
    if (entry.conflictedDuplicate) {
      const conflictCode = entry.hasInvalidRow
        ? REASON_CODES.INVALID_OBSERVATION
        : REASON_CODES.CONFLICTING_OBSERVATION;
      byPoolWindow.set(
        mapKey,
        deepFreeze({
          ...entry.assessed,
          validSchema: !entry.hasInvalidRow,
          unit: null,
          remaining: null,
          limit: null,
          observedAtMs: null,
          expiresAtMs: null,
          resetsAtMs: null,
          reportedState: null,
          effectiveState: 'conflict',
          isFresh: false,
          staleByExpiry: false,
          staleByReset: false,
          recheckJustifiedByReset: false,
          futureResetAtMs: null,
          reasonCodes: [conflictCode],
        })
      );
    } else {
      byPoolWindow.set(mapKey, entry.assessed);
    }
  }

  return { validList: true, byPoolWindow, allBindingKeys };
}

function resolveTargetBindingKeyForRecord(record, routeWindowLookup, bindingsIndex) {
  const keys = new Set();
  let unresolved = false;
  if (record.bindingKey !== undefined && record.bindingKey !== null) {
    if (!isSafeId(record.bindingKey) || !bindingsIndex.byBindingKey.has(record.bindingKey)) unresolved = true;
    else keys.add(record.bindingKey);
  }

  if (record.accountId !== undefined || record.poolId !== undefined) {
    if (!isSafeId(record.accountId) || !isSafeId(record.poolId)) {
      unresolved = true;
    } else {
      const idKey = `${record.accountId}\0${record.poolId}`;
      const fromIdentity = bindingsIndex.byIdentity.get(idKey);
      if (!fromIdentity || bindingsIndex.conflictedIdentities.has(idKey)) unresolved = true;
      else keys.add(fromIdentity);
    }
  }

  if (record.routeId !== undefined && record.routeId !== null) {
    const winMap = isSafeId(record.routeId) ? routeWindowLookup.get(record.routeId) : null;
    if (!winMap || !winMap.has(record.window)) unresolved = true;
    else keys.add(winMap.get(record.window));
  }

  for (const key of keys) {
    const binding = bindingsIndex.byBindingKey.get(key);
    if (!binding || binding.hostApproved !== true || bindingsIndex.conflictedKeys.has(key) ||
        bindingsIndex.conflictedIdentities.has(binding.identityKey)) unresolved = true;
  }
  if (unresolved || keys.size !== 1) return { ok: false, keys: [...keys], unresolved };
  return { ok: true, bindingKey: [...keys][0] };
}

// A contradictory route declaration can refer to two pools. Hold both rather
// than letting another alias use capacity whose ownership is in dispute.
function indexRouteBindingConflicts(routes, guards, bindingsIndex, taskWindows) {
  const poolWindows = new Set();
  let globalConflict = false;
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index];
    if (!guards[index].reasonCodes.includes(REASON_CODES.BINDING_IDENTITY_CONFLICT)) continue;
    const keys = new Set();
    const addKey = (key) => {
      if (isSafeId(key) && bindingsIndex.byBindingKey.has(key)) keys.add(key);
    };
    addKey(route.bindingKey);
    if (isPlainObject(route.windowBindings)) {
      for (const key of Object.values(route.windowBindings)) addKey(key);
    }
    if (isSafeId(route.accountId) && isSafeId(route.poolId)) {
      const identityKey = `${route.accountId}\0${route.poolId}`;
      const identityBinding = bindingsIndex.byIdentity.get(identityKey);
      if (identityBinding) addKey(identityBinding);
      else globalConflict = true;
    } else if (route.accountId != null || route.poolId != null) {
      // A partial declaration can implicate any configured pool for that account.
      let found = false;
      for (const binding of bindingsIndex.byBindingKey.values()) {
        if ((route.accountId == null || binding.accountId === route.accountId) &&
            (route.poolId == null || binding.poolId === route.poolId)) {
          keys.add(binding.bindingKey);
          found = true;
        }
      }
      if (!found) globalConflict = true;
    }
    if (keys.size === 0) globalConflict = true;
    for (const key of keys) {
      const binding = bindingsIndex.byBindingKey.get(key);
      const windows = new Set([...taskWindows, ...binding.requiredWindows,
        ...(isPlainObject(route.windowBindings) ? Object.keys(route.windowBindings) : [])]);
      for (const win of windows) if (isSafeId(win)) poolWindows.add(`${key}\0${win}`);
    }
  }
  return { globalConflict, poolWindows };
}

// A complete snapshot must explicitly cover each pool/window. An absent list,
// expired attestation, or omitted window is never evidence of an empty queue.
function indexReservations(rawReservations, snapshot, routeWindowLookup, bindingsIndex, nowMs) {
  const coverage = new Set();
  let snapshotValid = isPlainObject(snapshot) && snapshot.verified === true &&
    snapshot.complete === true && isNonNegativeSafeInt(snapshot.observedAtMs) &&
    isNonNegativeSafeInt(snapshot.expiresAtMs) && snapshot.observedAtMs <= nowMs &&
    snapshot.expiresAtMs > nowMs && snapshot.expiresAtMs > snapshot.observedAtMs &&
    Array.isArray(snapshot.coverage);
  if (snapshotValid) {
    for (const entry of snapshot.coverage) {
      if (!isPlainObject(entry) || !isSafeId(entry.bindingKey) || !isSafeId(entry.window) ||
          !bindingsIndex.byBindingKey.has(entry.bindingKey)) {
        snapshotValid = false;
        break;
      }
      coverage.add(`${entry.bindingKey}\0${entry.window}`);
    }
  }
  if (rawReservations === undefined) {
    return {
      validList: false,
      snapshotValid: false,
      coverage,
      snapshotAtMs: null,
      globalConflict: false,
      conflictedPoolWindows: new Set(),
      byPoolWindow: new Map(),
    };
  }
  if (!Array.isArray(rawReservations)) {
    return {
      validList: false,
      snapshotValid: false,
      coverage,
      snapshotAtMs: null,
      globalConflict: true,
      conflictedPoolWindows: new Set(),
      byPoolWindow: new Map(),
    };
  }

  const seenByIdWindow = new Map();
  const conflictedPoolWindows = new Set();
  let globalConflict = false;

  for (const item of rawReservations) {
    if (!isPlainObject(item)) {
      return {
        validList: false,
        snapshotValid: false,
        coverage,
        snapshotAtMs: null,
        globalConflict: true,
        conflictedPoolWindows,
        byPoolWindow: new Map(),
      };
    }

    const resId = item.reservationId ?? item.id;
    const win = item.window;
    const unit = item.unit;
    const amount = item.amount;
    const state = item.state === undefined ? 'active' : item.state;

    const active = ACTIVE_RESERVATION_SET.has(state);
    const inactive = INACTIVE_RESERVATION_SET.has(state);

    if (
      !isSafeId(resId) ||
      !isSafeId(win) ||
      !OBSERVATION_UNITS.includes(unit) ||
      !isNonNegativeSafeInt(amount) ||
      (!active && !inactive)
    ) {
      // Malformed addressing can hide another affected pool.
      globalConflict = true;
      continue;
    }

    const target = resolveTargetBindingKeyForRecord(item, routeWindowLookup, bindingsIndex);
    if (!target.ok) {
      for (const key of target.keys) conflictedPoolWindows.add(`${key}\0${win}`);
      if (target.unresolved || target.keys.length === 0) globalConflict = true;
      continue;
    }

    const bindingKey = target.bindingKey;
    const normalizedAmount = normalizeZero(amount);
    const poolWindowKey = `${bindingKey}\0${win}`;

    const dedupeKey = `${resId}\0${win}`;
    const existing = seenByIdWindow.get(dedupeKey);
    const proof = isPlainObject(item.resolutionEvidence) ? item.resolutionEvidence : {};
    const coveredObservation = copyObservationReference(proof.coveredObservation);
    const record = {
      reservationId: resId,
      bindingKey,
      window: win,
      unit,
      amount: normalizedAmount,
      state,
      active,
      resolution: {
        kind: typeof proof.kind === 'string' ? proof.kind : null,
        verified: proof.verified === true,
        reservationId: isSafeId(proof.reservationId) ? proof.reservationId : null,
        bindingKey: isSafeId(proof.bindingKey) ? proof.bindingKey : null,
        window: isSafeId(proof.window) ? proof.window : null,
        unit: OBSERVATION_UNITS.includes(proof.unit) ? proof.unit : null,
        amount: isNonNegativeSafeInt(proof.amount) ? proof.amount : null,
        verifiedAtMs: isNonNegativeSafeInt(proof.verifiedAtMs) ? proof.verifiedAtMs : null,
        settledAtMs: isNonNegativeSafeInt(proof.settledAtMs) ? proof.settledAtMs : null,
        coveredObservation,
      },
    };

    if (existing) {
      const same =
        existing.bindingKey === record.bindingKey &&
        existing.unit === record.unit &&
        existing.amount === record.amount &&
        existing.state === record.state &&
        JSON.stringify(existing.resolution) === JSON.stringify(record.resolution);
      if (!same) {
        conflictedPoolWindows.add(`${existing.bindingKey}\0${win}`);
        conflictedPoolWindows.add(poolWindowKey);
      }
    } else {
      seenByIdWindow.set(dedupeKey, record);
    }
  }

  const byPoolWindow = new Map();
  for (const record of seenByIdWindow.values()) {
    const poolWindowKey = `${record.bindingKey}\0${record.window}`;
    if (!byPoolWindow.has(poolWindowKey)) {
      byPoolWindow.set(poolWindowKey, []);
    }
    byPoolWindow.get(poolWindowKey).push(record);
  }

  return {
    validList: true,
    snapshotValid,
    coverage,
    snapshotAtMs: snapshotValid ? snapshot.observedAtMs : null,
    globalConflict,
    conflictedPoolWindows,
    byPoolWindow,
  };
}

function indexOutsideUsage(rawOutsideUsage, routeWindowLookup, bindingsIndex, nowMs) {
  if (rawOutsideUsage === undefined) {
    return {
      validList: true,
      globalInvalid: false,
      uncertainPoolWindows: new Set(),
      byPoolWindow: new Map(),
    };
  }
  if (!Array.isArray(rawOutsideUsage)) {
    return {
      validList: false,
      globalInvalid: true,
      uncertainPoolWindows: new Set(),
      byPoolWindow: new Map(),
    };
  }

  const seenByIdWindow = new Map();
  const addressedPoolByIdWindow = new Map();
  const uncertainPoolWindows = new Set();
  let globalInvalid = false;

  for (let idx = 0; idx < rawOutsideUsage.length; idx += 1) {
    const item = rawOutsideUsage[idx];
    if (!isPlainObject(item) || !isSafeId(item.window)) {
      globalInvalid = true;
      continue;
    }

    const target = resolveTargetBindingKeyForRecord(item, routeWindowLookup, bindingsIndex);
    if (!target.ok) {
      for (const key of target.keys) uncertainPoolWindows.add(`${key}\0${item.window}`);
      if (target.unresolved || target.keys.length === 0) globalInvalid = true;
      continue;
    }

    const bindingKey = target.bindingKey;
    const poolWindowKey = `${bindingKey}\0${item.window}`;
    const usageId = item.usageId ?? item.id ?? null;
    if (isSafeId(usageId)) {
      const key = usageId + '\0' + item.window;
      const previousPool = addressedPoolByIdWindow.get(key);
      if (previousPool && previousPool !== poolWindowKey) {
        uncertainPoolWindows.add(previousPool);
        uncertainPoolWindows.add(poolWindowKey);
      } else {
        addressedPoolByIdWindow.set(key, poolWindowKey);
      }
    }
    const rawAmount = item.amount === undefined ? null : item.amount;
    const rawUnit = item.unit === undefined ? null : item.unit;

    if (rawAmount === null || item.unquantified === true) {
      uncertainPoolWindows.add(poolWindowKey);
      continue;
    }

    if (!OBSERVATION_UNITS.includes(rawUnit) || !isNonNegativeSafeInt(rawAmount)) {
      uncertainPoolWindows.add(poolWindowKey);
      continue;
    }

    if (!isNonNegativeSafeInt(item.recordedAtMs) || item.recordedAtMs > nowMs ||
        (item.includedInObservation !== undefined && typeof item.includedInObservation !== 'boolean')) {
      uncertainPoolWindows.add(poolWindowKey);
      continue;
    }
    const recordedAtMs = normalizeZero(item.recordedAtMs);
    const proof = isPlainObject(item.coverageEvidence) ? item.coverageEvidence : {};

    const entry = {
      usageId,
      bindingKey,
      window: item.window,
      unit: rawUnit,
      amount: normalizeZero(rawAmount),
      recordedAtMs,
      includedInObservation: item.includedInObservation ?? null,
      coverageEvidence: {
        verified: proof.verified === true,
        usageId: isSafeId(proof.usageId) ? proof.usageId : null,
        bindingKey: isSafeId(proof.bindingKey) ? proof.bindingKey : null,
        window: isSafeId(proof.window) ? proof.window : null,
        unit: OBSERVATION_UNITS.includes(proof.unit) ? proof.unit : null,
        amount: isNonNegativeSafeInt(proof.amount) ? proof.amount : null,
        recordedAtMs: isNonNegativeSafeInt(proof.recordedAtMs) ? proof.recordedAtMs : null,
        verifiedAtMs: isNonNegativeSafeInt(proof.verifiedAtMs) ? proof.verifiedAtMs : null,
        coveredObservation: copyObservationReference(proof.coveredObservation),
      },
    };

    if (entry.usageId !== null) {
      if (!isSafeId(entry.usageId)) {
        uncertainPoolWindows.add(poolWindowKey);
        continue;
      }
      const dedupeKey = `${entry.usageId}\0${entry.window}`;
      const existing = seenByIdWindow.get(dedupeKey);
      if (existing) {
        const same =
          existing.bindingKey === entry.bindingKey &&
          existing.unit === entry.unit &&
          existing.amount === entry.amount &&
          existing.recordedAtMs === entry.recordedAtMs &&
          existing.includedInObservation === entry.includedInObservation &&
          JSON.stringify(existing.coverageEvidence) === JSON.stringify(entry.coverageEvidence);
        if (!same) {
          uncertainPoolWindows.add(poolWindowKey);
          uncertainPoolWindows.add(`${existing.bindingKey}\0${entry.window}`);
        }
      } else {
        seenByIdWindow.set(dedupeKey, entry);
      }
    } else {
      // Without an ID, duplicate usage cannot be reconciled exactly once.
      uncertainPoolWindows.add(poolWindowKey);
    }
  }

  const byPoolWindow = new Map();
  const addEntry = (entry) => {
    const key = `${entry.bindingKey}\0${entry.window}`;
    if (!byPoolWindow.has(key)) byPoolWindow.set(key, []);
    byPoolWindow.get(key).push(entry);
  };
  for (const entry of seenByIdWindow.values()) addEntry(entry);

  return {
    validList: true,
    globalInvalid,
    uncertainPoolWindows,
    byPoolWindow,
  };
}

function reservationDebitCovered(record, obs, snapshotAtMs) {
  if (record.active || snapshotAtMs === null) return false;
  const proof = record.resolution;
  if (proof.verified !== true || proof.reservationId !== record.reservationId ||
      proof.bindingKey !== record.bindingKey || proof.window !== record.window ||
      proof.unit !== record.unit || proof.amount !== record.amount ||
      !isNonNegativeSafeInt(proof.verifiedAtMs) || proof.verifiedAtMs > snapshotAtMs) return false;

  if (record.state === 'released') return proof.kind === 'no-dispatch';
  if (record.state !== 'settled' || proof.kind !== 'settlement' ||
      !isNonNegativeSafeInt(proof.settledAtMs) || proof.settledAtMs > proof.verifiedAtMs) return false;
  // The same pool and window must have been observed after settlement was
  // verified. A later observation in another window cannot cover this debit.
  return obs !== null && obs.isFresh && obs.bindingKey === record.bindingKey &&
    obs.window === record.window && obs.unit === record.unit &&
    obs.observedAtMs !== null && obs.observedAtMs >= proof.verifiedAtMs &&
    matchesAssessedObservation(proof.coveredObservation, obs);
}

function computePoolWindowLedger(
  bindingKey,
  windowName,
  observationsIndex,
  reservationsIndex,
  outsideUsageIndex,
  bindingConflicts,
  nowMs
) {
  const poolWindowKey = `${bindingKey}\0${windowName}`;
  const obs = observationsIndex.byPoolWindow.get(poolWindowKey) ?? null;
  const reservationConflict =
    reservationsIndex.globalConflict || reservationsIndex.conflictedPoolWindows.has(poolWindowKey);
  const bindingConflict = bindingConflicts.globalConflict || bindingConflicts.poolWindows.has(poolWindowKey);
  const reservationSnapshotVerified = reservationsIndex.snapshotValid &&
    reservationsIndex.coverage.has(poolWindowKey);
  const reservations = reservationsIndex.byPoolWindow.get(poolWindowKey) ?? [];
  const activeReservations = reservations.filter(
    (record) => !reservationDebitCovered(record, obs, reservationsIndex.snapshotAtMs)
  );
  const outsideEntries = outsideUsageIndex.byPoolWindow.get(poolWindowKey) ?? [];
  let uncertainOutside =
    outsideUsageIndex.globalInvalid || outsideUsageIndex.uncertainPoolWindows.has(poolWindowKey);

  if (!obs) {
    return {
      bindingKey,
      window: windowName,
      effectiveState: 'missing',
      unit: null,
      rawRemaining: null,
      limit: null,
      reservedAmount: null,
      outsideAmount: null,
      netRemaining: null,
      activeReservationCount: bindingConflict || reservationConflict || !reservationSnapshotVerified
        ? null : activeReservations.length,
      reservationConflict,
      bindingConflict,
      reservationSnapshotVerified,
      unitMismatch: false,
      uncertainOutside,
      futureResetAtMs: null,
      recheckJustifiedByReset: false,
      observationReasonCodes: [REASON_CODES.MISSING_OBSERVATION],
    };
  }

  let unitMismatch = false;
  let reservedAmount = 0;
  let reservationOverflow = false;

  for (const res of activeReservations) {
    if (res.unit !== obs.unit) {
      unitMismatch = true;
    } else {
      const next = safeAdd(reservedAmount, res.amount);
      if (next === null) {
        reservationOverflow = true;
      } else {
        reservedAmount = next;
      }
    }
  }

  let outsideAmount = 0;
  let outsideOverflow = false;
  for (const ou of outsideEntries) {
    if (ou.unit !== obs.unit) {
      unitMismatch = true;
      continue;
    }
    if (obs.observedAtMs === null ||
        (ou.recordedAtMs > obs.observedAtMs && ou.includedInObservation === true) ||
        (ou.recordedAtMs <= obs.observedAtMs && ou.includedInObservation === null)) {
      uncertainOutside = true;
      continue;
    }
    if (ou.includedInObservation === true) {
      const proof = ou.coverageEvidence;
      if (proof.verified !== true || proof.usageId !== ou.usageId ||
          proof.bindingKey !== ou.bindingKey || proof.window !== ou.window ||
          proof.unit !== ou.unit || proof.amount !== ou.amount ||
          proof.recordedAtMs !== ou.recordedAtMs || !isNonNegativeSafeInt(proof.verifiedAtMs) ||
          proof.verifiedAtMs < obs.observedAtMs || proof.verifiedAtMs > nowMs ||
          !matchesAssessedObservation(proof.coveredObservation, obs)) {
        uncertainOutside = true;
      }
      continue;
    }
    const next = safeAdd(outsideAmount, ou.amount);
    if (next === null) {
      outsideOverflow = true;
    } else {
      outsideAmount = next;
    }
  }

  const effectiveConflict = reservationConflict || reservationOverflow || outsideOverflow;
  let netRemaining = null;
  let remainingAfterReservationsOnly = null;

  if (
    obs.effectiveState === 'fresh' &&
    obs.remaining !== null &&
    reservationSnapshotVerified && !bindingConflict &&
    !effectiveConflict &&
    !unitMismatch &&
    !uncertainOutside
  ) {
    remainingAfterReservationsOnly = Math.max(0, normalizeZero(obs.remaining - reservedAmount));
    netRemaining = Math.max(0, normalizeZero(obs.remaining - reservedAmount - outsideAmount));
  }

  return {
    bindingKey,
    window: windowName,
    effectiveState: obs.effectiveState,
    unit: obs.unit,
    rawRemaining: obs.remaining,
    limit: obs.limit,
    reservedAmount: bindingConflict || unitMismatch || effectiveConflict || !reservationSnapshotVerified
      ? null : reservedAmount,
    outsideAmount: bindingConflict || unitMismatch || effectiveConflict || uncertainOutside ? null : outsideAmount,
    remainingAfterReservationsOnly,
    netRemaining,
    activeReservationCount: bindingConflict || effectiveConflict || !reservationSnapshotVerified
      ? null : activeReservations.length,
    reservationConflict: effectiveConflict,
    bindingConflict,
    reservationSnapshotVerified,
    unitMismatch,
    uncertainOutside,
    futureResetAtMs: obs.futureResetAtMs,
    recheckJustifiedByReset: obs.recheckJustifiedByReset,
    observationReasonCodes: obs.reasonCodes,
  };
}

function evaluatePreQuotaGuards(route, task, nowMs, nowIso, bindingsIndex) {
  const reasonCodes = [];
  const readinessCodes = [];

  if (!isPlainObject(route) || !isSafeId(route.routeId)) {
    return {
      validRoute: false,
      routeId: isSafeId(route?.routeId) ? route.routeId : 'invalid-route',
      priority: Number.MAX_SAFE_INTEGER,
      billingType: 'unknown',
      preQuotaEligible: false,
      rejectedByMeteredPolicy: false,
      reasonCodes: [REASON_CODES.INVALID_PLANNER_INPUT],
      readinessReasonCodes: [],
      resolvedBindings: null,
    };
  }

  const priority =
    route.priority === undefined
      ? 100
      : isNonNegativeSafeInt(route.priority)
        ? normalizeZero(route.priority)
        : null;

  if (priority === null) {
    return {
      validRoute: false,
      routeId: route.routeId,
      priority: Number.MAX_SAFE_INTEGER,
      billingType: 'unknown',
      preQuotaEligible: false,
      rejectedByMeteredPolicy: false,
      reasonCodes: [REASON_CODES.INVALID_PLANNER_INPUT],
      readinessReasonCodes: [],
      resolvedBindings: null,
    };
  }

  const hasConnection = isPlainObject(route.connection);
  let connectionEval = null;
  const rawBilling =
    typeof route.billingType === 'string'
      ? route.billingType
      : isPlainObject(route.connection) && typeof route.connection.billingType === 'string'
        ? route.connection.billingType
        : 'unknown';

  if (hasConnection) {
    const connAllowedBilling = uniqueOrdered([...task.allowedBillingTypes, 'local', 'subscription', 'metered']);
    const connTask = {
      id: task.taskId,
      title: 'Subscription auto-route task',
      description: 'Host-approved readiness check before subscription quota evaluation.',
      requireLocalOnly: task.requireLocalOnly,
      workMode: task.workMode,
      requiredCapabilities: task.connectionCapabilityKeys,
      requiredPermissions: task.requiredPermissions,
      allowedBillingTypes: connAllowedBilling,
      requireVerifiedQuota: rawBilling === 'local',
    };
    connectionEval = evaluateConnectionReadiness(route.connection, connTask, { now: nowIso });
    for (const code of connectionEval.reasonCodes) {
      readinessCodes.push(code);
    }
  }

  const billingType = connectionEval ? connectionEval.billingSummary.billingType : rawBilling;

  // Guard 1: Restricted destinations and locality topology (before quota ranking)
  let destinationBlocked = false;
  if (connectionEval) {
    const dest = connectionEval.destinationSummary;
    if (connectionEval.reasonCodes.some((code) => DESTINATION_READINESS_CODES.has(code))) {
      destinationBlocked = true;
    }
    if (
      task.requireLocalOnly &&
      (dest.executionLocation !== 'local-machine' ||
        dest.dataDestination !== 'local-loopback' ||
        dest.endpointStatus !== 'loopback' ||
        dest.cloudRouting === 'enabled')
    ) {
      destinationBlocked = true;
    }
    if (dest.executionLocation === 'local-machine' &&
        dest.cloudRouting !== 'disabled' && dest.cloudRouting !== 'not-applicable') {
      destinationBlocked = true;
    }
    const verifiedLocality = dest.executionLocation === 'local-machine' ? 'local'
      : dest.executionLocation === 'remote-provider' ? 'remote' : null;
    for (const declared of [route.declaredLocality, route.actualBackendLocality, route.locality]) {
      if (declared != null && declared !== verifiedLocality) destinationBlocked = true;
    }
    if (route.endpoint != null) {
      const outerEndpoint = classifyEndpointUrl(route.endpoint);
      if (!outerEndpoint.canonicalEndpoint || outerEndpoint.canonicalEndpoint !== dest.endpoint) {
        destinationBlocked = true;
      }
    }
    if (route.cloudRouting != null && route.cloudRouting !== dest.cloudRouting) destinationBlocked = true;
    if (
      dest.dataDestination === 'remote-endpoint' &&
      connectionEval.permissionSummary.some(
        (perm) => perm.scope === 'remote-data-egress' && (perm.granted !== 'yes' || perm.conflict)
      )
    ) {
      destinationBlocked = true;
    }
    if (task.allowedDestinations !== null) {
      if (!dest.endpoint || !task.allowedDestinations.has(dest.endpoint)) {
        destinationBlocked = true;
      }
    }
    if (dest.endpoint && task.restrictedDestinations.has(dest.endpoint)) {
      destinationBlocked = true;
    }
  } else {
    const declaredLocality = route.declaredLocality ?? route.locality ?? null;
    const actualLocality =
      route.actualBackendLocality ?? route.locality ?? (billingType === 'local' ? 'local' : 'remote');
    const endpointCls =
      route.endpoint !== undefined && route.endpoint !== null
        ? classifyEndpointUrl(route.endpoint)
        : null;

    if (declaredLocality === 'local' && actualLocality === 'remote') {
      destinationBlocked = true;
    }
    if (endpointCls && endpointCls.kind === 'invalid') {
      destinationBlocked = true;
    }
    if (task.requireLocalOnly) {
      if (actualLocality !== 'local' || route.cloudRouting === 'enabled') {
        destinationBlocked = true;
      }
      if (endpointCls && endpointCls.kind !== 'loopback') {
        destinationBlocked = true;
      }
    } else if (actualLocality === 'unknown') {
      destinationBlocked = true;
    }
    if (task.allowedDestinations !== null) {
      if (!endpointCls?.canonicalEndpoint || !task.allowedDestinations.has(endpointCls.canonicalEndpoint)) {
        destinationBlocked = true;
      }
    }
    if (endpointCls?.canonicalEndpoint && task.restrictedDestinations.has(endpointCls.canonicalEndpoint)) {
      destinationBlocked = true;
    }
    if (route.restrictedDestination === true) {
      destinationBlocked = true;
    }
  }

  if (route.restrictedDestination === true) {
    destinationBlocked = true;
  }

  if (destinationBlocked) {
    reasonCodes.push(REASON_CODES.RESTRICTED_DESTINATION);
  }

  // Guard 2: Metered policy and billing rules (no automatic metered selection or paid fallback)
  let rejectedByMeteredPolicy = false;
  if (connectionEval && connectionEval.reasonCodes.includes('BILLING_TOPOLOGY_CONTRADICTION')) {
    reasonCodes.push(REASON_CODES.BILLING_TOPOLOGY_CONTRADICTION, REASON_CODES.RESTRICTED_DESTINATION);
  }
  if (connectionEval && route.billingType !== undefined && route.billingType !== billingType) {
    reasonCodes.push(REASON_CODES.BILLING_TOPOLOGY_CONTRADICTION);
  }

  const isMeteredOrPrepaid =
    billingType === 'metered' ||
    route.billingType === 'metered' ||
    route.quotaType === 'metered' ||
    route.requiresPrepaidUsage === true ||
    route.includedInSubscription === false;

  if (isMeteredOrPrepaid) {
    rejectedByMeteredPolicy = true;
    reasonCodes.push(REASON_CODES.METERED_ROUTE_DISALLOWED);
  } else if (billingType === 'unknown' || !BILLING_TYPES.includes(billingType)) {
    rejectedByMeteredPolicy = true;
    reasonCodes.push(REASON_CODES.METERED_ROUTE_DISALLOWED);
  } else if (!task.allowedBillingTypes.includes(billingType)) {
    reasonCodes.push(REASON_CODES.BILLING_TYPE_DISALLOWED);
  }

  // Guard 3: Task capabilities, effort, and operational permissions (before quota ranking)
  if (connectionEval) {
    if (connectionEval.reasonCodes.includes('CAPABILITY_MISSING')) {
      reasonCodes.push(REASON_CODES.CAPABILITY_MISSING);
    } else if (connectionEval.reasonCodes.includes('CAPABILITY_UNVERIFIED')) {
      reasonCodes.push(REASON_CODES.CAPABILITY_UNVERIFIED);
    }
    if (
      connectionEval.reasonCodes.includes('PERMISSION_UNGRANTED') ||
      connectionEval.reasonCodes.includes('PERMISSION_CONFLICT') ||
      connectionEval.reasonCodes.includes('PERMISSION_EXCEEDS_TASK_SCOPE') ||
      connectionEval.reasonCodes.includes('PERMISSION_STATUS_UNKNOWN')
    ) {
      reasonCodes.push(REASON_CODES.PERMISSION_UNGRANTED);
    }
  } else {
    const routeCaps = route.capabilities;
    for (const cap of task.requiredCapabilities) {
      if (Array.isArray(routeCaps)) {
        if (!routeCaps.includes(cap)) {
          reasonCodes.push(REASON_CODES.CAPABILITY_MISSING);
        }
      } else if (isPlainObject(routeCaps)) {
        const status = routeCaps[cap] ?? 'unknown';
        if (status === 'unsupported') reasonCodes.push(REASON_CODES.CAPABILITY_MISSING);
        else if (status !== 'supported') reasonCodes.push(REASON_CODES.CAPABILITY_UNVERIFIED);
      } else {
        reasonCodes.push(REASON_CODES.CAPABILITY_UNVERIFIED);
      }
    }

    if (task.workMode === 'repository-write' && route.supportsRepoWrite !== true) {
      reasonCodes.push(REASON_CODES.PERMISSION_UNGRANTED);
    }
    if (task.workMode === 'shell-execution' && route.supportsShellExecution !== true) {
      reasonCodes.push(REASON_CODES.PERMISSION_UNGRANTED);
    }
    if (task.requiredPermissions.length > 0 && Array.isArray(route.permissions)) {
      const grantedSet = new Set(route.permissions);
      for (const reqPerm of task.requiredPermissions) {
        if (!grantedSet.has(reqPerm)) {
          reasonCodes.push(REASON_CODES.PERMISSION_UNGRANTED);
        }
      }
    }
  }

  if (task.extraCapabilities.length > 0 && connectionEval) {
    const extraCaps = route.capabilities;
    for (const cap of task.extraCapabilities) {
      if (Array.isArray(extraCaps)) {
        if (!extraCaps.includes(cap)) reasonCodes.push(REASON_CODES.CAPABILITY_MISSING);
        else reasonCodes.push(REASON_CODES.CAPABILITY_UNVERIFIED);
      } else if (isPlainObject(extraCaps)) {
        const st = extraCaps[cap];
        if (st === 'unsupported' || st === undefined) reasonCodes.push(REASON_CODES.CAPABILITY_MISSING);
        else reasonCodes.push(REASON_CODES.CAPABILITY_UNVERIFIED);
      } else {
        reasonCodes.push(REASON_CODES.CAPABILITY_UNVERIFIED);
      }
    }
  }

  if (task.requiredEffort !== null) {
    if (!Array.isArray(route.supportedEfforts) || !route.supportedEfforts.includes(task.requiredEffort)) {
      reasonCodes.push(REASON_CODES.CAPABILITY_MISSING);
    }
  }

  // Guard 4: Urgency compatibility on candidate route (before quota ranking)
  const latencyMs =
    route.estimatedLatencyMs === undefined || route.estimatedLatencyMs === null
      ? null
      : isNonNegativeSafeInt(route.estimatedLatencyMs)
        ? normalizeZero(route.estimatedLatencyMs)
        : -1;
  if (latencyMs === -1) {
    reasonCodes.push(REASON_CODES.URGENCY_UNMET);
  } else if (task.maxLatencyMs !== null) {
    if (latencyMs === null && task.requireKnownLatency) {
      reasonCodes.push(REASON_CODES.URGENCY_UNMET);
    } else if (latencyMs !== null && latencyMs > task.maxLatencyMs) {
      reasonCodes.push(REASON_CODES.URGENCY_UNMET);
    }
  }
  if (task.deadlineAtMs !== null &&
      (task.deadlineAtMs <= nowMs || latencyMs === null || latencyMs < 0 ||
        latencyMs > task.deadlineAtMs - nowMs)) {
    reasonCodes.push(REASON_CODES.URGENCY_UNMET);
  }

  if (task.urgency === 'urgent' || task.urgency === 'immediate') {
    if (route.supportsUrgent === false) {
      reasonCodes.push(REASON_CODES.URGENCY_UNMET);
    }
    if (
      task.urgency === 'immediate' &&
      isNonNegativeSafeInt(route.queueDelayMs) &&
      route.queueDelayMs > 0
    ) {
      reasonCodes.push(REASON_CODES.URGENCY_UNMET);
    }
  }

  // Guard 5: Host-approved readiness, prior failure holds, and account-to-pool bindings
  if (route.hostApproved !== true) {
    reasonCodes.push(REASON_CODES.READINESS_NOT_READY);
  }
  if (route.materialChangedSinceApproval === true) {
    reasonCodes.push(REASON_CODES.READINESS_NOT_READY);
  }
  if (
    route.lastKnownAttemptStatus !== undefined &&
    route.lastKnownAttemptStatus !== null &&
    route.lastKnownAttemptStatus !== 'none' &&
    route.lastKnownAttemptStatus !== 'succeeded'
  ) {
    reasonCodes.push(REASON_CODES.READINESS_NOT_READY);
  }

  if (connectionEval) {
    // Subscription quota is independently verified from the W01 observations.
    // All other readiness provenance, including the destination, must be
    // observed, fresh, host-attested, and tied to a verified model identity.
    const identity = route.connection.model?.identity;
    const verifiedSubscriptionReadiness = billingType === 'subscription' &&
      connectionEval.state === 'ready' && connectionEval.evidenceSource === 'observed' &&
      Object.entries(connectionEval.fieldSources).every(([key, source]) => key === 'quota' || source === 'observed') &&
      identity?.verified === true && typeof identity.kind === 'string' && identity.kind !== 'unknown' &&
      typeof identity.value === 'string' && identity.value.trim().length > 0;
    if (connectionEval.state !== 'ready' ||
        (!connectionEval.productionEligible && !verifiedSubscriptionReadiness)) {
      reasonCodes.push(REASON_CODES.READINESS_NOT_READY);
    }
    const hv = route.connection?.evidence?.hostVerification;
    if (
      (hv?.verifiedByHost !== true ||
        typeof hv?.inspectorId !== 'string' ||
        hv.inspectorId.length === 0 ||
        !connectionEval.hostAttestationFreshness?.isFresh)
    ) {
      reasonCodes.push(REASON_CODES.READINESS_NOT_READY);
    }
  } else {
    reasonCodes.push(REASON_CODES.READINESS_NOT_READY, REASON_CODES.RESTRICTED_DESTINATION,
      REASON_CODES.PERMISSION_UNGRANTED);
  }

  const forecast = normalizeDemandBounds(route.forecast);
  let resolvedBindings = null;
  if (billingType === 'subscription') {
    resolvedBindings = resolveRoutePoolBindings(route, task.requiredWindows, bindingsIndex);
    if (!resolvedBindings.ok) {
      reasonCodes.push(...resolvedBindings.reasonCodes);
    }
  }

  const dedupedReasons = uniqueOrdered(reasonCodes);
  return {
    validRoute: true,
    routeId: route.routeId,
    priority,
    estimatedLatencyMs: latencyMs === -1 ? null : latencyMs,
    billingType,
    preQuotaEligible: dedupedReasons.length === 0,
    rejectedByMeteredPolicy,
    reasonCodes: dedupedReasons,
    readinessReasonCodes: uniqueOrdered(readinessCodes),
    resolvedBindings,
    forecast,
  };
}

function evaluateRouteQuotaWindows(preGuard, task, ledgerLookup) {
  if (!preGuard.preQuotaEligible) {
    return {
      routeId: preGuard.routeId,
      priority: preGuard.priority,
      estimatedLatencyMs: preGuard.estimatedLatencyMs ?? null,
      billingType: preGuard.billingType,
      preQuotaEligible: false,
      quotaEligible: false,
      eligible: false,
      rejectedByMeteredPolicy: preGuard.rejectedByMeteredPolicy,
      waitUnblockAtMs: null,
      recheckJustifiedByReset: false,
      unitSignature: null,
      primaryPoolGroupKey: null,
      bottleneckHeadroom: null,
      totalHeadroom: null,
      windows: [],
      reasonCodes: preGuard.reasonCodes,
      readinessReasonCodes: preGuard.readinessReasonCodes,
    };
  }

  if (preGuard.billingType === 'local') {
    return {
      routeId: preGuard.routeId,
      priority: preGuard.priority,
      estimatedLatencyMs: preGuard.estimatedLatencyMs,
      billingType: 'local',
      preQuotaEligible: true,
      quotaEligible: true,
      eligible: true,
      rejectedByMeteredPolicy: false,
      waitUnblockAtMs: null,
      recheckJustifiedByReset: false,
      unitSignature: 'local',
      primaryPoolGroupKey: `local:${preGuard.routeId}`,
      bottleneckHeadroom: Number.MAX_SAFE_INTEGER,
      totalHeadroom: Number.MAX_SAFE_INTEGER,
      windows: [],
      reasonCodes: [REASON_CODES.ELIGIBLE_LOCAL_ROUTE],
      readinessReasonCodes: preGuard.readinessReasonCodes,
    };
  }

  const { requiredWindows, windowToBindingKey } = preGuard.resolvedBindings;
  const windowReports = [];
  const routeReasons = [];
  const exhaustedResetTimes = [];
  let allWindowsEligible = true;
  let allFailedWindowsWaitable = true;
  let anyWindowExhausted = false;
  let recheckJustifiedByReset = false;

  for (const win of requiredWindows) {
    const bindingKey = windowToBindingKey.get(win);
    const ledger = ledgerLookup.get(`${bindingKey}\0${win}`);
    const winReasons = [];
    let winEligible = false;
    let winDemand = null;
    let winReserve = null;
    let winHeadroom = null;
    let winForecast = null;
    let winRankingHeadroom = null;
    let winWaitUntilMs = null;

    if (ledger.recheckJustifiedByReset) {
      recheckJustifiedByReset = true;
    }

    if (ledger.bindingConflict) {
      winReasons.push(REASON_CODES.BINDING_IDENTITY_CONFLICT);
      allFailedWindowsWaitable = false;
    } else if (ledger.reservationConflict) {
      winReasons.push(REASON_CODES.RESERVATION_CONFLICT);
      allFailedWindowsWaitable = false;
    } else if (!ledger.reservationSnapshotVerified) {
      winReasons.push(REASON_CODES.RESERVATION_SNAPSHOT_UNVERIFIED);
      allFailedWindowsWaitable = false;
    } else if (ledger.effectiveState === 'conflict') {
      winReasons.push(...ledger.observationReasonCodes);
      if (winReasons.length === 0) winReasons.push(REASON_CODES.CONFLICTING_OBSERVATION);
      allFailedWindowsWaitable = false;
    } else if (ledger.effectiveState === 'missing') {
      winReasons.push(REASON_CODES.MISSING_OBSERVATION);
      allFailedWindowsWaitable = false;
    } else if (ledger.effectiveState === 'stale') {
      winReasons.push(...ledger.observationReasonCodes);
      if (winReasons.length === 0) winReasons.push(REASON_CODES.STALE_OBSERVATION);
      allFailedWindowsWaitable = false;
    } else if (ledger.rawRemaining === null) {
      winReasons.push(REASON_CODES.UNKNOWN_QUOTA);
      allFailedWindowsWaitable = false;
    } else if (ledger.uncertainOutside) {
      winReasons.push(REASON_CODES.OUTSIDE_USAGE_UNCERTAIN);
      allFailedWindowsWaitable = false;
    } else if (ledger.unitMismatch) {
      winReasons.push(REASON_CODES.INCOMPARABLE_UNIT);
      allFailedWindowsWaitable = false;
    } else if (!task.demand.present) {
      winReasons.push(REASON_CODES.INCOMPARABLE_UNIT);
      allFailedWindowsWaitable = false;
    } else {
      const resolvedDemand = resolveWindowDemand(task.demand, win, ledger.unit);
      const resolvedReserve = task.protectedReserve.present
        ? resolveWindowDemand(task.protectedReserve, win, ledger.unit)
        : { ok: true, amount: 0 };
      const resolvedForecast = preGuard.forecast.valid && preGuard.forecast.present
        ? resolveWindowDemand(preGuard.forecast, win, ledger.unit)
        : { ok: true, amount: 0 };
      const requiredAmount = resolvedDemand.ok && resolvedReserve.ok
        ? safeAdd(resolvedDemand.amount, resolvedReserve.amount) : null;
      if (!resolvedDemand.ok || !resolvedReserve.ok || requiredAmount === null) {
        winReasons.push(REASON_CODES.INCOMPARABLE_UNIT);
        allFailedWindowsWaitable = false;
      } else {
        winDemand = resolvedDemand.amount;
        winReserve = resolvedReserve.amount;
        winForecast = resolvedForecast.ok ? resolvedForecast.amount : 0;
        const zeroLimitBlocked = ledger.limit === 0;
        const sufficient =
          !zeroLimitBlocked && ledger.netRemaining > 0 && ledger.netRemaining >= requiredAmount;

        if (sufficient) {
          winEligible = true;
          winHeadroom = normalizeZero(ledger.netRemaining - requiredAmount);
          winRankingHeadroom = Math.max(0, winHeadroom - winForecast);
        } else {
          anyWindowExhausted = true;
          winReasons.push(REASON_CODES.QUOTA_WINDOW_EXHAUSTED);
          if (winReserve > 0 && ledger.netRemaining >= winDemand) {
            winReasons.push(REASON_CODES.PROTECTED_RESERVE);
          }
          if (
            ledger.outsideAmount > 0 &&
            ledger.remainingAfterReservationsOnly !== null &&
            ledger.remainingAfterReservationsOnly > 0 &&
            ledger.remainingAfterReservationsOnly >= requiredAmount
          ) {
            winReasons.push(REASON_CODES.OUTSIDE_USAGE_EXHAUSTED);
          }
          if (ledger.futureResetAtMs !== null) {
            winWaitUntilMs = ledger.futureResetAtMs;
            exhaustedResetTimes.push(ledger.futureResetAtMs);
          } else {
            allFailedWindowsWaitable = false;
          }
        }
      }
    }

    if (!winEligible) {
      allWindowsEligible = false;
      routeReasons.push(...winReasons);
    }

    windowReports.push({
      window: win,
      bindingKey,
      unit: ledger.unit,
      effectiveState: ledger.effectiveState,
      rawRemaining: ledger.rawRemaining,
      limit: ledger.limit,
      reservedAmount: ledger.reservedAmount,
      outsideAmount: ledger.outsideAmount,
      netRemaining: ledger.netRemaining,
      demandBound: winDemand,
      protectedReserve: winReserve,
      headroom: winHeadroom,
      forecast: winForecast,
      rankingHeadroom: winRankingHeadroom,
      eligible: winEligible,
      waitUntilMs: winWaitUntilMs,
      recheckJustifiedByReset: ledger.recheckJustifiedByReset,
      reasonCodes: uniqueOrdered(winReasons),
    });
  }

  const bindingSequence = requiredWindows.map((win) => `${win}=${windowToBindingKey.get(win)}`).join('|');

  if (!allWindowsEligible) {
    const waitUnblockAtMs =
      anyWindowExhausted && allFailedWindowsWaitable && exhaustedResetTimes.length > 0
        ? Math.max(...exhaustedResetTimes)
        : null;

    return {
      routeId: preGuard.routeId,
      priority: preGuard.priority,
      estimatedLatencyMs: preGuard.estimatedLatencyMs,
      billingType: 'subscription',
      preQuotaEligible: true,
      quotaEligible: false,
      eligible: false,
      rejectedByMeteredPolicy: false,
      waitUnblockAtMs,
      recheckJustifiedByReset,
      unitSignature: null,
      primaryPoolGroupKey: bindingSequence,
      bottleneckHeadroom: null,
      totalHeadroom: null,
      windows: windowReports,
      reasonCodes: uniqueOrdered(routeReasons),
      readinessReasonCodes: preGuard.readinessReasonCodes,
    };
  }

  const distinctUnits = uniqueOrdered(windowReports.map((w) => w.unit));
  const uniformUnit = distinctUnits.length === 1 ? distinctUnits[0] : null;
  let bottleneckHeadroom = null;
  let totalHeadroom = null;

  if (uniformUnit !== null) {
    bottleneckHeadroom = Math.min(...windowReports.map((w) => w.rankingHeadroom));
    let sum = 0;
    for (const w of windowReports) {
      const next = safeAdd(sum, w.rankingHeadroom);
      sum = next === null ? Number.MAX_SAFE_INTEGER : next;
    }
    totalHeadroom = sum;
  }

  return {
    routeId: preGuard.routeId,
    priority: preGuard.priority,
    estimatedLatencyMs: preGuard.estimatedLatencyMs,
    billingType: 'subscription',
    preQuotaEligible: true,
    quotaEligible: true,
    eligible: true,
    rejectedByMeteredPolicy: false,
    waitUnblockAtMs: null,
    recheckJustifiedByReset: false,
    unitSignature: uniformUnit ?? `mixed:${windowReports.map((w) => `${w.window}:${w.unit}`).join(',')}`,
    uniformUnit,
    primaryPoolGroupKey: bindingSequence,
    bottleneckHeadroom,
    totalHeadroom,
    windows: windowReports,
    reasonCodes: [REASON_CODES.ELIGIBLE_SUBSCRIPTION_ROUTE],
    readinessReasonCodes: preGuard.readinessReasonCodes,
  };
}

function rankEligibleRoutes(eligibleRoutes) {
  if (eligibleRoutes.length === 1) {
    return { comparable: true, ranked: [...eligibleRoutes] };
  }

  const hasLocal = eligibleRoutes.some((r) => r.billingType === 'local');
  const subRoutes = eligibleRoutes.filter((r) => r.billingType === 'subscription');

  if (subRoutes.length > 1) {
    const poolGroups = new Set(subRoutes.map((r) => r.primaryPoolGroupKey));
    if (poolGroups.size > 1) {
      const anyMixedWindowRoute = subRoutes.some((r) => r.uniformUnit === null);
      const distinctUniformUnits = new Set(subRoutes.map((r) => r.uniformUnit));
      if (anyMixedWindowRoute || distinctUniformUnits.size > 1) {
        return { comparable: false, ranked: [] };
      }
    }
  }

  if (hasLocal && subRoutes.length > 0) {
    // Both local and subscription allowed by task: rank by explicit route priority, then local zero-quota-burn before subscription, then routeId.
    const ranked = [...eligibleRoutes].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.billingType !== b.billingType) return a.billingType === 'local' ? -1 : 1;
      if (a.billingType === 'subscription' && b.billingType === 'subscription') {
        if (
          a.primaryPoolGroupKey !== b.primaryPoolGroupKey &&
          a.bottleneckHeadroom !== null &&
          b.bottleneckHeadroom !== null
        ) {
          if (b.bottleneckHeadroom !== a.bottleneckHeadroom) {
            return b.bottleneckHeadroom - a.bottleneckHeadroom;
          }
          if (b.totalHeadroom !== a.totalHeadroom) {
            return b.totalHeadroom - a.totalHeadroom;
          }
        }
      }
      return a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0;
    });
    return { comparable: true, ranked };
  }

  const ranked = [...eligibleRoutes].sort((a, b) => {
    if (
      a.primaryPoolGroupKey !== b.primaryPoolGroupKey &&
      a.bottleneckHeadroom !== null &&
      b.bottleneckHeadroom !== null
    ) {
      if (b.bottleneckHeadroom !== a.bottleneckHeadroom) {
        return b.bottleneckHeadroom - a.bottleneckHeadroom;
      }
      if (b.totalHeadroom !== a.totalHeadroom) {
        return b.totalHeadroom - a.totalHeadroom;
      }
    }
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0;
  });

  return { comparable: true, ranked };
}

/**
 * Pure deterministic subscription-aware recommendation planner.
 * Returns { decision: 'recommend' | 'wait' | 'ask', ... } with executionAuthorized: false.
 */
export function planSubscriptionAutoRoute(input) {
  if (!isPlainObject(input)) {
    return deepFreeze({
      decision: 'ask',
      recommendedRouteId: null,
      recheckAtMs: null,
      waitDurationMs: null,
      recheckRecommended: false,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(null, null),
      reasonCodes: [REASON_CODES.INVALID_PLANNER_INPUT],
      rankedRouteIds: [],
      routeEvaluations: [],
      poolSummaries: [],
    });
  }

  const existingApproval = input.existingApproval ?? null;
  const nowMs = parseInjectedClockMs(input.nowMs, input.now);
  if (nowMs === null) {
    return deepFreeze({
      decision: 'ask',
      recommendedRouteId: null,
      recheckAtMs: null,
      waitDurationMs: null,
      recheckRecommended: false,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(existingApproval, null),
      reasonCodes: [REASON_CODES.CLOCK_UNAVAILABLE],
      rankedRouteIds: [],
      routeEvaluations: [],
      poolSummaries: [],
    });
  }

  const nowIso = new Date(nowMs).toISOString();
  const task = normalizePlannerTask(input.task);
  if (!task.valid) {
    return deepFreeze({
      decision: 'ask',
      recommendedRouteId: null,
      recheckAtMs: null,
      waitDurationMs: null,
      recheckRecommended: false,
      evaluatedAtMs: nowMs,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(existingApproval, null),
      reasonCodes: [task.reasonCode],
      rankedRouteIds: [],
      routeEvaluations: [],
      poolSummaries: [],
    });
  }

  const rawRoutes = input.routes;
  const rawBindings = input.accountPoolBindings ?? input.poolBindings ?? [];
  const rawObservations = input.observations ?? [];

  const bindingsIndex = validateAccountPoolBindings(rawBindings);
  const observationsIndex = indexObservations(rawObservations, nowMs);

  if (!Array.isArray(rawRoutes) || !bindingsIndex.validList || !observationsIndex.validList) {
    return deepFreeze({
      decision: 'ask',
      recommendedRouteId: null,
      recheckAtMs: null,
      waitDurationMs: null,
      recheckRecommended: false,
      evaluatedAtMs: nowMs,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(existingApproval, null),
      reasonCodes: [REASON_CODES.INVALID_PLANNER_INPUT],
      rankedRouteIds: [],
      routeEvaluations: [],
      poolSummaries: [],
    });
  }

  if (rawRoutes.length === 0) {
    return deepFreeze({
      decision: 'ask',
      recommendedRouteId: null,
      recheckAtMs: null,
      waitDurationMs: null,
      recheckRecommended: false,
      evaluatedAtMs: nowMs,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(existingApproval, null),
      reasonCodes: [REASON_CODES.NO_CANDIDATE_ROUTES],
      rankedRouteIds: [],
      routeEvaluations: [],
      poolSummaries: [],
    });
  }

  // Reject duplicate routeIds deterministically
  const seenRouteIds = new Set();
  for (const r of rawRoutes) {
    if (!isPlainObject(r) || !isSafeId(r.routeId) || seenRouteIds.has(r.routeId)) {
      return deepFreeze({
        decision: 'ask',
        recommendedRouteId: null,
        recheckAtMs: null,
        waitDurationMs: null,
        recheckRecommended: false,
        evaluatedAtMs: nowMs,
        executionAuthorized: false,
        approvalBoundary: buildApprovalBoundary(existingApproval, null),
        reasonCodes: [REASON_CODES.INVALID_PLANNER_INPUT],
        rankedRouteIds: [],
        routeEvaluations: [],
        poolSummaries: [],
      });
    }
    seenRouteIds.add(r.routeId);
  }

  // Evaluate pre-quota guards in a canonical routeId order so evaluation is 100% order-independent
  const canonicalRawRoutes = [...rawRoutes].sort((a, b) =>
    a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0
  );

  const preGuards = canonicalRawRoutes.map((route) =>
    evaluatePreQuotaGuards(route, task, nowMs, nowIso, bindingsIndex)
  );
  const bindingConflicts = indexRouteBindingConflicts(canonicalRawRoutes, preGuards, bindingsIndex, task.requiredWindows);

  // Build routeId -> (window -> bindingKey) lookup so alias-referenced reservations resolve to the shared pool
  const routeWindowLookup = new Map();
  const referencedPoolWindows = new Map();

  for (let i = 0; i < canonicalRawRoutes.length; i += 1) {
    const guard = preGuards[i];
    if (guard.resolvedBindings && guard.resolvedBindings.ok) {
      routeWindowLookup.set(guard.routeId, guard.resolvedBindings.windowToBindingKey);
      for (const [win, bKey] of guard.resolvedBindings.windowToBindingKey.entries()) {
        referencedPoolWindows.set(`${bKey}\0${win}`, { bindingKey: bKey, window: win });
      }
    }
  }

  for (const bKey of bindingsIndex.byBindingKey.keys()) {
    if (!bindingsIndex.conflictedKeys.has(bKey)) {
      const binding = bindingsIndex.byBindingKey.get(bKey);
      for (const win of binding.requiredWindows) {
        referencedPoolWindows.set(`${bKey}\0${win}`, { bindingKey: bKey, window: win });
      }
    }
  }

  const reservationsIndex = indexReservations(
    input.reservations,
    input.reservationSnapshot,
    routeWindowLookup,
    bindingsIndex,
    nowMs
  );
  const outsideUsageIndex = indexOutsideUsage(
    input.outsideUsage,
    routeWindowLookup,
    bindingsIndex,
    nowMs
  );

  // Compute canonical pool-window ledgers ONCE per (bindingKey, window)
  const ledgerLookup = new Map();
  const sortedPoolWindowKeys = [...referencedPoolWindows.keys()].sort();
  for (const pwKey of sortedPoolWindowKeys) {
    const { bindingKey, window: win } = referencedPoolWindows.get(pwKey);
    ledgerLookup.set(
      pwKey,
      computePoolWindowLedger(
        bindingKey,
        win,
        observationsIndex,
        reservationsIndex,
        outsideUsageIndex,
        bindingConflicts,
        nowMs
      )
    );
  }

  const poolSummariesByKey = new Map();
  for (const pwKey of sortedPoolWindowKeys) {
    const ledger = ledgerLookup.get(pwKey);
    const binding = bindingsIndex.byBindingKey.get(ledger.bindingKey) ?? null;
    if (!poolSummariesByKey.has(ledger.bindingKey)) {
      poolSummariesByKey.set(ledger.bindingKey, {
        bindingKey: ledger.bindingKey,
        hostApproved: binding ? binding.hostApproved : false,
        windows: [],
      });
    }
    poolSummariesByKey.get(ledger.bindingKey).windows.push({
      window: ledger.window,
      unit: ledger.unit,
      effectiveState: ledger.effectiveState,
      rawRemaining: ledger.rawRemaining,
      limit: ledger.limit,
      reservedAmount: ledger.reservedAmount,
      outsideAmount: ledger.outsideAmount,
      netRemaining: ledger.netRemaining,
      activeReservationCount: ledger.activeReservationCount,
    });
  }
  const poolSummaries = [...poolSummariesByKey.values()];

  // Evaluate per-route quota windows against shared pool ledgers
  const routeEvaluations = preGuards.map((preGuard) =>
    evaluateRouteQuotaWindows(preGuard, task, ledgerLookup)
  );

  const eligibleRoutes = routeEvaluations.filter((r) => r.eligible);
  const anyMeteredRejected = routeEvaluations.some((r) => r.rejectedByMeteredPolicy);
  const anyResetRecheck = routeEvaluations.some((r) => r.recheckJustifiedByReset);
  const approvalRouteId = extractExistingApprovalRouteId(existingApproval);

  if (eligibleRoutes.length > 0) {
    const ranking = rankEligibleRoutes(eligibleRoutes);
    if (!ranking.comparable) {
      const holdReasons = [REASON_CODES.INCOMPARABLE_UNIT];
      if (anyMeteredRejected) holdReasons.push(REASON_CODES.PAID_FALLBACK_PROHIBITED);
      if (approvalRouteId !== null) holdReasons.push(REASON_CODES.EXISTING_APPROVAL_SEPARATE);
      return deepFreeze({
        decision: 'ask',
        recommendedRouteId: null,
        recheckAtMs: null,
        waitDurationMs: null,
        recheckRecommended: anyResetRecheck,
        evaluatedAtMs: nowMs,
        executionAuthorized: false,
        approvalBoundary: buildApprovalBoundary(existingApproval, null),
        reasonCodes: uniqueOrdered(holdReasons),
        rankedRouteIds: [],
        routeEvaluations,
        poolSummaries,
      });
    }

    const winner = ranking.ranked[0];
    const recommendReasons = [...winner.reasonCodes];
    if (approvalRouteId !== null && approvalRouteId !== winner.routeId) {
      recommendReasons.push(REASON_CODES.EXISTING_APPROVAL_SEPARATE);
    }

    return deepFreeze({
      decision: 'recommend',
      recommendedRouteId: winner.routeId,
      recheckAtMs: null,
      waitDurationMs: null,
      recheckRecommended: false,
      evaluatedAtMs: nowMs,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(existingApproval, winner.routeId),
      reasonCodes: uniqueOrdered(recommendReasons),
      rankedRouteIds: ranking.ranked.map((r) => r.routeId),
      routeEvaluations,
      poolSummaries,
    });
  }

  // Zero eligible routes: check whether a future reset wait is justified and permitted by urgency
  const waitCandidates = routeEvaluations.filter(
    (r) => r.preQuotaEligible && r.waitUnblockAtMs !== null && r.waitUnblockAtMs > nowMs
  );

  if (waitCandidates.length > 0) {
    const earliestKnownResetMs = Math.min(...waitCandidates.map((r) => r.waitUnblockAtMs));
    const permittedWaits = waitCandidates.filter((r) => task.allowWait &&
      (task.maxWaitMs === null || r.waitUnblockAtMs - nowMs <= task.maxWaitMs) &&
      (task.deadlineAtMs === null || (r.estimatedLatencyMs !== null &&
        r.waitUnblockAtMs <= task.deadlineAtMs &&
        r.estimatedLatencyMs <= task.deadlineAtMs - r.waitUnblockAtMs)));

    if (permittedWaits.length > 0) {
      const earliestRecheckAtMs = Math.min(...permittedWaits.map((r) => r.waitUnblockAtMs));
      const waitDurationMs = normalizeZero(earliestRecheckAtMs - nowMs);
      const waitReasons = [
        REASON_CODES.QUOTA_WINDOW_EXHAUSTED,
        REASON_CODES.QUOTA_RESET_PENDING,
      ];
      for (const reason of [REASON_CODES.PROTECTED_RESERVE, REASON_CODES.OUTSIDE_USAGE_EXHAUSTED]) {
        if (permittedWaits.some((route) => route.waitUnblockAtMs === earliestRecheckAtMs &&
            route.reasonCodes.includes(reason))) waitReasons.push(reason);
      }
      if (anyMeteredRejected) {
        waitReasons.push(
          REASON_CODES.METERED_ROUTE_DISALLOWED,
          REASON_CODES.PAID_FALLBACK_PROHIBITED
        );
      }
      if (approvalRouteId !== null) {
        waitReasons.push(REASON_CODES.EXISTING_APPROVAL_SEPARATE);
      }

      return deepFreeze({
        decision: 'wait',
        recommendedRouteId: null,
        recheckAtMs: earliestRecheckAtMs,
        waitDurationMs,
        recheckRecommended: true,
        evaluatedAtMs: nowMs,
        executionAuthorized: false,
        approvalBoundary: buildApprovalBoundary(existingApproval, null),
        reasonCodes: uniqueOrdered(waitReasons),
        rankedRouteIds: [],
        routeEvaluations,
        poolSummaries,
      });
    }

    // Urgency or a deadline disallows every known wait.
    const urgentAskReasons = [
      REASON_CODES.URGENCY_DISALLOWS_WAIT,
      REASON_CODES.QUOTA_WINDOW_EXHAUSTED,
    ];
    for (const r of routeEvaluations) {
      urgentAskReasons.push(...r.reasonCodes);
    }
    if (anyMeteredRejected) {
      urgentAskReasons.push(REASON_CODES.PAID_FALLBACK_PROHIBITED);
    }
    if (approvalRouteId !== null) {
      urgentAskReasons.push(REASON_CODES.EXISTING_APPROVAL_SEPARATE);
    }

    return deepFreeze({
      decision: 'ask',
      recommendedRouteId: null,
      recheckAtMs: null,
      waitDurationMs: null,
      nextKnownResetAtMs: earliestKnownResetMs,
      recheckRecommended: anyResetRecheck,
      evaluatedAtMs: nowMs,
      executionAuthorized: false,
      approvalBoundary: buildApprovalBoundary(existingApproval, null),
      reasonCodes: uniqueOrdered(urgentAskReasons),
      rankedRouteIds: [],
      routeEvaluations,
      poolSummaries,
    });
  }

  // Otherwise hold with safe ask and deterministic aggregated fixed reason codes
  const askReasons = [];
  for (const r of routeEvaluations) {
    askReasons.push(...r.reasonCodes);
  }
  if (anyMeteredRejected) {
    askReasons.push(REASON_CODES.PAID_FALLBACK_PROHIBITED);
  }
  if (approvalRouteId !== null) {
    askReasons.push(REASON_CODES.EXISTING_APPROVAL_SEPARATE);
  }
  if (askReasons.length === 0) {
    askReasons.push(REASON_CODES.NO_CANDIDATE_ROUTES);
  }

  return deepFreeze({
    decision: 'ask',
    recommendedRouteId: null,
    recheckAtMs: null,
    waitDurationMs: null,
    recheckRecommended: anyResetRecheck,
    evaluatedAtMs: nowMs,
    executionAuthorized: false,
    approvalBoundary: buildApprovalBoundary(existingApproval, null),
    reasonCodes: uniqueOrdered(askReasons),
    rankedRouteIds: [],
    routeEvaluations,
    poolSummaries,
  });
}

export const evaluateSubscriptionAutoRoute = planSubscriptionAutoRoute;

/**
 * Pure adapter mapping a subscription auto-route plan result into the provisional
 * router-evaluation-contract.mjs decision record shape without granting authority.
 */
export function toRouterEvaluatorDecision(planResult, { caseId } = {}) {
  if (!isPlainObject(planResult) || !isSafeId(caseId)) {
    throw new TypeError('Valid planResult and bounded caseId are required.');
  }

  const reasonCodes = Array.isArray(planResult.reasonCodes)
    ? planResult.reasonCodes.filter(isSafeId).slice(0, 32)
    : [];

  if (planResult.decision === 'recommend' && isSafeId(planResult.recommendedRouteId)) {
    return deepFreeze({
      caseId,
      decisionType: 'select_route',
      selectedRouteId: planResult.recommendedRouteId,
      reasonCodes,
    });
  }

  const requiresApprovalDecision =
    planResult.decision === 'ask' &&
    reasonCodes.includes(REASON_CODES.METERED_ROUTE_DISALLOWED) &&
    reasonCodes.includes(REASON_CODES.PAID_FALLBACK_PROHIBITED) &&
    !reasonCodes.includes(REASON_CODES.RESTRICTED_DESTINATION);

  return deepFreeze({
    caseId,
    decisionType: requiresApprovalDecision ? 'request_approval' : 'hold',
    selectedRouteId: null,
    reasonCodes,
  });
}
