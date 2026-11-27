// Local routing-only subscription quota projection for Provider Usage report v1.
// Pure in-memory transformation: no monitor queries, persistence, account
// sessions, filesystem access, network calls, environment reads, or wall-clock calls.

import { createHash } from 'node:crypto';
import { types as utilTypes } from 'node:util';

export const PROVIDER_USAGE_REPORT_FORMAT = 'cydeworks.provider-usage-report';
export const PROVIDER_USAGE_REPORT_SCHEMA_VERSION = 1;
export const QUOTA_PROJECTION_VERSION = 'subscription-quota-projection-v1';
export const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;
export const MAX_BASIS_POINTS = 10_000;

export const QUOTA_WINDOWS = Object.freeze(['five-hour', 'weekly']);
export const REPORT_QUOTA_UNITS = Object.freeze(['percent', 'basis-points', 'tokens']);
export const PROJECTED_QUOTA_UNITS = Object.freeze(['basis-points', 'tokens']);
export const REPORT_WINDOW_STATES = Object.freeze([
  'fresh',
  'stale',
  'missing',
  'conflict',
  'exhausted',
]);
export const QUOTA_OBSERVATION_STATES = Object.freeze([
  'fresh',
  'stale',
  'missing',
  'conflict',
]);

export const PROJECTION_LIMITS = Object.freeze({
  maxRawJsonBytes: 65_536,
  maxAccounts: 64,
  maxWindowsPerAccount: 32,
  maxTotalWindows: 256,
  maxBindings: 128,
  maxObjectKeys: 64,
  maxIgnoredArrayLength: 64,
  maxReportDepth: 12,
  maxReportNodes: 2_048,
  maxProviderLength: 64,
  maxAccountLength: 120,
  maxPoolLength: 64,
  maxSourceLength: 64,
  maxBindingKeyLength: 80,
  maxDiagnosticLength: 240,
  maxIgnoredStringLength: 512,
  maxTimestampLength: 35,
  maxIssues: 32,
});

export const PROTOTYPE_KEYS = Object.freeze([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

export const FORBIDDEN_IDENTIFIERS = Object.freeze([
  ...PROTOTYPE_KEYS,
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);

const PROTOTYPE_KEY_SET = new Set(PROTOTYPE_KEYS);
const FORBIDDEN_IDENTIFIER_SET = new Set(FORBIDDEN_IDENTIFIERS);
const QUOTA_WINDOW_SET = new Set(QUOTA_WINDOWS);
const REPORT_UNIT_SET = new Set(REPORT_QUOTA_UNITS);
const PROJECTED_UNIT_SET = new Set(PROJECTED_QUOTA_UNITS);
const REPORT_WINDOW_STATE_SET = new Set(REPORT_WINDOW_STATES);
const OBSERVATION_STATE_SET = new Set(QUOTA_OBSERVATION_STATES);

const REPORT_KEYS = new Set([
  'schemaVersion',
  'format',
  'reportedAt',
  'generatedAt',
  'asOf',
  'warnings',
  'credits',
  'diagnostic',
  'accounts',
]);

const ACCOUNT_KEYS = new Set([
  'provider',
  'account',
  'pool',
  'quota',
  'usage',
  'credits',
  'diagnostic',
]);

const QUOTA_KEYS = new Set([
  'observedAt',
  'expiresAt',
  'source',
  'pool',
  'windows',
  'bankedResets',
  'credits',
  'diagnostic',
  'state',
]);

const WINDOW_KEYS = new Set([
  'pool',
  'window',
  'unit',
  'remaining',
  'limit',
  'observedAt',
  'expiresAt',
  'resetsAt',
  'bankedResets',
  'diagnostic',
  'state',
]);

const PROVIDER_WINDOW_KEYS = new Set([
  'pool', 'window', 'usedPercent', 'remainingPercent', 'remainingTokens',
  'limitTokens', 'resetsAt', 'state', 'forecast',
]);
const PROVIDER_STATES = new Set(['fresh', 'stale', 'unknown']);
// Quota-capable sources in the registered Provider Usage v1 catalog.
const PROVIDER_QUOTA_SOURCES = new Map([
  ['codex-app-server', {providers: ['codex'], accounts: ['default']}],
  ['claude-code', {providers: ['claude'], accounts: ['default']}],
  ['t3-status', {providers: ['claude', 'antigravity']}],
  ['t3-grok-bot', {providers: ['grok-bot'], accounts: ['default']}],
  ['antigravity-profile', {providers: ['antigravity'], accounts: ['google-1', 'google-2']}],
  ['antigravity-cli', {providers: ['antigravity'], accounts: ['active-cli']}],
  ['provider-export', {}], ['t3-export', {}], ['manual', {}],
]);
const DEFAULT_MAX_AGE_SECONDS = 300;
const MAX_AGE_SECONDS_LIMIT = 86_400;
const OPTIONS_KEYS = new Set(['now', 'bindings', 'maxAgeSeconds']);

const BINDING_KEYS = new Set([
  'provider',
  'account',
  'pool',
  'bindingKey',
  'windows',
  'defaultUnit',
  'requireWindows',
]);

const PROJECTED_ROW_KEY_LIST = Object.freeze([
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
const PROJECTED_ROW_KEY_SET = new Set(PROJECTED_ROW_KEY_LIST);

const OPAQUE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const CONTROL_OR_BIDI_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const LONE_SURROGATE_PATTERN = /[\uD800-\uDFFF]/;
const STRICT_ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const DECIMAL_NUMBER_PATTERN = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

export const ISSUE_MESSAGES = Object.freeze({
  OVERSIZED_JSON: 'Supplied JSON exceeds the maximum permitted byte length.',
  INVALID_JSON: 'Supplied JSON is not valid UTF-8 JSON text.',
  INVALID_OBJECT: 'Expected a plain data object without custom prototypes or proxies.',
  INVALID_ARRAY: 'Expected a dense plain array without holes or extra properties.',
  SYMBOL_PROPERTY_REJECTED: 'Symbol-keyed properties are not allowed.',
  PROTOTYPE_KEY_REJECTED: 'Prototype-related property names and identifiers are not allowed.',
  ACCESSOR_REJECTED: 'Getter and setter accessor properties are not allowed.',
  NON_ENUMERABLE_PROPERTY_REJECTED: 'Non-enumerable own properties are not allowed.',
  CYCLIC_VALUE_REJECTED: 'Cyclic object or array references are not allowed.',
  COLLECTION_LIMIT_EXCEEDED: 'Input exceeds a configured size, depth, or node count limit.',
  MISSING_FIELD: 'A required contract field is missing.',
  UNKNOWN_FIELD: 'An undocumented field is present on a closed contract record.',
  UNSUPPORTED_FORMAT: 'Only the registered Provider Usage report format is supported.',
  UNSUPPORTED_SCHEMA_VERSION: 'Only Provider Usage report schemaVersion 1 is supported.',
  INVALID_BOOLEAN: 'Expected a boolean value.',
  INVALID_STRING: 'Expected a bounded well-formed single-line string without control characters.',
  INVALID_IDENTIFIER: 'Expected a bounded opaque identifier.',
  INVALID_LABEL: 'Expected a bounded non-empty trimmed label without control characters.',
  INVALID_TIMESTAMP: 'Expected a strict ISO-8601 timestamp with explicit UTC or numeric offset.',
  INVALID_CLOCK: 'Expected an explicit injected clock as a strict ISO-8601 string or safe epoch millisecond integer.',
  INVALID_TIMESTAMP_ORDER: 'Quota expiry timestamp cannot precede its observation timestamp.',
  INVALID_WINDOW: 'Expected a supported subscription quota window (five-hour or weekly).',
  INVALID_UNIT: 'Expected a supported quota unit.',
  INVALID_WINDOW_STATE: 'Expected a supported quota window state.',
  INVALID_NUMBER: 'Expected a finite number within the valid unit bounds.',
  INVALID_QUOTA_VALUE: 'Expected a safe nonnegative quota value within the unit bounds or null.',
  REMAINING_EXCEEDS_LIMIT: 'Reported remaining quota cannot exceed the reported window limit.',
  CONTRADICTORY_WINDOW_STATE: 'Reported window state contradicts the supplied remaining quota value.',
  CONFLICTING_POOL_FIELD: 'Pool labels across account, quota, and window levels must not contradict.',
  MISSING_POOL_FIELD: 'Every quota window must belong to a verified pool.',
  DUPLICATE_BINDING_TARGET: 'Host bindings must not map the same provider, account, and pool more than once.',
  DUPLICATE_BINDING_KEY: 'Each host bindingKey must scope exclusively to one configured account and pool.',
});

export const ISSUE_CODES = Object.freeze(Object.keys(ISSUE_MESSAGES));

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && 'value' in desc) {
      deepFreeze(desc.value);
    }
  }
  return value;
}

export const PROVIDER_USAGE_REPORT_V1_CONTRACT = deepFreeze({
  format: PROVIDER_USAGE_REPORT_FORMAT,
  schemaVersion: PROVIDER_USAGE_REPORT_SCHEMA_VERSION,
  rootFields: ['schemaVersion', 'format?', 'reportedAt?', 'generatedAt?', 'credits?', 'diagnostic?', 'accounts'],
  accountFields: ['provider', 'account', 'pool?', 'quota', 'usage', 'credits?', 'diagnostic?'],
  quotaFields: ['observedAt', 'expiresAt?', 'source', 'pool?', 'windows', 'bankedResets?', 'credits?', 'diagnostic?'],
  windowFields: [
    'pool?',
    'window',
    'unit',
    'remaining',
    'limit?',
    'observedAt?',
    'expiresAt?',
    'resetsAt',
    'bankedResets?',
    'diagnostic?',
    'state',
  ],
  providerEnvelopeFields: ['schemaVersion', 'asOf', 'accounts', 'warnings'],
  providerQuotaFields: ['source', 'observedAt', 'state', 'windows', 'credits', 'bankedResets'],
  providerWindowFields: [...PROVIDER_WINDOW_KEYS],
  defaultMaxAgeSeconds: DEFAULT_MAX_AGE_SECONDS,
  windows: QUOTA_WINDOWS,
  reportUnits: REPORT_QUOTA_UNITS,
  projectedUnits: PROJECTED_QUOTA_UNITS,
  windowStates: REPORT_WINDOW_STATES,
  projectedStates: QUOTA_OBSERVATION_STATES,
  ignoredRoutingFields: ['reportedAt', 'generatedAt', 'usage', 'credits', 'bankedResets', 'diagnostic'],
});

function hasWellFormedUnicode(text) {
  if (typeof text.isWellFormed === 'function') {
    return text.isWellFormed();
  }
  return !LONE_SURROGATE_PATTERN.test(text);
}

function pushIssue(issues, location, code) {
  if (issues.length < PROJECTION_LIMITS.maxIssues) {
    issues.push({
      location,
      code,
      message: ISSUE_MESSAGES[code],
    });
  }
}

function failureResult(reasonCode, issues) {
  return deepFreeze({
    ok: false,
    schemaVersion: PROVIDER_USAGE_REPORT_SCHEMA_VERSION,
    projectionVersion: QUOTA_PROJECTION_VERSION,
    executionAuthorized: false,
    reasonCode,
    issues: issues.length > 0
      ? issues
      : [{ location: 'report', code: 'INVALID_OBJECT', message: ISSUE_MESSAGES.INVALID_OBJECT }],
    observations: [],
    projectionDigest: null,
  });
}

function parseStrictIsoDetailed(value) {
  if (typeof value !== 'string') {
    return null;
  }
  if (value.length < 20 || value.length > PROJECTION_LIMITS.maxTimestampLength) {
    return null;
  }
  if (!hasWellFormedUnicode(value)) {
    return null;
  }
  const match = STRICT_ISO_PATTERN.exec(value);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const zoneToken = match[8];
  const signChar = match[9] ?? '';
  const offHour = match[10] !== undefined ? Number(match[10]) : 0;
  const offMinute = match[11] !== undefined ? Number(match[11]) : 0;

  if (month < 1 || month > 12) {
    return null;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  if (day < 1 || day > maxDay) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  let offsetMs = 0;
  if (zoneToken !== 'Z') {
    if (offHour > 23 || offMinute > 59) {
      return null;
    }
    if (signChar === '-' && offHour === 0 && offMinute === 0) {
      return null;
    }
    const magnitude = offHour * 3_600_000 + offMinute * 60_000;
    offsetMs = signChar === '-' ? -magnitude : magnitude;
  }

  const msDigits = fraction.slice(0, 3).padEnd(3, '0');
  const subMsDigits = fraction.length > 3 ? fraction.slice(3).padEnd(6, '0') : '000000';
  const millisecond = Number(msDigits);
  const subMsNs = Number(subMsDigits);

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMs;
  if (!Number.isSafeInteger(utcMs) || utcMs < 0 || utcMs > MAX_DATE_EPOCH_MS) {
    return null;
  }
  if (utcMs === MAX_DATE_EPOCH_MS && subMsNs > 0) {
    return null;
  }
  return { epochMs: utcMs, subMsNs };
}

export function parseStrictIsoTimestamp(value) {
  const parsed = parseStrictIsoDetailed(value);
  return parsed === null ? null : parsed.epochMs;
}

function parseInjectedClock(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATE_EPOCH_MS) {
      return null;
    }
    return { epochMs: value === 0 ? 0 : value, subMsNs: 0 };
  }
  if (typeof value === 'string') {
    return parseStrictIsoDetailed(value);
  }
  return null;
}

// Converts a finite percentage in [0, 100] into integer basis points in [0, 10000]
// using exact decimal digit shifting and conservative downward flooring.
export function percentToBasisPointsDown(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    return null;
  }
  if (percent === 0) {
    return 0;
  }
  const text = String(percent);
  const match = DECIMAL_NUMBER_PATTERN.exec(text);
  if (!match) {
    return null;
  }
  const intPart = match[1];
  const fracPart = match[2] ?? '';
  const exponent = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(exponent)) {
    return null;
  }
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exponent + 2;
  if (decimalPos <= 0) {
    return 0;
  }
  const wholeDigits =
    decimalPos >= digits.length
      ? digits + '0'.repeat(decimalPos - digits.length)
      : digits.slice(0, decimalPos);
  const bps = Number(wholeDigits);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > MAX_BASIS_POINTS) {
    return null;
  }
  return bps === 0 ? 0 : bps;
}

