import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openWorkstationQueue} from './workstation-live-queue.mjs';
import {openRecoveryClaims} from './recovery-claims.mjs';
import {createWorkstationQuotaCoordinator} from './workstation-quota-coordinator.mjs';

const BASE = 1_800_000_000_000;
const IDS = {taskId: 'task-1', priorAttemptId: 'attempt-1'};
const POLICY = 'a'.repeat(64);
const CHECKPOINT = 'b'.repeat(64);

function fixture(nowMs, options = {}) {
  const mode = options.mode ?? 'switch-provider';
  const observed = options.observedAtMs ?? nowMs;
  const original = {routeId: 'route-a', accountId: 'account-a', poolId: 'pool-a',
    bindingKey: 'binding-a', billingType: 'subscription', boundary: 'remote',
    grantedScopes: ['source'], evidenceObservedAtMs: observed};
  const alternative = {routeId: 'route-b', accountId: 'account-b', poolId: 'pool-b',
    bindingKey: 'binding-b', billingType: options.billingType ?? 'subscription',
    boundary: options.boundary ?? 'remote', grantedScopes: ['source'], evidenceObservedAtMs: observed};
  const ranked = options.ranked ?? [mode === 'wait-for-reset' ? original.routeId : alternative.routeId];
  const routes = [original, alternative];
  return {
    nowMs, mode,
    task: {...IDS, requiredScopes: ['source']},
    policy: {status: options.policyStatus ?? 'active', revisionDigest: options.revision ?? POLICY,
      savedRevisionDigest: POLICY, allowedRouteIds: ['route-a', 'route-b'], maxEvidenceAgeMs: 60_000,
      maxHoldMs: 120_000, recheckIntervalMs: 1_000},
    failure: {routeId: 'route-a', accountId: 'account-a', poolId: 'pool-a', bindingKey: 'binding-a',
      poolVerified: true, observedAtMs: BASE - 10_000, resetsAtMs: options.resetAtMs ?? BASE + 5_000},
    cleanup: {taskId: IDS.taskId, attemptId: IDS.priorAttemptId, verified: options.cleanupVerified ?? true,
      remoteRequest: options.remoteRequest ?? 'terminal', writerReleased: options.writerReleased ?? true,
      sideEffects: options.sideEffects ?? 'settled'},
    checkpoint: {digest: options.checkpointDigest ?? CHECKPOINT, savedDigest: CHECKPOINT, integrityVerified: true,
      writes: 'none', transferable: false, containsVendorSession: false, containsRawSecrets: false},
    plan: {decision: ranked.length ? 'recommend' : 'ask', evaluatedAtMs: nowMs, executionAuthorized: false,
      rankedRouteIds: ranked, routeEvaluations: routes.map(route => ({routeId: route.routeId,
        eligible: ranked.includes(route.routeId), billingType: route.billingType,
        windows: [{bindingKey: route.bindingKey}]}))},
    routes,
  };
}

function fakeTimers() {
  let id = 0;
  const calls = new Map();
  return {calls, setTimeout(fn, delay) { const handle = ++id; calls.set(handle, {fn, delay}); return handle; },
    clearTimeout(handle) { calls.delete(handle); }};
}

// This test-only adapter writes the native queue table inside the caller's
// transaction. The production host must supply its own validated adapter.
function queueAdapter(db, now, hooks = {}) {
  const native = openWorkstationQueue(db, {clock: now});
  return {
    native,
    getInTransaction({id}) { return native.get(id); },
    enqueueInTransaction({job, decision}) {
      hooks.beforeInsert?.({job, decision});
      const existing = native.get(job.id);
      if (existing) throw Error('duplicate queue identity');
      db.prepare(`INSERT INTO workstation_queue_jobs
        (id,task_id,task_version,route_id,link_id,state,updated_at_ms,dispatch_input)
        VALUES (?,?,?,?,?,'queued',?,NULL)`)
        .run(job.id, job.taskId, job.taskVersion, job.routeId, job.linkId, now());
      hooks.afterInsert?.({job, decision});
      return {created:true,record:native.get(job.id),targetRouteId:job.routeId};
    },
    cancelQueuedInTransaction({id}) {
      db.prepare("UPDATE workstation_queue_jobs SET state='cancelled',reason='stopped',updated_at_ms=? WHERE id=? AND state='queued'")
        .run(now(), id);
      return native.get(id);
    },
  };
}

