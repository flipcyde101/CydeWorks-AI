import test from 'node:test';
import assert from 'node:assert/strict';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {join, parse, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {classifyGitHubVerification} from './github-work-evidence.mjs';
import {projectMaintainerFollowups} from './maintainer-followups.mjs';
import {buildTaskFileCloseout} from './task-file-closeout.mjs';
import {TRUSTED_SOURCE, evaluateTestReadiness} from './test-readiness-gate.mjs';
import {
  WORKSTATION_EVIDENCE_FORMAT,
  WORKSTATION_EVIDENCE_LIMITS,
  WORKSTATION_EVIDENCE_MAX_BYTES,
  WORKSTATION_EVIDENCE_MAX_RECORDS,
  WorkstationEvidenceHostError,
  loadWorkstationEvidenceSource,
  summarizeWorkstationEvidence,
} from './workstation-evidence-host.mjs';

const NOW = 1_795_000_000_000;
const TASK_ID = 'task-marker-alpha-01';
const SOURCE_HASH = '3c'.repeat(32);
const SCOPE_DIGEST = '4d'.repeat(32);
const SCOPE_DIGEST_ALT = '5e'.repeat(32);
const REV_A = '1a'.repeat(20);
const REV_B = '2b'.repeat(20);
const CHECK_SET_DIGEST = '6f'.repeat(32);
const ENV_DIGEST = '70'.repeat(32);
const COMMENT_REV = '81'.repeat(32);
const EVIDENCE_DIGEST = '92'.repeat(32);
const LINK = Object.freeze({repoId: 2042, number: 918});

let tempCounter = 0;

function makeScratchDir(t, prefix = 'wev-synthetic-') {
  const workRoot = resolve(fileURLToPath(new URL('../work/', import.meta.url)));
  mkdirSync(workRoot, {recursive: true});
  const dir = mkdtempSync(join(workRoot, prefix));
  t.after(() => { rmSync(dir, {recursive: true, force: true}); });
  return dir;
}

function writeAtomicJson(targetPath, document) {
  const tmp = `${targetPath}.tmp-${++tempCounter}`;
  writeFileSync(tmp, JSON.stringify(document), 'utf8');
  renameSync(tmp, targetPath);
}

function fullRecord(overrides = {}) {
  return {
    taskId: TASK_ID,
    sourceHash: SOURCE_HASH,
    scopeDigest: SCOPE_DIGEST,
    revision: REV_A,
    link: {...LINK},
    checkScope: {
      checkSetDigest: CHECK_SET_DIGEST,
      environmentDigest: ENV_DIGEST,
    },
    verification: {
      revision: REV_A,
      checkSetDigest: CHECK_SET_DIGEST,
      environmentDigest: ENV_DIGEST,
      stage: 'tests',
      nativeExit: 0,
    },
    testPlan: {
      runnerId: 'runner-marker-9',
      repoRevision: REV_A,
      checkSetDigest: CHECK_SET_DIGEST,
      checks: [
        {
          commandId: 'unit-suite',
          requires: {git: true, network: false, fixtures: ['fixture-alpha'], diskBytes: 4096},
        },
      ],
    },
    observation: {
      observedAt: NOW - 1_000,
      runnerId: 'runner-marker-9',
      repoRevision: REV_A,
      checkSetDigest: CHECK_SET_DIGEST,
      capabilities: {git: true, network: false, fixtures: ['fixture-alpha'], diskHeadroomBytes: 8192},
    },
    followups: {
      obligations: [
        {repoId: LINK.repoId, number: LINK.number, commentId: 77, kind: 'reply', revision: COMMENT_REV},
        {repoId: LINK.repoId, number: LINK.number, commentId: 77, kind: 'code-change', revision: COMMENT_REV},
      ],
      evidence: [
        {
          repoId: LINK.repoId,
          number: LINK.number,
          commentId: 77,
          kind: 'reply',
          evidenceId: 'ev-marker-reply',
          outcome: 'posted',
          digest: EVIDENCE_DIGEST,
          revision: COMMENT_REV,
        },
        {
          repoId: LINK.repoId,
          number: LINK.number,
          commentId: 77,
          kind: 'code-change',
          evidenceId: 'ev-marker-push',
          outcome: 'pushed',
          digest: EVIDENCE_DIGEST,
          revision: COMMENT_REV,
          head: REV_A,
        },
      ],
    },
    artifacts: [
      {
        path: 'scratch/marker-file.tmp',
        jobId: TASK_ID,
        kind: 'scratch',
        activity: 'inactive',
        bytes: 128,
        safeDisposable: true,
        verification: {
          containment: {status: 'verified', jobId: TASK_ID, path: 'scratch/marker-file.tmp'},
          dependency: {status: 'verified', jobId: TASK_ID, path: 'scratch/marker-file.tmp'},
        },
      },
      {
        path: 'out/summary.txt',
        jobId: TASK_ID,
        kind: 'deliverable',
        activity: 'inactive',
        bytes: 64,
      },
      {
        path: 'scratch/held.tmp',
        jobId: TASK_ID,
        kind: 'scratch',
        activity: 'inactive',
        safeDisposable: true,
        previousRejection: {evidenceRef: 'rej-ref-1'},
      },
    ],
    ...overrides,
  };
}

function envelope(records = [fullRecord()]) {
  return {format: WORKSTATION_EVIDENCE_FORMAT, records};
}

async function rejectsCode(promiseFactory, expectedCode) {
  await assert.rejects(promiseFactory, error => {
    assert.ok(error instanceof WorkstationEvidenceHostError);
    assert.equal(error.code, expectedCode);
    assert.equal(error.cause, undefined);
    return true;
  });
}

test('null or undefined disables the host evidence source, while invalid paths fail statically', async t => {
  assert.equal(await loadWorkstationEvidenceSource(null), null);
  assert.equal(await loadWorkstationEvidenceSource(undefined), null);
  assert.equal(await loadWorkstationEvidenceSource(), null);

  const dir = makeScratchDir(t, 'wev-secret-path-');
  const sep = process.platform === 'win32' ? '\\' : '/';
  const candidates = [
    '',
    '   ',
    'evidence.json',
    './evidence.json',
    `${dir}${sep}sub${sep}..${sep}evidence.json`,
    `${dir}${sep}`,
    '\\\\server\\share\\evidence.json',
    '//server/share/evidence.json',
    join(dir, 'bad\u0000name.json'),
    join(dir, 'bad\nname.json'),
    join(dir, 'evidence.json:ads'),
    join(dir, 'bad*name.json'),
    join(dir, 'bad?name.json'),
    join(dir, 'CON.json'),
    join(dir, 'NUL'),
    join(dir, 'com1.log'),
    join(dir, 'trailing.'),
    join(dir, 'trailing '),
    parse(dir).root,
    join(dir, `${'x'.repeat(1030)}.json`),
    ...(process.platform === 'win32'
      ? ['C:relative\\evidence.json', `\\\\?\\${join(dir, 'evidence.json')}`, join(dir, 'evidence.json').replaceAll('\\', '/')]
      : ['/tmp/back\\slash.json']),
    123,
    {},
    [],
    false,
  ];

  for (const bad of candidates) {
    await assert.rejects(
      () => loadWorkstationEvidenceSource(bad),
      error => {
        assert.ok(error instanceof WorkstationEvidenceHostError);
        assert.equal(error.code, 'evidence-path-invalid');
        assert.equal(error.message.includes('wev-secret-path-'), false);
        return true;
      }
    );
  }
});

test('enforces existing regular non-symlink single-link file and exact 256 KiB cap at bootstrap and lookup', async t => {
  const dir = makeScratchDir(t);
  const missingPath = join(dir, 'missing.json');
  await rejectsCode(() => loadWorkstationEvidenceSource(missingPath), 'evidence-file-missing');

  const subDir = join(dir, 'subdir');
  mkdirSync(subDir);
  await rejectsCode(() => loadWorkstationEvidenceSource(subDir), 'evidence-file-unsafe');

  const filePath = join(subDir, 'evidence.json');
  const compact = JSON.stringify(envelope([]));
  const pad = WORKSTATION_EVIDENCE_MAX_BYTES - Buffer.byteLength(compact, 'utf8');
  assert.ok(pad > 0);
  writeFileSync(filePath, compact + ' '.repeat(pad), 'utf8');

  const source = await loadWorkstationEvidenceSource(filePath);
  assert.equal(Object.isFrozen(source), true);
  assert.deepEqual(
    await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}}),
    {ok: false, code: 'evidence-not-found'}
  );

  // One byte past 256 KiB disables both bootstrap and subsequent lookups.
  writeFileSync(filePath, compact + ' '.repeat(pad + 1), 'utf8');
  await rejectsCode(() => loadWorkstationEvidenceSource(filePath), 'evidence-file-too-large');
  assert.deepEqual(
    await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}}),
    {ok: false, code: 'evidence-file-too-large'}
  );

  // Removing the file yields evidence-file-missing; atomic replacement restores matching.
  unlinkSync(filePath);
  assert.deepEqual(
    await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}}),
    {ok: false, code: 'evidence-file-missing'}
  );

  mkdirSync(filePath);
  assert.deepEqual(
    await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}}),
    {ok: false, code: 'evidence-file-unsafe'}
  );
  rmSync(filePath, {recursive: true, force: true});

  writeAtomicJson(filePath, envelope());
  assert.equal(
    (await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}})).ok,
    true
  );

  // Hard links are rejected when the filesystem permits creating one.
  const hardLinkPath = join(dir, 'hardlink.json');
  let hardLinked = false;
  try {
    linkSync(filePath, hardLinkPath);
    hardLinked = true;
  } catch {
    hardLinked = false;
  }
  if (hardLinked) {
    await rejectsCode(() => loadWorkstationEvidenceSource(hardLinkPath), 'evidence-file-unsafe');
    assert.deepEqual(
      await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}}),
      {ok: false, code: 'evidence-file-unsafe'}
    );
    unlinkSync(hardLinkPath);
  }

  // Direct file symlinks and ancestor directory junctions/symlinks are rejected when creatable.
  const symFile = join(dir, 'symlink-evidence.json');
  let fileSymlinkCreated = false;
  try {
    symlinkSync(filePath, symFile, 'file');
    fileSymlinkCreated = true;
  } catch {
    fileSymlinkCreated = false;
  }
  if (fileSymlinkCreated) {
    await rejectsCode(() => loadWorkstationEvidenceSource(symFile), 'evidence-file-unsafe');
  }

  const linkDir = join(dir, 'linked-dir');
  let dirLinkCreated = false;
  try {
    symlinkSync(subDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    dirLinkCreated = true;
  } catch {
    dirLinkCreated = false;
  }
  if (dirLinkCreated) {
    await rejectsCode(() => loadWorkstationEvidenceSource(join(linkDir, 'evidence.json')), 'evidence-file-unsafe');
  }
});

