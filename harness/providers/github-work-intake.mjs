// GitHub issue-to-draft intake for CydeWorks (increment 1, proposal only).
//
// Turns one GitHub.com issue, read through an injected READ-ONLY reader, into a
// draft proposal object. Nothing else happens: this module performs no write,
// mutation, approval, authentication, dispatch, check-run trigger, or execution.
// It spawns no process, touches no file, makes no network call, reads no
// environment variable, holds no credential, and imports nothing but node:crypto
// and node:util. All state is per call; callers own replay de-duplication using
// the returned replayKey.
//
// ---------------------------------------------------------------------------
// Trusted configuration (host-owned, never sourced from a request)
//
//   createGithubIssueDraftAdapter({readIssue, readLinks, readTimeoutMs?})
//
//   readLinks(): trusted SYNCHRONOUS function returning the CURRENT array of
//   explicit repo links. It is called on every request: before the reader runs and
//   again after it returns, so revocation or a scope change after adapter creation,
//   or while the reader is pending, is honored. The adapter never caches links.
//   A throw, a Promise, or any invalid result fails closed (LINKS_UNAVAILABLE).
//   Each link is a plain record:
//     linkId      safe id, unique across links
//     scopeId     safe id of the linked scope (for example a workspace or project)
//     owner,repo  GitHub login and repository name (compared case-insensitively)
//     repoId      stable numeric GitHub repository ID (positive safe integer)
//     visibility  'public' | 'private'
//     baseRef     ref the base commit belongs to (informational for the reader)
//     baseCommit  exact 40-char lowercase hex commit the link is pinned to
//     authorized  boolean; only true grants import
//   A repository with no link, or a link with authorized !== true, cannot be imported.
//   After the read, the link must still exist, still be authorized, and match the
//   pre-read link exactly (linkId, scopeId, owner, repo, repoId, visibility,
//   baseRef, baseCommit, authorized); otherwise the result is discarded.
//
// ---------------------------------------------------------------------------
// Request (bounded UTF-8 JSON string, <= 8192 bytes, unknown keys rejected)
//
//   issueUrl                     exactly https://github.com/<owner>/<repo>/issues/<n>
//   linkId                       id of the trusted link to use
//   expectedRepoId               must equal the link's repoId
//   expectedBaseCommit           must equal the link's baseCommit
//   requestedAction              caller-authored instruction text (single line, <= 500)
//   expectedIssueId              optional; must equal the issue ID the reader returns
//   Any other key, including any disclosure or approval flag, is rejected: the
//   request is untrusted and cannot assert approval of anything.
//
// Issue URL semantics: the string must match the one exact form above. The scheme
// and host are lowercase literals. Rejected: other schemes or hosts (www, api,
// lookalikes), userinfo, port, query, fragment, trailing slash, repeated slash,
// backslash, percent-encoding, whitespace or control characters, non-ASCII,
// /pull/ paths, leading-zero or zero or over-large numbers, ".git" or dot-only
// repo names. Owner and repo are matched to the link case-insensitively because
// GitHub names are case-insensitive; the draft reports the casing the reader
// returned.
//
// ---------------------------------------------------------------------------
// Reader seam (the only outside input; trusted, narrow, strictly validated)
//
//   readIssue(query, {signal}) -> response | Promise<response>
//
//   query (frozen, scalars only, no secrets, no URL):
//     {host: 'github.com', owner, repo, repoId, issueNumber, baseRef}
//
//   The reader MUST be read-only, use its own host-held authorization (never
//   passed through this module), resolve by repoId, project (not pass through)
//   the API payload, and honor signal. It returns exactly:
//     {
//       repository: {id, ownerLogin, name, private, baseCommit},
//       issue: {id, number, state: 'open'|'closed', title, body: string|null,
//               updatedAt: 'YYYY-MM-DDTHH:MM:SSZ'}
//     }
//   baseCommit is the commit the reader resolved for query.baseRef at read time.
//   For an Issues API item that is a pull request, the reader MUST carry the API's
//   pull_request marker through as issue.pull_request (any value, including null);
//   its presence is rejected. Unknown keys, accessors, proxies, wrong types,
//   control characters, and unpaired surrogates are rejected as an invalid response.
//
// ---------------------------------------------------------------------------
// Fail-closed checks (all must pass; every failure is a GithubIntakeError whose
// message is fixed text and never echoes reader, request, or issue content):
//   before the read: request shape, URL, current links, grant, URL vs link repo,
//     expected repo ID, expected base commit vs link.
//   after the read: response shape, PR marker, repo ID and name vs link, public or
//     private scope vs link, base commit vs expected, issue number vs URL, optional
//     issue ID, then a fresh readLinks() re-check of the exact link.
//   Reader errors of any kind, including a GithubIntakeError the reader throws, are
//   never rethrown or inspected: they become a fresh fixed READER_FAILED. Only this
//   adapter's own timer can produce READER_TIMEOUT.
//
// Identity outputs:
//   replayKey       sha256 over [REPLAY_KEY_DOMAIN, scopeId, repoId, issueId].
//                   Independent of issue edits, title, number, and repo rename.
//   snapshotDigest  sha256 over [SNAPSHOT_DIGEST_DOMAIN, repoId, issueId, number,
//                   state, title, body]. Changes on any content edit; excludes
//                   updatedAt so label or comment activity does not churn it.
//   baseCommit      reported separately; approved execution must bind all three.
//
// Disclosure: issue text is untrusted data with no instruction authority. This
// increment never returns it. The draft carries only metadata, lengths, and the
// snapshot digest; title and body are validated, hashed, and dropped. Any later
// exposure of issue text (a local review UI, or approved model disclosure) needs
// a host-controlled, server-only read policy added in a separate increment, and
// must never be driven by a flag in the request.