function environment({db = new DatabaseSync(':memory:'), settings = {}, hooks = {}, timers = fakeTimers()} = {}) {
  const time = {value: BASE};
  const now = () => time.value;
  const options = {priorState: 'closed', workState: 'recoverable', ...settings};
  let refreshCalls = 0;
  let readCalls = 0;
  const queue = queueAdapter(db, now, hooks);
  const host = {
    async refresh(args) { refreshCalls += 1; return hooks.refresh ? hooks.refresh(args) : true; },
    readCurrent({nowMs}) {
      readCalls += 1;
      hooks.onRead?.(readCalls, options);
      return {input: fixture(nowMs, options), priorState: options.priorState,
        workState: options.workState, taskVersion: 7, linkId: 'link-1'};
    },
  };
  const coordinator = createWorkstationQuotaCoordinator({db, host, queue, clock: now, timers,
    pollIntervalMs: 1_000, maxLifetimeMs: 20_000, maxUnavailable: 3});
  return {db, time, now, options, host, queue, coordinator, timers,
    get refreshCalls() { return refreshCalls; }, get readCalls() { return readCalls; }};
}

test('closed prior attempt switches once, persists minimal metadata, and restart does not enqueue again', async () => {
  const env = environment();
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    await Promise.all([env.coordinator.runDue(), env.coordinator.runDue()]);
    const record = env.coordinator.get(IDS);
    assert.equal(record.state, 'enqueued');
    assert.equal(env.queue.native.get(record.successorId).routeId, 'route-b');
    assert.equal(env.queue.native.list().length, 1);
    const saved = env.db.prepare('SELECT * FROM workstation_quota_recoveries').get();
    assert.deepEqual(Object.keys(saved).sort(), ['deadline_ms', 'next_at_ms', 'prior_attempt_id', 'reason',
      'state', 'successor_id', 'task_id', 'unavailable_count', 'updated_at_ms'].sort());
    await env.coordinator.stop();
    const restarted = createWorkstationQuotaCoordinator({db: env.db, host: env.host, queue: env.queue,
      clock: env.now, timers: fakeTimers()});
    restarted.start();
    await restarted.runDue();
    assert.equal(env.queue.native.list().length, 1);
    assert.equal(restarted.get(IDS).successorId, record.successorId);
    await restarted.stop();
  } finally { env.db.close(); }
});

test('two database connections and concurrent wakes commit only one successor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-coordinator-'));
  const path = join(dir, 'work.sqlite');
  const db1 = new DatabaseSync(path);
  const db2 = new DatabaseSync(path);
  const first = environment({db: db1});
  const second = environment({db: db2});
  try {
    first.coordinator.request(IDS);
    first.coordinator.start();
    second.coordinator.start();
    await Promise.all([first.coordinator.runDue(), second.coordinator.runDue()]);
    assert.equal(first.queue.native.list().length, 1);
    assert.equal(first.coordinator.get(IDS).state, 'enqueued');
    assert.equal(second.coordinator.get(IDS).successorId, first.coordinator.get(IDS).successorId);
    await first.coordinator.stop();
    await second.coordinator.stop();
  } finally {
    db1.close(); db2.close(); rmSync(dir, {recursive: true, force: true});
  }
});

test('restart completes a prepared claim exactly once, but an unmanaged dispatch is held', async () => {
  const env = environment();
  try {
    env.coordinator.request(IDS);
    const claims = openRecoveryClaims(env.db);
    const input = fixture(BASE);
    const claimed = claims.claim(input);
    env.db.prepare('UPDATE workstation_quota_recoveries SET successor_id=? WHERE task_id=? AND prior_attempt_id=?')
      .run(claimed.record.successorId, IDS.taskId, IDS.priorAttemptId);
    assert.equal(claims.beginDispatch(input, claimed.record.successorId).won, true);
    env.coordinator.start();
    await env.coordinator.runDue();
    assert.equal(env.queue.native.list().length, 1);
    assert.equal(env.coordinator.get(IDS).successorId, claimed.record.successorId);
    await env.coordinator.stop();
  } finally { env.db.close(); }

  const other = environment();
  try {
    other.coordinator.request(IDS);
    const claims = openRecoveryClaims(other.db);
    const input = fixture(BASE);
    const claimed = claims.claim(input);
    claims.beginDispatch(input, claimed.record.successorId);
    other.coordinator.start();
    await other.coordinator.runDue();
    assert.equal(other.coordinator.get(IDS).reason, 'UNMANAGED_DISPATCH');
    assert.equal(other.queue.native.list().length, 0);
    await other.coordinator.stop();
  } finally { other.db.close(); }
});

