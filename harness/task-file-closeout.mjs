// Pure task file closeout view.
//
// Given a trusted job and a trusted artifact inventory (plain data), classify each
// artifact into separate keep, cleanup-candidate, blocked and review buckets with
// bounded metadata. This module never reads directories, deletes, moves, spawns
// tools or holds handles. A cleanup candidate here is only a proposal: it still
// needs the caller's own actual containment and dependency verification evidence,
// which this view requires to be present, bound to the exact job and path.
//
// Input shape:
//   job: { id }
//   artifacts: [{
//     path,                       scope-relative, slash-separated
//     jobId,                      owning job id, missing or null means unknown ownership
//     kind,                       see ARTIFACT_KINDS. Only scratch is eligible.
//     activity,                   'inactive' | 'active' | 'unknown' (missing means unknown)
//     bytes,                      optional non-negative integer
//     safeDisposable,             optional boolean, known safe disposable scratch
//     retain,                     optional boolean, owner wants it kept
//     previousRejection,          optional { reason, evidenceRef }, any value keeps it blocked
//     verification: {             both required for a candidate
//       containment: { status: 'verified', jobId, path },
//       dependency:  { status: 'verified', jobId, path },
//     },
//   }]

export const MAX_ARTIFACTS = 1000;
export const MAX_PATH_LENGTH = 240;
export const MAX_PATH_SEGMENTS = 24;
export const MAX_SEGMENT_LENGTH = 100;
export const MAX_REASON_LENGTH = 200;
export const MAX_BYTES = 2 ** 50;

export const ARTIFACT_KINDS = Object.freeze([
  'scratch',
  'evidence',
  'deliverable',
  'source',
  'handoff',
  'credential',
  'runtime',
  'backup',
  'log',
  'other',
]);
export const ACTIVITY_VALUES = Object.freeze(['inactive', 'active', 'unknown']);

const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const INVISIBLE_PATTERN = /[​-‏‪-‮⁦-⁩﻿]/;
const INVALID_CHAR_PATTERN = /[<>:"|?*]/;
const DRIVE_PATTERN = /^[A-Za-z]:/;
const ENCODED_SEPARATOR_PATTERN = /%2[ef]|%5c/i;
const SHORT_NAME_PATTERN = /~\d/;
const RESERVED_NAME_PATTERN =
  /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i;
const SANITIZE_PATTERN = /[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g;

export class TaskFileCloseoutError extends Error {
  constructor(code, index) {
    const where = Number.isInteger(index) ? ` (artifact ${index})` : '';
    super(`task file closeout rejected: ${code}${where}`);
    this.name = 'TaskFileCloseoutError';
    this.code = code;
    this.index = Number.isInteger(index) ? index : null;
  }
}

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code, index) {
  throw new TaskFileCloseoutError(code, index);
}

/**
 * Validate one slash-separated scope-relative path. Returns the path unchanged
 * when safe, throws TaskFileCloseoutError with a stable code otherwise.
 */
export function validateScopeRelativePath(value, index) {
  if (typeof value !== 'string') fail('path_type', index);
  if (value.length === 0) fail('path_empty', index);
  if (value.length > MAX_PATH_LENGTH) fail('path_too_long', index);
  if (CONTROL_PATTERN.test(value) || INVISIBLE_PATTERN.test(value)) fail('path_control', index);
  if (DRIVE_PATTERN.test(value)) fail('path_drive', index);
  if (value.startsWith('/')) fail('path_absolute', index);
  if (value.includes('\\')) fail('path_backslash', index);
  if (INVALID_CHAR_PATTERN.test(value)) fail('path_invalid_char', index);

  const segments = value.split('/');
  if (segments.length > MAX_PATH_SEGMENTS) fail('path_too_deep', index);
  for (const segment of segments) {
    if (segment.length === 0) fail('path_empty_segment', index);
    if (segment === '..') fail('path_traversal', index);
    if (segment === '.') fail('path_dot_segment', index);
    if (segment.length > MAX_SEGMENT_LENGTH) fail('path_segment_too_long', index);
    if (segment.endsWith('.') || segment.endsWith(' ') || segment.startsWith(' ')) {
      fail('path_trailing_dot_space', index);
    }
    if (ENCODED_SEPARATOR_PATTERN.test(segment)) fail('path_encoded_separator', index);
    if (SHORT_NAME_PATTERN.test(segment)) fail('path_ambiguous_name', index);
    const base = segment.split('.')[0].replace(/ +$/, '');
    if (RESERVED_NAME_PATTERN.test(base)) fail('path_reserved_name', index);
  }
  return value;
}

function caseInsensitiveKey(path) {
  return path.normalize('NFC').toLowerCase();
}

function readJobId(value, index) {
  if (typeof value !== 'string' || !JOB_ID_PATTERN.test(value)) fail('job_id_invalid', index);
  return value;
}

function readBytes(value, index) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_BYTES) fail('bytes_invalid', index);
  return value;
}

function readOptionalBoolean(value, code, index) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') fail(code, index);
  return value;
}

function sanitizeReason(value) {
  if (typeof value !== 'string') return '';
  return value.replace(SANITIZE_PATTERN, ' ').trim().slice(0, MAX_REASON_LENGTH);
}

function isVerified(entry, path, jobId) {
  return (
    isPlain(entry) && entry.status === 'verified' && entry.jobId === jobId && entry.path === path
  );
}

