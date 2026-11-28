// Host channel for workstation verification evidence.
//
// TRUST CONTRACT
// A preconfigured trusted verification or output process drops one bounded JSON
// file at a path the host operator configures at server bootstrap. This module
// reads that file locally and nothing else. The browser can neither submit
// evidence nor choose, name or influence the file. Nothing is written, no network
// or child process is used, and no state is persisted. Whoever can write the
// configured path is trusted by definition, so keep it in a directory only the
// host and the verifier can write. A missing, unsafe or invalid file disables
// evidence and grants no authority: every lookup then returns {ok:false, code}.
// Records that match carry data, never approval. Approval, dispatch and
// acceptance stay with the existing gates.
//
// API
//   loadWorkstationEvidenceSource(filename)
//     async, call once at server bootstrap. null or undefined disables evidence
//     and resolves null. Anything else must be an absolute, already normalized
//     path to an existing regular non-symlink file, otherwise it rejects with
//     WorkstationEvidenceHostError carrying a static code and static message.
//     Pass `value || null` for an optional setting, because an empty string is a
//     configuration error. A bootstrap that catches the error should log only
//     error.code. Resolves frozen {forTask}.
//
//   source.forTask({id, sourceHash, workstationLink, scopeDigest?, revision?})
//     async, never throws for file or lookup problems.
//       id               exact task id
//       sourceHash       exact task.sourceHash (64 lowercase hex SHA-256)
//       workstationLink  the task's saved link or null. Only repoId, number and
//                        optional head are read, so snapshot, url and other link
//                        fields may change freely. A link-less task only matches
//                        a record with link null, and a linked task only a record
//                        with the same repoId and number.
//       scopeDigest      optional, 64 hex. The digest of the full approved scope
//                        (for example attempt.scopeHash). When given it must
//                        equal the record's scopeDigest (scopeBound: true). When
//                        omitted or null, scopeBound is false (identity/commit
//                        binding); acceptance gates should supply scopeDigest.
//       revision         optional, 40 hex commit. When omitted (undefined),
//                        defaults to workstationLink.head if present so passing
//                        {id, sourceHash, workstationLink} binds to sourceHash +
//                        pinned commit automatically. Pass a 40 hex commit to
//                        bind to a specific revision, or explicit null to allow
//                        any single unambiguous revision (revisionBound: false).
//                        If omitted/null and multiple revisions match, resolves
//                        {ok:false, code:'evidence-ambiguous'}.
//     The task's version, status and events are deliberately ignored so later
//     task mutations after a model starts cannot orphan or revive a record.
//     Resolves one of
//       {ok:false, code}   codes: evidence-task-invalid, evidence-not-found,
//                          evidence-ambiguous, evidence-path-invalid,
//                          evidence-file-missing, evidence-file-unsafe,
//                          evidence-file-too-large, evidence-file-unreadable,
//                          evidence-file-invalid. Each code is static text.
//       {ok:true, taskId, sourceHash, scopeDigest, scopeBound, revision,
//        revisionBound, link, checkScope, verification, testPlan, observation,
//        followups, artifacts}
//     Sections absent from the record are null. Every result (ok true or false)
//     is deeply frozen, rebuilt from the file on each call, and defines a
//     non-enumerable toJSON() returning summarizeWorkstationEvidence(result), so
//     passing it to an HTTP serializer cannot echo the file path or raw host
//     evidence.
//
//   summarizeWorkstationEvidence(result)
//     The only shape that may reach a browser: availability, a static code,
//     scopeBound, revisionBound and per-section presence or counts. No ids,
//     hashes, commits or paths.
//
// Section feeds, each inert validated data for an existing pure function:
//   checkScope, verification
//     for classifyGitHubVerification({...link, ...checkScope}, snapshot,
//     verification, nowMs) (or with caller-supplied expected check digests).
//   testPlan, observation
//     for evaluateTestReadiness({plan: testPlan, observation, now}).
//     observation.source is stamped TRUSTED_SOURCE here.
//   followups
//     {obligations, evidence} for projectMaintainerFollowups({nowMs, pulls,
//     ...followups}). Pull readbacks come from live GitHub readback, never this
//     file. evidence[i].origin is stamped 'host' here.
//   artifacts
//     for buildTaskFileCloseout({job:{id:taskId}, artifacts}).
//
// FILE FORMAT (UTF-8 JSON without BOM, at most 256 KiB). Write to a temporary
// name in the same directory and rename into place. Every object is closed: an
// unknown key anywhere invalidates the entire file. There is no free text field.
// Strings are only the restricted tokens, hex digests, scope-relative paths and
// enum words below. TOKEN means /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, SHA is 40
// lowercase hex, DIGEST is 64 lowercase hex. Optional sections may be omitted or
// null.
//   {
//     "format": "cydeworks-workstation-evidence/v1",
//     "records": [ up to 32 of {
//       "taskId": /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
//       "sourceHash": DIGEST,
//       "scopeDigest": DIGEST,
//       "revision": SHA,
//       "link": null | {"repoId": n, "number": n},
//       "checkScope": {                   optional, needs link
//         "repoId"?: link.repoId, "number"?: link.number,
//         "checkSetDigest": DIGEST, "environmentDigest": DIGEST
//       },
//       "verification": {                 optional, needs link
//         "repoId"?: link.repoId, "number"?: link.number,
//         "revision": SHA (= record revision), "checkSetDigest": DIGEST,
//         "environmentDigest": DIGEST, "stage": "setup" | "tests",
//         "nativeExit": null | 0..255     required for "tests"
//       },
//       "testPlan": {                     optional
//         "runnerId": TOKEN, "repoRevision": SHA (= record revision),
//         "checkSetDigest": DIGEST,
//         "checks": [ 1..64 unique of {"commandId": TOKEN, "requires": {
//           "git": bool, "network": bool, "fixtures": [ up to 32 unique TOKEN ],
//           "diskBytes"?: integer }} ]
//       },
//       "observation": {                  optional, needs testPlan
//         "observedAt": ms integer, "runnerId", "repoRevision",
//         "checkSetDigest": exact match with testPlan,
//         "capabilities": {"git"?: bool, "network"?: bool,
//                          "fixtures"?: [ up to 256 unique TOKEN ],
//                          "diskHeadroomBytes"?: integer}
//       },
//       "followups": {                    optional, needs link
//         "obligations": [ up to 64 unique of {"repoId", "number" (= link),
//           "commentId": positive int,
//           "kind": "reply" | "code-change" | "owner-decision",
//           "revision": DIGEST} ],
//         "evidence": [ up to 128 unique evidenceId of {"repoId", "number" (= link),
//           "commentId", "kind", "evidenceId": TOKEN,
//           "outcome": "posted" | "pushed" | "accepted" | "declined",
//           "digest": DIGEST, "revision": DIGEST,
//           "head": SHA (only for "code-change" and then required)} ]
//           each evidence item must match a declared obligation
//       },
//       "artifacts": [ up to 256 of {     optional
//         "path": scope-relative [A-Za-z0-9._/-], "jobId": taskId,
//         "kind", "activity"?, "bytes"?, "safeDisposable"?, "retain"?,
//         "previousRejection"?: {"evidenceRef"?: taskId-shaped token},
//         "verification"?: {"containment", "dependency"} each
//           {"status": "verified", "jobId": taskId, "path": artifact path} } ]
//     } ]
//   }
// Each (taskId, scopeDigest, revision) triple may appear at most once.
//
// FILE SAFETY
// The configured path must be absolute, normalized, free of control/wildcard/ADS
// characters and DOS device names, and not a root, UNC or device path. Every
// ancestor directory must be a real non-symlink directory, and the target must
// be a regular non-symlink file with nlink === 1 whose real path matches the
// configured path, at most 256 KiB, and whose opened file handle matches the
// inspected inode, device and creation timestamp. Errors never carry the path or
// any file text.
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {isAbsolute, join, normalize, parse} from 'node:path';
import {obligationId, obligationKinds} from './maintainer-followups.mjs';
import {ACTIVITY_VALUES, ARTIFACT_KINDS, buildTaskFileCloseout} from './task-file-closeout.mjs';
import {TRUSTED_SOURCE} from './test-readiness-gate.mjs';