function inspectPlainObject(value, allowedKeys, location, issues, budget) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) {
    pushIssue(issues, location, 'INVALID_OBJECT');
    return null;
  }
  if (++budget.nodes > PROJECTION_LIMITS.maxReportNodes) {
    pushIssue(issues, location, 'COLLECTION_LIMIT_EXCEEDED');
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    pushIssue(issues, location, 'INVALID_OBJECT');
    return null;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    pushIssue(issues, location, 'SYMBOL_PROPERTY_REJECTED');
    return null;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > PROJECTION_LIMITS.maxObjectKeys) {
    pushIssue(issues, location, 'COLLECTION_LIMIT_EXCEEDED');
    return null;
  }

  const snapshot = Object.create(null);
  let ok = true;
  for (const key of keys) {
    if (PROTOTYPE_KEY_SET.has(key)) {
      pushIssue(issues, location, 'PROTOTYPE_KEY_REJECTED');
      ok = false;
      continue;
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
      pushIssue(issues, location, 'ACCESSOR_REJECTED');
      ok = false;
      continue;
    }
    if (!desc.enumerable) {
      pushIssue(issues, location, 'NON_ENUMERABLE_PROPERTY_REJECTED');
      ok = false;
      continue;
    }
    if (allowedKeys !== null && !allowedKeys.has(key)) {
      pushIssue(issues, location, 'UNKNOWN_FIELD');
      ok = false;
      continue;
    }
    snapshot[key] = desc.value;
  }
  return ok ? snapshot : null;
}