test('binds by exact task id, sourceHash, link identity, commit and scopeDigest while ignoring task version mutations', async t => {
  const dir = makeScratchDir(t);
  const filePath = join(dir, 'evidence.json');
  const unlinkedRecord = {
    taskId: 'local-task-2',
    sourceHash: SOURCE_HASH,
    scopeDigest: SCOPE_DIGEST,
    revision: REV_A,
    link: null,
    testPlan: fullRecord().testPlan,
    observation: null,
  };
  writeAtomicJson(filePath, envelope([
    fullRecord(),
    fullRecord({scopeDigest: SCOPE_DIGEST_ALT}),
    fullRecord({revision: REV_B, verification: {...fullRecord().verification, revision: REV_B}, testPlan: null, observation: null}),
    unlinkedRecord,
  ]));

  const source = await loadWorkstationEvidenceSource(filePath);

  // Without scopeDigest, two records sharing (taskId, revision) are ambiguous rather than guessed.
  const taskRecord = {
    id: TASK_ID,
    version: 1,
    status: 'draft',
    sourceHash: SOURCE_HASH,
    workstationLink: {
      id: 'link-uuid-1',
      url: 'https://github.com/example/repo/pull/918',
      owner: 'example',
      repo: 'repo',
      repoId: LINK.repoId,
      number: LINK.number,
      head: REV_A,
      snapshot: {repoId: LINK.repoId, number: LINK.number, head: REV_A, status: 'open', observedAtMs: NOW},
    },
    events: [{seq: 1}],
  };
  assert.deepEqual(await source.forTask(taskRecord), {ok: false, code: 'evidence-ambiguous'});

  // Supplying scopeDigest binds uniquely; mutating version, status, events and link snapshot keeps matching.
  const bound = await source.forTask({...taskRecord, scopeDigest: SCOPE_DIGEST});
  assert.equal(bound.ok, true);
  assert.equal(bound.scopeBound, true);
  assert.equal(bound.revisionBound, true);
  assert.equal(bound.revision, REV_A);
  assert.equal(Object.isFrozen(bound), true);
  assert.equal(Object.isFrozen(bound.verification), true);
  assert.equal(Object.isFrozen(bound.artifacts[0]), true);

  const mutatedTask = {
    ...taskRecord,
    version: 42,
    status: 'review',
    events: [{seq: 1}, {seq: 42}],
    workstationLink: {
      ...taskRecord.workstationLink,
      url: 'https://github.com/renamed/repo/pull/918',
      snapshot: {repoId: LINK.repoId, number: LINK.number, head: REV_B, status: 'closed', observedAtMs: NOW + 50},
    },
    scopeDigest: SCOPE_DIGEST,
  };
  assert.deepEqual(await source.forTask(mutatedTask), bound);

  // Explicit revision overrides workstationLink.head; explicit revision:null across REV_A and REV_B is ambiguous.
  const revBMatch = await source.forTask({...taskRecord, scopeDigest: SCOPE_DIGEST, revision: REV_B});
  assert.equal(revBMatch.ok, true);
  assert.equal(revBMatch.revision, REV_B);
  assert.equal(revBMatch.revisionBound, true);
  assert.deepEqual(
    await source.forTask({...taskRecord, scopeDigest: SCOPE_DIGEST, revision: null}),
    {ok: false, code: 'evidence-ambiguous'}
  );

  // Link-less task never matches PR-linked records, and linked task never matches link:null records.
  assert.deepEqual(
    await source.forTask({id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: null, scopeDigest: SCOPE_DIGEST, revision: REV_A}),
    {ok: false, code: 'evidence-not-found'}
  );
  assert.deepEqual(
    await source.forTask({id: 'local-task-2', sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: REV_A}}),
    {ok: false, code: 'evidence-not-found'}
  );
  const unlinkedMatch = await source.forTask({id: 'local-task-2', sourceHash: SOURCE_HASH, workstationLink: null});
  assert.equal(unlinkedMatch.ok, true);
  assert.equal(unlinkedMatch.scopeBound, false);
  assert.equal(unlinkedMatch.revisionBound, false);
  assert.equal(unlinkedMatch.link, null);

  // Mismatched sourceHash, repoId, PR number or commit yields evidence-not-found.
  for (const mismatch of [
    {...taskRecord, id: 'other-task', scopeDigest: SCOPE_DIGEST},
    {...taskRecord, sourceHash: 'aa'.repeat(32), scopeDigest: SCOPE_DIGEST},
    {...taskRecord, workstationLink: {...taskRecord.workstationLink, repoId: 9999}, scopeDigest: SCOPE_DIGEST},
    {...taskRecord, workstationLink: {...taskRecord.workstationLink, number: 1}, scopeDigest: SCOPE_DIGEST},
    {...taskRecord, workstationLink: {...taskRecord.workstationLink, head: 'ff'.repeat(20)}, scopeDigest: SCOPE_DIGEST},
  ]) {
    assert.deepEqual(await source.forTask(mismatch), {ok: false, code: 'evidence-not-found'});
  }

  // Malformed lookup keys never throw and resolve evidence-task-invalid.
  const hostileTask = {};
  Object.defineProperty(hostileTask, 'id', {get() { throw new Error('boom'); }});
  for (const invalid of [
    null,
    'task',
    [],
    {id: 'bad id!', sourceHash: SOURCE_HASH, workstationLink: null},
    {id: TASK_ID, sourceHash: 'short', workstationLink: null},
    {id: TASK_ID, sourceHash: SOURCE_HASH.toUpperCase(), workstationLink: null},
    {id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {repoId: 0, number: 1}},
    {id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: {...LINK, head: 'bad-sha'}},
    {id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: null, scopeDigest: 'bad'},
    {id: TASK_ID, sourceHash: SOURCE_HASH, workstationLink: null, revision: 'bad'},
    hostileTask,
  ]) {
    assert.deepEqual(await source.forTask(invalid), {ok: false, code: 'evidence-task-invalid'});
  }
});