export const WORKSTATION_EVIDENCE_FORMAT = 'cydeworks-workstation-evidence/v1';
export const WORKSTATION_EVIDENCE_MAX_BYTES = 256 * 1024;
export const WORKSTATION_EVIDENCE_MAX_RECORDS = 32;
export const WORKSTATION_EVIDENCE_LIMITS = Object.freeze({
  checks: 64,
  fixtures: 32,
  observedFixtures: 256,
  obligations: 64,
  evidence: 128,
  artifacts: 256
});

const MAX_PATH_CHARS = 1024;
const MAX_COUNT = 2 ** 50;

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ARTIFACT_PATH = /^[A-Za-z0-9._/-]{1,240}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const RESERVED_PATH_CHARS = /[<>:"|?*]/;
const DOS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])$/i;
const CLOSING = Object.freeze({reply: ['posted'], 'code-change': ['pushed'], 'owner-decision': ['accepted', 'declined']});

const messages = Object.freeze({
  'evidence-path-invalid': 'The workstation evidence file is not configured as a plain absolute path.',
  'evidence-file-missing': 'The workstation evidence file does not exist.',
  'evidence-file-unsafe': 'The workstation evidence file is not a direct regular file.',
  'evidence-file-too-large': 'The workstation evidence file exceeds its size limit.',
  'evidence-file-unreadable': 'The workstation evidence file could not be read.',
  'evidence-file-invalid': 'The workstation evidence file is not in the expected format.',
  'evidence-task-invalid': 'The task identity for workstation evidence is not valid.',
  'evidence-not-found': 'No workstation evidence matches this task.',
  'evidence-ambiguous': 'More than one workstation evidence record matches this task.'
});