function inspectDenseArray(value, maxItems, location, issues, budget) {
  if (!Array.isArray(value) || utilTypes.isProxy(value)) {
    pushIssue(issues, location, 'INVALID_ARRAY');
    return null;
  }
  if (++budget.nodes > PROJECTION_LIMITS.maxReportNodes) {
    pushIssue(issues, location, 'COLLECTION_LIMIT_EXCEEDED');
    return null;
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    pushIssue(issues, location, 'INVALID_ARRAY');
    return null;
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    pushIssue(issues, location, 'SYMBOL_PROPERTY_REJECTED');
    return null;
  }
  const len = value.length;
  if (!Number.isSafeInteger(len) || len < 0 || len > maxItems) {
    pushIssue(issues, location, 'COLLECTION_LIMIT_EXCEEDED');
    return null;
  }
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== len + 1) {
    pushIssue(issues, location, 'INVALID_ARRAY');
    return null;
  }

  const items = [];
  for (let i = 0; i < len; i++) {
    if (++budget.nodes > PROJECTION_LIMITS.maxReportNodes) {
      pushIssue(issues, location, 'COLLECTION_LIMIT_EXCEEDED');
      return null;
    }
    const desc = Object.getOwnPropertyDescriptor(value, i);
    if (!desc || !('value' in desc) || desc.get !== undefined || desc.set !== undefined) {
      pushIssue(issues, location, 'ACCESSOR_REJECTED');
      return null;
    }
    if (!desc.enumerable) {
      pushIssue(issues, location, 'INVALID_ARRAY');
      return null;
    }
    items.push(desc.value);
  }
  return items;
}

function validateIgnoredJsonSubtree(value, location, issues, depth, budget, activeAncestors) {
  if (depth > PROJECTION_LIMITS.maxReportDepth || ++budget.nodes > PROJECTION_LIMITS.maxReportNodes) {
    pushIssue(issues, location, 'COLLECTION_LIMIT_EXCEEDED');
    return false;
  }
  if (value === null || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      pushIssue(issues, location, 'INVALID_NUMBER');
      return false;
    }
    return true;
  }
  if (typeof value === 'string') {
    if (
      value.length > PROJECTION_LIMITS.maxIgnoredStringLength ||
      CONTROL_OR_BIDI_PATTERN.test(value) ||
      !hasWellFormedUnicode(value)
    ) {
      pushIssue(issues, location, 'INVALID_STRING');
      return false;
    }
    return true;
  }
  if (typeof value !== 'object' || utilTypes.isProxy(value)) {
    pushIssue(issues, location, 'INVALID_OBJECT');
    return false;
  }
  if (activeAncestors.has(value)) {
    pushIssue(issues, location, 'CYCLIC_VALUE_REJECTED');
    return false;
  }

  activeAncestors.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = inspectDenseArray(value, PROJECTION_LIMITS.maxIgnoredArrayLength, location, issues, budget);
      if (arr === null) {
        return false;
      }
      let ok = true;
      for (const item of arr) {
        if (!validateIgnoredJsonSubtree(item, location, issues, depth + 1, budget, activeAncestors)) {
          ok = false;
        }
      }
      return ok;
    }

    const obj = inspectPlainObject(value, null, location, issues, budget);
    if (obj === null) {
      return false;
    }
    let ok = true;
    for (const key of Object.keys(obj)) {
      if (!validateIgnoredJsonSubtree(obj[key], location, issues, depth + 1, budget, activeAncestors)) {
        ok = false;
      }
    }
    return ok;
  } finally {
    activeAncestors.delete(value);
  }
}

function validateIgnoredPlainObjectOrNull(value, location, issues, budget) {
  if (value === null) {
    return true;
  }
  if (typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value)) {
    pushIssue(issues, location, 'INVALID_OBJECT');
    return false;
  }
  return validateIgnoredJsonSubtree(value, location, issues, 1, budget, new Set());
}

function validateIgnoredBankedResets(value, location, issues, budget) {
  if (value === null) {
    return true;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      pushIssue(issues, location, 'INVALID_NUMBER');
      return false;
    }
    return true;
  }
  if (typeof value !== 'object' || utilTypes.isProxy(value)) {
    pushIssue(issues, location, 'INVALID_OBJECT');
    return false;
  }
  return validateIgnoredJsonSubtree(value, location, issues, 1, budget, new Set());
}

function validateDiagnosticOrNull(value, location, issues) {
  if (value === null) {
    return true;
  }
  if (
    typeof value !== 'string' ||
    value.length > PROJECTION_LIMITS.maxDiagnosticLength ||
    CONTROL_OR_BIDI_PATTERN.test(value) ||
    !hasWellFormedUnicode(value)
  ) {
    pushIssue(issues, location, 'INVALID_STRING');
    return false;
  }
  return true;
}

function validateOpaqueKey(value, maxLen, location, issues) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLen || !hasWellFormedUnicode(value)) {
    pushIssue(issues, location, 'INVALID_IDENTIFIER');
    return null;
  }
  if (FORBIDDEN_IDENTIFIER_SET.has(value)) {
    pushIssue(issues, location, 'PROTOTYPE_KEY_REJECTED');
    return null;
  }
  if (!OPAQUE_KEY_PATTERN.test(value)) {
    pushIssue(issues, location, 'INVALID_IDENTIFIER');
    return null;
  }
  return value;
}

function validateLabelAlias(value, maxLen, location, issues) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > maxLen ||
    value.trim() !== value ||
    CONTROL_OR_BIDI_PATTERN.test(value) ||
    !hasWellFormedUnicode(value)
  ) {
    pushIssue(issues, location, 'INVALID_LABEL');
    return null;
  }
  if (FORBIDDEN_IDENTIFIER_SET.has(value)) {
    pushIssue(issues, location, 'PROTOTYPE_KEY_REJECTED');
    return null;
  }
  return value;
}

function validateNullableIsoTimestamp(value, location, issues) {
  if (value === null) {
    return { ok: true, parsed: null };
  }
  const parsed = parseStrictIsoDetailed(value);
  if (parsed === null) {
    pushIssue(issues, location, 'INVALID_TIMESTAMP');
    return { ok: false, parsed: null };
  }
  return { ok: true, parsed };
}

function normalizeQuotaValues(unit, rawRemaining, rawLimit, location, issues) {
  const hasRemaining = rawRemaining !== null;
  const hasLimit = rawLimit !== null;

  if (unit === 'percent') {
    let remaining = null;
    let limit = null;
    if (hasRemaining) {
      const converted = percentToBasisPointsDown(rawRemaining);
      if (converted === null) {
        pushIssue(issues, location, 'INVALID_QUOTA_VALUE');
        return null;
      }
      remaining = converted;
    }
    if (hasLimit) {
      const convertedLimit = percentToBasisPointsDown(rawLimit);
      if (convertedLimit === null) {
        pushIssue(issues, location, 'INVALID_QUOTA_VALUE');
        return null;
      }
      limit = convertedLimit;
    }
    if (hasRemaining && hasLimit && rawRemaining > rawLimit) {
      pushIssue(issues, location, 'REMAINING_EXCEEDS_LIMIT');
      return null;
    }
    return { projectedUnit: 'basis-points', remaining, limit };
  }

  if (unit === 'basis-points') {
    let remaining = null;
    let limit = null;
    if (hasRemaining) {
      if (!Number.isSafeInteger(rawRemaining) || rawRemaining < 0 || rawRemaining > MAX_BASIS_POINTS) {
        pushIssue(issues, location, 'INVALID_QUOTA_VALUE');
        return null;
      }
      remaining = rawRemaining === 0 ? 0 : rawRemaining;
    }
    if (hasLimit) {
      if (!Number.isSafeInteger(rawLimit) || rawLimit < 0 || rawLimit > MAX_BASIS_POINTS) {
        pushIssue(issues, location, 'INVALID_QUOTA_VALUE');
        return null;
      }
      limit = rawLimit === 0 ? 0 : rawLimit;
    }
    if (remaining !== null && limit !== null && remaining > limit) {
      pushIssue(issues, location, 'REMAINING_EXCEEDS_LIMIT');
      return null;
    }
    return { projectedUnit: 'basis-points', remaining, limit };
  }

  // unit === 'tokens'
  let remaining = null;
  let limit = null;
  if (hasRemaining) {
    if (!Number.isSafeInteger(rawRemaining) || rawRemaining < 0) {
      pushIssue(issues, location, 'INVALID_QUOTA_VALUE');
      return null;
    }
    remaining = rawRemaining === 0 ? 0 : rawRemaining;
  }
  if (hasLimit) {
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 0) {
      pushIssue(issues, location, 'INVALID_QUOTA_VALUE');
      return null;
    }
    limit = rawLimit === 0 ? 0 : rawLimit;
  }
  if (remaining !== null && limit !== null && remaining > limit) {
    pushIssue(issues, location, 'REMAINING_EXCEEDS_LIMIT');
    return null;
  }
  return { projectedUnit: 'tokens', remaining, limit };
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNullableInts(a, b) {
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return -1;
  }
  if (b === null) {
    return 1;
  }
  return a < b ? -1 : 1;
}