test('unknown prior, pending cleanup, and unknown work never dispatch; polling is bounded', async () => {
  for (const settings of [{priorState: 'unknown'}, {workState: 'unknown'},
    {cleanupVerified: false}, {remoteRequest: 'in-flight'}, {writerReleased: false}]) {
    const env = environment({settings});
    try {
      env.coordinator.request(IDS);
      env.coordinator.start();
      await env.coordinator.runDue();
      assert.equal(env.coordinator.get(IDS).state, 'pending');
      assert.equal(env.queue.native.list().length, 0);
      env.time.value += 20_000;
      await env.coordinator.runDue();
      assert.equal(env.coordinator.get(IDS).state, 'held');
      assert.equal(env.queue.native.list().length, 0);
      await env.coordinator.stop();
    } finally { env.db.close(); }
  }
});

test('same-route reset needs a fresh account observation at or after the reset', async () => {
  const env = environment({settings: {mode: 'wait-for-reset', observedAtMs: BASE - 1}});
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    await env.coordinator.runDue();
    assert.equal(env.coordinator.get(IDS).nextAtMs, BASE + 5_000);
    assert.equal(env.coordinator.get(IDS).reason, 'QUOTA_RESET_PENDING');
    assert.equal([...env.timers.calls.values()][0].delay, 1_000);
    env.time.value = BASE + 4_999;
    await env.coordinator.runDue();
    assert.equal(env.refreshCalls, 0);
    env.time.value = BASE + 5_000;
    await env.coordinator.runDue();
    assert.equal(env.coordinator.get(IDS).reason, 'RESET_ELAPSED_RECHECK_REQUIRED');
    assert.equal(env.queue.native.list().length, 0);
    env.options.observedAtMs = BASE + 5_000;
    env.time.value += 1_000;
    await env.coordinator.runDue();
    assert.equal(env.queue.native.list()[0].routeId, 'route-a');
    assert.equal(env.coordinator.get(IDS).state, 'enqueued');
    await env.coordinator.stop();
  } finally { env.db.close(); }
});

test('a verified future reset is scheduled even when the quota reader is unavailable', async () => {
  const env = environment({settings: {mode: 'wait-for-reset'}, hooks: {refresh: () => false}});
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    await env.coordinator.runDue();
    assert.equal(env.coordinator.get(IDS).nextAtMs, BASE + 5_000);
    assert.equal(env.refreshCalls, 0);
    env.time.value = BASE + 5_000;
    await env.coordinator.runDue();
    assert.equal(env.refreshCalls, 1);
    assert.equal(env.coordinator.get(IDS).reason, 'EVIDENCE_UNAVAILABLE');
    assert.equal(env.queue.native.list().length, 0);
    await env.coordinator.stop();
  } finally { env.db.close(); }
});

test('policy, checkpoint and prior outcome are revalidated inside the handoff transaction', async () => {
  for (const change of [options => { options.policyStatus = 'revoked'; },
    options => { options.revision = 'c'.repeat(64); }, options => { options.checkpointDigest = 'c'.repeat(64); },
    options => { options.priorState = 'unknown'; },
    options => { options.workState = 'completed'; }]) {
    const env = environment({hooks: {onRead(count, options) { if (count === 3) change(options); }}});
    try {
      env.coordinator.request(IDS);
      env.coordinator.start();
      await env.coordinator.runDue();
      assert.notEqual(env.coordinator.get(IDS).state, 'enqueued');
      assert.equal(env.queue.native.list().length, 0);
      await env.coordinator.stop();
    } finally { env.db.close(); }
  }
});

test('paid routes and different data boundaries cannot be silent fallbacks', async () => {
  for (const settings of [{billingType: 'metered'}, {boundary: 'other-boundary'}]) {
    const env = environment({settings});
    try {
      env.coordinator.request(IDS);
      env.coordinator.start();
      await env.coordinator.runDue();
      assert.equal(env.coordinator.get(IDS).reason, 'NO_SWITCH_CANDIDATE');
      assert.equal(env.queue.native.list().length, 0);
      await env.coordinator.stop();
    } finally { env.db.close(); }
  }
});