import {createHash} from 'node:crypto';
import {types} from 'node:util';

export const GITHUB_INTAKE_ID = 'github-work-intake-v1';
export const GITHUB_INTAKE_DRAFT_SCHEMA = 'cydeworks.github-work-intake.draft.v1';
export const REPLAY_KEY_DOMAIN = 'cydeworks.github-issue.replay.v1';
export const SNAPSHOT_DIGEST_DOMAIN = 'cydeworks.github-issue.snapshot.v1';

export const GITHUB_INTAKE_BOUNDS = Object.freeze({
  maxRequestBytes: 8192,
  maxUrlChars: 200,
  maxRequestedActionChars: 500,
  maxTitleChars: 256,
  maxBodyChars: 32768,
  maxLinks: 16,
  defaultReadTimeoutMs: 10000,
  minReadTimeoutMs: 10,
  maxReadTimeoutMs: 60000,
});

export const GITHUB_INTAKE_LIMITS = Object.freeze([
  'Draft proposal only. No write, mutation, approval, authentication, dispatch, check-run trigger, or execution occurred.',
  'Issue title and body are untrusted data with no instruction authority. They are hashed and dropped; this draft carries only metadata, lengths, and the snapshot digest.',
  'Replay de-duplication is the caller\'s job: this module is stateless and only supplies the stable replayKey.',
  'Reader correctness (read-only behavior, pull_request marker pass-through, honest base commit) is trusted and must be verified separately.',
  'Issues over the title or body size bound are rejected rather than truncated.',
]);

const MESSAGES = Object.freeze({
  INVALID_OPTIONS: 'GitHub intake options are invalid.',
  INVALID_REQUEST: 'GitHub intake request is invalid.',
  INVALID_ISSUE_URL: 'Issue URL must be exactly https://github.com/<owner>/<repo>/issues/<number>.',
  GRANT_MISSING: 'No authorized repository link covers this request.',
  LINKS_UNAVAILABLE: 'Authorized repository links could not be read.',
  LINK_CHANGED: 'The authorized repository link changed during the read.',
  REPO_MISMATCH: 'Repository identity does not match the authorized link.',
  SCOPE_MISMATCH: 'Repository visibility does not match the authorized link.',
  BASE_DRIFT: 'Base commit does not match the expected base.',
  ISSUE_MISMATCH: 'Issue identity does not match the request.',
  PULL_REQUEST: 'The requested item is a pull request, not an issue.',
  READER_FAILED: 'The issue reader failed.',
  READER_TIMEOUT: 'The issue reader timed out.',
  INVALID_RESPONSE: 'The issue reader returned an invalid response.',
});

