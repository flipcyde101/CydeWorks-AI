import {createHash, randomUUID} from 'node:crypto';
import {decideQuotaRecovery} from './subscription-quota-recovery.mjs';

const attemptId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function checkIds(taskId, priorAttemptId) {
  if (![taskId, priorAttemptId].every(id => typeof id === 'string' && attemptId.test(id))) {
    throw new TypeError('Invalid recovery identity.');
  }
}

function dispatchBinding({claim, successor}) {
  return createHash('sha256').update(JSON.stringify([
    claim.version, claim.claimKey, claim.policyRevisionDigest, claim.checkpointDigest,
    claim.mode, claim.resumeFrom, claim.failedRouteId, claim.failedBindingKey,
    successor.routeId, successor.accountId, successor.poolId, successor.bindingKey,
    successor.billingType, successor.boundary,
  ])).digest('hex');
}

// The caller supplies its durable workspace database and current trusted evidence.
// A claim reserves the successor. Only a committed transition to dispatching
// grants launch. Once dispatching, the runner must reconcile an uncertain result.
export function openRecoveryClaims(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS recovery_successors (
    task_id TEXT NOT NULL,
    prior_attempt_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('claimed', 'dispatching', 'cancelled')),
    successor_id TEXT UNIQUE,
    decision_digest TEXT,
    dispatch_binding TEXT,
    route_id TEXT,
    recorded_at_ms INTEGER NOT NULL,
    PRIMARY KEY (task_id, prior_attempt_id),
    CHECK ((successor_id IS NOT NULL AND decision_digest IS NOT NULL AND dispatch_binding IS NOT NULL AND route_id IS NOT NULL)
      OR (state = 'cancelled' AND successor_id IS NULL AND decision_digest IS NULL AND dispatch_binding IS NULL AND route_id IS NULL))
  ) STRICT`);
  const read = db.prepare(`SELECT state, successor_id AS successorId, decision_digest AS decisionDigest,
    route_id AS routeId, recorded_at_ms AS recordedAtMs FROM recovery_successors
    WHERE task_id = ? AND prior_attempt_id = ?`);
  const claim = db.prepare(`INSERT INTO recovery_successors VALUES (?, ?, 'claimed', ?, ?, ?, ?, ?)
    ON CONFLICT (task_id, prior_attempt_id) DO NOTHING`);
  const dispatch = db.prepare(`UPDATE recovery_successors SET state = 'dispatching', recorded_at_ms = ?, decision_digest = ?
    WHERE task_id = ? AND prior_attempt_id = ? AND state = 'claimed' AND successor_id = ? AND dispatch_binding = ?`);
  const cancel = db.prepare(`INSERT INTO recovery_successors VALUES (?, ?, 'cancelled', NULL, NULL, NULL, NULL, ?)
    ON CONFLICT (task_id, prior_attempt_id) DO UPDATE SET state = 'cancelled', recorded_at_ms = excluded.recorded_at_ms
    WHERE recovery_successors.state = 'claimed'`);
  const lookup = (taskId, priorAttemptId) => read.get(taskId, priorAttemptId) ?? null;
  function commit(write) {
    // BEGIN outside the catch prevents touching a transaction owned by the caller.
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const waiting = result => ({state: result.decision, reason: result.reasonCodes[0], recheckAtMs: result.recheckAtMs});

  return {
    get(taskId, priorAttemptId) {
      checkIds(taskId, priorAttemptId);
      return lookup(taskId, priorAttemptId);
    },
    claim(input) {
      const result = decideQuotaRecovery(input);
      if (result.decision !== 'resume') return waiting(result);
      const {taskId, priorAttemptId, decisionDigest, targetRouteId} = result.claim;
      return commit(() => {
        const inserted = claim.run(taskId, priorAttemptId, randomUUID(), decisionDigest, dispatchBinding(result), targetRouteId, result.evaluatedAtMs);
        const record = lookup(taskId, priorAttemptId);
        return {state: record.state, won: inserted.changes === 1, record};
      });
    },
    beginDispatch(input, successorId) {
      if (typeof successorId !== 'string' || !attemptId.test(successorId)) throw new TypeError('Invalid recovery identity.');
      const result = decideQuotaRecovery(input);
      if (result.decision !== 'resume') return waiting(result);
      const {taskId, priorAttemptId, decisionDigest} = result.claim;
      return commit(() => {
        const transitioned = dispatch.run(result.evaluatedAtMs, decisionDigest, taskId, priorAttemptId, successorId, dispatchBinding(result));
        const record = lookup(taskId, priorAttemptId);
        return {state: record?.state ?? 'unclaimed', won: transitioned.changes === 1, record};
      });
    },
    cancel(taskId, priorAttemptId, nowMs) {
      checkIds(taskId, priorAttemptId);
      if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > 8_640_000_000_000_000) {
        throw new TypeError('Invalid recovery clock.');
      }
      return commit(() => {
        const inserted = cancel.run(taskId, priorAttemptId, nowMs);
        const record = lookup(taskId, priorAttemptId);
        return {state: record.state, won: inserted.changes === 1, record};
      });
    },
  };
}