function hasActualVerification(verification, path, jobId) {
  return (
    isPlain(verification) &&
    isVerified(verification.containment, path, jobId) &&
    isVerified(verification.dependency, path, jobId)
  );
}

function classify(artifact, jobId) {
  const { path, ownerJobId, kind, activity, bytes } = artifact;
  const base = { path, jobId: ownerJobId, kind, activity, bytes };

  if (artifact.hasPreviousRejection) {
    return {
      bucket: 'blocked',
      entry: { ...base, reason: 'previous_rejection', rejection: artifact.rejection,
        evidenceRef: artifact.rejectionEvidenceRef },
    };
  }
  if (ownerJobId === null) {
    return { bucket: 'review', entry: { ...base, reason: 'unknown_ownership' } };
  }
  if (ownerJobId !== jobId) {
    return { bucket: 'review', entry: { ...base, reason: 'other_job_excluded' } };
  }
  if (activity !== 'inactive') {
    return {
      bucket: 'review',
      entry: { ...base, reason: activity === 'active' ? 'active_use' : 'unknown_activity' },
    };
  }
  if (artifact.retain) {
    return { bucket: 'keep', entry: { ...base, reason: 'owner_retain' } };
  }
  if (!artifact.safeDisposable) {
    return { bucket: 'keep', entry: { ...base, reason: 'not_known_disposable' } };
  }
  if (kind === 'evidence') {
    return { bucket: 'keep', entry: { ...base, reason: 'retain_durable_evidence' } };
  }
  if (kind !== 'scratch') {
    return { bucket: 'review', entry: { ...base, reason: 'disposable_claim_not_scratch' } };
  }
  if (!hasActualVerification(artifact.verification, path, jobId)) {
    return { bucket: 'review', entry: { ...base, reason: 'verification_missing' } };
  }
  return { bucket: 'cleanupCandidates', entry: { ...base, reason: 'same_job_disposable_scratch' } };
}

function compareEntries(a, b) {
  const left = caseInsensitiveKey(a.path);
  const right = caseInsensitiveKey(b.path);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Build the closeout view. Pure: returns a new frozen object, never mutates input.
 * Any structural problem (bad path, duplicate, bad field) rejects the whole view
 * so a partial result can never be mistaken for a complete inventory.
 */
export function buildTaskFileCloseout(input) {
  if (!isPlain(input) || !isPlain(input.job)) fail('input_invalid');
  const jobId = readJobId(input.job.id);
  const artifacts = input.artifacts;
  if (!Array.isArray(artifacts)) fail('artifacts_invalid');
  if (artifacts.length > MAX_ARTIFACTS) fail('artifacts_too_many');

  const seen = new Set();
  const fileKeys = new Set();
  const dirKeys = new Set();
  const parsed = [];

  for (let index = 0; index < artifacts.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(artifacts, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !isPlain(descriptor.value)) fail('artifact_invalid', index);
    const raw = descriptor.value;
    const path = validateScopeRelativePath(raw.path, index);

    const key = caseInsensitiveKey(path);
    if (seen.has(key)) fail('path_duplicate', index);
    seen.add(key);
    fileKeys.add(key);
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i += 1) dirKeys.add(parts.slice(0, i).join('/'));

    let ownerJobId = null;
    if (raw.jobId !== undefined && raw.jobId !== null) ownerJobId = readJobId(raw.jobId, index);

    if (!ARTIFACT_KINDS.includes(raw.kind)) fail('kind_invalid', index);
    let activity = 'unknown';
    if (raw.activity !== undefined) {
      if (!ACTIVITY_VALUES.includes(raw.activity)) fail('activity_invalid', index);
      activity = raw.activity;
    }

    const hasPreviousRejection = raw.previousRejection !== undefined && raw.previousRejection !== null;
    const evidenceRef = raw.previousRejection?.evidenceRef;
    parsed.push({
      path,
      ownerJobId,
      kind: raw.kind,
      activity,
      bytes: readBytes(raw.bytes, index),
      safeDisposable: readOptionalBoolean(raw.safeDisposable, 'safe_disposable_invalid', index),
      retain: readOptionalBoolean(raw.retain, 'retain_invalid', index),
      hasPreviousRejection,
      rejection: hasPreviousRejection
        ? sanitizeReason(isPlain(raw.previousRejection) ? raw.previousRejection.reason : undefined)
        : '',
      rejectionEvidenceRef: typeof evidenceRef === 'string' && JOB_ID_PATTERN.test(evidenceRef) ? evidenceRef : null,
      verification: raw.verification,
    });
  }

  for (const key of fileKeys) {
    if (dirKeys.has(key)) fail('path_conflict');
  }

  const buckets = { keep: [], cleanupCandidates: [], blocked: [], review: [] };
  for (const artifact of parsed) {
    const { bucket, entry } = classify(artifact, jobId);
    buckets[bucket].push(Object.freeze(entry));
  }
  for (const name of Object.keys(buckets)) {
    buckets[name].sort(compareEntries);
    Object.freeze(buckets[name]);
  }

  return Object.freeze({
    jobId,
    counts: Object.freeze({
      total: parsed.length,
      keep: buckets.keep.length,
      cleanupCandidates: buckets.cleanupCandidates.length,
      blocked: buckets.blocked.length,
      review: buckets.review.length,
    }),
    keep: buckets.keep,
    cleanupCandidates: buckets.cleanupCandidates,
    blocked: buckets.blocked,
    review: buckets.review,
  });
}
