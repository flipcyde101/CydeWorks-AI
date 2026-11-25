import assert from 'node:assert/strict';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

test('the ledger covers all roadmap packages and counts only verified work', async () => {
  const {summarizeLedger} = await import('./server.mjs');
  const ledger = JSON.parse(await readFile(new URL('../../docs/build-status.json', import.meta.url), 'utf8'));
  const summary = summarizeLedger(ledger);
  assert.equal(summary.packages, 12);
  assert.equal(summary.total, summary.verified + summary.active + summary.waiting + summary.blocked + summary.failed);
  assert.equal(summary.verified, ledger.packages.flatMap(item => item.checks).filter(item => item.state === 'verified').length);
  const verified = ledger.packages.flatMap(item => item.checks).find(item => item.state === 'verified');
  assert.ok(verified.evidence);
  delete verified.evidence;
  assert.throws(() => summarizeLedger(ledger), /evidence/);
});

test('the dashboard exposes a live heartbeat and only the intended local resources', async t => {
  const {createStatusServer} = await import('./server.mjs');
  const ledger = JSON.parse(await readFile(new URL('../../docs/build-status.json', import.meta.url), 'utf8'));
  let observations = 0;
  const server = createStatusServer({readLedger: async () => ledger, readPreview: async () => (++observations === 1 ? 'offline' : 'ready')});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const url = 'http://127.0.0.1:' + server.address().port;
  const first = await fetch(url + '/api/status');
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const result = await first.json();
  assert.equal(result.preview, 'offline');
  assert.ok(Number.isFinite(Date.parse(result.heartbeat)));
  assert.equal((await (await fetch(url + '/api/status')).json()).preview, 'ready');
  assert.equal((await fetch(url + '/api/status', {method: 'POST'})).status, 405);
  assert.equal((await fetch(url + '/api/status', {headers: {Origin: 'https://unrelated.invalid'}})).status, 403);
  assert.equal((await fetch(url + '/.git/config')).status, 404);
  assert.match(await (await fetch(url + '/')).text(), /Delivery dashboard/);
  assert.equal((await fetch(url + '/board.js')).status, 200);
});

test('invalid or unavailable ledger data produces a recoverable static error', async t => {
  const {createStatusServer} = await import('./server.mjs');
  const server = createStatusServer({readLedger: async () => { throw Error('private workspace message'); }, readPreview: async () => 'offline'});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/status');
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /private workspace message/);
});