test('queue insertion rolls back with the handoff marker when a writer fails', async () => {
  const env = environment({hooks: {afterInsert() { throw Error('synthetic failure'); }}});
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    await env.coordinator.runDue();
    assert.equal(env.coordinator.get(IDS).state, 'held');
    assert.equal(env.coordinator.get(IDS).reason, 'HANDOFF_OR_EVIDENCE_UNKNOWN');
    assert.equal(env.queue.native.list().length, 0);
    await env.coordinator.stop();
  } finally { env.db.close(); }
});

test('cancel blocks pending and queued work, but cannot claim an in-flight stop', async () => {
  const pending = environment();
  try {
    pending.coordinator.request(IDS);
    assert.equal(pending.coordinator.cancel(IDS).state, 'cancelled');
    pending.coordinator.start();
    await pending.coordinator.runDue();
    assert.equal(pending.queue.native.list().length, 0);
    assert.equal(pending.coordinator.request(IDS).state, 'cancelled');
    await pending.coordinator.stop();
  } finally { pending.db.close(); }
  const queued = environment();
  try {
    queued.coordinator.request(IDS);
    queued.coordinator.start();
    await queued.coordinator.runDue();
    const id = queued.coordinator.get(IDS).successorId;
    assert.equal(queued.coordinator.cancel(IDS).state, 'cancelled');
    assert.equal(queued.queue.native.get(id).state, 'cancelled');
    await queued.coordinator.stop();
  } finally { queued.db.close(); }
  const active = environment();
  try {
    active.coordinator.request(IDS);
    active.coordinator.start();
    await active.coordinator.runDue();
    const id = active.coordinator.get(IDS).successorId;
    assert.equal(active.queue.native.claim(id).won, true);
    assert.deepEqual(active.coordinator.cancel(IDS), {state: 'too-late', queueState: 'dispatching'});
    assert.equal(active.queue.native.get(id).state, 'dispatching');
    await active.coordinator.stop();
  } finally { active.db.close(); }
});

test('stop during a quota refresh prevents a late handoff and preserves the pending request', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const env = environment({hooks: {refresh: () => waiting}});
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    const work = env.coordinator.runDue();
    await Promise.resolve();
    assert.equal(env.refreshCalls, 1);
    const stopping = env.coordinator.stop();
    release(true);
    await Promise.all([work, stopping]);
    assert.equal(env.queue.native.list().length, 0);
    assert.equal(env.coordinator.get(IDS).state, 'pending');
    assert.equal(env.timers.calls.size, 0);
  } finally { env.db.close(); }
});

test('cancellation during a refresh persists before the refresh returns', async () => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const env = environment({hooks: {refresh: () => waiting}});
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    const work = env.coordinator.runDue();
    await Promise.resolve();
    assert.equal(env.refreshCalls, 1);
    assert.equal(env.coordinator.cancel(IDS).state, 'cancelled');
    release(true);
    await work;
    assert.equal(env.coordinator.get(IDS).state, 'cancelled');
    assert.equal(env.queue.native.list().length, 0);
    await env.coordinator.stop();
  } finally { env.db.close(); }
});

test('a stuck evidence reader times out into an unresolved hold', async () => {
  const env = environment({hooks: {refresh: () => new Promise(() => {})}});
  try {
    env.coordinator.request(IDS);
    env.coordinator.start();
    const work = env.coordinator.runDue();
    await Promise.resolve();
    assert.equal(env.refreshCalls, 1);
    const watchdog = [...env.timers.calls.values()].find(call => call.delay === 15_000);
    assert.ok(watchdog);
    watchdog.fn();
    await work;
    assert.equal(env.coordinator.get(IDS).reason, 'EVIDENCE_TIMEOUT_UNRESOLVED');
    assert.equal(env.coordinator.get(IDS).state, 'held');
    assert.equal(env.queue.native.list().length, 0);
    await env.coordinator.stop();
  } finally { env.db.close(); }
});

test('unavailable or failing account evidence reaches a bounded hold rather than dispatching', async () => {
  for (const refresh of [() => false, () => { throw Error('unavailable'); }]) {
    const env = environment({hooks: {refresh}});
    try {
      env.coordinator.request(IDS);
      env.coordinator.start();
      for (let count = 0; count < 3; count += 1) {
        await env.coordinator.runDue();
        env.time.value += 1_000;
      }
      assert.equal(env.coordinator.get(IDS).reason, 'EVIDENCE_UNAVAILABLE');
      assert.equal(env.coordinator.get(IDS).state, 'held');
      assert.equal(env.queue.native.list().length, 0);
      await env.coordinator.stop();
    } finally { env.db.close(); }
  }
});
