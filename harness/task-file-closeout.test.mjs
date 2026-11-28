import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_ARTIFACTS,
  MAX_PATH_LENGTH,
  MAX_PATH_SEGMENTS,
  MAX_SEGMENT_LENGTH,
  MAX_REASON_LENGTH,
  TaskFileCloseoutError,
  buildTaskFileCloseout,
  validateScopeRelativePath,
} from './task-file-closeout.mjs';

const JOB = 'job-a';
const OTHER = 'job-b';

const ver = (path, jobId = JOB) => ({
  containment: { status: 'verified', jobId, path },
  dependency: { status: 'verified', jobId, path },
});

const evidence = (path, extra = {}) => ({
  path,
  jobId: JOB,
  kind: 'scratch',
  activity: 'inactive',
  bytes: 10,
  safeDisposable: true,
  verification: ver(path),
  ...extra,
});

const view = (artifacts) => buildTaskFileCloseout({ job: { id: JOB }, artifacts });
const paths = (bucket) => bucket.map((entry) => entry.path);
const rejectsWith = (fn, code) =>
  assert.throws(fn, (error) => error instanceof TaskFileCloseoutError && error.code === code);

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

test('separates keep, cleanup candidate, blocked and review buckets', () => {
  const result = view([
    evidence('e/ok.log'),
    { path: 'out/report.md', jobId: JOB, kind: 'deliverable', activity: 'inactive' },
    evidence('e/rejected.log', { previousRejection: { reason: 'denied by policy' } }),
    evidence('e/unknown.log', { jobId: undefined }),
    evidence('e/other.log', { jobId: OTHER, verification: ver('e/other.log', OTHER) }),
  ]);

  assert.equal(result.jobId, JOB);
  assert.deepEqual(paths(result.cleanupCandidates), ['e/ok.log']);
  assert.deepEqual(paths(result.keep), ['out/report.md']);
  assert.deepEqual(paths(result.blocked), ['e/rejected.log']);
  assert.deepEqual(paths(result.review), ['e/other.log', 'e/unknown.log']);
  assert.deepEqual(result.counts, {
    total: 5,
    keep: 1,
    cleanupCandidates: 1,
    blocked: 1,
    review: 2,
  });
  assert.equal(result.keep[0].reason, 'not_known_disposable');
  assert.equal(result.review[0].reason, 'other_job_excluded');
  assert.equal(result.review[1].reason, 'unknown_ownership');
});

test('entries carry only bounded metadata', () => {
  const result = view([
    evidence('e/ok.log', { content: 'secret body', note: 'x'.repeat(10000) }),
    evidence('e/rejected.log', { previousRejection: { reason: 'no', extra: 'y'.repeat(5000) } }),
    evidence('e/zz-nobytes.log', { bytes: undefined }),
  ]);

  assert.deepEqual(result.cleanupCandidates[0], {
    path: 'e/ok.log',
    jobId: JOB,
    kind: 'scratch',
    activity: 'inactive',
    bytes: 10,
    reason: 'same_job_disposable_scratch',
  });
  assert.deepEqual(result.blocked[0], {
    path: 'e/rejected.log',
    jobId: JOB,
    kind: 'scratch',
    activity: 'inactive',
    bytes: 10,
    reason: 'previous_rejection',
    rejection: 'no',
    evidenceRef: null,
  });
  assert.equal(result.cleanupCandidates[1].bytes, null);
});

test('a candidate needs both verifications bound to the same job and exact path', () => {
  const cases = {
    missing: { verification: undefined },
    containmentOnly: { verification: { containment: ver('e/x.log').containment } },
    dependencyOnly: { verification: { dependency: ver('e/x.log').dependency } },
    pending: {
      verification: {
        containment: { status: 'pending', jobId: JOB, path: 'e/x.log' },
        dependency: ver('e/x.log').dependency,
      },
    },
    wrongJob: { verification: ver('e/x.log', OTHER) },
    wrongPath: { verification: ver('e/other-path.log') },
    caseDiffers: { verification: ver('E/X.log') },
    notAnObject: { verification: 'verified' },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const result = view([evidence('e/x.log', extra)]);
    assert.deepEqual(result.cleanupCandidates, [], name);
    assert.equal(result.review[0].reason, 'verification_missing', name);
  }
});

