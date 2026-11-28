import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyGitHubVerification, reconcileGitHubWork} from './github-work-evidence.mjs';

const now = 1_794_000_000_000;
const expected = {repoId: 20, number: 2033, head: 'a'.repeat(40),
  checkSetDigest: 'b'.repeat(64), environmentDigest: 'c'.repeat(64)};
const snapshot = {repoId: expected.repoId, number: expected.number, head: expected.head,
  status: 'open', observedAtMs: now - 1};
const receipt = {repoId: expected.repoId, number: expected.number, revision: expected.head,
  checkSetDigest: expected.checkSetDigest, environmentDigest: expected.environmentDigest,
  stage: 'tests', nativeExit: 0};

test('a reported setup failure is not a failed test suite or a passing result', () => {
  const setup = {...receipt, stage: 'setup', nativeExit: 1};
  assert.deepEqual(classifyGitHubVerification(expected, snapshot, setup, now), {state: 'not-run', reason: 'setup-failed'});
  assert.equal(classifyGitHubVerification(expected, snapshot, receipt, now).state, 'passed');
  assert.equal(classifyGitHubVerification(expected, snapshot, {...receipt, nativeExit: 1}, now).state, 'failed');
  for (const nativeExit of [undefined, null, -1, 256, '0', NaN]) {
    assert.equal(classifyGitHubVerification(expected, snapshot, {...receipt, nativeExit}, now).state, 'not-run');
  }
  assert.equal(classifyGitHubVerification(expected, snapshot, {...receipt, stage: 'setup'}, now).state, 'not-run');
});

test('test evidence becomes historical when the PR moves and stays tied to the old head', () => {
  const moved = {...snapshot, head: 'd'.repeat(40)};
  assert.deepEqual(reconcileGitHubWork(expected, moved, now), {state: 'hold', reason: 'github-head-changed', head: moved.head});
  assert.equal(classifyGitHubVerification(expected, moved, receipt, now).state, 'historical');
  assert.deepEqual(classifyGitHubVerification({...expected, head: moved.head}, moved, receipt, now),
    {state: 'historical', reason: 'tested-revision-changed'});
  assert.equal(receipt.revision, expected.head);
});

test('only fresh matching PR observations can clear a hold or retire work', () => {
  assert.equal(reconcileGitHubWork(expected, snapshot, now).state, 'current');
  for (const status of ['closed', 'merged', 'superseded']) {
    assert.deepEqual(reconcileGitHubWork(expected, {...snapshot, status}, now), {state: 'retire', reason: status});
    assert.equal(classifyGitHubVerification(expected, {...snapshot, status}, receipt, now).state, 'historical');
  }
  for (const unusable of [null, {...snapshot, repoId: 21}, {...snapshot, number: 0},
    {...snapshot, head: 'short'}, {...snapshot, status: 'unknown'}, {...snapshot, observedAtMs: now + 1},
    {...snapshot, observedAtMs: now - 60_000, status: 'merged'}]) {
    assert.equal(reconcileGitHubWork(expected, unusable, now).state, 'hold');
    assert.equal(classifyGitHubVerification(expected, unusable, receipt, now).state, 'unverified');
  }
  assert.equal(reconcileGitHubWork(expected, {...snapshot, observedAtMs: now - 59_999}, now).state, 'current');
});

test('a passing process only supports the requested repository, PR, checks and environment', () => {
  assert.equal(classifyGitHubVerification(expected, snapshot, null, now).state, 'unverified');
  for (const change of [{repoId: 21}, {number: 2034}, {revision: 'short'},
    {checkSetDigest: 'e'.repeat(64)}, {environmentDigest: 'f'.repeat(64)}]) {
    assert.equal(classifyGitHubVerification(expected, snapshot, {...receipt, ...change}, now).state, 'unverified');
  }
});

test('matching malformed identities, digests or clock values never qualify', () => {
  assert.equal(reconcileGitHubWork(expected, {...snapshot, observedAtMs: 0}, 0).state, 'current');
  for (const observedAtMs of [-1, 0.5, '0']) {
    assert.equal(reconcileGitHubWork(expected, {...snapshot, observedAtMs}, 0).state, 'hold');
  }
  for (const field of ['repoId', 'number']) {
    for (const malformed of [0, -1, 0.5, '1', undefined]) {
      assert.equal(reconcileGitHubWork({...expected, [field]: malformed}, {...snapshot, [field]: malformed}, now).state, 'hold');
    }
  }
  for (const field of ['checkSetDigest', 'environmentDigest']) {
    assert.equal(classifyGitHubVerification({...expected, [field]: 'invalid'}, snapshot,
      {...receipt, [field]: 'invalid'}, now).state, 'unverified');
  }
});

test('FreeLLMAPI #2033 replay distinguishes dependency setup, test success, and a simulated new head', () => {
  // The lab receipts share this public commit. The pull readback, digests and
  // clock are fixture inputs to keep the replay offline.
  const head = '259f4587e2908c3f18f2d7ce6760965115407810';
  const job = {...expected, head};
  const pull = {...snapshot, head};
  const checked = {...receipt, revision: head};
  const setupOnly = {...checked, stage: 'setup', nativeExit: 1};
  assert.equal(classifyGitHubVerification(job, pull, setupOnly, now).state, 'not-run');
  assert.equal(classifyGitHubVerification(job, pull, checked, now).state, 'passed');
  assert.equal(classifyGitHubVerification(job, {...pull, head: 'f'.repeat(40)}, checked, now).state, 'historical');
});