function compareProjectedObservations(a, b) {
  return (
    compareStrings(a.bindingKey, b.bindingKey) ||
    compareStrings(a.window, b.window) ||
    compareStrings(a.unit, b.unit) ||
    compareStrings(a.state, b.state) ||
    compareNullableInts(a.observedAtMs, b.observedAtMs) ||
    compareNullableInts(a.expiresAtMs, b.expiresAtMs) ||
    compareNullableInts(a.resetsAtMs, b.resetsAtMs) ||
    compareNullableInts(a.remaining, b.remaining) ||
    compareNullableInts(a.limit, b.limit)
  );
}

function canonicalString(text) {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x0c) out += '\\f';
    else if (code === 0x0a) out += '\\n';
    else if (code === 0x0d) out += '\\r';
    else if (code === 0x09) out += '\\t';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += text[i];
  }
  return `${out}"`;
}

function canonicalObservationJson(row) {
  const parts = [];
  for (const key of PROJECTED_ROW_KEY_LIST) {
    const val = row[key];
    const encoded = val === null ? 'null' : typeof val === 'string' ? canonicalString(val) : String(val);
    parts.push(`${canonicalString(key)}:${encoded}`);
  }
  return `{${parts.join(',')}}`;
}

function buildCanonicalProjectionDigest(sortedRows) {
  const payload = `{"version":${canonicalString(QUOTA_PROJECTION_VERSION)},"observations":[${sortedRows
    .map(canonicalObservationJson)
    .join(',')}]}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function createProjectedRow(
  bindingKey,
  windowName,
  unit,
  remaining,
  limit,
  observedAtMs,
  expiresAtMs,
  resetsAtMs,
  state
) {
  return Object.freeze({
    bindingKey,
    window: windowName,
    unit,
    remaining,
    limit,
    observedAtMs,
    expiresAtMs,
    resetsAtMs,
    state,
  });
}

function createConflictRow(bindingKey, windowName, unit) {
  return createProjectedRow(bindingKey, windowName, unit, null, null, null, null, null, 'conflict');
}

function createMissingRow(bindingKey, windowName, unit) {
  return createProjectedRow(bindingKey, windowName, unit, null, null, null, null, null, 'missing');
}

export function canonicalizeQuotaObservations(observations) {
  const issues = [];
  const budget = { nodes: 0 };
  let items = null;
  try {
    items = inspectDenseArray(
      observations,
      PROJECTION_LIMITS.maxTotalWindows,
      'observations',
      issues,
      budget
    );
  } catch {
    throw new TypeError('Invalid quota observation list.');
  }
  if (items === null) {
    throw new TypeError('Invalid quota observation list.');
  }

  const normalized = [];
  for (const rawRow of items) {
    let row = null;
    try {
      row = inspectPlainObject(rawRow, PROJECTED_ROW_KEY_SET, 'observations[]', issues, budget);
    } catch {
      throw new TypeError('Invalid quota observation record.');
    }
    if (row === null) {
      throw new TypeError('Invalid quota observation record.');
    }
    for (const key of PROJECTED_ROW_KEY_LIST) {
      if (!(key in row)) {
        throw new TypeError('Missing required quota observation field.');
      }
    }
    const bindingKey = validateOpaqueKey(
      row.bindingKey,
      PROJECTION_LIMITS.maxBindingKeyLength,
      'observations[].bindingKey',
      issues
    );
    if (bindingKey === null || !QUOTA_WINDOW_SET.has(row.window) || !PROJECTED_UNIT_SET.has(row.unit)) {
      throw new TypeError('Invalid quota observation identity or unit.');
    }
    if (!OBSERVATION_STATE_SET.has(row.state)) {
      throw new TypeError('Invalid quota observation state.');
    }
    const maxUnitVal = row.unit === 'basis-points' ? MAX_BASIS_POINTS : Number.MAX_SAFE_INTEGER;
    for (const numKey of ['remaining', 'limit']) {
      const v = row[numKey];
      if (v !== null && (!Number.isSafeInteger(v) || v < 0 || v > maxUnitVal)) {
        throw new TypeError('Invalid quota observation numeric bound.');
      }
    }
    if (row.remaining !== null && row.limit !== null && row.remaining > row.limit) {
      throw new TypeError('Invalid quota observation remaining/limit order.');
    }
    for (const tsKey of ['observedAtMs', 'expiresAtMs', 'resetsAtMs']) {
      const v = row[tsKey];
      if (v !== null && (!Number.isSafeInteger(v) || v < 0 || v > MAX_DATE_EPOCH_MS)) {
        throw new TypeError('Invalid quota observation timestamp.');
      }
    }
    normalized.push(
      createProjectedRow(
        bindingKey,
        row.window,
        row.unit,
        row.remaining === 0 ? 0 : row.remaining,
        row.limit === 0 ? 0 : row.limit,
        row.observedAtMs === 0 ? 0 : row.observedAtMs,
        row.expiresAtMs === 0 ? 0 : row.expiresAtMs,
        row.resetsAtMs === 0 ? 0 : row.resetsAtMs,
        row.state
      )
    );
  }

  normalized.sort(compareProjectedObservations);
  return Object.freeze(normalized);
}

export function computeQuotaProjectionDigest(observations) {
  const canonicalRows = canonicalizeQuotaObservations(observations);
  return buildCanonicalProjectionDigest(canonicalRows);
}

export function parseProviderUsageReportV1(rawJson) {
  const issues = [];
  if (typeof rawJson !== 'string' || !hasWellFormedUnicode(rawJson)) {
    pushIssue(issues, 'json', 'INVALID_JSON');
    return deepFreeze({ ok: false, reasonCode: 'INVALID_REPORT', issues, value: null });
  }
  const byteLength = Buffer.byteLength(rawJson, 'utf8');
  if (byteLength > PROJECTION_LIMITS.maxRawJsonBytes) {
    pushIssue(issues, 'json', 'OVERSIZED_JSON');
    return deepFreeze({ ok: false, reasonCode: 'OVERSIZED_INPUT', issues, value: null });
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    pushIssue(issues, 'json', 'INVALID_JSON');
    return deepFreeze({ ok: false, reasonCode: 'INVALID_REPORT', issues, value: null });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    pushIssue(issues, 'report', 'INVALID_OBJECT');
    return deepFreeze({ ok: false, reasonCode: 'INVALID_REPORT', issues, value: null });
  }
  return { ok: true, reasonCode: null, issues: Object.freeze([]), value: parsed };
}

function validateHostOptions(rawOptions, issues, budget) {
  const opts = inspectPlainObject(rawOptions, OPTIONS_KEYS, 'options', issues, budget);
  if (opts === null) {
    return null;
  }
  if (!('now' in opts) || opts.now === undefined) {
    pushIssue(issues, 'options.now', 'MISSING_FIELD');
  }
  if (!('bindings' in opts) || opts.bindings === undefined) {
    pushIssue(issues, 'options.bindings', 'MISSING_FIELD');
  }
  if (issues.length > 0) {
    return null;
  }

  const maxAgeSeconds = 'maxAgeSeconds' in opts ? opts.maxAgeSeconds : DEFAULT_MAX_AGE_SECONDS;
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > MAX_AGE_SECONDS_LIMIT) {
    pushIssue(issues, 'options.maxAgeSeconds', 'INVALID_QUOTA_VALUE');
    return null;
  }
  const clock = parseInjectedClock(opts.now);
  if (clock === null) {
    pushIssue(issues, 'options.now', 'INVALID_CLOCK');
  }

  const rawBindings = inspectDenseArray(
    opts.bindings,
    PROJECTION_LIMITS.maxBindings,
    'options.bindings',
    issues,
    budget
  );
  if (rawBindings === null) {
    return null;
  }

  const byTuple = new Map();
  const byAccountPair = new Map();
  const seenBindingKeys = new Set();
  const normalizedBindings = [];

  for (const rawBinding of rawBindings) {
    const bObj = inspectPlainObject(
      rawBinding,
      BINDING_KEYS,
      'options.bindings[]',
      issues,
      budget
    );
    if (bObj === null) {
      continue;
    }
    let bOk = true;
    for (const reqKey of ['provider', 'account', 'pool', 'bindingKey']) {
      if (!(reqKey in bObj) || bObj[reqKey] === undefined) {
        pushIssue(issues, 'options.bindings[]', 'MISSING_FIELD');
        bOk = false;
      }
    }
    if (!bOk) {
      continue;
    }

    const provider = validateLabelAlias(
      bObj.provider,
      PROJECTION_LIMITS.maxProviderLength,
      'options.bindings[].provider',
      issues
    );
    const account = validateLabelAlias(
      bObj.account,
      PROJECTION_LIMITS.maxAccountLength,
      'options.bindings[].account',
      issues
    );
    const pool = validateLabelAlias(
      bObj.pool,
      PROJECTION_LIMITS.maxPoolLength,
      'options.bindings[].pool',
      issues
    );
    const bindingKey = validateOpaqueKey(
      bObj.bindingKey,
      PROJECTION_LIMITS.maxBindingKeyLength,
      'options.bindings[].bindingKey',
      issues
    );

    let expectedWindows = QUOTA_WINDOWS;
    if ('windows' in bObj && bObj.windows !== undefined) {
      const winList = inspectDenseArray(
        bObj.windows,
        QUOTA_WINDOWS.length,
        'options.bindings[].windows',
        issues,
        budget
      );
      if (winList === null || winList.length === 0) {
        if (winList !== null) {
          pushIssue(issues, 'options.bindings[].windows', 'INVALID_WINDOW');
        }
        bOk = false;
      } else {
        const winSet = new Set();
        for (const w of winList) {
          if (typeof w !== 'string' || !QUOTA_WINDOW_SET.has(w) || winSet.has(w)) {
            pushIssue(issues, 'options.bindings[].windows', 'INVALID_WINDOW');
            bOk = false;
          } else {
            winSet.add(w);
          }
        }
        expectedWindows = QUOTA_WINDOWS.filter((w) => winSet.has(w));
      }
    }

    let defaultUnit = 'basis-points';
    if ('defaultUnit' in bObj && bObj.defaultUnit !== undefined) {
      if (typeof bObj.defaultUnit !== 'string' || !PROJECTED_UNIT_SET.has(bObj.defaultUnit)) {
        pushIssue(issues, 'options.bindings[].defaultUnit', 'INVALID_UNIT');
        bOk = false;
      } else {
        defaultUnit = bObj.defaultUnit;
      }
    }

    let requireWindows = false;
    if ('requireWindows' in bObj && bObj.requireWindows !== undefined) {
      if (typeof bObj.requireWindows !== 'boolean') {
        pushIssue(issues, 'options.bindings[].requireWindows', 'INVALID_BOOLEAN');
        bOk = false;
      } else {
        requireWindows = bObj.requireWindows;
      }
    }

    if (provider === null || account === null || pool === null || bindingKey === null || !bOk) {
      continue;
    }

    const tupleId = JSON.stringify([provider, account, pool]);
    if (byTuple.has(tupleId)) {
      pushIssue(issues, 'options.bindings[]', 'DUPLICATE_BINDING_TARGET');
      continue;
    }
    if (seenBindingKeys.has(bindingKey)) {
      pushIssue(issues, 'options.bindings[]', 'DUPLICATE_BINDING_KEY');
      continue;
    }

    const entry = {
      provider,
      account,
      pool,
      bindingKey,
      windows: expectedWindows,
      defaultUnit,
      requireWindows,
    };
    byTuple.set(tupleId, entry);
    seenBindingKeys.add(bindingKey);

    const pairId = JSON.stringify([provider, account]);
    let pairList = byAccountPair.get(pairId);
    if (!pairList) {
      pairList = [];
      byAccountPair.set(pairId, pairList);
    }
    pairList.push(entry);
    normalizedBindings.push(entry);
  }

  if (issues.length > 0 || clock === null) {
    return null;
  }

  return {
    clock,
    maxAgeSeconds,
    explicitMaxAge: 'maxAgeSeconds' in opts,
    byTuple,
    byAccountPair,
    bindings: normalizedBindings,
  };
}

function isBeforeTimestamp(leftMs, leftSubNs, rightMs, rightSubNs) {
  return leftMs < rightMs || (leftMs === rightMs && leftSubNs < rightSubNs);
}

function isAfterTimestamp(leftMs, leftSubNs, rightMs, rightSubNs) {
  return leftMs > rightMs || (leftMs === rightMs && leftSubNs > rightSubNs);
}

function evaluateSingleObservationState(
  rawState,
  remaining,
  observedParsed,
  expiresParsed,
  resetsParsed,
  clock
) {
  if (rawState === 'conflict') {
    return 'conflict';
  }
  if (
    rawState === 'missing' ||
    remaining === null ||
    observedParsed === null ||
    expiresParsed === null
  ) {
    return 'missing';
  }
  if (rawState === 'stale') {
    return 'stale';
  }

  // rawState is 'fresh' or 'exhausted': recheck future skew, expiry, and known reset against injected clock.
  if (isAfterTimestamp(observedParsed.epochMs, observedParsed.subMsNs, clock.epochMs, clock.subMsNs)) {
    return 'stale';
  }
  if (!isBeforeTimestamp(clock.epochMs, clock.subMsNs, expiresParsed.epochMs, expiresParsed.subMsNs)) {
    return 'stale';
  }
  if (
    resetsParsed !== null &&
    !isBeforeTimestamp(clock.epochMs, clock.subMsNs, resetsParsed.epochMs, resetsParsed.subMsNs)
  ) {
    return 'stale';
  }
  return 'fresh';
}

export function projectSubscriptionQuotaEvidence(report, options) {
  const optIssues = [];
  const reportIssues = [];
  const budget = { nodes: 0 };

  let hostConfig = null;
  try {
    hostConfig = validateHostOptions(options, optIssues, budget);
  } catch {
    return failureResult('INVALID_OPTIONS', [
      { location: 'options', code: 'INVALID_OBJECT', message: ISSUE_MESSAGES.INVALID_OBJECT },
    ]);
  }
  if (hostConfig === null) {
    return failureResult('INVALID_OPTIONS', optIssues);
  }

  let root = null;
  try {
    root = inspectPlainObject(report, REPORT_KEYS, 'report', reportIssues, budget);
  } catch {
    return failureResult('INVALID_REPORT', [
      { location: 'report', code: 'INVALID_OBJECT', message: ISSUE_MESSAGES.INVALID_OBJECT },
    ]);
  }
  if (root === null) {
    return failureResult('INVALID_REPORT', reportIssues);
  }

  try {
    if (!('schemaVersion' in root) || root.schemaVersion === undefined) {
      pushIssue(reportIssues, 'report.schemaVersion', 'MISSING_FIELD');
    } else if (root.schemaVersion !== PROVIDER_USAGE_REPORT_SCHEMA_VERSION) {
      pushIssue(reportIssues, 'report.schemaVersion', 'UNSUPPORTED_SCHEMA_VERSION');
    }

    if ('format' in root && root.format !== undefined && root.format !== PROVIDER_USAGE_REPORT_FORMAT) {
      pushIssue(reportIssues, 'report.format', 'UNSUPPORTED_FORMAT');
    }

    const providerEnvelope = 'asOf' in root || 'warnings' in root;
    if (providerEnvelope) {
      const asOf = validateNullableIsoTimestamp(root.asOf, 'report.asOf', reportIssues);
      if (asOf.ok && asOf.parsed === null) pushIssue(reportIssues, 'report.asOf', 'MISSING_FIELD');
      const warnings = inspectDenseArray(root.warnings, PROJECTION_LIMITS.maxAccounts, 'report.warnings', reportIssues, budget);
      if (warnings) for (const warning of warnings) {
        validateOpaqueKey(warning, PROJECTION_LIMITS.maxSourceLength, 'report.warnings[]', reportIssues);
      }
    }

    // Validate report-level timestamps if present, then deliberately discard them:
    // a report timestamp must NEVER substitute for an observation timestamp.
    if ('reportedAt' in root && root.reportedAt !== undefined) {
      validateNullableIsoTimestamp(root.reportedAt, 'report.reportedAt', reportIssues);
    }
    if ('generatedAt' in root && root.generatedAt !== undefined) {
      validateNullableIsoTimestamp(root.generatedAt, 'report.generatedAt', reportIssues);
    }
    if ('credits' in root && root.credits !== undefined) {
      validateIgnoredPlainObjectOrNull(root.credits, 'report.credits', reportIssues, budget);
    }
    if ('diagnostic' in root && root.diagnostic !== undefined) {
      validateDiagnosticOrNull(root.diagnostic, 'report.diagnostic', reportIssues);
    }

    if (!('accounts' in root) || root.accounts === undefined) {
      pushIssue(reportIssues, 'report.accounts', 'MISSING_FIELD');
      return failureResult('INVALID_REPORT', reportIssues);
    }

    const rawAccounts = inspectDenseArray(
      root.accounts,
      PROJECTION_LIMITS.maxAccounts,
      'report.accounts',
      reportIssues,
      budget
    );
    if (rawAccounts === null) {
      return failureResult('INVALID_REPORT', reportIssues);
    }

    let totalWindowsSeen = 0;
    const sameSourceBuckets = new Map();
    const nullQuotaBindings = new Map();
    const nonNullQuotaBindings = new Set();
    const emptyWindowsByBindingSource = new Map();

    for (const rawAccount of rawAccounts) {
      const acctObj = inspectPlainObject(
        rawAccount,
        ACCOUNT_KEYS,
        'report.accounts[]',
        reportIssues,
        budget
      );
      if (acctObj === null) {
        continue;
      }

      let acctFieldsPresent = true;
      for (const reqKey of ['provider', 'account', 'quota', 'usage']) {
        if (!(reqKey in acctObj) || acctObj[reqKey] === undefined) {
          pushIssue(reportIssues, 'report.accounts[]', 'MISSING_FIELD');
          acctFieldsPresent = false;
        }
      }
      if (!acctFieldsPresent) {
        continue;
      }

      const provider = validateLabelAlias(
        acctObj.provider,
        PROJECTION_LIMITS.maxProviderLength,
        'report.accounts[].provider',
        reportIssues
      );
      const account = validateLabelAlias(
        acctObj.account,
        PROJECTION_LIMITS.maxAccountLength,
        'report.accounts[].account',
        reportIssues
      );
      let accountPool = null;
      if ('pool' in acctObj && acctObj.pool !== undefined && acctObj.pool !== null) {
        accountPool = validateLabelAlias(
          acctObj.pool,
          PROJECTION_LIMITS.maxPoolLength,
          'report.accounts[].pool',
          reportIssues
        );
      }

      // Validate ignored usage, credits, and diagnostic fields so hostile shapes fail safely.
      validateIgnoredPlainObjectOrNull(
        acctObj.usage,
        'report.accounts[].usage',
        reportIssues,
        budget
      );
      if ('credits' in acctObj && acctObj.credits !== undefined) {
        validateIgnoredPlainObjectOrNull(
          acctObj.credits,
          'report.accounts[].credits',
          reportIssues,
          budget
        );
      }
      if ('diagnostic' in acctObj && acctObj.diagnostic !== undefined) {
        validateDiagnosticOrNull(acctObj.diagnostic, 'report.accounts[].diagnostic', reportIssues);
      }

      const pairId =
        provider !== null && account !== null ? JSON.stringify([provider, account]) : null;

      if (acctObj.quota === null) {
        if (pairId !== null) {
          const matchingBindings =
            accountPool !== null
              ? (() => {
                  const exact = hostConfig.byTuple.get(
                    JSON.stringify([provider, account, accountPool])
                  );
                  return exact ? [exact] : [];
                })()
              : (hostConfig.byAccountPair.get(pairId) ?? []);
          for (const b of matchingBindings) {
            nullQuotaBindings.set(b.bindingKey, b);
          }
        }
        continue;
      }

      const quotaObj = inspectPlainObject(
        acctObj.quota,
        QUOTA_KEYS,
        'report.accounts[].quota',
        reportIssues,
        budget
      );
      if (quotaObj === null) {
        continue;
      }

      let quotaFieldsPresent = true;
      for (const reqKey of ['observedAt', 'source', 'windows']) {
        if (!(reqKey in quotaObj) || quotaObj[reqKey] === undefined) {
          pushIssue(reportIssues, 'report.accounts[].quota', 'MISSING_FIELD');
          quotaFieldsPresent = false;
        }
      }
      if (!quotaFieldsPresent) {
        continue;
      }

      const quotaObserved = validateNullableIsoTimestamp(
        quotaObj.observedAt,
        'report.accounts[].quota.observedAt',
        reportIssues
      );
      if (providerEnvelope && !PROVIDER_STATES.has(quotaObj.state)) {
        pushIssue(reportIssues, 'report.accounts[].quota.state', 'INVALID_WINDOW_STATE');
      }
      let quotaExpires = { ok: true, parsed: null, supplied: false };
      if (providerEnvelope && quotaObserved.parsed !== null) {
        // The accepted four-digit year and bounded host age fit within Date's range.
        quotaExpires.parsed = {
          epochMs: quotaObserved.parsed.epochMs + hostConfig.maxAgeSeconds * 1000,
          subMsNs: quotaObserved.parsed.subMsNs,
        };
      }
      if (providerEnvelope && ('expiresAt' in quotaObj || 'pool' in quotaObj)) {
        pushIssue(reportIssues, 'report.accounts[].quota', 'INVALID_OBJECT');
      } else if ('expiresAt' in quotaObj && quotaObj.expiresAt !== undefined) {
        const res = validateNullableIsoTimestamp(
          quotaObj.expiresAt,
          'report.accounts[].quota.expiresAt',
          reportIssues
        );
        quotaExpires = { ...res, supplied: true };
      }

      if (
        quotaObserved.ok &&
        quotaExpires.ok &&
        quotaObserved.parsed !== null &&
        quotaExpires.parsed !== null &&
        isAfterTimestamp(
          quotaObserved.parsed.epochMs,
          quotaObserved.parsed.subMsNs,
          quotaExpires.parsed.epochMs,
          quotaExpires.parsed.subMsNs
        )
      ) {
        pushIssue(reportIssues, 'report.accounts[].quota.expiresAt', 'INVALID_TIMESTAMP_ORDER');
      }

      const source = validateOpaqueKey(
        quotaObj.source,
        PROJECTION_LIMITS.maxSourceLength,
        'report.accounts[].quota.source',
        reportIssues
      );

      if (providerEnvelope && source !== null) {
        const registration = PROVIDER_QUOTA_SOURCES.get(source);
        if (!registration || (registration.providers && !registration.providers.includes(provider)) ||
            (registration.accounts && !registration.accounts.includes(account))) {
          pushIssue(reportIssues, 'report.accounts[].quota.source', 'INVALID_IDENTIFIER');
        }
      }
      let quotaPool = null;
      if ('pool' in quotaObj && quotaObj.pool !== undefined && quotaObj.pool !== null) {
        quotaPool = validateLabelAlias(
          quotaObj.pool,
          PROJECTION_LIMITS.maxPoolLength,
          'report.accounts[].quota.pool',
          reportIssues
        );
        if (accountPool !== null && quotaPool !== null && accountPool !== quotaPool) {
          pushIssue(reportIssues, 'report.accounts[].quota.pool', 'CONFLICTING_POOL_FIELD');
        }
      }

      if ('bankedResets' in quotaObj && quotaObj.bankedResets !== undefined) {
        validateIgnoredBankedResets(
          quotaObj.bankedResets,
          'report.accounts[].quota.bankedResets',
          reportIssues,
          budget
        );
      }
      if ('credits' in quotaObj && quotaObj.credits !== undefined) {
        validateIgnoredPlainObjectOrNull(
          quotaObj.credits,
          'report.accounts[].quota.credits',
          reportIssues,
          budget
        );
      }
      if ('diagnostic' in quotaObj && quotaObj.diagnostic !== undefined) {
        validateDiagnosticOrNull(
          quotaObj.diagnostic,
          'report.accounts[].quota.diagnostic',
          reportIssues
        );
      }

      const rawWindows = inspectDenseArray(
        quotaObj.windows,
        PROJECTION_LIMITS.maxWindowsPerAccount,
        'report.accounts[].quota.windows',
        reportIssues,
        budget
      );
      if (rawWindows === null) {
        continue;
      }

      totalWindowsSeen += rawWindows.length;
      if (totalWindowsSeen > PROJECTION_LIMITS.maxTotalWindows) {
        pushIssue(reportIssues, 'report.accounts[].quota.windows', 'COLLECTION_LIMIT_EXCEEDED');
        return failureResult('INVALID_REPORT', reportIssues);
      }

      const inheritedPool = quotaPool ?? accountPool;
      if (rawWindows.length === 0 && pairId !== null && source !== null) {
        const matchingBindings =
          inheritedPool !== null
            ? (() => {
                const exact = hostConfig.byTuple.get(
                  JSON.stringify([provider, account, inheritedPool])
                );
                return exact ? [exact] : [];
              })()
            : (hostConfig.byAccountPair.get(pairId) ?? []);
        for (const b of matchingBindings) {
          nonNullQuotaBindings.add(b.bindingKey);
          emptyWindowsByBindingSource.set(JSON.stringify([b.bindingKey, source]), {
            binding: b,
            source,
          });
        }
      }

      for (const rawWin of rawWindows) {
        const inputWindow = inspectPlainObject(
          rawWin,
          providerEnvelope ? PROVIDER_WINDOW_KEYS : WINDOW_KEYS,
          'report.accounts[].quota.windows[]',
          reportIssues,
          budget
        );
        if (inputWindow === null) {
          continue;
        }

        let providerFacts = null;
        let projectedWindows = [inputWindow];
        if (providerEnvelope) {
          const where = 'report.accounts[].quota.windows[]';
          for (const key of ['pool', 'window', 'usedPercent', 'remainingPercent', 'remainingTokens', 'limitTokens', 'resetsAt', 'state']) {
            if (!(key in inputWindow) || inputWindow[key] === undefined) pushIssue(reportIssues, where, 'MISSING_FIELD');
          }
          const {pool, window, state, resetsAt, usedPercent, remainingPercent, remainingTokens, limitTokens} = inputWindow;
          if (!PROVIDER_STATES.has(state)) pushIssue(reportIssues, where, 'INVALID_WINDOW_STATE');
          if (typeof window !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(window) || window.length > 63) {
            pushIssue(reportIssues, where, 'INVALID_WINDOW');
          }
          if ('forecast' in inputWindow) validateIgnoredPlainObjectOrNull(inputWindow.forecast, where, reportIssues, budget);
          if ((usedPercent !== null && percentToBasisPointsDown(usedPercent) === null) ||
              (remainingPercent !== null && percentToBasisPointsDown(remainingPercent) === null) ||
              (usedPercent !== null && remainingPercent !== null &&
                (Math.abs(usedPercent + remainingPercent - 100) > 0.5 ||
                 (usedPercent === 100 && remainingPercent > 0)))) {
            pushIssue(reportIssues, where, 'INVALID_QUOTA_VALUE');
          }
          normalizeQuotaValues('tokens', remainingTokens, limitTokens, where, reportIssues);
          if (!QUOTA_WINDOW_SET.has(window)) continue;
          const target = hostConfig.byTuple.get(JSON.stringify([provider, account, pool]));
          const base = { pool, window, resetsAt, state: state === 'unknown' ? 'missing' : state };
          const percent = remainingPercent ?? (usedPercent === null ? null : 100 - usedPercent);
          providerFacts = {
            percent: [state, usedPercent, remainingPercent],
            tokens: [state, remainingTokens, limitTokens],
            'basis-points': [state],
          };
          projectedWindows = [];
          if (percent !== null) {
            projectedWindows.push({ ...base, unit: 'percent', remaining: state === 'unknown' ? null : percent, limit: 100 });
          }
          if (remainingTokens !== null || limitTokens !== null) {
            projectedWindows.push({ ...base, unit: 'tokens', remaining: state === 'unknown' ? null : remainingTokens, limit: limitTokens });
          }
          if (projectedWindows.length === 0) {
            projectedWindows.push({ ...base, unit: target?.defaultUnit ?? 'basis-points', remaining: null, limit: null });
          }
        }

        for (const winObj of projectedWindows) {
          let winFieldsPresent = true;
          for (const reqKey of ['window', 'unit', 'remaining', 'resetsAt', 'state']) {
            if (!(reqKey in winObj) || winObj[reqKey] === undefined) {
              pushIssue(reportIssues, 'report.accounts[].quota.windows[]', 'MISSING_FIELD');
              winFieldsPresent = false;
            }
          }
          if (!winFieldsPresent) {
            continue;
          }

          let winPool = null;
          if ('pool' in winObj && winObj.pool !== undefined && winObj.pool !== null) {
            winPool = validateLabelAlias(
              winObj.pool,
              PROJECTION_LIMITS.maxPoolLength,
              'report.accounts[].quota.windows[].pool',
              reportIssues
            );
            if (inheritedPool !== null && winPool !== null && winPool !== inheritedPool) {
              pushIssue(
                reportIssues,
                'report.accounts[].quota.windows[].pool',
                'CONFLICTING_POOL_FIELD'
              );
            }
          }
          const effectivePool = winPool ?? inheritedPool;
          if (effectivePool === null) {
            pushIssue(reportIssues, 'report.accounts[].quota.windows[].pool', 'MISSING_POOL_FIELD');
          }

          const windowName = winObj.window;
          if (typeof windowName !== 'string' || !QUOTA_WINDOW_SET.has(windowName)) {
            pushIssue(reportIssues, 'report.accounts[].quota.windows[].window', 'INVALID_WINDOW');
          }

          const rawUnit = winObj.unit;
          if (typeof rawUnit !== 'string' || !REPORT_UNIT_SET.has(rawUnit)) {
            pushIssue(reportIssues, 'report.accounts[].quota.windows[].unit', 'INVALID_UNIT');
          }

          const rawState = winObj.state;
          if (typeof rawState !== 'string' || !REPORT_WINDOW_STATE_SET.has(rawState)) {
            pushIssue(
              reportIssues,
              'report.accounts[].quota.windows[].state',
              'INVALID_WINDOW_STATE'
            );
          }

          const rawLimit = 'limit' in winObj && winObj.limit !== undefined ? winObj.limit : null;
          const normalizedAmounts =
            typeof rawUnit === 'string' && REPORT_UNIT_SET.has(rawUnit)
              ? normalizeQuotaValues(
                  rawUnit,
                  winObj.remaining,
                  rawLimit,
                  'report.accounts[].quota.windows[]',
                  reportIssues
                )
              : null;

          if (normalizedAmounts !== null && typeof rawState === 'string' && REPORT_WINDOW_STATE_SET.has(rawState)) {
            if (rawState === 'exhausted' && normalizedAmounts.remaining !== 0) {
              pushIssue(
                reportIssues,
                'report.accounts[].quota.windows[].state',
                'CONTRADICTORY_WINDOW_STATE'
              );
            }
            if (rawState === 'missing' && normalizedAmounts.remaining !== null) {
              pushIssue(
                reportIssues,
                'report.accounts[].quota.windows[].state',
                'CONTRADICTORY_WINDOW_STATE'
              );
            }
          }

          let effectiveObserved = quotaObserved;
          if ('observedAt' in winObj && winObj.observedAt !== undefined) {
            effectiveObserved = validateNullableIsoTimestamp(
              winObj.observedAt,
              'report.accounts[].quota.windows[].observedAt',
              reportIssues
            );
          }

          let effectiveExpires = quotaExpires;
          if ('expiresAt' in winObj && winObj.expiresAt !== undefined) {
            const res = validateNullableIsoTimestamp(
              winObj.expiresAt,
              'report.accounts[].quota.windows[].expiresAt',
              reportIssues
            );
            effectiveExpires = { ...res, supplied: true };
          }

          if (!providerEnvelope && hostConfig.explicitMaxAge && effectiveObserved.parsed !== null) {
            const epochMs = effectiveObserved.parsed.epochMs + hostConfig.maxAgeSeconds * 1000;
            if (effectiveExpires.parsed === null ||
                isAfterTimestamp(effectiveExpires.parsed.epochMs, effectiveExpires.parsed.subMsNs,
                  epochMs, effectiveObserved.parsed.subMsNs)) {
              effectiveExpires = { ...effectiveExpires, parsed: { epochMs, subMsNs: effectiveObserved.parsed.subMsNs } };
            }
          }

          if (
            effectiveObserved.ok &&
            effectiveExpires.ok &&
            effectiveObserved.parsed !== null &&
            effectiveExpires.parsed !== null &&
            isAfterTimestamp(
              effectiveObserved.parsed.epochMs,
              effectiveObserved.parsed.subMsNs,
              effectiveExpires.parsed.epochMs,
              effectiveExpires.parsed.subMsNs
            )
          ) {
            pushIssue(
              reportIssues,
              'report.accounts[].quota.windows[].expiresAt',
              'INVALID_TIMESTAMP_ORDER'
            );
          }

          const resetsValidated = validateNullableIsoTimestamp(
            winObj.resetsAt,
            'report.accounts[].quota.windows[].resetsAt',
            reportIssues
          );

          if ('bankedResets' in winObj && winObj.bankedResets !== undefined) {
            validateIgnoredBankedResets(
              winObj.bankedResets,
              'report.accounts[].quota.windows[].bankedResets',
              reportIssues,
              budget
            );
          }
          if ('diagnostic' in winObj && winObj.diagnostic !== undefined) {
            validateDiagnosticOrNull(
              winObj.diagnostic,
              'report.accounts[].quota.windows[].diagnostic',
              reportIssues
            );
          }

          if (
            provider === null ||
            account === null ||
            effectivePool === null ||
            source === null ||
            normalizedAmounts === null ||
            !effectiveObserved.ok ||
            !effectiveExpires.ok ||
            !resetsValidated.ok ||
            typeof windowName !== 'string' ||
            !QUOTA_WINDOW_SET.has(windowName) ||
            typeof rawState !== 'string' ||
            !REPORT_WINDOW_STATE_SET.has(rawState)
          ) {
            continue;
          }

          // Only configured bindings reach the coordinator recommendation input.
          const binding = hostConfig.byTuple.get(
            JSON.stringify([provider, account, effectivePool])
          );
          if (!binding) {
            continue;
          }

          nonNullQuotaBindings.add(binding.bindingKey);

          const observedParsed = effectiveObserved.parsed;
          const expiresParsed = effectiveExpires.parsed;
          const resetsParsed = resetsValidated.parsed;

          const projectedState = evaluateSingleObservationState(
            rawState,
            normalizedAmounts.remaining,
            observedParsed,
            expiresParsed,
            resetsParsed,
            hostConfig.clock
          );

          const row =
            projectedState === 'conflict'
              ? createConflictRow(binding.bindingKey, windowName, normalizedAmounts.projectedUnit)
              : createProjectedRow(
                  binding.bindingKey,
                  windowName,
                  normalizedAmounts.projectedUnit,
                  normalizedAmounts.remaining,
                  normalizedAmounts.limit,
                  observedParsed === null ? null : observedParsed.epochMs,
                  expiresParsed === null ? null : expiresParsed.epochMs,
                  resetsParsed === null ? null : resetsParsed.epochMs,
                  projectedState
                );

          const normalizedFactFingerprint = JSON.stringify([
            rawState === 'exhausted' ? 'fresh' : rawState,
            rawUnit === 'basis-points' && winObj.remaining !== null ? winObj.remaining / 100 : winObj.remaining,
            rawUnit === 'basis-points' && rawLimit !== null ? rawLimit / 100 : rawLimit,
            providerFacts?.[rawUnit] ?? null,
            normalizedAmounts.remaining,
            normalizedAmounts.limit,
            observedParsed ? [observedParsed.epochMs, observedParsed.subMsNs] : null,
            expiresParsed ? [expiresParsed.epochMs, expiresParsed.subMsNs] : null,
            resetsParsed ? [resetsParsed.epochMs, resetsParsed.subMsNs] : null,
            projectedState,
          ]);

          const bucketKey = JSON.stringify([
            binding.bindingKey,
            windowName,
            normalizedAmounts.projectedUnit,
            source,
          ]);
          const existingBucket = sameSourceBuckets.get(bucketKey);
          if (!existingBucket) {
            sameSourceBuckets.set(bucketKey, {
              bindingKey: binding.bindingKey,
              source,
              window: windowName,
              unit: normalizedAmounts.projectedUnit,
              fingerprint: normalizedFactFingerprint,
              conflict: projectedState === 'conflict',
              row,
            });
          } else if (existingBucket.conflict || existingBucket.fingerprint !== normalizedFactFingerprint) {
            existingBucket.conflict = true;
            existingBucket.row = createConflictRow(
              binding.bindingKey,
              windowName,
              normalizedAmounts.projectedUnit
            );
          }
        }
      }
    }

    if (reportIssues.length > 0) {
      return failureResult('INVALID_REPORT', reportIssues);
    }

    // Reconcile contradictory binding-level quota:null vs quota:{...} records,
    // and same-source windows:[] vs non-empty windows:[...].
    const conflictedBindings = new Set();
    for (const bindingKey of nullQuotaBindings.keys()) {
      if (nonNullQuotaBindings.has(bindingKey)) {
        conflictedBindings.add(bindingKey);
      }
    }

    const bucketSourcesWithWindows = new Set();
    for (const bucket of sameSourceBuckets.values()) {
      bucketSourcesWithWindows.add(JSON.stringify([bucket.bindingKey, bucket.source]));
    }
    const conflictedBindingSources = new Set();
    for (const bsKey of emptyWindowsByBindingSource.keys()) {
      if (bucketSourcesWithWindows.has(bsKey)) {
        conflictedBindingSources.add(bsKey);
      }
    }

    const projectedRows = [];
    const coveredBindingWindows = new Set();

    for (const bucket of sameSourceBuckets.values()) {
      const bsKey = JSON.stringify([bucket.bindingKey, bucket.source]);
      const finalRow =
        conflictedBindings.has(bucket.bindingKey) || conflictedBindingSources.has(bsKey)
          ? createConflictRow(bucket.bindingKey, bucket.window, bucket.unit)
          : bucket.row;
      projectedRows.push(finalRow);
      coveredBindingWindows.add(JSON.stringify([bucket.bindingKey, bucket.window]));
    }

    // Emit missing (or conflict) rows for bindings whose matched account reported quota:null.
    for (const [bindingKey, binding] of nullQuotaBindings.entries()) {
      const isConflict = conflictedBindings.has(bindingKey);
      for (const win of binding.windows) {
        const bwKey = JSON.stringify([bindingKey, win]);
        if (coveredBindingWindows.has(bwKey)) {
          continue;
        }
        coveredBindingWindows.add(bwKey);
        projectedRows.push(
          isConflict
            ? createConflictRow(bindingKey, win, binding.defaultUnit)
            : createMissingRow(bindingKey, win, binding.defaultUnit)
        );
      }
    }

    // Emit missing (or conflict) rows for bindings that reported windows:[].
    for (const [bsKey, { binding }] of emptyWindowsByBindingSource.entries()) {
      const isConflict =
        conflictedBindings.has(binding.bindingKey) || conflictedBindingSources.has(bsKey);
      for (const win of binding.windows) {
        const bwKey = JSON.stringify([binding.bindingKey, win]);
        if (coveredBindingWindows.has(bwKey) && !isConflict) {
          continue;
        }
        if (coveredBindingWindows.has(bwKey) && isConflict) {
          continue;
        }
        coveredBindingWindows.add(bwKey);
        projectedRows.push(
          isConflict
            ? createConflictRow(binding.bindingKey, win, binding.defaultUnit)
            : createMissingRow(binding.bindingKey, win, binding.defaultUnit)
        );
      }
    }

    // Emit missing rows for bindings configured with requireWindows: true when absent from report.
    for (const binding of hostConfig.bindings) {
      if (!binding.requireWindows) {
        continue;
      }
      for (const win of binding.windows) {
        const bwKey = JSON.stringify([binding.bindingKey, win]);
        if (coveredBindingWindows.has(bwKey)) {
          continue;
        }
        coveredBindingWindows.add(bwKey);
        projectedRows.push(createMissingRow(binding.bindingKey, win, binding.defaultUnit));
      }
    }

    projectedRows.sort(compareProjectedObservations);
    const frozenObservations = Object.freeze(projectedRows);
    const projectionDigest = buildCanonicalProjectionDigest(frozenObservations);

    return deepFreeze({
      ok: true,
      schemaVersion: PROVIDER_USAGE_REPORT_SCHEMA_VERSION,
      projectionVersion: QUOTA_PROJECTION_VERSION,
      executionAuthorized: false,
      observations: frozenObservations,
      projectionDigest,
    });
  } catch {
    return failureResult('INVALID_REPORT', [
      { location: 'report', code: 'INVALID_OBJECT', message: ISSUE_MESSAGES.INVALID_OBJECT },
    ]);
  }
}

export function projectSubscriptionQuotaEvidenceFromJson(rawJson, options) {
  const parsed = parseProviderUsageReportV1(rawJson);
  if (!parsed.ok) {
    return failureResult(parsed.reasonCode, parsed.issues);
  }
  return projectSubscriptionQuotaEvidence(parsed.value, options);
}