export class WorkstationEvidenceHostError extends Error {
  constructor(code) {
    const resolved = Object.hasOwn(messages, code) ? code : 'evidence-file-unreadable';
    super(messages[resolved]);
    this.name = 'WorkstationEvidenceHostError';
    this.code = resolved;
  }
}

const fail = code => new WorkstationEvidenceHostError(code);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export function summarizeWorkstationEvidence(result) {
  if (!result || result.ok !== true) {
    const code = typeof result?.code === 'string' && Object.hasOwn(messages, result.code)
      ? result.code
      : 'evidence-file-unreadable';
    return deepFreeze({available: false, code});
  }
  return deepFreeze({
    available: true,
    code: null,
    scopeBound: result.scopeBound === true,
    revisionBound: result.revisionBound === true,
    sections: {
      checkScope: result.checkScope !== null,
      verification: result.verification !== null,
      testPlan: result.testPlan !== null,
      observation: result.observation !== null,
      followups: result.followups
        ? {obligations: result.followups.obligations.length, evidence: result.followups.evidence.length}
        : null,
      artifacts: result.artifacts ? result.artifacts.length : null
    }
  });
}

function withSummaryJson(result) {
  Object.defineProperty(result, 'toJSON', {
    value: () => summarizeWorkstationEvidence(result),
    enumerable: false
  });
  return deepFreeze(result);
}

const failure = code => withSummaryJson({
  ok: false,
  code: Object.hasOwn(messages, code) ? code : 'evidence-file-unreadable'
});

// ---- strict file reading ---------------------------------------------------

function configuredPath(filename) {
  const windows = process.platform === 'win32';
  if (typeof filename !== 'string' || filename.length === 0 || filename.length > MAX_PATH_CHARS ||
      filename.trim() !== filename || CONTROL.test(filename) || !isAbsolute(filename) ||
      normalize(filename) !== filename || /[\\/]$/.test(filename) || /^[\\/]{2}/.test(filename)) {
    throw fail('evidence-path-invalid');
  }
  let remainder;
  if (windows) {
    if (!/^[A-Za-z]:\\/.test(filename)) throw fail('evidence-path-invalid');
    remainder = filename.slice(3);
  } else {
    if (!filename.startsWith('/') || filename.includes('\\')) throw fail('evidence-path-invalid');
    remainder = filename.slice(1);
  }
  if (remainder.length === 0 || RESERVED_PATH_CHARS.test(remainder)) throw fail('evidence-path-invalid');
  const segments = remainder.split(windows ? '\\' : '/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || /[ .]$/.test(segment)) {
      throw fail('evidence-path-invalid');
    }
    const base = segment.split('.')[0].replace(/ +$/, '');
    if (DOS_DEVICE.test(base)) throw fail('evidence-path-invalid');
  }
  return filename;
}

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const limit = BigInt(WORKSTATION_EVIDENCE_MAX_BYTES);
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
  (process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0));