test('decoded sections feed existing verification, readiness, follow-ups and closeout functions directly', async t => {
  const dir = makeScratchDir(t);
  const filePath = join(dir, 'evidence.json');
  writeAtomicJson(filePath, envelope());
  const source = await loadWorkstationEvidenceSource(filePath);

  const found = await source.forTask({
    id: TASK_ID,
    sourceHash: SOURCE_HASH,
    workstationLink: {...LINK, head: REV_A},
    scopeDigest: SCOPE_DIGEST,
  });
  assert.equal(found.ok, true);

  const snapshot = {repoId: LINK.repoId, number: LINK.number, head: REV_A, status: 'open', observedAtMs: NOW - 500};
  assert.deepEqual(
    classifyGitHubVerification({...found.checkScope, head: REV_A}, snapshot, found.verification, NOW),
    {state: 'passed', reason: 'native-tests-passed'}
  );
  assert.deepEqual(
    classifyGitHubVerification({...found.checkScope, head: REV_A}, {...snapshot, head: REV_B}, found.verification, NOW),
    {state: 'historical', reason: 'github-head-changed'}
  );

  assert.equal(found.observation.source, TRUSTED_SOURCE);
  const readiness = evaluateTestReadiness({plan: found.testPlan, observation: found.observation, now: () => NOW});
  assert.equal(readiness.status, 'ready');
  assert.deepEqual(readiness.readyCommandIds, ['unit-suite']);

  const followups = projectMaintainerFollowups({
    nowMs: NOW,
    pulls: [{repoId: LINK.repoId, number: LINK.number, head: REV_A, observedAtMs: NOW - 500}],
    ...found.followups,
  });
  assert.equal(followups.ok, true);
  assert.deepEqual(followups.summary, {total: 2, open: 0, closed: 2, hold: 0, conflict: 0});

  const closeout = buildTaskFileCloseout({job: {id: TASK_ID}, artifacts: found.artifacts});
  assert.deepEqual(closeout.cleanupCandidates.map(item => item.path), ['scratch/marker-file.tmp']);
  assert.deepEqual(closeout.keep.map(item => item.path), ['out/summary.txt']);
  assert.deepEqual(closeout.blocked.map(item => item.path), ['scratch/held.tmp']);
  assert.equal(closeout.blocked[0].evidenceRef, 'rej-ref-1');
  assert.equal(closeout.blocked[0].rejection, '');
});