test('only same-job known safe disposable scratch can be a candidate', () => {
  const result = view([
    evidence('e/not-disposable.log', { safeDisposable: false }),
    evidence('e/flag-absent.log', { safeDisposable: undefined }),
    evidence('e/retained.log', { retain: true }),
    evidence('l/disposable-log.txt', { kind: 'log' }),
    evidence('d/deliverable.zip', { kind: 'deliverable' }),
    evidence('o/other-job.log', { jobId: OTHER, verification: ver('o/other-job.log', OTHER) }),
  ]);

  assert.deepEqual(result.cleanupCandidates, []);
  assert.deepEqual(paths(result.keep), ['e/flag-absent.log', 'e/not-disposable.log', 'e/retained.log']);
  assert.deepEqual(paths(result.review), ['d/deliverable.zip', 'l/disposable-log.txt', 'o/other-job.log']);
  assert.equal(result.review[0].reason, 'disposable_claim_not_scratch');
  assert.equal(result.review[2].reason, 'other_job_excluded');
});

test('durable evidence and retained artifact classes cannot become cleanup candidates', () => {
  const result = view(['evidence', 'handoff', 'credential', 'runtime', 'backup', 'source']
    .map(kind => evidence(`preserve/${kind}`, {kind})));
  assert.equal(result.cleanupCandidates.length, 0);
  assert.equal(result.keep[0].reason, 'retain_durable_evidence');
});

test('missing or accessor-backed inventory rows cannot look like a complete closeout', () => {
  rejectsWith(() => view(new Array(1)), 'artifact_invalid');
  const accessor = [];
  Object.defineProperty(accessor, '0', {get: () => { throw Error('invoked'); }});
  rejectsWith(() => view(accessor), 'artifact_invalid');
});

test('unknown or active activity and unknown ownership stay for review', () => {
  const result = view([
    evidence('a/active.log', { activity: 'active' }),
    evidence('a/unknown.log', { activity: 'unknown' }),
    evidence('a/missing.log', { activity: undefined }),
    evidence('a/null-owner.log', { jobId: null }),
    evidence('a/retained-active.log', { activity: 'active', retain: true }),
  ]);

  assert.deepEqual(result.cleanupCandidates, []);
  assert.deepEqual(result.keep, []);
  assert.deepEqual(result.blocked, []);
  const reasons = Object.fromEntries(result.review.map((entry) => [entry.path, entry.reason]));
  assert.deepEqual(reasons, {
    'a/active.log': 'active_use',
    'a/missing.log': 'unknown_activity',
    'a/null-owner.log': 'unknown_ownership',
    'a/retained-active.log': 'active_use',
    'a/unknown.log': 'unknown_activity',
  });
});

test('a previous rejection stays blocked whatever else is true', () => {
  const rejection = { reason: 'operator rejected removal', evidenceRef: 'cleanup-rejection-4' };
  const result = view([
    evidence('r/same-job-verified.log', { previousRejection: rejection }),
    evidence('r/other-job.log', { jobId: OTHER, previousRejection: rejection }),
    evidence('r/unknown-owner.log', { jobId: undefined, previousRejection: rejection }),
    evidence('r/active.log', { activity: 'active', previousRejection: rejection }),
    evidence('r/retained.log', { retain: true, previousRejection: rejection }),
    evidence('r/bare-true.log', { previousRejection: true }),
  ]);

  assert.deepEqual(result.cleanupCandidates, []);
  assert.deepEqual(result.keep, []);
  assert.deepEqual(result.review, []);
  assert.equal(result.blocked.length, 6);
  assert.ok(result.blocked.every((entry) => entry.reason === 'previous_rejection'));
  assert.equal(result.blocked.find((entry) => entry.path === 'r/bare-true.log').rejection, '');
  assert.equal(result.blocked.find((entry) => entry.path === 'r/same-job-verified.log').evidenceRef, 'cleanup-rejection-4');
  assert.equal(result.blocked.find((entry) => entry.path === 'r/bare-true.log').evidenceRef, null);
});

