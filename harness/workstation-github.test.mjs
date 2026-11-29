import assert from 'node:assert/strict';
import test from 'node:test';
import {reconcileGitHubWork} from './github-work-evidence.mjs';
import {createGitHubCliRead, createWorkstationGitHub, WorkstationGitHubError} from './workstation-github.mjs';

const head = 'a'.repeat(40);
const other = 'b'.repeat(40);
const now = 1_800_000_000_000;
const link = {owner: 'Acme', repo: 'widgets', repoId: 42, number: 7, head};
const repoPath = '/repositories/42';
const pullPath = '/repos/Acme/widgets/pulls/7';

const meta = (extra = {}) => ({id: 42, full_name: 'acme/Widgets', private: false, ...extra});
const pull = (extra = {}) => ({
  number: 7, state: 'open', merged: false, merged_at: null, title: 'ignored', body: 'ignored',
  head: {sha: head, repo: {id: 42}}, base: {repo: {id: 42, full_name: 'Acme/widgets'}}, ...extra
});

function harness(routes) {
  const calls = [];
  const getJson = async (path, options) => {
    calls.push({path, signal: options?.signal});
    const route = routes[path];
    if (route instanceof Error) throw route;
    if (route === undefined) throw Object.assign(new Error('unexpected path'), {status: 404});
    return route;
  };
  return {calls, adapter: createWorkstationGitHub({getJson, clock: () => now})};
}

const rejects = (promise, code) => assert.rejects(promise, error =>
  error instanceof WorkstationGitHubError && error.code === code);

test('reads the exact repo id and pull paths and matches reconcile', async () => {
  const {adapter, calls} = harness({[repoPath]: meta(), [pullPath]: pull()});
  const snapshot = await adapter.readPull(link);
  assert.deepEqual(snapshot, {repoId: 42, number: 7, head, status: 'open', observedAtMs: now});
  assert.deepEqual(calls.map(call => call.path), [repoPath, pullPath]);
  assert.deepEqual(reconcileGitHubWork(link, snapshot, now + 1000), {state: 'current', reason: 'github-head-matches', head});
});

test('head drift is reported as observed and held, never current', async () => {
  const {adapter} = harness({[repoPath]: meta(), [pullPath]: pull({head: {sha: other}})});
  const snapshot = await adapter.readPull(link);
  assert.equal(snapshot.head, other);
  assert.deepEqual(reconcileGitHubWork(link, snapshot, now), {state: 'hold', reason: 'github-head-changed', head: other});
});

test('fork heads are accepted but the base repository identity must match', async () => {
  const fork = pull({head: {sha: head, repo: {id: 999, full_name: 'someone/widgets'}}});
  assert.equal((await harness({[repoPath]: meta(), [pullPath]: fork}).adapter.readPull(link)).status, 'open');
  const deletedFork = pull({head: {sha: head, repo: null}});
  assert.equal((await harness({[repoPath]: meta(), [pullPath]: deletedFork}).adapter.readPull(link)).head, head);
  const wrongBase = pull({base: {repo: {id: 999, full_name: 'Acme/widgets'}}});
  await rejects(harness({[repoPath]: meta(), [pullPath]: wrongBase}).adapter.readPull(link), 'github-identity-mismatch');
  const wrongName = pull({base: {repo: {id: 42, full_name: 'other/widgets'}}});
  await rejects(harness({[repoPath]: meta(), [pullPath]: wrongName}).adapter.readPull(link), 'github-identity-mismatch');
});

test('repo id, renamed repo and visibility mismatches fail before the pull read', async () => {
  for (const bad of [meta({id: 43}), meta({full_name: 'acme/renamed'}), meta({full_name: undefined})]) {
    const {adapter, calls} = harness({[repoPath]: bad, [pullPath]: pull()});
    await rejects(adapter.readPull(link), 'github-identity-mismatch');
    assert.deepEqual(calls.map(call => call.path), [repoPath]);
  }
  const {adapter} = harness({[repoPath]: meta({private: true}), [pullPath]: pull()});
  await rejects(adapter.readPull({...link, visibility: 'public'}), 'github-identity-mismatch');
  assert.equal((await adapter.readPull({...link, visibility: 'private'})).status, 'open');
  await rejects(adapter.readPull({...link, visibility: 'internal'}), 'github-link-invalid');
});