const isMissingCode = code => code === 'ENOENT' || code === 'ENOTDIR';
const isUnsafeCode = code => code === 'ELOOP' || code === 'EMLINK';

async function verifyAncestorChain(path) {
  const {root} = parse(path);
  const parts = path.slice(root.length).split(process.platform === 'win32' ? '\\' : '/');
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = join(cursor, parts[i]);
    let st;
    try {
      st = await lstat(cursor, {bigint: true});
    } catch (error) {
      throw fail(isMissingCode(error?.code) ? 'evidence-file-missing' : 'evidence-file-unreadable');
    }
    if (st.isSymbolicLink()) throw fail('evidence-file-unsafe');
    if (!st.isDirectory()) throw fail('evidence-file-missing');
  }
}

async function readBounded(path) {
  await verifyAncestorChain(path);
  let before;
  try {
    before = await lstat(path, {bigint: true});
  } catch (error) {
    throw fail(isMissingCode(error?.code) ? 'evidence-file-missing' : 'evidence-file-unreadable');
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink > 1n) throw fail('evidence-file-unsafe');
  if (before.size > limit) throw fail('evidence-file-too-large');

  let real;
  try {
    real = await realpath(path);
  } catch (error) {
    throw fail(isMissingCode(error?.code) ? 'evidence-file-missing' :
      isUnsafeCode(error?.code) ? 'evidence-file-unsafe' : 'evidence-file-unreadable');
  }
  if (!samePath(real, path)) throw fail('evidence-file-unsafe');

  let handle;
  try {
    handle = await open(path, OPEN_FLAGS);
  } catch (error) {
    throw fail(isMissingCode(error?.code) ? 'evidence-file-missing' :
      isUnsafeCode(error?.code) ? 'evidence-file-unsafe' : 'evidence-file-unreadable');
  }
  try {
    const after = await handle.stat({bigint: true});
    if (!after.isFile() || after.nlink > 1n || after.dev !== before.dev ||
        after.ino !== before.ino || after.birthtimeNs !== before.birthtimeNs) {
      throw fail('evidence-file-unsafe');
    }
    if (after.size > limit) throw fail('evidence-file-too-large');
    const buffer = Buffer.alloc(WORKSTATION_EVIDENCE_MAX_BYTES + 1);
    let length = 0;
    while (length <= WORKSTATION_EVIDENCE_MAX_BYTES) {
      const {bytesRead} = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > WORKSTATION_EVIDENCE_MAX_BYTES) throw fail('evidence-file-too-large');
    if (BigInt(length) !== after.size) throw fail('evidence-file-unreadable');
    return buffer.subarray(0, length);
  } catch (error) {
    throw error instanceof WorkstationEvidenceHostError ? error : fail('evidence-file-unreadable');
  } finally {
    await handle.close().catch(() => {});
  }
}

// ---- strict validation -----------------------------------------------------

class Reject extends Error {}
const need = ok => { if (!ok) throw new Reject('invalid'); };
const has = (object, key) => Object.hasOwn(object, key);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const int = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  need(Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
};
const str = (value, pattern) => {
  need(typeof value === 'string' && pattern.test(value));
  return value;
};
const list = (value, max, min = 0) => {
  need(Array.isArray(value) && value.length >= min && value.length <= max);
  return value;
};
const tokens = (value, max) => {
  const out = list(value, max).map(item => str(item, TOKEN));
  need(new Set(out).size === out.length);
  return out;
};

function shape(value, required, optional = []) {
  need(isObject(value));
  const proto = Object.getPrototypeOf(value);
  need(proto === Object.prototype || proto === null);
  const keys = Object.getOwnPropertyNames(value);
  need(required.every(key => has(value, key)));
  need(keys.every(key => required.includes(key) || optional.includes(key)));
  return value;
}

const optionalSection = (object, key, parse) =>
  has(object, key) && object[key] !== null ? parse(object[key]) : null;

function parseLink(value) {
  if (value === null) return null;
  shape(value, ['repoId', 'number']);
  return {repoId: int(value.repoId, 1), number: int(value.number, 1)};
}