test('rejection text is sanitized and bounded', () => {
  const noisy = `bad\u0000reason\n\u202e${'z'.repeat(MAX_REASON_LENGTH * 3)}`;
  const [entry] = view([evidence('r/noisy.log', { previousRejection: { reason: noisy } })]).blocked;

  assert.ok(entry.rejection.length <= MAX_REASON_LENGTH);
  assert.doesNotMatch(entry.rejection, /[\u0000-\u001f\u007f\u202e]/);
  assert.match(entry.rejection, /^bad reason/);
});

test('rejects unsafe scope-relative paths with stable codes', () => {
  const cases = [
    ['', 'path_empty'],
    ['../x', 'path_traversal'],
    ['a/../b', 'path_traversal'],
    ['a/..', 'path_traversal'],
    ['a/./b', 'path_dot_segment'],
    ['/abs/path', 'path_absolute'],
    ['C:/x', 'path_drive'],
    ['c:\\x', 'path_drive'],
    ['a\\b', 'path_backslash'],
    ['\\\\server\\share\\f', 'path_backslash'],
    ['a//b', 'path_empty_segment'],
    ['a/b/', 'path_empty_segment'],
    ['a/b.', 'path_trailing_dot_space'],
    ['a/b ', 'path_trailing_dot_space'],
    ['a/ b', 'path_trailing_dot_space'],
    ['con', 'path_reserved_name'],
    ['a/NUL.txt', 'path_reserved_name'],
    ['a/com1.log', 'path_reserved_name'],
    ['a/Lpt9', 'path_reserved_name'],
    ['a/AUX.tar.gz', 'path_reserved_name'],
    ['PROGRA~1/x', 'path_ambiguous_name'],
    ['a/file.txt:stream', 'path_invalid_char'],
    ['a/b*', 'path_invalid_char'],
    ['a/b?', 'path_invalid_char'],
    ['a/%2e%2e/b', 'path_encoded_separator'],
    ['a/b%5cc', 'path_encoded_separator'],
    ['a\u0000b', 'path_control'],
    ['a\nb', 'path_control'],
    ['a\u202eb', 'path_control'],
    ['a'.repeat(241), 'path_too_long'],
    ['a'.repeat(101), 'path_segment_too_long'],
    [Array(25).fill('a').join('/'), 'path_too_deep'],
    [42, 'path_type'],
    [null, 'path_type'],
    [undefined, 'path_type'],
  ];
  for (const [value, code] of cases) {
    rejectsWith(() => validateScopeRelativePath(value), code);
  }
});

test('accepts ordinary safe paths unchanged', () => {
  for (const value of ['file.txt', 'evidence/run-1/log.txt', 'a.b/c-d_e/f.tar.gz', 'dir/.hidden']) {
    assert.equal(validateScopeRelativePath(value), value);
  }
});

test('accepts safe paths at the exact length and depth limits', () => {
  const wide = ['x'.repeat(MAX_SEGMENT_LENGTH), 'y'.repeat(MAX_SEGMENT_LENGTH),
    'z'.repeat(MAX_PATH_LENGTH - 2 * MAX_SEGMENT_LENGTH - 2)].join('/');
  const deep = Array(MAX_PATH_SEGMENTS).fill('a').join('/');
  assert.equal(wide.length, MAX_PATH_LENGTH);
  assert.equal(validateScopeRelativePath(wide), wide);
  assert.equal(validateScopeRelativePath(deep), deep);
});