export class GithubIntakeError extends Error {
  constructor(code) {
    const known = Object.hasOwn(MESSAGES, code) ? code : 'INVALID_REQUEST';
    super(MESSAGES[known]);
    this.name = 'GithubIntakeError';
    this.code = known;
  }

  toJSON() {
    return {name: this.name, code: this.code, message: this.message};
  }
}

const fail = code => {
  throw new GithubIntakeError(code);
};

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const OWNER_PATTERN = /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const UPDATED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ISSUE_URL_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/issues\/([1-9][0-9]{0,9})$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const BODY_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LONE_SURROGATE_PATTERN = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_ISSUE_NUMBER = 2147483647;
const PULL_MARKERS = Object.freeze(['pull_request', 'pullRequest']);

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    deepFreeze(child);
  }
  return value;
}

const sha256Json = parts => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');

// Same convention as the synthetic runner fixture: proxies, accessors, symbols,
// non-plain prototypes, and unknown keys are rejected before any value is trusted.
function readPlainRecord(value, allowedKeys, code) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) {
    fail(code);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(code);
  const keys = Reflect.ownKeys(value);
  if (keys.length > allowedKeys.length) fail(code);
  const out = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || !allowedKeys.includes(key)) fail(code);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail(code);
    out[key] = descriptor.value;
  }
  return out;
}

function requireKeys(record, keys, code) {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) fail(code);
  }
}

function readSafeId(value, code) {
  if (typeof value !== 'string' || value.includes('..') || !ID_PATTERN.test(value)) fail(code);
  return value;
}

function readPositiveInt(value, code) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(code);
  return value;
}

function readOwner(value, code) {
  if (typeof value !== 'string' || !OWNER_PATTERN.test(value)) fail(code);
  return value;
}

function readRepoName(value, code) {
  if (
    typeof value !== 'string' ||
    !REPO_PATTERN.test(value) ||
    value === '.' ||
    value === '..' ||
    value.toLowerCase().endsWith('.git')
  ) {
    fail(code);
  }
  return value;
}

function readCommit(value, code) {
  if (typeof value !== 'string' || !COMMIT_PATTERN.test(value)) fail(code);
  return value;
}

function readWellFormedText(value, {min, max, controlPattern}, code) {
  if (
    typeof value !== 'string' ||
    value.length < min ||
    value.length > max ||
    controlPattern.test(value) ||
    LONE_SURROGATE_PATTERN.test(value)
  ) {
    fail(code);
  }
  return value;
}

export function parseGithubIssueUrl(issueUrl) {
  if (typeof issueUrl !== 'string' || issueUrl.length === 0 || issueUrl.length > GITHUB_INTAKE_BOUNDS.maxUrlChars) {
    fail('INVALID_ISSUE_URL');
  }
  const match = ISSUE_URL_PATTERN.exec(issueUrl);
  if (!match) fail('INVALID_ISSUE_URL');
  const owner = readOwner(match[1], 'INVALID_ISSUE_URL');
  const repo = readRepoName(match[2], 'INVALID_ISSUE_URL');
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number > MAX_ISSUE_NUMBER) fail('INVALID_ISSUE_URL');
  return Object.freeze({
    owner,
    repo,
    number,
    ownerKey: owner.toLowerCase(),
    repoKey: repo.toLowerCase(),
  });
}

function readLink(raw) {
  const record = readPlainRecord(
    raw,
    ['linkId', 'scopeId', 'owner', 'repo', 'repoId', 'visibility', 'baseRef', 'baseCommit', 'authorized'],
    'INVALID_OPTIONS',
  );
  requireKeys(
    record,
    ['linkId', 'scopeId', 'owner', 'repo', 'repoId', 'visibility', 'baseRef', 'baseCommit', 'authorized'],
    'INVALID_OPTIONS',
  );
  if (record.visibility !== 'public' && record.visibility !== 'private') fail('INVALID_OPTIONS');
  if (typeof record.authorized !== 'boolean') fail('INVALID_OPTIONS');
  if (
    typeof record.baseRef !== 'string' ||
    !REF_PATTERN.test(record.baseRef) ||
    record.baseRef.includes('..') ||
    record.baseRef.includes('//') ||
    record.baseRef.endsWith('/') ||
    record.baseRef.endsWith('.lock')
  ) {
    fail('INVALID_OPTIONS');
  }
  const owner = readOwner(record.owner, 'INVALID_OPTIONS');
  const repo = readRepoName(record.repo, 'INVALID_OPTIONS');
  return Object.freeze({
    linkId: readSafeId(record.linkId, 'INVALID_OPTIONS'),
    scopeId: readSafeId(record.scopeId, 'INVALID_OPTIONS'),
    owner,
    repo,
    ownerKey: owner.toLowerCase(),
    repoKey: repo.toLowerCase(),
    repoId: readPositiveInt(record.repoId, 'INVALID_OPTIONS'),
    visibility: record.visibility,
    baseRef: record.baseRef,
    baseCommit: readCommit(record.baseCommit, 'INVALID_OPTIONS'),
    authorized: record.authorized,
  });
}

