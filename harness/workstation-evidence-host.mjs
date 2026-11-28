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
//     path to an existing regular file, otherwise it throws
//     WorkstationEvidenceHostError with a static code. Pass `value||null` for an
//     optional setting, because an empty string is a configuration error. A
//     bootstrap that catches the error should log only error.code.
//     Resolves {forTask}.
//
//   source.forTask({id, sourceHash, workstationLink, scopeDigest?, revision?})
//     async, never throws for file or lookup problems.
//       id               exact task id
//       sourceHash       exact task.sourceHash (64 lowercase hex SHA-256)
//       workstationLink  the task's saved link or null. Only repoId and number
//                        are compared, so the snapshot and other link fields may
//                        change freely. A link-less task only matches a record
//                        with link null, and a linked task only a record with
//                        the same repoId and number.
//       scopeDigest      optional, 64 hex. The digest of the full approved scope
//                        (for example the attempt scopeHash). When given it must
//                        equal the record's. When omitted the result reports
//                        scopeBound:false (identity-only binding), and a caller
//                        that grants acceptance should pass it.
//       revision         optional, 40 hex commit. Pass link.head to bind to the
//                        approved head, or the observed head for current
//                        evidence. When omitted and several records match for
//                        different revisions the result is evidence-ambiguous.
//     The task's version is deliberately not matched, so later task edits
//     cannot orphan or revive a record.
//     Resolves one of
//       {ok:false, code}   codes: evidence-task-invalid, evidence-not-found,
//                          evidence-ambiguous, evidence-path-invalid,
//                          evidence-file-missing, evidence-file-unsafe,
//                          evidence-file-too-large, evidence-file-unreadable,
//                          evidence-file-invalid. Each code is static text.
//       {ok:true, taskId, sourceHash, scopeDigest, scopeBound, revision, link,
//        verification, testPlan, observation, followups, artifacts}
//     Sections absent from the record are null. The result is deeply frozen,
//     rebuilt from the file on every call, and its toJSON() returns only the
//     summarizeWorkstationEvidence() summary, so passing it to an HTTP
//     serializer cannot echo the file or any host evidence.
//
//   summarizeWorkstationEvidence(result)
//     The only shape that may reach a browser: availability, a static code,
//     scopeBound and per-section presence or counts. No ids, hashes or paths.
//
// Section feeds, each inert validated data for an existing pure function:
//   verification  receipt for classifyGitHubVerification(expected, snapshot,
//                 receipt, nowMs). The expected check set and environment
//                 digests must come from the task's own approved scope, never
//                 from this file.
//   testPlan, observation   for evaluateTestReadiness({plan, observation, now}).
//                 observation.source is stamped as the trusted host here.
//   followups     {obligations, evidence} for projectMaintainerFollowups. Pull
//                 readbacks come from the live GitHub readback, not this file.
//                 evidence.origin is stamped 'host' here.
//   artifacts     for buildTaskFileCloseout({job:{id:taskId}, artifacts}).
//
// FILE FORMAT (UTF-8 JSON, at most 256 KiB). Write it to a temporary name in the
// same directory and rename it into place. Every object is closed: an unknown
// key anywhere makes the whole file invalid. There is no free text field.
// Strings are only the tokens, hex digests, scope-relative paths and enum words
// below. ID means /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/. SHA is 40 lowercase hex,
// DIGEST is 64 lowercase hex.
//   {
//     "format": "cydeworks-workstation-evidence/v1",
//     "records": [ up to 32 of {
//       "taskId": /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
//       "sourceHash": DIGEST,
//       "scopeDigest": DIGEST,
//       "revision": SHA,                  commit the evidence was produced for
//       "link": null | {"repoId": n, "number": n},
//       "verification": {                 optional, needs link
//         "revision": SHA (= record revision), "checkSetDigest": DIGEST,
//         "environmentDigest": DIGEST, "stage": "setup" | "tests",
//         "nativeExit": null | 0..255     required for "tests"
//       },
//       "testPlan": {                     optional
//         "runnerId": ID, "repoRevision": SHA (= record revision),
//         "checkSetDigest": DIGEST,
//         "checks": [ 1..64 unique of {"commandId": ID, "requires": {
//           "git": bool, "network": bool, "fixtures": [ up to 32 ID ],
//           "diskBytes": optional integer }} ]
//       },
//       "observation": {                  optional, needs testPlan
//         "observedAt": ms integer, "runnerId", "repoRevision",
//         "checkSetDigest": the same as testPlan,
//         "capabilities": {"git"?: bool, "network"?: bool,
//                          "fixtures"?: [ up to 256 ID ],
//                          "diskHeadroomBytes"?: integer}
//       },
//       "followups": {                    optional, needs link
//         "obligations": [ up to 64 of {"repoId","number" (= link), "commentId",
//           "kind": reply | code-change | owner-decision, "revision": DIGEST} ],
//         "evidence": [ up to 128 of {"repoId","number" (= link), "commentId",
//           "kind", "evidenceId": ID, "outcome": posted | pushed | accepted |
//           declined (as the kind allows), "digest": DIGEST, "revision": DIGEST,
//           "head": SHA, only for code-change and then required} ]
//           each evidence record must match a declared obligation
//       },
//       "artifacts": [ up to 256 of {     optional
//         "path": scope-relative [A-Za-z0-9._/-], "jobId": taskId,
//         "kind", "activity"?, "bytes"?, "safeDisposable"?, "retain"?,
//         "verification"?: {"containment","dependency"} each
//           {"status":"verified","jobId":taskId,"path": the artifact path} } ]
//     } ]
//   }
// A taskId, scopeDigest and revision triple may appear once.
//
// FILE SAFETY. The configured path must be absolute, normalized, not a UNC or
// device path and have no alternate stream. The final file must be a regular,
// non-symlink file with a single hard link whose real path equals the configured
// path (so no symlink or junction anywhere in the path), at most 256 KiB, and the
// opened handle must be the file that was checked. Read errors never carry the
// path or any file text.
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {isAbsolute, normalize} from 'node:path';
import {obligationId, obligationKinds} from './maintainer-followups.mjs';
import {ACTIVITY_VALUES, ARTIFACT_KINDS, buildTaskFileCloseout} from './task-file-closeout.mjs';
import {TRUSTED_SOURCE} from './test-readiness-gate.mjs';

