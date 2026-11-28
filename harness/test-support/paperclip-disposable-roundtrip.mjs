// Cloud-lab qualification driver. It runs only beside an isolated Paperclip
// instance in the same network-none namespace. It seeds synthetic records only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {planPaperclipEvidenceComment, planPaperclipIssueDraftImport} from '../paperclip.mjs';

const origin = 'http://127.0.0.1:3100';
const instanceId = 'cydeworks-paperclip-qualification';
const expectedServerCommit = '4434d12e2f9e3ab026fb55978d3cbc06e9c1fd18';
const maxBytes = 256 * 1024;
const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

async function verifyIsolation() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.PAPERCLIP_INSTANCE_ID, instanceId);
  assert(process.getuid() > 0, 'Disposable Paperclip must run unprivileged');
  assert.deepEqual(await readdir('/sys/class/net'), ['lo']);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n')
    .map(line => line.split(' '));
  for (const target of ['/', '/source']) {
    const records = mounts.filter(entry => entry[4] === target);
    assert.equal(records.length, 1);
    assert(records[0][5].split(',').includes('ro'));
  }
  const scratch = mounts.filter(entry => entry[4] === '/tmp');
  assert.equal(scratch.length, 1);
  assert.equal(scratch[0][scratch[0].indexOf('-') + 1], 'tmpfs');
  assert(['rw', 'noexec', 'nodev', 'nosuid'].every(flag => scratch[0][5].split(',').includes(flag)));
  const status = await readFile('/proc/self/status', 'utf8');
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(status, /^CapEff:\s+0+$/m);
}

async function api(path, body) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(7000),
    headers: body === undefined ? {} : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status !== (body === undefined ? 200 : 201)) {
    await response.body?.cancel();
    throw new Error('Unexpected Paperclip HTTP status ' + response.status);
  }
  const pieces = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > maxBytes) throw new Error('Paperclip response exceeded qualification limit');
    pieces.push(bytes);
  }
  return JSON.parse(new TextDecoder('utf8', {fatal: true}).decode(Buffer.concat(pieces)));
}

async function assertNoWakeRequests(issuePath) {
  const evidence = await api(issuePath + '/diagnostics/wakes');
  assert.equal(evidence.wakeRequestCount, 0);
  assert.equal(evidence.truncated, false);
}

function openLedger() {
  const db = new DatabaseSync('/tmp/cydeworks-paperclip-qualification.sqlite');
  db.exec('CREATE TABLE IF NOT EXISTS evidence (replay_key TEXT PRIMARY KEY, state TEXT NOT NULL, comment_id TEXT)');
  return db;
}

async function postReserved(path, plan) {
  const db = openLedger();
  try {
    const claim = db.prepare("INSERT INTO evidence VALUES (?, 'pending', NULL) ON CONFLICT DO NOTHING");
    if (claim.run(plan.replayKey).changes === 0) {
      const original = db.prepare('SELECT state, comment_id FROM evidence WHERE replay_key = ?').get(plan.replayKey);
      if (original?.state !== 'confirmed' || !idPattern.test(original.comment_id ?? '')) {
        throw new Error('An unconfirmed evidence submission requires readback');
      }
      return {commentId: original.comment_id, posted: false};
    }
    // The reserved row remains pending if the POST or validation fails.
    const saved = await api(path, plan.body);
    if (!idPattern.test(saved?.id ?? '') || saved.body !== plan.body.body || saved.issueId !== plan.issueId) {
      throw new Error('Paperclip comment confirmation failed');
    }
    const committed = db.prepare("UPDATE evidence SET state = 'confirmed', comment_id = ? WHERE replay_key = ? AND state = 'pending'");
    assert.equal(committed.run(saved.id, plan.replayKey).changes, 1);
    return {commentId: saved.id, posted: true};
  } finally {
    db.close();
  }
}

async function run() {
  await verifyIsolation();
  const health = await api('/api/health');
  assert.equal(health.status, 'ok');
  assert.equal(health.commit, expectedServerCommit);
  assert.equal(health.deploymentMode, 'local_trusted');
  assert.equal(health.deploymentExposure, 'private');
  const initial = await api('/api/companies');
  assert(Array.isArray(initial) && initial.length === 0, 'Expected an empty disposable Paperclip instance');
  const company = await api('/api/companies', {name: 'CydeWorks qualification'});
  assert(idPattern.test(company?.id ?? ''));
  const agents = '/api/companies/' + company.id + '/agents';
  assert.deepEqual(await api(agents), []);
  const created = await api('/api/companies/' + company.id + '/issues',
    {title: 'Synthetic evidence handoff', description: 'Verify one replay-safe evidence comment.', status: 'backlog'});
  assert(idPattern.test(created?.id ?? ''));
  const issuePath = '/api/issues/' + created.id;
  const issue = await api(issuePath);
  assert.equal(issue.status, 'backlog');
  assert.deepEqual(await api(agents), []);
  const comments = issuePath + '/comments';
  assert.deepEqual(await api(comments), []);
  assert.deepEqual(await api(issuePath + '/runs'), []);
  await assertNoWakeRequests(issuePath);
  const pin = {expectedCompanyId: company.id, expectedIssueId: created.id, authorityActive: true};
  const draft = planPaperclipIssueDraftImport(issue, pin);
  assert.equal(draft.ok, true);
  assert.equal(draft.plan.draft.proposedState, 'draft');
  assert.equal(draft.plan.authority.executionAuthorized, false);
  const receipt = JSON.stringify({sourceDigest: draft.plan.identity.contentDigest, draftState: 'draft', executionAuthorized: false});
  const digest = createHash('sha256').update(receipt).digest('hex');
  const proposed = planPaperclipEvidenceComment(issue, {
    ...pin, expectedInstanceId: instanceId, observedInstanceId: instanceId, testExecutionDisabled: true,
  }, digest);
  assert.equal(proposed.ok, true);
  assert.equal(proposed.plan.approvalRequired, true);

  // This test authorizes exactly one digest-only comment in the empty instance.
  const first = await postReserved(comments, proposed.plan);
  const replay = await postReserved(comments, proposed.plan);
  assert.equal(first.posted, true);
  assert.equal(replay.posted, false);
  assert.equal(replay.commentId, first.commentId);
  const saved = await api(comments);
  assert(Array.isArray(saved) && saved.length === 1 && saved[0].id === first.commentId);
  assert.equal(saved[0].body, proposed.plan.body.body);
  const readback = await api(issuePath);
  assert.equal(readback.status, 'backlog');
  assert.equal(readback.assigneeAgentId, null);
  assert.deepEqual(await api(agents), []);
  assert.deepEqual(await api(issuePath + '/runs'), []);
  await assertNoWakeRequests(issuePath);
  console.log('PAPERCLIP_QUALIFICATION ' + JSON.stringify({
    proposedState: 'draft', executionAuthorized: false, comments: saved.length,
    replaySameReceipt: true, agents: 0, issueRuns: 0, wakeRequests: 0, status: 'backlog',
  }));
}

run().catch(error => {
  // Avoid emitting Paperclip response bodies or raw assertion data.
  console.error('PAPERCLIP_QUALIFICATION_FAILED ' + (error?.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime'));
  process.exitCode = 1;
});