function parseCheckScope(value, link) {
  need(link !== null);
  shape(value, ['checkSetDigest', 'environmentDigest'], ['repoId', 'number']);
  if (has(value, 'repoId')) need(value.repoId === link.repoId);
  if (has(value, 'number')) need(value.number === link.number);
  return {
    repoId: link.repoId,
    number: link.number,
    checkSetDigest: str(value.checkSetDigest, DIGEST),
    environmentDigest: str(value.environmentDigest, DIGEST)
  };
}

function parseReceipt(value, link, revision) {
  need(link !== null);
  shape(value, ['revision', 'checkSetDigest', 'environmentDigest', 'stage', 'nativeExit'], ['repoId', 'number']);
  if (has(value, 'repoId')) need(value.repoId === link.repoId);
  if (has(value, 'number')) need(value.number === link.number);
  need(value.revision === revision && (value.stage === 'setup' || value.stage === 'tests'));
  const nativeExit = value.nativeExit === null ? null : int(value.nativeExit, 0, 255);
  need(value.stage !== 'tests' || nativeExit !== null);
  return {
    revision,
    repoId: link.repoId,
    number: link.number,
    checkSetDigest: str(value.checkSetDigest, DIGEST),
    environmentDigest: str(value.environmentDigest, DIGEST),
    stage: value.stage,
    nativeExit
  };
}

function parsePlan(value, revision) {
  shape(value, ['runnerId', 'repoRevision', 'checkSetDigest', 'checks']);
  need(value.repoRevision === revision);
  const checks = list(value.checks, WORKSTATION_EVIDENCE_LIMITS.checks, 1).map(check => {
    shape(check, ['commandId', 'requires']);
    const requires = shape(check.requires, ['git', 'network', 'fixtures'], ['diskBytes']);
    need(typeof requires.git === 'boolean' && typeof requires.network === 'boolean');
    const out = {
      commandId: str(check.commandId, TOKEN),
      requires: {
        git: requires.git,
        network: requires.network,
        fixtures: tokens(requires.fixtures, WORKSTATION_EVIDENCE_LIMITS.fixtures)
      }
    };
    if (has(requires, 'diskBytes') && requires.diskBytes !== null) {
      out.requires.diskBytes = int(requires.diskBytes, 0, MAX_COUNT);
    }
    return out;
  });
  need(new Set(checks.map(check => check.commandId)).size === checks.length);
  return {
    runnerId: str(value.runnerId, TOKEN),
    repoRevision: revision,
    checkSetDigest: str(value.checkSetDigest, DIGEST),
    checks
  };
}

function parseObservation(value, plan) {
  need(plan !== null);
  shape(value, ['observedAt', 'runnerId', 'repoRevision', 'checkSetDigest', 'capabilities']);
  need(value.runnerId === plan.runnerId && value.repoRevision === plan.repoRevision &&
    value.checkSetDigest === plan.checkSetDigest);
  const seen = shape(value.capabilities, [], ['git', 'network', 'fixtures', 'diskHeadroomBytes']);
  const capabilities = {};
  for (const name of ['git', 'network']) {
    if (has(seen, name) && seen[name] !== null) {
      need(typeof seen[name] === 'boolean');
      capabilities[name] = seen[name];
    }
  }
  if (has(seen, 'fixtures') && seen.fixtures !== null) {
    capabilities.fixtures = tokens(seen.fixtures, WORKSTATION_EVIDENCE_LIMITS.observedFixtures);
  }
  if (has(seen, 'diskHeadroomBytes') && seen.diskHeadroomBytes !== null) {
    capabilities.diskHeadroomBytes = int(seen.diskHeadroomBytes, 0, MAX_COUNT);
  }
  return {
    source: TRUSTED_SOURCE,
    observedAt: int(value.observedAt),
    runnerId: plan.runnerId,
    repoRevision: plan.repoRevision,
    checkSetDigest: plan.checkSetDigest,
    capabilities
  };
}

function sameLinkIdentity(item, link) {
  need(item.repoId === link.repoId && item.number === link.number);
  return item;
}