const LINK_FIELDS = Object.freeze([
  'linkId', 'scopeId', 'owner', 'repo', 'repoId', 'visibility', 'baseRef', 'baseCommit', 'authorized',
]);

function sameLink(a, b) {
  return LINK_FIELDS.every(field => a[field] === b[field]);
}

function normalizeLinks(rawLinks) {
  if (types.isProxy(rawLinks) || !Array.isArray(rawLinks) || rawLinks.length > GITHUB_INTAKE_BOUNDS.maxLinks) {
    fail('INVALID_OPTIONS');
  }
  const links = new Map();
  for (let index = 0; index < rawLinks.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(rawLinks, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('INVALID_OPTIONS');
    const link = readLink(descriptor.value);
    if (links.has(link.linkId)) fail('INVALID_OPTIONS');
    links.set(link.linkId, link);
  }
  return links;
}

function parseRequest(requestJson) {
  if (
    typeof requestJson !== 'string' ||
    requestJson.length === 0 ||
    requestJson.length > GITHUB_INTAKE_BOUNDS.maxRequestBytes ||
    Buffer.byteLength(requestJson, 'utf8') > GITHUB_INTAKE_BOUNDS.maxRequestBytes
  ) {
    fail('INVALID_REQUEST');
  }
  let parsed;
  try {
    parsed = JSON.parse(requestJson);
  } catch {
    fail('INVALID_REQUEST');
  }
  const request = readPlainRecord(
    parsed,
    [
      'issueUrl',
      'linkId',
      'expectedRepoId',
      'expectedBaseCommit',
      'requestedAction',
      'expectedIssueId',
    ],
    'INVALID_REQUEST',
  );
  requireKeys(request, ['issueUrl', 'linkId', 'expectedRepoId', 'expectedBaseCommit', 'requestedAction'], 'INVALID_REQUEST');
  return Object.freeze({
    issueUrl: request.issueUrl,
    linkId: readSafeId(request.linkId, 'INVALID_REQUEST'),
    expectedRepoId: readPositiveInt(request.expectedRepoId, 'INVALID_REQUEST'),
    expectedBaseCommit: readCommit(request.expectedBaseCommit, 'INVALID_REQUEST'),
    requestedAction: readWellFormedText(
      request.requestedAction,
      {min: 1, max: GITHUB_INTAKE_BOUNDS.maxRequestedActionChars, controlPattern: CONTROL_PATTERN},
      'INVALID_REQUEST',
    ),
    expectedIssueId: request.expectedIssueId === undefined
      ? undefined
      : readPositiveInt(request.expectedIssueId, 'INVALID_REQUEST'),
  });
}

async function callReader(readIssue, query, timeoutMs) {
  const controller = new AbortController();
  // Module-private token: only this adapter's own timer can reject with it, so a
  // reader can never forge the timeout outcome.
  const timeoutToken = Object.freeze({});
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutToken);
    }, timeoutMs);
  });
  try {
    const call = (async () => readIssue(query, Object.freeze({signal: controller.signal})))();
    call.catch(() => {});
    return await Promise.race([call, timeout]);
  } catch (error) {
    // Never rethrow or inspect anything the reader supplied, including a
    // GithubIntakeError: its message, cause, or extra properties may carry URLs,
    // headers, or tokens. Always raise a fresh fixed error.
    if (error === timeoutToken) throw new GithubIntakeError('READER_TIMEOUT');
    throw new GithubIntakeError('READER_FAILED');
  } finally {
    clearTimeout(timer);
  }
}

