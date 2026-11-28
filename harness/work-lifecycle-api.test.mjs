import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

test('work lifecycle endpoint is authenticated, same-origin and read-only', {timeout: 20_000}, async t => {
  const key = 'a'.repeat(64);
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('.', import.meta.url), windowsHide: true,
    env: {PATH: process.env.PATH, BFE_PORT: '0', BFE_TEST_MEMORY: '1', BFE_TEST_KEY: key},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  const [first] = await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => {
    throw Error('Synthetic workspace did not start.');
  })]);
  const origin = /http:\/\/127\.0\.0\.1:\d+/.exec(first.toString())?.[0];
  assert.ok(origin);
  const send = (path, body, headers = {}) => fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'Content-Type': 'application/json', Origin: origin, ...headers},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  const endpoint = '/api/work-lifecycle/evaluate';
  const data = {schemaVersion: 1, kind: 'followup', commentId: 'comment-1', currentHead: 'b'.repeat(40),
    actions: ['reply', 'code', 'decision'], observations: []};
  assert.equal((await send(endpoint, data)).status, 401);
  const session = await send('/api/session', {key});
  assert.equal(session.status, 200);
  const Cookie = session.headers.get('set-cookie').split(';')[0];
  const before = await (await send('/api/tasks', undefined, {Cookie})).text();
  assert.equal((await send(endpoint, data, {Cookie, Origin: 'https://elsewhere.invalid'})).status, 403);
  assert.equal((await send(endpoint, undefined, {Cookie})).status, 405);
  const response = await send(endpoint, data, {Cookie});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const result = await response.json();
  assert.equal(result.executionAuthorized, false);
  assert.deepEqual(result.report.actions.map(action => action.state), ['pending', 'pending', 'pending']);
  assert.equal((await send(endpoint, {...data, currentHead: ''}, {Cookie})).status, 400);
  const readiness = {schemaVersion: 1, kind: 'readiness',
    plan: {revision: 'a'.repeat(40), runnerId: 'isolated', minScratchBytes: 0,
      checks: [{id: 'focused', requires: ['git-process']}]},
    runner: {id: 'isolated', observedAtMs: Date.now(), freeScratchBytes: 0,
      capabilities: {'git-process': 'available'}}};
  const fresh = await send(endpoint, readiness, {Cookie});
  assert.equal(fresh.status, 200);
  assert.equal((await fresh.json()).report.state, 'ready');
  for (const observation of [Date.now() - 60000, Date.now() + 60000]) {
    const held = await send(endpoint, {...readiness, runner: {...readiness.runner, observedAtMs: observation}}, {Cookie});
    assert.equal(held.status, 200);
    assert.equal((await held.json()).report.state, 'unknown');
  }
  assert.equal(await (await send('/api/tasks', undefined, {Cookie})).text(), before);
});