function parseFollowups(value, link) {
  need(link !== null);
  shape(value, ['obligations', 'evidence']);
  const known = new Set();
  const obligations = list(value.obligations, WORKSTATION_EVIDENCE_LIMITS.obligations).map(item => {
    shape(item, ['repoId', 'number', 'commentId', 'kind', 'revision']);
    sameLinkIdentity(item, link);
    need(obligationKinds.includes(item.kind) && Number.isSafeInteger(item.commentId) && item.commentId > 0);
    const out = {
      repoId: item.repoId,
      number: item.number,
      commentId: item.commentId,
      kind: item.kind,
      revision: str(item.revision, DIGEST)
    };
    const id = obligationId(out);
    need(id !== null && !known.has(id));
    known.add(id);
    return out;
  });
  const seenEvidenceIds = new Set();
  const evidence = list(value.evidence, WORKSTATION_EVIDENCE_LIMITS.evidence).map(item => {
    shape(item, ['repoId', 'number', 'commentId', 'kind', 'evidenceId', 'outcome', 'digest', 'revision'], ['head']);
    sameLinkIdentity(item, link);
    need(obligationKinds.includes(item.kind) && Number.isSafeInteger(item.commentId) && item.commentId > 0);
    need(CLOSING[item.kind].includes(item.outcome));
    need((item.kind === 'code-change') === has(item, 'head'));
    const evidenceId = str(item.evidenceId, TOKEN);
    need(!seenEvidenceIds.has(evidenceId));
    seenEvidenceIds.add(evidenceId);
    const out = {
      origin: 'host',
      repoId: item.repoId,
      number: item.number,
      commentId: item.commentId,
      kind: item.kind,
      evidenceId,
      outcome: item.outcome,
      digest: str(item.digest, DIGEST),
      revision: str(item.revision, DIGEST)
    };
    if (has(item, 'head')) out.head = str(item.head, SHA);
    need(known.has(obligationId(out)));
    return out;
  });
  return {obligations, evidence};
}

function parseVerified(value, taskId, path) {
  shape(value, ['status', 'jobId', 'path']);
  need(value.status === 'verified' && value.jobId === taskId && value.path === path);
  return {status: 'verified', jobId: taskId, path};
}

function parsePreviousRejection(value) {
  shape(value, [], ['evidenceRef']);
  const out = {};
  if (has(value, 'evidenceRef') && value.evidenceRef !== null) {
    out.evidenceRef = str(value.evidenceRef, TASK_ID);
  }
  return out;
}

function parseArtifacts(value, taskId) {
  const artifacts = list(value, WORKSTATION_EVIDENCE_LIMITS.artifacts).map(item => {
    shape(item, ['path', 'jobId', 'kind'],
      ['activity', 'bytes', 'safeDisposable', 'retain', 'previousRejection', 'verification']);
    const path = str(item.path, ARTIFACT_PATH);
    need(item.jobId === taskId && ARTIFACT_KINDS.includes(item.kind));
    const out = {path, jobId: taskId, kind: item.kind};
    if (has(item, 'activity') && item.activity !== null) {
      need(ACTIVITY_VALUES.includes(item.activity));
      out.activity = item.activity;
    }
    if (has(item, 'bytes') && item.bytes !== null) out.bytes = int(item.bytes, 0, MAX_COUNT);
    for (const name of ['safeDisposable', 'retain']) {
      if (has(item, name) && item[name] !== null) {
        need(typeof item[name] === 'boolean');
        out[name] = item[name];
      }
    }
    if (has(item, 'previousRejection') && item.previousRejection !== null) {
      out.previousRejection = parsePreviousRejection(item.previousRejection);
    }
    if (has(item, 'verification') && item.verification !== null) {
      shape(item.verification, ['containment', 'dependency']);
      out.verification = {
        containment: parseVerified(item.verification.containment, taskId, path),
        dependency: parseVerified(item.verification.dependency, taskId, path)
      };
    }
    return out;
  });
  // Reuse the pure closeout builder to reject unsafe, duplicate or conflicting scope-relative paths.
  try {
    buildTaskFileCloseout({job: {id: taskId}, artifacts});
  } catch {
    throw new Reject('invalid');
  }
  return artifacts;
}