test('rejects unknown keys, free text, malformed UTF-8/BOM, oversized arrays and cross-job claims', async t => {
  const dir = makeScratchDir(t);
  const filePath = join(dir, 'evidence.json');
  writeAtomicJson(filePath, envelope([]));
  const source = await loadWorkstationEvidenceSource(filePath);
  const lookup = () => source.forTask({
    id: TASK_ID,
    sourceHash: SOURCE_HASH,
    workstationLink: {...LINK, head: REV_A},
    scopeDigest: SCOPE_DIGEST,
  });

  // Invalid UTF-8 and UTF-8 BOM.
  for (const rawBytes of [
    Buffer.from([0xff, 0xfe, 0xfd]),
    Buffer.from('\uFEFF' + JSON.stringify(envelope()), 'utf8'),
    Buffer.from('{truncated', 'utf8'),
  ]) {
    writeFileSync(filePath, rawBytes);
    assert.deepEqual(await lookup(), {ok: false, code: 'evidence-file-invalid'});
  }

  const tooManyRecords = Array.from({length: WORKSTATION_EVIDENCE_MAX_RECORDS + 1}, (_, i) =>
    fullRecord({taskId: `task-${i}`})
  );
  const tooManyChecks = Array.from({length: WORKSTATION_EVIDENCE_LIMITS.checks + 1}, (_, i) => ({
    commandId: `cmd-${i}`,
    requires: {git: false, network: false, fixtures: []},
  }));

  const invalidDocuments = [
    {format: 'wrong/v0', records: []},
    {...envelope(), extraTopLevel: 'unexpected'},
    envelope(tooManyRecords),
    envelope([fullRecord(), fullRecord()]),
    envelope([{...fullRecord(), freeText: 'do not accept'}]),
    envelope([fullRecord({link: null})]),
    envelope([fullRecord({link: null, checkScope: {checkSetDigest: CHECK_SET_DIGEST, environmentDigest: ENV_DIGEST}, verification: null, followups: null})]),
    envelope([fullRecord({checkScope: {repoId: 1, number: LINK.number, checkSetDigest: CHECK_SET_DIGEST, environmentDigest: ENV_DIGEST}})]),
    envelope([fullRecord({verification: {...fullRecord().verification, revision: REV_B}})]),
    envelope([fullRecord({verification: {...fullRecord().verification, stage: 'tests', nativeExit: null}})]),
    envelope([fullRecord({testPlan: {...fullRecord().testPlan, repoRevision: REV_B}, observation: null})]),
    envelope([fullRecord({testPlan: {...fullRecord().testPlan, checks: []}, observation: null})]),
    envelope([fullRecord({testPlan: {...fullRecord().testPlan, checks: tooManyChecks}, observation: null})]),
    envelope([fullRecord({testPlan: null, observation: fullRecord().observation})]),
    envelope([fullRecord({observation: {...fullRecord().observation, source: 'runner-self-report'}})]),
    envelope([fullRecord({observation: {...fullRecord().observation, runnerId: 'other-runner'}})]),
    envelope([fullRecord({
      followups: {
        obligations: fullRecord().followups.obligations,
        evidence: [{...fullRecord().followups.evidence[0], commentId: 999}],
      },
    })]),
    envelope([fullRecord({
      followups: {
        obligations: fullRecord().followups.obligations,
        evidence: [{...fullRecord().followups.evidence[0], snippet: 'hostile PR comment body'}],
      },
    })]),
    envelope([fullRecord({
      followups: {
        obligations: fullRecord().followups.obligations,
        evidence: [fullRecord().followups.evidence[0], {...fullRecord().followups.evidence[1], evidenceId: 'ev-marker-reply'}],
      },
    })]),
    envelope([fullRecord({
      artifacts: [{path: 'scratch/other.tmp', jobId: 'different-job', kind: 'scratch'}],
    })]),
    envelope([fullRecord({
      artifacts: [{path: '../escape.tmp', jobId: TASK_ID, kind: 'scratch'}],
    })]),
    envelope([fullRecord({
      artifacts: [
        {path: 'scratch/dup.tmp', jobId: TASK_ID, kind: 'scratch'},
        {path: 'SCRATCH/DUP.TMP', jobId: TASK_ID, kind: 'scratch'},
      ],
    })]),
    envelope([fullRecord({
      artifacts: [{
        path: 'scratch/held.tmp',
        jobId: TASK_ID,
        kind: 'scratch',
        previousRejection: {reason: 'free text not allowed'},
      }],
    })]),
  ];

  for (const badDoc of invalidDocuments) {
    writeAtomicJson(filePath, badDoc);
    assert.deepEqual(await lookup(), {ok: false, code: 'evidence-file-invalid'});
  }
});

