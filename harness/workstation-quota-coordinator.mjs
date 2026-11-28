import {createHash} from 'node:crypto';
import {openRecoveryClaims} from './recovery-claims.mjs';
import {decideQuotaRecovery} from './subscription-quota-recovery.mjs';

export const WORKSTATION_QUOTA_COORDINATOR_CONTRACT = 'cydeworks.workstation-quota-coordinator.v1';

/*
 * Trusted-host seam, not an HTTP interface or a provider adapter.
 *
 * createWorkstationQuotaCoordinator({db, host, queue, clock, timers, ...})
 *   request({taskId, priorAttemptId}) records one bounded recovery request.
 *   start(), runDue(), stop(), cancel({taskId, priorAttemptId}), get(...)
 *   control the scheduler. stop() stops this scheduler, not a provider attempt.
 *
 * host.refresh({taskId, priorAttemptId, signal}) must actually refresh the
 * relevant account-specific quota evidence and return true on success. A cached,
 * fabricated, unknown, or failed reading must not be reported as success.
 * It must honor abort and must refuse another read while a previous reader's
 * termination remains unverified, including across a host restart.
 * host.readCurrent({taskId, priorAttemptId, nowMs}) is synchronous and returns
 * {input, priorState, workState, taskVersion, linkId}. It must read current
 * trusted task, attempt, policy, checkpoint, route and queue authority, and
 * build the planner at nowMs from the latest verified evidence. It must also
 * support a pre-refresh read to schedule an already verified future reset.
 * priorState is 'closed'
 * only for a confirmed terminal prior attempt. workState is 'recoverable' only
 * when the saved work is still authorized, has no other successor, active or
 * queued work, and has not completed, stopped, or been superseded. Its own
 * matching recovery reservation is not another successor. Use 'unknown' when
 * either fact cannot be established. The host must bind all quota evidence
 * to the actual account and pool, never to a guessed provider identity.
 *
 * queue.getInTransaction({db, id}), queue.enqueueInTransaction({db, job,
 * decision}), and queue.cancelQueuedInTransaction({db, id}) are synchronous.
 * They MUST use the supplied SQLite transaction and the real Work queue table,
 * never commit, dispatch a provider, or perform an external side effect. Enqueue
 * must enforce the native queue's validation, idempotency and capacity rules and
 * insert the dispatch input from current trusted host state, with the selected
 * route and checkpoint bound to the job. Enqueue returns {created, record,
 * targetRouteId}; record.routeId is the native submission fingerprint, while
 * targetRouteId must equal job.routeId, the selected recovery catalog route.
 * The returned receipt grants no authority to start work.
 * The consumer of that queue must independently revalidate current policy,
 * approval, attempt and checkpoint immediately before provider dispatch.
 * cancelQueuedInTransaction may cancel only a queued job and returns its current
 * record. In-flight or uncertain work remains the host's reconciliation duty.
 *
 * These adapters and this coordinator must be the sole users of the recovery
 * claim for the assigned task/attempt and share the same durable database.
 * Recovery claims mark the right to hand off, not proof of provider execution.
 * The queue insertion and handoff marker commit together, so a restart can
 * safely complete an interrupted handoff without a second queue insertion.
 * Only identifiers, bounded scheduling metadata and fixed reason codes are kept
 * here. No prompts, checkpoint content, credentials or provider response is kept.
 */

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_TIMER = 2_147_483_647;
const RETRYABLE = new Set(['CLEANUP_UNKNOWN', 'CLEANUP_PENDING']);

function identity(taskId, priorAttemptId) {
  if (![taskId, priorAttemptId].every(value => typeof value === 'string' && ID.test(value))) {
    throw new TypeError('Invalid recovery identity.');
  }
}

function bounded(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError(`Invalid ${label}.`);
  return value;
}

function binding({claim, successor}) {
  return createHash('sha256').update(JSON.stringify([
    claim.version, claim.claimKey, claim.policyRevisionDigest, claim.checkpointDigest,
    claim.mode, claim.resumeFrom, claim.failedRouteId, claim.failedBindingKey,
    successor.routeId, successor.accountId, successor.poolId, successor.bindingKey,
    successor.billingType, successor.boundary,
  ])).digest('hex');
}

