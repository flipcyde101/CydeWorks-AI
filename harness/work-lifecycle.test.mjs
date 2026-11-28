import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateWorkLifecycle} from './work-lifecycle.mjs';

const head = 'a'.repeat(40);
const now = 150000;
const evaluate = record => evaluateWorkLifecycle({schemaVersion: 1, ...record}, now);
const ready = () => ({
  kind: 'readiness',
  plan: {revision: head, runnerId: 'isolated-linux', minScratchBytes: 64,
    checks: [{id: 'diff', requires: ['git-process']}, {id: 'full-suite', requires: ['network', 'staged-fixtures']}]},
  runner: {id: 'isolated-linux', observedAtMs: now, freeScratchBytes: 64,
    capabilities: {'git-process': 'available', network: 'unavailable'}},
});
const followup = () => ({
  kind: 'followup', commentId: 'issuecomment-7211570838', currentHead: head,
  actions: ['reply', 'code', 'decision'],
  observations: [{kind: 'reply', commentId: 'issuecomment-7211570838', reference: 'posted-7242184354'}],
});
const file = (path, fields = {}) => ({
  path, provenance: 'created-by-task', purpose: 'disposable', dependency: 'released',
  containment: 'confirmed-contained', bytes: 32, ...fields,
});

test('readiness describes incompatible and unknown requirements separately', () => {
  const outcome = evaluate(ready());
  assert.equal(outcome.executionAuthorized, false);
  assert.equal(outcome.report.state, 'blocked');
  assert.deepEqual(outcome.report.checks, [
    {id: 'diff', state: 'ready', missing: [], unknown: []},
    {id: 'full-suite', state: 'blocked', missing: ['network'], unknown: ['staged-fixtures']},
  ]);
});

test('disk floor, fully ready plan, and missing storage observation remain distinct', () => {
  const plan = ready();
  Object.assign(plan.runner.capabilities, {network: 'available', 'staged-fixtures': 'available'});
  assert.equal(evaluate(plan).report.state, 'ready');
  plan.runner.freeScratchBytes = 63;
  assert.equal(evaluate(plan).report.storage, 'blocked');
  plan.runner.freeScratchBytes = null;
  assert.equal(evaluate(plan).report.state, 'unknown');
});

test('stale and future observations cannot produce a ready result', () => {
  for (const observedAtMs of [now - 60000, now + 1]) {
    const plan = ready();
    plan.runner.observedAtMs = observedAtMs;
    assert.equal(evaluate(plan).report.state, 'unknown');
    assert.deepEqual(evaluate(plan).report.checks[1].unknown, ['network', 'staged-fixtures']);
  }
});

test('wrong runner, duplicate check identity, and unsupported capability are rejected', () => {
  const plan = ready();
  const wrongRunner = {...plan, runner: {...plan.runner, id: 'other'}};
  const duplicate = {...plan, plan: {...plan.plan, checks: [plan.plan.checks[0], plan.plan.checks[0]]}};
  const unknown = {...plan, plan: {...plan.plan, checks: [{id: 'unknown', requires: ['undeclared']}]}};
  for (const record of [wrongRunner, duplicate, unknown]) assert.equal(evaluate(record).ok, false);
});

test('a recorded reply does not close the code or decision outcome', () => {
  assert.deepEqual(evaluate(followup()).report.actions, [
    {kind: 'reply', state: 'completed', reference: 'posted-7242184354'},
    {kind: 'code', state: 'pending'},
    {kind: 'decision', state: 'pending'},
  ]);
});

test('code evidence tied to an older head stays historical', () => {
  const recap = followup();
  recap.observations.push(
    {kind: 'code', commentId: recap.commentId, reference: 'receipt-1', revision: 'b'.repeat(40)},
    {kind: 'decision', commentId: recap.commentId, reference: 'owner-decision-2'},
  );
  assert.deepEqual(evaluate(recap).report.actions.map(x => x.state), ['completed', 'historical', 'completed']);
  recap.observations[1].revision = head;
  assert.equal(evaluate(recap).report.actions[1].state, 'completed');
});

test('evidence for a different comment or duplicated kind is rejected', () => {
  const original = followup();
  for (const observations of [
    [{...original.observations[0], commentId: 'another-comment'}],
    [original.observations[0], original.observations[0]],
    [{...original.observations[0], revision: head}],
  ]) assert.equal(evaluate({...original, observations}).ok, false);
});

test('storage closeout keeps evidence, active paths and blocked removals distinct', () => {
  const files = [
    file('cache/entry.tmp'),
    file('receipt.json', {purpose: 'evidence'}),
    file('busy.bin', {dependency: 'active'}),
    file('unknown.bin', {containment: 'unverified'}),
    file('locked.bin', {rejection: {reason: 'blocked by policy', reference: 'cleanup-123'}}),
  ];
  const outcome = evaluate({kind: 'closeout', scratchId: 'task-A', files});
  assert.equal(outcome.executionAuthorized, false);
  assert.deepEqual(outcome.report.entries.map(x => x.disposition),
    ['cleanup-candidate', 'retain', 'retain', 'retain', 'blocked']);
  assert.deepEqual(outcome.report.entries.at(-1).rejection, files.at(-1).rejection);
  assert.deepEqual(outcome.report.bytes, {'retain': 96, 'cleanup-candidate': 32, 'blocked': 32});
});

test('storage closeout rejects ambiguous paths and arithmetic overflow', () => {
  for (const paths of [['../elsewhere'], ['D:/workspace'], ['C:relative'], ['aux.txt'], ['foo/../bar'],
      ['.'], ['a/*'], ['a//b'], ['a/b', 'A/B'], ['a/b', 'a'], ['a\u005cb'], ['a./b']]) {
    assert.equal(evaluate({kind: 'closeout', scratchId: 'task-A', files: paths.map(path => file(path))}).ok, false, paths.join(', '));
  }
  const files = [file('a', {bytes: Number.MAX_SAFE_INTEGER}), file('b', {bytes: 1})];
  assert.equal(evaluate({kind: 'closeout', scratchId: 'task-A', files}).ok, false);
});

test('bad envelope and excessive record sizes return a bounded error', () => {
  for (const record of [null, [], {schemaVersion: 2, kind: 'readiness'}, {schemaVersion: 1, kind: 'unknown'}])
    assert.deepEqual(evaluateWorkLifecycle(record), {ok: false, reason: 'invalid-record'});
  const files = Array.from({length: 129}, (_, i) => file('f' + i));
  assert.equal(evaluate({kind: 'closeout', scratchId: 'task-A', files}).ok, false);
});