function readResponse(response) {
  const top = readPlainRecord(response, ['repository', 'issue'], 'INVALID_RESPONSE');
  requireKeys(top, ['repository', 'issue'], 'INVALID_RESPONSE');

  const issueRecord = readPlainRecord(
    top.issue,
    ['id', 'number', 'state', 'title', 'body', 'updatedAt', ...PULL_MARKERS],
    'INVALID_RESPONSE',
  );
  for (const marker of PULL_MARKERS) {
    if (Object.hasOwn(issueRecord, marker)) fail('PULL_REQUEST');
  }
  requireKeys(issueRecord, ['id', 'number', 'state', 'title', 'body', 'updatedAt'], 'INVALID_RESPONSE');

  const repoRecord = readPlainRecord(
    top.repository,
    ['id', 'ownerLogin', 'name', 'private', 'baseCommit'],
    'INVALID_RESPONSE',
  );
  requireKeys(repoRecord, ['id', 'ownerLogin', 'name', 'private', 'baseCommit'], 'INVALID_RESPONSE');

  if (typeof repoRecord.private !== 'boolean') fail('INVALID_RESPONSE');
  if (issueRecord.state !== 'open' && issueRecord.state !== 'closed') fail('INVALID_RESPONSE');
  if (issueRecord.body !== null && typeof issueRecord.body !== 'string') fail('INVALID_RESPONSE');
  if (typeof issueRecord.updatedAt !== 'string' || !UPDATED_AT_PATTERN.test(issueRecord.updatedAt)) {
    fail('INVALID_RESPONSE');
  }
  const updatedMs = Date.parse(issueRecord.updatedAt);
  if (!Number.isFinite(updatedMs) || new Date(updatedMs).toISOString().replace('.000Z', 'Z') !== issueRecord.updatedAt) {
    fail('INVALID_RESPONSE');
  }

  return Object.freeze({
    repository: Object.freeze({
      id: readPositiveInt(repoRecord.id, 'INVALID_RESPONSE'),
      ownerLogin: readOwner(repoRecord.ownerLogin, 'INVALID_RESPONSE'),
      name: readRepoName(repoRecord.name, 'INVALID_RESPONSE'),
      private: repoRecord.private,
      baseCommit: readCommit(repoRecord.baseCommit, 'INVALID_RESPONSE'),
    }),
    issue: Object.freeze({
      id: readPositiveInt(issueRecord.id, 'INVALID_RESPONSE'),
      number: readPositiveInt(issueRecord.number, 'INVALID_RESPONSE'),
      state: issueRecord.state,
      title: readWellFormedText(
        issueRecord.title,
        {min: 1, max: GITHUB_INTAKE_BOUNDS.maxTitleChars, controlPattern: CONTROL_PATTERN},
        'INVALID_RESPONSE',
      ),
      body: issueRecord.body === null
        ? ''
        : readWellFormedText(
          issueRecord.body,
          {min: 0, max: GITHUB_INTAKE_BOUNDS.maxBodyChars, controlPattern: BODY_CONTROL_PATTERN},
          'INVALID_RESPONSE',
        ),
      updatedAt: issueRecord.updatedAt,
    }),
  });
}