function isPromise(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') &&
    typeof value.then === 'function';
}

export function createWorkstationQuotaCoordinator({
  db, host, queue, clock = Date.now,
  timers = {setTimeout, clearTimeout},
  maxLifetimeMs = 86_400_000, pollIntervalMs = 60_000, maxUnavailable = 3,
  refreshTimeoutMs = 15_000,
} = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function' ||
      !host || typeof host.refresh !== 'function' || typeof host.readCurrent !== 'function' ||
      !queue || ['getInTransaction', 'enqueueInTransaction', 'cancelQueuedInTransaction']
        .some(name => typeof queue[name] !== 'function') ||
      typeof clock !== 'function' || !timers || typeof timers.setTimeout !== 'function' ||
      typeof timers.clearTimeout !== 'function') throw new TypeError('Invalid coordinator dependencies.');
  bounded(maxLifetimeMs, 1_000, 2_592_000_000, 'lifetime');
  bounded(pollIntervalMs, 1_000, 86_400_000, 'poll interval');
  bounded(maxUnavailable, 1, 100, 'unavailable limit');
  bounded(refreshTimeoutMs, 1_000, 300_000, 'refresh timeout');
  const claims = openRecoveryClaims(db);
  db.exec(`CREATE TABLE IF NOT EXISTS workstation_quota_recoveries (
    task_id TEXT NOT NULL, prior_attempt_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','held','enqueued','cancelled')),
    next_at_ms INTEGER, deadline_ms INTEGER NOT NULL, reason TEXT NOT NULL,
    successor_id TEXT, unavailable_count INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY(task_id, prior_attempt_id)
  ) STRICT`);
  const sql = {
    get: db.prepare(`SELECT task_id AS taskId, prior_attempt_id AS priorAttemptId,
      state, next_at_ms AS nextAtMs, deadline_ms AS deadlineMs, reason,
      successor_id AS successorId, unavailable_count AS unavailableCount, updated_at_ms AS updatedAtMs
      FROM workstation_quota_recoveries WHERE task_id=? AND prior_attempt_id=?`),
    add: db.prepare(`INSERT INTO workstation_quota_recoveries VALUES (?,?,'pending',?,?,'REQUESTED',NULL,0,?)
      ON CONFLICT(task_id, prior_attempt_id) DO NOTHING`),
    due: db.prepare(`SELECT task_id AS taskId, prior_attempt_id AS priorAttemptId
      FROM workstation_quota_recoveries WHERE state='pending' AND next_at_ms<=?
      ORDER BY next_at_ms, task_id, prior_attempt_id LIMIT 50`),
    earliest: db.prepare("SELECT MIN(next_at_ms) AS nextAtMs FROM workstation_quota_recoveries WHERE state='pending'"),
    update: db.prepare(`UPDATE workstation_quota_recoveries SET state=?, next_at_ms=?, reason=?,
      unavailable_count=?, updated_at_ms=? WHERE task_id=? AND prior_attempt_id=? AND state='pending'`),
    bind: db.prepare(`UPDATE workstation_quota_recoveries SET successor_id=?, updated_at_ms=?
      WHERE task_id=? AND prior_attempt_id=? AND state='pending' AND (successor_id IS NULL OR successor_id=?)`),
    cancel: db.prepare(`UPDATE workstation_quota_recoveries SET state='cancelled', next_at_ms=NULL,
      reason='CANCELLED', updated_at_ms=? WHERE task_id=? AND prior_attempt_id=? AND state IN ('pending','held','enqueued')`),
    claimBinding: db.prepare(`SELECT state, successor_id AS successorId, dispatch_binding AS dispatchBinding
      FROM recovery_successors WHERE task_id=? AND prior_attempt_id=?`),
  };
  const now = () => bounded(clock(), 0, MAX_TIME, 'clock');
  const get = (taskId, priorAttemptId) => {
    identity(taskId, priorAttemptId);
    return sql.get.get(taskId, priorAttemptId) ?? null;
  };
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (isPromise(result)) throw new TypeError('Transactional adapters must be synchronous.');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* retain the original error */ }
      throw error;
    }
  }
  function sync(value) {
    if (isPromise(value)) throw new TypeError('Transactional adapters must be synchronous.');
    return value;
  }
  function write(row, state, nextAtMs, reason, unavailableCount, at) {
    sql.update.run(state, nextAtMs, reason, unavailableCount, at, row.taskId, row.priorAttemptId);
  }
  function hold(row, reason, at) { write(row, 'held', null, reason, row.unavailableCount, at); }
  function retry(row, reason, at, unavailable = false) {
    const count = unavailable ? row.unavailableCount + 1 : 0;
    if (at >= row.deadlineMs || (unavailable && count >= maxUnavailable)) {
      return write(row, 'held', null, unavailable ? 'EVIDENCE_UNAVAILABLE' : 'RETRY_BOUND_EXHAUSTED', count, at);
    }
    write(row, 'pending', Math.min(at + pollIntervalMs, row.deadlineMs), reason, count, at);
  }
  function current(row, at) {
    const state = sync(host.readCurrent({taskId: row.taskId, priorAttemptId: row.priorAttemptId, nowMs: at}));
    if (!state || typeof state !== 'object' || !state.input || state.input.nowMs !== at ||
        state.input.task?.taskId !== row.taskId || state.input.task?.priorAttemptId !== row.priorAttemptId) {
      return {kind: 'invalid'};
    }
    if (state.priorState === 'unknown' || state.workState === 'unknown') return {kind: 'unknown'};
    if (state.priorState !== 'closed' || state.workState !== 'recoverable') return {kind: 'not-recoverable'};
    const version = Number.isSafeInteger(state.taskVersion) && state.taskVersion >= 0
      ? String(state.taskVersion) : state.taskVersion;
    if (typeof version !== 'string' || !TOKEN.test(version) ||
        !(state.linkId === null || (typeof state.linkId === 'string' && TOKEN.test(state.linkId)))) {
      return {kind: 'invalid'};
    }
    return {kind: 'ok', input: state.input, version, linkId: state.linkId,
      decision: decideQuotaRecovery(state.input)};
  }
  function acceptDecision(row, state, at) {
    if (at >= row.deadlineMs) { hold(row, 'RETRY_BOUND_EXHAUSTED', at); return false; }
    if (state.kind === 'unknown') { retry(row, 'AUTHORITY_UNKNOWN', at); return false; }
    if (state.kind === 'not-recoverable') { hold(row, 'WORK_NOT_RECOVERABLE', at); return false; }
    if (state.kind !== 'ok') { hold(row, 'INVALID_HOST_STATE', at); return false; }
    const result = state.decision;
    if (result.decision === 'held') {
      if (RETRYABLE.has(result.reasonCode)) retry(row, result.reasonCode, at);
      else hold(row, result.reasonCode, at);
      return false;
    }
    if (result.decision === 'queued') {
      if (!Number.isSafeInteger(result.recheckAtMs) || result.recheckAtMs <= at ||
          result.recheckAtMs > result.holdDeadlineMs) hold(row, 'INVALID_RECHECK', at);
      else write(row, 'pending', Math.min(result.recheckAtMs, row.deadlineMs), result.reasonCode, 0, at);
      return false;
    }
    return true;
  }
  function handoff(row, successorId) {
    return tx(() => {
      const fresh = get(row.taskId, row.priorAttemptId);
      if (!fresh || fresh.state !== 'pending' || fresh.successorId !== successorId) return;
      const at = now();
      const record = sql.claimBinding.get(row.taskId, row.priorAttemptId);
      if (!record || record.state !== 'dispatching' || record.successorId !== successorId) {
        return hold(fresh, 'CLAIM_STATE_UNKNOWN', at);
      }
      const existing = sync(queue.getInTransaction({db, id: successorId}));
      if (existing !== null) return hold(fresh, 'QUEUE_RECORD_UNEXPECTED', at);
      const state = current(fresh, at);
      if (!acceptDecision(fresh, state, at)) return;
      if (binding(state.decision) !== record.dispatchBinding) return retry(fresh, 'CLAIM_BINDING_CHANGED', at);
      const job = {id: successorId, taskId: row.taskId, taskVersion: state.version,
        routeId: state.decision.successor.routeId, linkId: state.linkId};
      const receipt = sync(queue.enqueueInTransaction({db, job, decision: state.decision}));
      const inserted = sync(queue.getInTransaction({db, id: successorId}));
      if (!receipt || receipt.created !== true || receipt.targetRouteId !== job.routeId ||
          !receipt.record || receipt.record.id !== job.id ||
          !inserted || inserted.id !== job.id || inserted.taskId !== job.taskId ||
          String(inserted.taskVersion) !== job.taskVersion || inserted.routeId !== receipt.record.routeId ||
          inserted.linkId !== job.linkId || inserted.state !== 'queued') {
        throw new Error('Queue handoff readback failed.');
      }
      write(fresh, 'enqueued', null, 'QUEUED_FOR_WORK', 0, at);
    });
  }
  function refresh(key, signal, timeoutMs) {
    return new Promise(resolve => {
      const local = new AbortController();
      let done = false;
      let watchdog = null;
      function finish(result) {
        if (done) return;
        done = true;
        if (watchdog !== null) timers.clearTimeout(watchdog);
        signal.removeEventListener('abort', abort);
        resolve(result);
      }
      function abort() { local.abort(); finish({kind: 'aborted'}); }
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, {once: true});
      watchdog = timers.setTimeout(() => { local.abort(); finish({kind: 'timeout'}); }, timeoutMs);
      Promise.resolve().then(() => local.signal.aborted ? false : host.refresh({...key, signal: local.signal}))
        .then(value => finish({kind: 'value', value}), () => finish({kind: 'error'}));
    });
  }
  async function processOne(key, signal) {
    let row = get(key.taskId, key.priorAttemptId);
    if (!row || row.state !== 'pending') return;
    let at = now();
    if (at < row.nextAtMs) return;
    if (at >= row.deadlineMs) { hold(row, 'RETRY_BOUND_EXHAUSTED', at); return; }
    // A verified future reset can be scheduled without a quota read that is
    // expected to fail while the account remains exhausted. It is never enough
    // to resume: a successful refresh is mandatory when the reset is reached.
    try {
      const preliminary = current(row, at);
      if (preliminary.kind !== 'ok') { acceptDecision(row, preliminary, at); return; }
      if (preliminary.decision.decision === 'queued' &&
          preliminary.decision.reasonCode === 'QUOTA_RESET_PENDING') {
        acceptDecision(row, preliminary, at);
        return;
      }
    } catch {
      hold(row, 'INVALID_HOST_STATE', at);
      return;
    }
    const refreshed = await refresh(key, signal, Math.min(refreshTimeoutMs, row.deadlineMs - at));
    try {
      if (signal.aborted) return;
      row = get(key.taskId, key.priorAttemptId);
      if (!row || row.state !== 'pending') return;
      at = now();
      if (refreshed.kind === 'timeout') { hold(row, 'EVIDENCE_TIMEOUT_UNRESOLVED', at); return; }
      if (refreshed.kind !== 'value' || refreshed.value !== true) {
        retry(row, 'EVIDENCE_UNAVAILABLE', at, true);
        return;
      }
      const state = current(row, at);
      if (!acceptDecision(row, state, at)) return;
      let claim = claims.claim(state.input);
      if (claim.state === 'cancelled') { hold(row, 'CLAIM_CANCELLED', at); return; }
      if (!claim.record || !['claimed', 'dispatching'].includes(claim.state)) {
        return retry(row, 'CLAIM_RECHECK_REQUIRED', at);
      }
      const successorId = claim.record.successorId;
      row = get(key.taskId, key.priorAttemptId);
      if (!row || row.state !== 'pending') return;
      if (claim.state === 'dispatching' && row.successorId !== successorId) {
        return hold(row, 'UNMANAGED_DISPATCH', at);
      }
      const bound = tx(() => sql.bind.run(successorId, at, row.taskId, row.priorAttemptId, successorId).changes === 1);
      if (!bound || signal.aborted) return;
      if (claim.state === 'claimed') {
        claim = claims.beginDispatch(state.input, successorId);
        if (claim.state === 'claimed' || claim.state === 'unclaimed') {
          return retry(get(row.taskId, row.priorAttemptId), 'CLAIM_BINDING_CHANGED', now());
        }
        if (claim.state !== 'dispatching') {
          if (claim.state === 'cancelled') return;
          return retry(get(row.taskId, row.priorAttemptId), 'CLAIM_RECHECK_REQUIRED', now());
        }
      }
      if (!signal.aborted) handoff(row, successorId);
    } catch {
      if (signal.aborted) return;
      row = get(key.taskId, key.priorAttemptId);
      if (row?.state === 'pending') hold(row, 'HANDOFF_OR_EVIDENCE_UNKNOWN', now());
    }
  }

  let running = false;
  let timer = null;
  let controller = null;
  let pumping = null;
  function schedule() {
    if (timer !== null) { timers.clearTimeout(timer); timer = null; }
    if (!running || pumping) return;
    const next = sql.earliest.get().nextAtMs;
    if (next === null) return;
    const delay = Math.max(0, Math.min(next - now(), pollIntervalMs, MAX_TIMER));
    timer = timers.setTimeout(() => { timer = null; void runDue(); }, delay);
  }
  function runDue() {
    if (!running) return Promise.resolve();
    if (pumping) return pumping;
    const signal = controller.signal;
    pumping = (async () => {
      for (const key of sql.due.all(now())) {
        if (signal.aborted) break;
        await processOne(key, signal);
      }
    })().finally(() => { pumping = null; schedule(); });
    return pumping;
  }
  return {
    request({taskId, priorAttemptId}) {
      identity(taskId, priorAttemptId);
      const at = now();
      if (at > MAX_TIME - maxLifetimeMs) throw new TypeError('Invalid recovery deadline.');
      sql.add.run(taskId, priorAttemptId, at, at + maxLifetimeMs, at);
      schedule();
      return get(taskId, priorAttemptId);
    },
    get({taskId, priorAttemptId}) { return get(taskId, priorAttemptId); },
    start() {
      if (!running) { running = true; controller = new AbortController(); schedule(); }
    },
    runDue,
    async stop() {
      running = false;
      if (timer !== null) { timers.clearTimeout(timer); timer = null; }
      controller?.abort();
      if (pumping) await pumping;
    },
    cancel({taskId, priorAttemptId}) {
      identity(taskId, priorAttemptId);
      const result = tx(() => {
        const row = get(taskId, priorAttemptId);
        if (!row) return {state: 'not-found'};
        if (row.state === 'cancelled') return {state: 'cancelled'};
        if (row.state === 'enqueued') {
          const job = sync(queue.getInTransaction({db, id: row.successorId}));
          if (!job || job.id !== row.successorId || job.taskId !== taskId) return {state: 'unknown'};
          if (job.state !== 'queued' && job.state !== 'cancelled') return {state: 'too-late', queueState: job.state};
          const stopped = job.state === 'cancelled' ? job : sync(queue.cancelQueuedInTransaction({db, id: row.successorId}));
          const verified = sync(queue.getInTransaction({db, id: row.successorId}));
          if (!stopped || stopped.id !== row.successorId || stopped.state !== 'cancelled' ||
              !verified || verified.id !== row.successorId || verified.taskId !== taskId || verified.state !== 'cancelled') {
            throw new Error('Queue cancellation readback failed.');
          }
        }
        sql.cancel.run(now(), taskId, priorAttemptId);
        return {state: 'cancelled'};
      });
      if (result.state === 'cancelled') claims.cancel(taskId, priorAttemptId, now());
      schedule();
      return result;
    },
  };
}