test('an unsafe path rejects the whole view and reports the artifact index', () => {
  assert.throws(
    () => view([evidence('e/ok.log'), evidence('../escape.log')]),
    (error) =>
      error instanceof TaskFileCloseoutError && error.code === 'path_traversal' && error.index === 1,
  );
});

test('rejects duplicate paths case-insensitively, including Unicode normalization', () => {
  rejectsWith(() => view([evidence('A/b.txt'), evidence('a/B.txt')]), 'path_duplicate');
  rejectsWith(() => view([evidence('e/x.log'), evidence('e/x.log')]), 'path_duplicate');
  rejectsWith(
    () => view([evidence('caf\u00e9.txt'), evidence('cafe\u0301.txt')]),
    'path_duplicate',
  );
});

test('rejects a path used as both a file and a directory', () => {
  rejectsWith(() => view([evidence('a/b'), evidence('A/B/c.log')]), 'path_conflict');
});

test('rejects malformed input fields', () => {
  rejectsWith(() => buildTaskFileCloseout(null), 'input_invalid');
  rejectsWith(() => buildTaskFileCloseout({ artifacts: [] }), 'input_invalid');
  rejectsWith(() => buildTaskFileCloseout({ job: { id: 'bad id!' }, artifacts: [] }), 'job_id_invalid');
  rejectsWith(() => buildTaskFileCloseout({ job: { id: JOB }, artifacts: 'nope' }), 'artifacts_invalid');
  rejectsWith(() => view([null]), 'artifact_invalid');
  rejectsWith(() => view([evidence('e/a.log', { kind: 'bogus' })]), 'kind_invalid');
  rejectsWith(() => view([evidence('e/a.log', { activity: 'bogus' })]), 'activity_invalid');
  rejectsWith(() => view([evidence('e/a.log', { jobId: 'bad id!' })]), 'job_id_invalid');
  rejectsWith(() => view([evidence('e/a.log', { safeDisposable: 'yes' })]), 'safe_disposable_invalid');
  rejectsWith(() => view([evidence('e/a.log', { retain: 1 })]), 'retain_invalid');
  for (const bytes of [-1, 1.5, '10', Number.NaN, Infinity, 2 ** 60]) {
    rejectsWith(() => view([evidence('e/a.log', { bytes })]), 'bytes_invalid');
  }
});

test('bounds the inventory size', () => {
  const tooMany = Array.from({ length: MAX_ARTIFACTS + 1 }, (_, i) => evidence(`e/${i}.log`));
  rejectsWith(() => view(tooMany), 'artifacts_too_many');

  const atLimit = Array.from({ length: MAX_ARTIFACTS }, (_, i) => evidence(`e/${i}.log`));
  assert.equal(view(atLimit).counts.total, MAX_ARTIFACTS);
});

test('is pure: leaves frozen input untouched, returns frozen output, and is order independent', () => {
  const input = deepFreeze({
    job: { id: JOB },
    artifacts: [
      evidence('b/z.log'),
      evidence('A/y.log'),
      evidence('a/x.log'),
      { path: 'keep/me.md', jobId: JOB, kind: 'source', activity: 'inactive' },
    ],
  });
  const first = buildTaskFileCloseout(input);

  assert.deepEqual(paths(first.cleanupCandidates), ['a/x.log', 'A/y.log', 'b/z.log']);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.counts));
  for (const name of ['keep', 'cleanupCandidates', 'blocked', 'review']) {
    assert.ok(Object.isFrozen(first[name]), name);
    for (const entry of first[name]) assert.ok(Object.isFrozen(entry), name);
  }

  const reversed = buildTaskFileCloseout({
    job: input.job,
    artifacts: [...input.artifacts].reverse(),
  });
  assert.deepEqual(reversed, first);
});