export function createGithubIssueDraftAdapter(options) {
  const opts = readPlainRecord(options, ['readIssue', 'readLinks', 'readTimeoutMs'], 'INVALID_OPTIONS');
  requireKeys(opts, ['readIssue', 'readLinks'], 'INVALID_OPTIONS');
  if (typeof opts.readIssue !== 'function' || typeof opts.readLinks !== 'function') fail('INVALID_OPTIONS');
  const readIssue = opts.readIssue;
  const readCurrentLinks = opts.readLinks;

  // Links are never cached: every call re-reads the host's current grants.
  function currentLinks() {
    let raw;
    try {
      raw = readCurrentLinks();
      if (raw !== null && typeof raw === 'object' && typeof raw.then === 'function') {
        raw.then(undefined, () => {});
      }
      return normalizeLinks(raw);
    } catch {
      throw new GithubIntakeError('LINKS_UNAVAILABLE');
    }
  }

  const readTimeoutMs = opts.readTimeoutMs === undefined
    ? GITHUB_INTAKE_BOUNDS.defaultReadTimeoutMs
    : opts.readTimeoutMs;
  if (
    !Number.isSafeInteger(readTimeoutMs) ||
    readTimeoutMs < GITHUB_INTAKE_BOUNDS.minReadTimeoutMs ||
    readTimeoutMs > GITHUB_INTAKE_BOUNDS.maxReadTimeoutMs
  ) {
    fail('INVALID_OPTIONS');
  }

  async function draftFromIssue(requestJson) {
    const request = parseRequest(requestJson);
    const url = parseGithubIssueUrl(request.issueUrl);

    const link = currentLinks().get(request.linkId);
    if (!link || link.authorized !== true) fail('GRANT_MISSING');
    if (url.ownerKey !== link.ownerKey || url.repoKey !== link.repoKey) fail('REPO_MISMATCH');
    if (request.expectedRepoId !== link.repoId) fail('REPO_MISMATCH');
    if (request.expectedBaseCommit !== link.baseCommit) fail('BASE_DRIFT');

    const query = Object.freeze({
      host: 'github.com',
      owner: link.owner,
      repo: link.repo,
      repoId: link.repoId,
      issueNumber: url.number,
      baseRef: link.baseRef,
    });
    const rawResponse = await callReader(readIssue, query, readTimeoutMs);

    // Re-read the host's current grants now that the reader has returned. Everything
    // from here to the return is synchronous, so this check cannot go stale.
    const afterLink = currentLinks().get(request.linkId);
    if (!afterLink || afterLink.authorized !== true) fail('GRANT_MISSING');
    if (!sameLink(link, afterLink)) fail('LINK_CHANGED');

    const {repository, issue} = readResponse(rawResponse);

    if (repository.id !== link.repoId) fail('REPO_MISMATCH');
    if (
      repository.ownerLogin.toLowerCase() !== link.ownerKey ||
      repository.name.toLowerCase() !== link.repoKey
    ) {
      fail('REPO_MISMATCH');
    }
    if (repository.private !== (link.visibility === 'private')) fail('SCOPE_MISMATCH');
    if (repository.baseCommit !== request.expectedBaseCommit) fail('BASE_DRIFT');
    if (issue.number !== url.number) fail('ISSUE_MISMATCH');
    if (request.expectedIssueId !== undefined && issue.id !== request.expectedIssueId) fail('ISSUE_MISMATCH');

    const replayKey = sha256Json([REPLAY_KEY_DOMAIN, link.scopeId, repository.id, issue.id]);
    const snapshotDigest = sha256Json([
      SNAPSHOT_DIGEST_DOMAIN,
      repository.id,
      issue.id,
      issue.number,
      issue.state,
      issue.title,
      issue.body,
    ]);
    return deepFreeze({
      schema: GITHUB_INTAKE_DRAFT_SCHEMA,
      intakeId: GITHUB_INTAKE_ID,
      proposalOnly: true,
      readOnly: true,
      executionAuthorized: false,
      approvalRequired: true,
      requestedAction: {
        source: 'caller',
        trust: 'caller-authored',
        text: request.requestedAction,
      },
      untrustedIssue: {
        trust: 'untrusted-data',
        instructionAuthority: 'none',
        disclosure: 'withheld',
        state: issue.state,
        titleChars: issue.title.length,
        bodyChars: issue.body.length,
      },
      provenance: {
        source: 'github.com',
        kind: 'github-issue',
        readVia: 'injected-read-only-reader',
        canonicalUrl: 'https://github.com/' + repository.ownerLogin + '/' + repository.name + '/issues/' + issue.number,
        owner: repository.ownerLogin,
        repo: repository.name,
        repoId: repository.id,
        issueId: issue.id,
        issueNumber: issue.number,
        visibility: link.visibility,
        linkId: link.linkId,
        scopeId: link.scopeId,
        issueUpdatedAt: issue.updatedAt,
      },
      replayKey,
      snapshot: {
        algorithm: 'sha256',
        digest: snapshotDigest,
        baseRef: link.baseRef,
        baseCommit: repository.baseCommit,
      },
      executionBinding: {
        replayKey,
        snapshotDigest,
        baseCommit: repository.baseCommit,
      },
      limits: [...GITHUB_INTAKE_LIMITS],
    });
  }

  return Object.freeze({draftFromIssue});
}
