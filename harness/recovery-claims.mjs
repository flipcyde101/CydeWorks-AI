import {randomUUID} from 'node:crypto';
import {decideQuotaRecovery} from './subscription-quota-recovery.mjs';

const attemptId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function checkIds(taskId, priorAttemptId) {
  if (![taskId, priorAttemptId].every(id => typeof id === 'string' && attemptId.test(id))) {
    throw new TypeError('Invalid recovery identity.');
  }
}

// The caller supplies its durable workspace database and current trusted evidence.
// A claim grants one launch to the winning caller. After an uncertain launch, a
// reopened journal can report the claim but cannot give another caller that right.
export function openRecoveryClaims(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS recovery_successors (
    task_id TEXT NOT NULL,
    prior_attempt_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('claimed', 'cancelled')),
    successor_id TEXT UNIQUE,
    decision_digest TEXT,
    route_id TEXT,
    recorded_at_ms INTEGER NOT NULL,
    PRIMARY KEY (task_id, prior_attempt_id),
    CHECK ((state = 'claimed' AND successor_id IS NOT NULL AND decision_digest IS NOT NULL AND route_id IS NOT NULL)
      OR (state = 'cancelled' AND successor_id IS NULL AND decision_digest IS NULL AND route_id IS NULL))
  ) STRICT`);
  const read = db.prepare(`SELECT state, successor_id AS successorId, decision_digest AS decisionDigest,
    route_id AS routeId, recorded_at_ms AS recordedAtMs FROM recovery_successors
    WHERE task_id = ? AND prior_attempt_id = ?`);
  const claim = db.prepare(`INSERT INTO recovery_successors VALUES (?, ?, 'claimed', ?, ?, ?, ?)
    ON CONFLICT (task_id, prior_attempt_id) DO NOTHING`);
  const cancel = db.prepare(`INSERT INTO recovery_successors VALUES (?, ?, 'cancelled', NULL, NULL, NULL, ?)
    ON CONFLICT (task_id, prior_attempt_id) DO NOTHING`);
  const lookup = (taskId, priorAttemptId) => read.get(taskId, priorAttemptId) ?? null;

  return {
    get(taskId, priorAttemptId) {
      checkIds(taskId, priorAttemptId);
      return lookup(taskId, priorAttemptId);
    },
    claim(input) {
      const result = decideQuotaRecovery(input);
      if (result.decision !== 'resume') return {state: result.decision, reason: result.reasonCodes[0], recheckAtMs: result.recheckAtMs};
      const {taskId, priorAttemptId, decisionDigest, targetRouteId} = result.claim;
      const successorId = randomUUID();
      const inserted = claim.run(taskId, priorAttemptId, successorId, decisionDigest, targetRouteId, result.evaluatedAtMs);
      const record = lookup(taskId, priorAttemptId);
      return {state: record.state, won: inserted.changes === 1, record};
    },
    cancel(taskId, priorAttemptId, nowMs) {
      checkIds(taskId, priorAttemptId);
      if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > 8_640_000_000_000_000) {
        throw new TypeError('Invalid recovery clock.');
      }
      const inserted = cancel.run(taskId, priorAttemptId, nowMs);
      const record = lookup(taskId, priorAttemptId);
      return {state: record.state, won: inserted.changes === 1, record};
    },
  };
}
