// Maintainer follow-up view model. Pure projection: no network, clock, state
// store or tracker. The caller (host) supplies every input.
//
// An obligation is keyed by exact repository id, PR number, source comment id
// and kind (reply, code-change, owner-decision). Only host-projected evidence
// that matches the same key can close it, so a reply never closes the code
// change and a code change never closes the reply. Code-change evidence must
// name the full PR head SHA and only closes while that SHA is the current head
// from a fresh host readback. Evidence for an older head stays listed as
// historical and the obligation reopens.
//
// A maintainer can edit a comment to ask for different work. Each obligation and
// each evidence record therefore carries `revision`, a host projected immutable
// digest of the comment revision. The logical id stays stable across edits.
// Evidence for any other revision than the current one is historical and closes
// nothing. Two current obligations with one key but different revisions are a
// conflict, never silently resolved.
//
// Third party text (comment bodies, snippets, titles) is never read into the
// output. Rows carry only validated numbers, enum words, SHAs and opaque host
// evidence ids, so status lines and automatic posts built from the view cannot
// repeat comment text.
//
// Planned optional feeds (not built here, no new store needed):
//  - Maintainer Coverage projection supplies `obligations`: which maintainer
//    comments on which PRs need which kinds of follow-up.
//  - Followup Journal projection supplies `evidence`: host-authenticated
//    records of replies posted, commits pushed and owner decisions.
// Both feed the same arrays, and the stable `id` on each row is the join key.

const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const evidenceIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const isSha = value => typeof value === 'string' && sha.test(value);
const isDigest = value => typeof value === 'string' && digest.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const maxPullAgeMs = 60_000;

export const viewVersion = 'maintainer-followups/v1';
export const obligationKinds = Object.freeze(['reply', 'code-change', 'owner-decision']);

// Outcomes that close an obligation of each kind. Anything else (for example a
// deferred decision) is not closing evidence and is reported as invalid.
const closingOutcomes = new Map([
  ['reply', new Set(['posted'])],
  ['code-change', new Set(['pushed'])],
  ['owner-decision', new Set(['accepted', 'declined'])]
]);

function identity(record) {
  if (!record || typeof record !== 'object' || !positive(record.repoId) || !positive(record.number) ||
      !positive(record.commentId) || !closingOutcomes.has(record.kind)) return null;
  return {repoId: record.repoId, number: record.number, commentId: record.commentId, kind: record.kind};
}