export const WORKSTATION_EVIDENCE_FORMAT = 'cydeworks-workstation-evidence/v1';
export const WORKSTATION_EVIDENCE_MAX_BYTES = 256 * 1024;
export const WORKSTATION_EVIDENCE_MAX_RECORDS = 32;

const MAX_PATH_CHARS = 1024;
const MAX_COUNT = 2 ** 50;
const LIMITS = Object.freeze({checks: 64, fixtures: 32, observedFixtures: 256, obligations: 64, evidence: 128, artifacts: 256});

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ARTIFACT_PATH = /^[A-Za-z0-9._/-]{1,240}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CLOSING = Object.freeze({reply: ['posted'], 'code-change': ['pushed'], 'owner-decision': ['accepted', 'declined']});

const messages = {
  'evidence-path-invalid': 'The workstation evidence file is not configured as a plain absolute path.',
  'evidence-file-missing': 'The workstation evidence file does not exist.',
  'evidence-file-unsafe': 'The workstation evidence file is not a direct regular file.',
  'evidence-file-too-large': 'The workstation evidence file exceeds its size limit.',
  'evidence-file-unreadable': 'The workstation evidence file could not be read.',
  'evidence-file-invalid': 'The workstation evidence file is not in the expected format.',
  'evidence-task-invalid': 'The task identity for workstation evidence is not valid.',
  'evidence-not-found': 'No workstation evidence matches this task.',
  'evidence-ambiguous': 'More than one workstation evidence record matches this task.'
};

export class WorkstationEvidenceHostError extends Error {
  constructor(code) {
    super(messages[code] ?? messages['evidence-file-unreadable']);
    this.name = 'WorkstationEvidenceHostError';
    this.code = messages[code] ? code : 'evidence-file-unreadable';
  }
}