function parseRecord(value) {
  shape(value, ['taskId', 'sourceHash', 'scopeDigest', 'revision', 'link'],
    ['checkScope', 'verification', 'testPlan', 'observation', 'followups', 'artifacts']);
  const taskId = str(value.taskId, TASK_ID);
  const revision = str(value.revision, SHA);
  const link = parseLink(value.link);
  const testPlan = optionalSection(value, 'testPlan', item => parsePlan(item, revision));
  return {
    taskId,
    sourceHash: str(value.sourceHash, DIGEST),
    scopeDigest: str(value.scopeDigest, DIGEST),
    revision,
    link,
    checkScope: optionalSection(value, 'checkScope', item => parseCheckScope(item, link)),
    verification: optionalSection(value, 'verification', item => parseReceipt(item, link, revision)),
    testPlan,
    observation: optionalSection(value, 'observation', item => parseObservation(item, testPlan)),
    followups: optionalSection(value, 'followups', item => parseFollowups(item, link)),
    artifacts: optionalSection(value, 'artifacts', item => parseArtifacts(item, taskId))
  };
}

function parseFile(bytes) {
  try {
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new Reject('bom');
    }
    const document = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    shape(document, ['format', 'records']);
    need(document.format === WORKSTATION_EVIDENCE_FORMAT);
    const records = list(document.records, WORKSTATION_EVIDENCE_MAX_RECORDS).map(parseRecord);
    need(new Set(records.map(record => `${record.taskId}|${record.scopeDigest}|${record.revision}`)).size === records.length);
    return records;
  } catch {
    throw fail('evidence-file-invalid');
  }
}

// ---- lookup ----------------------------------------------------------------

function present(record, scopeBound, revisionBound) {
  return withSummaryJson({
    ok: true,
    taskId: record.taskId,
    sourceHash: record.sourceHash,
    scopeDigest: record.scopeDigest,
    scopeBound,
    revision: record.revision,
    revisionBound,
    link: record.link ? {...record.link} : null,
    checkScope: record.checkScope,
    verification: record.verification,
    testPlan: record.testPlan,
    observation: record.observation,
    followups: record.followups,
    artifacts: record.artifacts
  });
}

function lookupKey(task) {
  try {
    if (!isObject(task)) return null;
    const {id, sourceHash, workstationLink, scopeDigest, revision} = task;
    let link = null;
    let linkHead = null;
    if (workstationLink !== undefined && workstationLink !== null) {
      if (!isObject(workstationLink) || !Number.isSafeInteger(workstationLink.repoId) || workstationLink.repoId <= 0 ||
          !Number.isSafeInteger(workstationLink.number) || workstationLink.number <= 0) {
        return null;
      }
      if (workstationLink.head !== undefined && workstationLink.head !== null) {
        if (typeof workstationLink.head !== 'string' || !SHA.test(workstationLink.head)) return null;
        linkHead = workstationLink.head;
      }
      link = {repoId: workstationLink.repoId, number: workstationLink.number};
    }
    const optional = (value, pattern) => value === undefined || value === null ? null
      : typeof value === 'string' && pattern.test(value) ? value : false;
    const scope = optional(scopeDigest, DIGEST);
    const commit = revision === undefined ? linkHead : optional(revision, SHA);
    if (typeof id !== 'string' || !TASK_ID.test(id) || typeof sourceHash !== 'string' || !DIGEST.test(sourceHash) ||
        scope === false || commit === false) {
      return null;
    }
    return {id, sourceHash, link, scope, commit};
  } catch {
    return null;
  }
}

const sameLink = (a, b) => a === null ? b === null : b !== null && a.repoId === b.repoId && a.number === b.number;

async function readRecords(path) {
  return parseFile(await readBounded(path));
}

export async function loadWorkstationEvidenceSource(filename) {
  if (filename === null || filename === undefined) return null;
  const path = configuredPath(filename);
  await readRecords(path);

  async function forTask(task) {
    const key = lookupKey(task);
    if (!key) return failure('evidence-task-invalid');
    let records;
    try {
      records = await readRecords(path);
    } catch (error) {
      return failure(error instanceof WorkstationEvidenceHostError ? error.code : 'evidence-file-unreadable');
    }
    const matches = records.filter(record =>
      record.taskId === key.id &&
      record.sourceHash === key.sourceHash &&
      sameLink(record.link, key.link) &&
      (key.scope === null || record.scopeDigest === key.scope) &&
      (key.commit === null || record.revision === key.commit)
    );
    if (matches.length === 0) return failure('evidence-not-found');
    if (matches.length > 1) return failure('evidence-ambiguous');
    return present(matches[0], key.scope !== null, key.commit !== null);
  }

  return Object.freeze({forTask});
}