// Immutable and distinct: derived only from the exact key, never from text.
export function obligationId(record) {
  const key = identity(record);
  return key ? `ob1:${key.repoId}:${key.number}:${key.commentId}:${key.kind}` : null;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function list(value, field, issues) {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  issues.push({code: 'input-invalid', field});
  return [];
}

// Current head per PR from fresh host readbacks. A missing, stale, malformed or
// contradictory readback yields no head, so code-change work is held, not closed.
function indexPulls(pulls, nowMs, issues) {
  const index = new Map();
  pulls.forEach((pull, position) => {
    if (!pull || !positive(pull.repoId) || !positive(pull.number)) {
      issues.push({code: 'pull-invalid', index: position});
      return;
    }
    const key = `${pull.repoId}:${pull.number}`;
    const usable = isSha(pull.head) && timestamp(nowMs) && timestamp(pull.observedAtMs) &&
      pull.observedAtMs <= nowMs && nowMs - pull.observedAtMs < maxPullAgeMs;
    const entry = usable ? {head: pull.head} : {head: null, reason: 'pull-readback-unverified'};
    const previous = index.get(key);
    if (!previous) {
      index.set(key, entry);
    } else if (previous.head && entry.head && previous.head !== entry.head) {
      index.set(key, {head: null, reason: 'pull-conflict'});
    } else if (!previous.head && entry.head && previous.reason !== 'pull-conflict') {
      index.set(key, entry);
    }
  });
  return index;
}

// Host evidence only. `origin` must be 'host', the evidence id is an opaque
// restricted token and the digest covers the host record. Free text is ignored.
function normalizeEvidence(item) {
  const key = identity(item);
  if (!key || item.origin !== 'host' || typeof item.evidenceId !== 'string' ||
      !evidenceIdPattern.test(item.evidenceId) || !isDigest(item.digest) || !isDigest(item.revision)) return null;
  const id = obligationId(key);
  if (item.obligationId !== undefined && item.obligationId !== id) return null;
  if (!closingOutcomes.get(key.kind).has(item.outcome)) return null;
  let head = null;
  if (key.kind === 'code-change') {
    if (!isSha(item.head)) return null;
    head = item.head;
  }
  return {evidenceId: item.evidenceId, obligationId: id, outcome: item.outcome, head, digest: item.digest,
    revision: item.revision, canonical: [id, item.revision, item.outcome, head ?? '', item.digest].join('|')};
}

// `revision` is null when the obligation itself has conflicting current revisions.
function evaluate(id, key, revision, attached, conflicted, pull) {
  const row = {id, repoId: key.repoId, number: key.number, commentId: key.commentId, kind: key.kind, revision};
  const evidenceIds = attached.map(record => record.evidenceId).sort();
  if (!revision) {
    return {...row, state: 'conflict', reason: 'conflicting-revisions', evidenceIds, closedBy: [], historicalEvidenceIds: []};
  }
  if (conflicted) {
    return {...row, state: 'conflict', reason: 'conflicting-evidence', evidenceIds, closedBy: [], historicalEvidenceIds: []};
  }
  let current = attached.filter(record => record.revision === revision);
  let historical = attached.filter(record => record.revision !== revision);
  if (key.kind === 'code-change') {
    if (!pull?.head) {
      return {...row, state: 'hold', reason: pull ? pull.reason : 'pull-missing', evidenceIds, closedBy: [], historicalEvidenceIds: []};
    }
    historical = [...historical, ...current.filter(record => record.head !== pull.head)];
    current = current.filter(record => record.head === pull.head);
    row.currentHead = pull.head;
  }
  const closedBy = current.map(record => record.evidenceId).sort();
  const historicalEvidenceIds = historical.map(record => record.evidenceId).sort();
  const outcomes = new Set(current.map(record => record.outcome));
  if (outcomes.size > 1) {
    return {...row, state: 'conflict', reason: 'conflicting-outcomes', evidenceIds, closedBy: [], historicalEvidenceIds};
  }
  if (outcomes.size === 1) {
    return {...row, state: 'closed', reason: 'evidence-matched', evidenceIds, closedBy, historicalEvidenceIds};
  }
  return {...row, state: 'open', reason: historicalEvidenceIds.length ? 'evidence-historical-only' : 'no-evidence',
    evidenceIds, closedBy, historicalEvidenceIds};
}

export function projectMaintainerFollowups(input) {
  const {nowMs, pulls, obligations, evidence} = input ?? {};
  const issues = [];
  const pullIndex = indexPulls(list(pulls, 'pulls', issues), nowMs, issues);

  // Duplicate declarations with the same key and revision are idempotent. The
  // same key with another revision leaves the obligation in conflict.
  const keys = new Map();
  const revisions = new Map();
  list(obligations, 'obligations', issues).forEach((item, position) => {
    const key = identity(item);
    if (!key || !isDigest(item.revision)) {
      issues.push({code: 'obligation-invalid', index: position});
      return;
    }
    const id = obligationId(key);
    keys.set(id, key);
    if (!revisions.has(id)) revisions.set(id, new Set());
    revisions.get(id).add(item.revision);
  });

  // Same evidence id with the same content is a duplicate. Same id with
  // different content is a conflict and closes nothing, for either obligation.
  const byEvidenceId = new Map();
  const conflictedEvidence = new Set();
  const conflictedObligations = new Set();
  list(evidence, 'evidence', issues).forEach((item, position) => {
    const record = normalizeEvidence(item);
    if (!record) {
      issues.push({code: 'evidence-invalid', index: position});
      return;
    }
    const previous = byEvidenceId.get(record.evidenceId);
    if (!previous) {
      byEvidenceId.set(record.evidenceId, record);
    } else if (previous.canonical !== record.canonical) {
      conflictedEvidence.add(record.evidenceId);
      conflictedObligations.add(previous.obligationId);
      conflictedObligations.add(record.obligationId);
    }
  });
  for (const evidenceId of conflictedEvidence) issues.push({code: 'evidence-conflict', evidenceId});

  const attached = new Map();
  for (const record of byEvidenceId.values()) {
    if (conflictedEvidence.has(record.evidenceId)) continue;
    if (!keys.has(record.obligationId)) {
      issues.push({code: 'evidence-unmatched', evidenceId: record.evidenceId});
      continue;
    }
    if (!attached.has(record.obligationId)) attached.set(record.obligationId, []);
    attached.get(record.obligationId).push(record);
  }

  const kindOrder = new Map(obligationKinds.map((kind, position) => [kind, position]));
  const rows = [...keys].map(([id, key]) => {
    const current = revisions.get(id);
    if (current.size > 1) issues.push({code: 'obligation-conflict', obligationId: id});
    return evaluate(id, key, current.size === 1 ? [...current][0] : null, attached.get(id) ?? [],
      conflictedObligations.has(id), pullIndex.get(`${key.repoId}:${key.number}`));
  });
  rows.sort((a, b) => a.repoId - b.repoId || a.number - b.number || a.commentId - b.commentId ||
    kindOrder.get(a.kind) - kindOrder.get(b.kind));
  for (const row of rows) {
    if (row.state === 'hold') issues.push({code: row.reason, obligationId: row.id});
  }
  issues.sort((a, b) => a.code.localeCompare(b.code) ||
    (a.index ?? -1) - (b.index ?? -1) ||
    JSON.stringify(a).localeCompare(JSON.stringify(b)));

  const summary = {total: rows.length, open: 0, closed: 0, hold: 0, conflict: 0};
  for (const row of rows) summary[row.state] += 1;
  return deepFreeze({version: viewVersion, ok: issues.length === 0, summary, obligations: rows, issues});
}

// Status lines use only numbers and fixed vocabulary from the view. They never
// include comment text, snippets or titles, and are safe to show or post.
export function describeMaintainerFollowups(view) {
  const lines = view.obligations.map(row =>
    `repo ${row.repoId} PR #${row.number} comment ${row.commentId} ${row.kind}: ${row.state} (${row.reason})`);
  for (const issue of view.issues) {
    const where = issue.obligationId ?? issue.evidenceId ?? (issue.index === undefined ? issue.field : `item ${issue.index}`);
    lines.push(`issue ${issue.code}${where === undefined ? '' : `: ${where}`}`);
  }
  return lines;
}