test('privacy boundary prevents echoing source path, task identities, digests or raw host evidence via JSON serialization', async t => {
  const dir = makeScratchDir(t, 'wev-private-dir-marker-');
  const filePath = join(dir, 'private-host-file-marker.json');
  writeAtomicJson(filePath, envelope());

  const source = await loadWorkstationEvidenceSource(filePath);
  const found = await source.forTask({
    id: TASK_ID,
    sourceHash: SOURCE_HASH,
    workstationLink: {...LINK, head: REV_A},
    scopeDigest: SCOPE_DIGEST,
  });
  const missing = await source.forTask({
    id: 'unmatched-task-marker',
    sourceHash: SOURCE_HASH,
    workstationLink: null,
  });

  const expectedSummary = {
    available: true,
    code: null,
    scopeBound: true,
    revisionBound: true,
    sections: {
      checkScope: true,
      verification: true,
      testPlan: true,
      observation: true,
      followups: {obligations: 2, evidence: 2},
      artifacts: 3,
    },
  };
  assert.deepEqual(summarizeWorkstationEvidence(found), expectedSummary);
  assert.deepEqual(JSON.parse(JSON.stringify(found)), expectedSummary);
  assert.deepEqual(
    JSON.parse(JSON.stringify({evidence: found, fallback: missing})),
    {evidence: expectedSummary, fallback: {available: false, code: 'evidence-not-found'}}
  );
  assert.deepEqual(summarizeWorkstationEvidence(null), {available: false, code: 'evidence-file-unreadable'});
  assert.deepEqual(summarizeWorkstationEvidence({ok: false, code: 'custom:/secret/path'}), {
    available: false,
    code: 'evidence-file-unreadable',
  });

  const sensitiveTokens = [
    'wev-private-dir-marker-',
    'private-host-file-marker',
    TASK_ID,
    'unmatched-task-marker',
    SOURCE_HASH,
    SCOPE_DIGEST,
    REV_A,
    CHECK_SET_DIGEST,
    ENV_DIGEST,
    COMMENT_REV,
    EVIDENCE_DIGEST,
    'runner-marker-9',
    'ev-marker-reply',
    'ev-marker-push',
    'marker-file.tmp',
    String(LINK.repoId),
    String(LINK.number),
  ];

  const serializedOutputs = [
    JSON.stringify(found),
    JSON.stringify(missing),
    JSON.stringify(summarizeWorkstationEvidence(found)),
    JSON.stringify(new WorkstationEvidenceHostError('evidence-file-invalid')),
    new WorkstationEvidenceHostError('evidence-path-invalid').message,
    new WorkstationEvidenceHostError(filePath).message,
    new WorkstationEvidenceHostError(filePath).code,
  ];

  for (const text of serializedOutputs) {
    for (const token of sensitiveTokens) {
      assert.equal(text.includes(token), false, `unexpected token ${token} in ${text}`);
    }
  }
});