test('merged and closed pulls retire through reconcile', async () => {
  const merged = harness({[repoPath]: meta(), [pullPath]: pull({state: 'closed', merged: true, merged_at: '2026-11-27T00:00:00Z'})});
  const mergedSnapshot = await merged.adapter.readPull(link);
  assert.equal(mergedSnapshot.status, 'merged');
  assert.equal(reconcileGitHubWork(link, mergedSnapshot, now).state, 'retire');
  const closed = harness({[repoPath]: meta(), [pullPath]: pull({state: 'closed'})});
  const closedSnapshot = await closed.adapter.readPull(link);
  assert.equal(closedSnapshot.status, 'closed');
  assert.deepEqual(reconcileGitHubWork(link, closedSnapshot, now), {state: 'retire', reason: 'closed'});
});

test('malformed or contradictory pull payloads are rejected', async () => {
  const cases = [pull({number: 8}), pull({state: 'draft'}), pull({head: {sha: 'abc'}}), pull({head: {sha: head.toUpperCase()}}),
    pull({state: 'open', merged: true}), [], null];
  for (const body of cases) {
    const {adapter} = harness({[repoPath]: meta(), [pullPath]: body});
    await assert.rejects(adapter.readPull(link), error => error instanceof WorkstationGitHubError &&
      (error.code === 'github-readback-invalid' || error.code === 'github-identity-mismatch'));
  }
});