const fail = code => new WorkstationEvidenceHostError(code);
const failure = code => Object.freeze({ok: false, code: messages[code] ? code : 'evidence-file-unreadable'});

// ---- strict file reading ---------------------------------------------------

function configuredPath(filename) {
  const windows = process.platform === 'win32';
  if (typeof filename !== 'string' || filename.length === 0 || filename.length > MAX_PATH_CHARS ||
      CONTROL.test(filename) || !isAbsolute(filename) || normalize(filename) !== filename ||
      /[\\/]$/.test(filename) || /^(?:\\\\|\/\/)/.test(filename) ||
      (windows && (!/^[A-Za-z]:\\/.test(filename) || filename.slice(2).includes(':')))) {
    throw fail('evidence-path-invalid');
  }
  return filename;
}

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const limit = BigInt(WORKSTATION_EVIDENCE_MAX_BYTES);

async function readBounded(path) {
  let before;
  try {
    before = await lstat(path, {bigint: true});
  } catch (error) {
    throw fail(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'evidence-file-missing' : 'evidence-file-unreadable');
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink > 1n) throw fail('evidence-file-unsafe');
  if (before.size > limit) throw fail('evidence-file-too-large');
  let real;
  try {
    real = await realpath(path);
  } catch {
    throw fail('evidence-file-unreadable');
  }
  if (!samePath(real, path)) throw fail('evidence-file-unsafe');

  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw fail('evidence-file-unreadable');
  }
  try {
    const after = await handle.stat({bigint: true});
    if (!after.isFile() || after.nlink > 1n || after.ino !== before.ino || after.dev !== before.dev) throw fail('evidence-file-unsafe');
    if (after.size > limit) throw fail('evidence-file-too-large');
    const buffer = Buffer.alloc(WORKSTATION_EVIDENCE_MAX_BYTES + 1);
    let length = 0;
    while (length <= WORKSTATION_EVIDENCE_MAX_BYTES) {
      const {bytesRead} = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > WORKSTATION_EVIDENCE_MAX_BYTES) throw fail('evidence-file-too-large');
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
  need(required.every(key => has(value, key)));
  need(Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
  return value;
}

function parseLink(value) {
  if (value === null) return null;
  shape(value, ['repoId', 'number']);
  return {repoId: int(value.repoId, 1), number: int(value.number, 1)};
}

function parseReceipt(value, link, revision) {
  need(link !== null);
  shape(value, ['revision', 'checkSetDigest', 'environmentDigest', 'stage', 'nativeExit']);
  need(value.revision === revision && (value.stage === 'setup' || value.stage === 'tests'));
  const nativeExit = value.nativeExit === null ? null : int(value.nativeExit, 0, 255);
  need(value.stage !== 'tests' || nativeExit !== null);
  return {revision, repoId: link.repoId, number: link.number,
    checkSetDigest: str(value.checkSetDigest, DIGEST), environmentDigest: str(value.environmentDigest, DIGEST),
    stage: value.stage, nativeExit};
}

function parsePlan(value, revision) {
  shape(value, ['runnerId', 'repoRevision', 'checkSetDigest', 'checks']);
  need(value.repoRevision === revision);
  const checks = list(value.checks, LIMITS.checks, 1).map(check => {
    shape(check, ['commandId', 'requires']);
    const requires = shape(check.requires, ['git', 'network', 'fixtures'], ['diskBytes']);
    need(typeof requires.git === 'boolean' && typeof requires.network === 'boolean');
    const out = {commandId: str(check.commandId, TOKEN),
      requires: {git: requires.git, network: requires.network, fixtures: tokens(requires.fixtures, LIMITS.fixtures)}};
    if (has(requires, 'diskBytes')) out.requires.diskBytes = int(requires.diskBytes, 0, MAX_COUNT);
    return out;
  });
  need(new Set(checks.map(check => check.commandId)).size === checks.length);
  return {runnerId: str(value.runnerId, TOKEN), repoRevision: revision,
    checkSetDigest: str(value.checkSetDigest, DIGEST), checks};
}

function parseObservation(value, plan) {
  need(plan !== null);
  shape(value, ['observedAt', 'runnerId', 'repoRevision', 'checkSetDigest', 'capabilities']);
  need(value.runnerId === plan.runnerId && value.repoRevision === plan.repoRevision &&
    value.checkSetDigest === plan.checkSetDigest);
  const seen = shape(value.capabilities, [], ['git', 'network', 'fixtures', 'diskHeadroomBytes']);
  const capabilities = {};
  for (const name of ['git', 'network']) {
    if (has(seen, name)) {
      need(typeof seen[name] === 'boolean');
      capabilities[name] = seen[name];
    }
  }
  if (has(seen, 'fixtures')) capabilities.fixtures = tokens(seen.fixtures, LIMITS.observedFixtures);
  if (has(seen, 'diskHeadroomBytes')) capabilities.diskHeadroomBytes = int(seen.diskHeadroomBytes, 0, MAX_COUNT);
  return {source: TRUSTED_SOURCE, observedAt: int(value.observedAt), runnerId: plan.runnerId,
    repoRevision: plan.repoRevision, checkSetDigest: plan.checkSetDigest, capabilities};
}

function sameLinkIdentity(item, link) {
  need(item.repoId === link.repoId && item.number === link.number);
  return item;
}

function parseFollowups(value, link) {
  need(link !== null);
  shape(value, ['obligations', 'evidence']);
  const known = new Set();
  const obligations = list(value.obligations, LIMITS.obligations).map(item => {
    shape(item, ['repoId', 'number', 'commentId', 'kind', 'revision']);
    sameLinkIdentity(item, link);
    need(obligationKinds.includes(item.kind) && Number.isSafeInteger(item.commentId) && item.commentId > 0);
    const out = {repoId: item.repoId, number: item.number, commentId: item.commentId, kind: item.kind,
      revision: str(item.revision, DIGEST)};
    known.add(obligationId(out));
    return out;
  });
  const evidence = list(value.evidence, LIMITS.evidence).map(item => {
    shape(item, ['repoId', 'number', 'commentId', 'kind', 'evidenceId', 'outcome', 'digest', 'revision'], ['head']);
    sameLinkIdentity(item, link);
    need(obligationKinds.includes(item.kind) && Number.isSafeInteger(item.commentId) && item.commentId > 0);
    need(CLOSING[item.kind].includes(item.outcome));
    need((item.kind === 'code-change') === has(item, 'head'));
    const out = {origin: 'host', repoId: item.repoId, number: item.number, commentId: item.commentId,
      kind: item.kind, evidenceId: str(item.evidenceId, TOKEN), outcome: item.outcome,
      digest: str(item.digest, DIGEST), revision: str(item.revision, DIGEST)};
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

function parseArtifacts(value, taskId) {
  const artifacts = list(value, LIMITS.artifacts).map(item => {
    shape(item, ['path', 'jobId', 'kind'], ['activity', 'bytes', 'safeDisposable', 'retain', 'verification']);
    const path = str(item.path, ARTIFACT_PATH);
    need(item.jobId === taskId && ARTIFACT_KINDS.includes(item.kind));
    const out = {path, jobId: taskId, kind: item.kind};
    if (has(item, 'activity')) {
      need(ACTIVITY_VALUES.includes(item.activity));
      out.activity = item.activity;
    }
    if (has(item, 'bytes')) out.bytes = int(item.bytes, 0, MAX_COUNT);
    for (const name of ['safeDisposable', 'retain']) {
      if (has(item, name)) {
        need(typeof item[name] === 'boolean');
        out[name] = item[name];
      }
    }
    if (has(item, 'verification')) {
      shape(item.verification, ['containment', 'dependency']);
      out.verification = {containment: parseVerified(item.verification.containment, taskId, path),
        dependency: parseVerified(item.verification.dependency, taskId, path)};
    }
    return out;
  });
  // The existing closeout builder is pure; use it to reject duplicate, conflicting or unsafe paths.
  try {
    buildTaskFileCloseout({job: {id: taskId}, artifacts});
  } catch {
    throw new Reject('invalid');
  }
  return artifacts;
}

function parseRecord(value) {
  shape(value, ['taskId', 'sourceHash', 'scopeDigest', 'revision', 'link'],
    ['verification', 'testPlan', 'observation', 'followups', 'artifacts']);
  const taskId = str(value.taskId, TASK_ID);
  const revision = str(value.revision, SHA);
  const link = parseLink(value.link);
  const testPlan = has(value, 'testPlan') ? parsePlan(value.testPlan, revision) : null;
  return {
    taskId, sourceHash: str(value.sourceHash, DIGEST), scopeDigest: str(value.scopeDigest, DIGEST), revision, link,
    verification: has(value, 'verification') ? parseReceipt(value.verification, link, revision) : null,
    testPlan,
    observation: has(value, 'observation') ? parseObservation(value.observation, testPlan) : null,
    followups: has(value, 'followups') ? parseFollowups(value.followups, link) : null,
    artifacts: has(value, 'artifacts') ? parseArtifacts(value.artifacts, taskId) : null
  };
}

function parseFile(bytes) {
  try {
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

// ---- results ---------------------------------------------------------------

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export function summarizeWorkstationEvidence(result) {
  if (!result || result.ok !== true) {
    return {available: false, code: typeof result?.code === 'string' && messages[result.code] ? result.code : 'evidence-file-unreadable'};
  }
  return {
    available: true,
    code: null,
    scopeBound: result.scopeBound === true,
    sections: {
      verification: result.verification !== null,
      testPlan: result.testPlan !== null,
      observation: result.observation !== null,
      followups: result.followups ? {obligations: result.followups.obligations.length, evidence: result.followups.evidence.length} : null,
      artifacts: result.artifacts ? result.artifacts.length : null
    }
  };
}

function present(record, scopeBound) {
  const result = {ok: true, taskId: record.taskId, sourceHash: record.sourceHash, scopeDigest: record.scopeDigest,
    scopeBound, revision: record.revision, link: record.link, verification: record.verification,
    testPlan: record.testPlan, observation: record.observation, followups: record.followups, artifacts: record.artifacts};
  Object.defineProperty(result, 'toJSON', {value: () => summarizeWorkstationEvidence(result), enumerable: false});
  return deepFreeze(result);
}

function lookupKey(task) {
  if (!isObject(task)) return null;
  const {id, sourceHash, workstationLink, scopeDigest, revision} = task;
  let link = null;
  if (workstationLink !== undefined && workstationLink !== null) {
    if (!isObject(workstationLink) || !Number.isSafeInteger(workstationLink.repoId) || workstationLink.repoId <= 0 ||
        !Number.isSafeInteger(workstationLink.number) || workstationLink.number <= 0) return null;
    link = {repoId: workstationLink.repoId, number: workstationLink.number};
  }
  const optional = (value, pattern) => value === undefined || value === null ? null
    : typeof value === 'string' && pattern.test(value) ? value : false;
  const scope = optional(scopeDigest, DIGEST);
  const commit = optional(revision, SHA);
  if (typeof id !== 'string' || !TASK_ID.test(id) || typeof sourceHash !== 'string' || !DIGEST.test(sourceHash) ||
      scope === false || commit === false) return null;
  return {id, sourceHash, link, scope, commit};
}

const sameLink = (a, b) => a === null ? b === null : b !== null && a.repoId === b.repoId && a.number === b.number;

// ---- public entry point ----------------------------------------------------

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
    const matches = records.filter(record => record.taskId === key.id && record.sourceHash === key.sourceHash &&
      sameLink(record.link, key.link) && (key.scope === null || record.scopeDigest === key.scope) &&
      (key.commit === null || record.revision === key.commit));
    if (matches.length === 0) return failure('evidence-not-found');
    if (matches.length > 1) return failure('evidence-ambiguous');
    return present(matches[0], key.scope !== null);
  }

  return Object.freeze({forTask});
}