test('auth and transport failures give fixed errors without upstream text', async () => {
  const secret = 'ghp_SECRET_TOKEN_VALUE';
  const upstream = status => Object.assign(new Error(`Bad credentials ${secret}`), {status, body: {message: secret}});
  const expected = [[401, 'github-auth-failed'], [403, 'github-auth-failed'], [404, 'github-not-found'], [500, 'github-unavailable']];
  for (const [status, code] of expected) {
    const {adapter} = harness({[repoPath]: upstream(status)});
    await assert.rejects(adapter.readPull(link), error => {
      assert.ok(error instanceof WorkstationGitHubError);
      assert.equal(error.code, code);
      assert.ok(!JSON.stringify(error).includes(secret) && !error.message.includes(secret) && !String(error.stack).includes(secret));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  const plain = createWorkstationGitHub({getJson: async () => { throw new Error(secret); }});
  await assert.rejects(plain.readPull(link), error => error.code === 'github-unavailable' && !error.message.includes(secret));
});

test('invalid links and adapter setup never reach getJson', async () => {
  const {adapter, calls} = harness({});
  const bad = [null, {...link, owner: '../x'}, {...link, repo: '..'}, {...link, repo: 'a/b'}, {...link, repoId: 0},
    {...link, number: '7'}, {...link, head: 'abc'}, {...link, head: head.toUpperCase()}];
  for (const value of bad) await rejects(adapter.readPull(value), 'github-link-invalid');
  assert.equal(calls.length, 0);
  assert.throws(() => createWorkstationGitHub({}), error => error.code === 'github-adapter-invalid');
  await assert.rejects(createWorkstationGitHub({getJson: async () => meta(), clock: () => -1}).readPull(link),
    error => error.code === 'github-adapter-invalid');
});

test('abort signals are passed through and stop further reads', async () => {
  const controller = new AbortController();
  const {adapter, calls} = harness({[repoPath]: meta(), [pullPath]: pull()});
  controller.abort();
  await rejects(adapter.readPull(link, {signal: controller.signal}), 'github-aborted');
  assert.equal(calls.length, 0);
  const live = new AbortController();
  await adapter.readPull(link, {signal: live.signal});
  assert.ok(calls.every(call => call.signal === live.signal));
  const aborting = createWorkstationGitHub({getJson: async () => { throw Object.assign(new Error('x'), {name: 'AbortError'}); }});
  await rejects(aborting.readPull(link), 'github-aborted');
});

test('only genuine strings pass link and head validation', async () => {
  const {adapter, calls} = harness({[repoPath]: meta(), [pullPath]: pull({head: {sha: [head]}})});
  for (const value of [{...link, head: [head]}, {...link, owner: ['Acme']}, {...link, repo: ['widgets']}]) {
    await rejects(adapter.readPull(value), 'github-link-invalid');
  }
  assert.equal(calls.length, 0);
  await rejects(adapter.readPull(link), 'github-readback-invalid');
});

test('a transport that ignores the signal cannot deliver a late answer', async () => {
  const controller = new AbortController();
  const getJson = async path => {
    controller.abort();
    return path === repoPath ? meta() : pull();
  };
  const adapter = createWorkstationGitHub({getJson});
  await rejects(adapter.readPull(link, {signal: controller.signal}), 'github-aborted');
});

test('fixed module errors propagate but caller-supplied codes are not trusted', async () => {
  const trusted = createWorkstationGitHub({getJson: async () => { throw new WorkstationGitHubError('github-readback-invalid'); }});
  await rejects(trusted.readPull(link), 'github-readback-invalid');
  const forged = createWorkstationGitHub({getJson: async () => {
    throw Object.assign(new Error('raw provider text'), {code: 'github-not-found', status: 500});
  }});
  await assert.rejects(forged.readPull(link), error => error.code === 'github-unavailable' && !error.message.includes('raw'));
});

test('cli read issues exact bounded gh api GET arguments for the two scoped paths', async () => {
  const runs = [];
  const run = async (file, args, options) => {
    runs.push({file, args, options});
    return {stdout: JSON.stringify(args.at(-1) === repoPath ? meta() : pull())};
  };
  const adapter = createWorkstationGitHub({getJson: createGitHubCliRead({run}), clock: () => now});
  assert.equal((await adapter.readPull(link)).status, 'open');
  assert.deepEqual(runs.map(entry => entry.args), [repoPath, pullPath].map(path => ['api', '--method', 'GET',
    '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', path]));
  for (const {file, options} of runs) {
    assert.equal(file, 'gh');
    assert.equal(options.timeout, 15_000);
    assert.equal(options.maxBuffer, 1_000_000);
    assert.equal(options.env, undefined);
    assert.ok(!('input' in options));
  }
});

test('cli read refuses other paths and maps gh failures without stderr text', async () => {
  let spawned = 0;
  const run = async () => { spawned += 1; return '{}'; };
  const read = createGitHubCliRead({run});
  for (const path of ['/user', '/repos/a/b/pulls/7/comments', '/repos/a/b/pulls/7?x=1', 'https://evil.example/x',
    '/repos/a/b/pulls/../../x', '/repositories/42/hooks', '/repos/a/b/pulls/0']) {
    await assert.rejects(read(path), error => error.code === 'github-link-invalid');
  }
  assert.equal(spawned, 0);

  const failing = stderr => createWorkstationGitHub({getJson: createGitHubCliRead({
    run: async () => { throw Object.assign(new Error('gh failed ghp_SECRET'), {stderr}); }
  })});
  await assert.rejects(failing('gh: Bad credentials (HTTP 401) ghp_SECRET').readPull(link),
    error => error.code === 'github-auth-failed' && !error.message.includes('SECRET'));
  await rejects(failing('gh: Not Found (HTTP 404)').readPull(link), 'github-not-found');
  await rejects(failing('gh: not logged in').readPull(link), 'github-unavailable');

  const badOutput = text => createWorkstationGitHub({getJson: createGitHubCliRead({run: async () => text})});
  await rejects(badOutput('not json').readPull(link), 'github-readback-invalid');
  await rejects(badOutput('x'.repeat(1_000_001)).readPull(link), 'github-readback-invalid');
  assert.throws(() => createGitHubCliRead({}), error => error.code === 'github-adapter-invalid');
});
