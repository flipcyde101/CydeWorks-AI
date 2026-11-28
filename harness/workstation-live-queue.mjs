/*
 * Durable Work queue backend (SQLite, node:sqlite DatabaseSync handle).
 * Identity and state only: no prompts, secrets or payloads are stored.
 *
 * States: queued -> dispatching -> completed | held | failed | cancelled.
 * One global admission slot (column active_slot with a UNIQUE index, plus
 * BEGIN IMMEDIATE) covers a 'dispatching' job and an uncertain job
 * (held with reason 'interrupted_unknown'), even across connections.
 *
 * Unresolved admission semantics and documented exceptions (coordinator decides):
 * - claim() is not FIFO. The caller picks the id; no age or fairness rule exists.
 * - A job interrupted by a host restart becomes held/'interrupted_unknown' and keeps
 *   the slot. Nothing redispatches it and no new claim wins until stop(id) cancels it.
 *   stop() on it does NOT prove the provider run ended; the coordinator must verify
 *   or abort the provider first. Enqueue replay never requeues or clears it.
 * - 'held' set through settle() is coordinator asserted safe and frees the slot.
 *   There is no resume or requeue: a held job can only be cancelled, a retry needs a new id.
 * - stop() on an in-flight job changes nothing; it returns the record so the
 *   coordinator can abort the provider, then settle(..,{state:'cancelled'}).
 * - list() shows only the most recent LIST_LIMIT jobs, so an old queued job can fall
 *   outside the window (use get(id)). New ids are refused past MAX_JOBS; no pruning here.
 * - Records include claimId, so treat record access as coordinator-internal. A losing
 *   claim and a failed settle return record:null so they never echo a winning claimId.
 * - taskVersion may be a token string or a non-negative integer; it is stored and returned as a string.
 */
import {createHash,randomUUID} from 'node:crypto';
import {prepareRunSubmission} from './run-submission.mjs';
import {QUOTA_RECOVERY_CLAIM_VERSION,QUOTA_RECOVERY_CONTRACT} from './subscription-quota-recovery.mjs';

export const WORKSTATION_QUEUE_LIST_LIMIT=100;
export const WORKSTATION_QUEUE_MAX_JOBS=500;
export const WORKSTATION_QUEUE_UNCERTAIN_REASON='interrupted_unknown';

const OUTCOMES=new Set(['completed','held','failed','cancelled']);
const JOB_KEYS=['id','linkId','routeId','taskId','taskVersion'];
const TOKEN=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REASON=/^[a-z][a-z0-9_]{0,39}$/;
const DIGEST=/^[a-f0-9]{64}$/;

function fail(status,code,message) {
  throw Object.assign(new Error(message),{status,code});
}

function needToken(value,label) {
  if(typeof value!=='string'||!TOKEN.test(value))throw new TypeError(`Invalid ${label}.`);
  return value;
}

function parseJob(job) {
  if(job===null||typeof job!=='object'||Array.isArray(job))throw new TypeError('Queue job must be an object.');
  const keys=Object.keys(job).sort();
  if(keys.length!==JOB_KEYS.length||keys.some((key,i)=>key!==JOB_KEYS[i])) {
    throw new TypeError('Queue job must contain exactly id, taskId, taskVersion, routeId and linkId.');
  }
  const version=Number.isSafeInteger(job.taskVersion)&&job.taskVersion>=0?String(job.taskVersion):job.taskVersion;
  return {
    id:needToken(job.id,'job id'),
    taskId:needToken(job.taskId,'task id'),
    taskVersion:needToken(version,'task version'),
    routeId:needToken(job.routeId,'route id'),
    linkId:job.linkId===null?null:needToken(job.linkId,'link id'),
  };
}

function toRecord(row) {
  return {
    id:row.id,
    taskId:row.task_id,
    taskVersion:row.task_version,
    routeId:row.route_id,
    linkId:row.link_id,
    state:row.state,
    claimId:row.claim_id,
    reason:row.reason,
    updatedAtMs:row.updated_at_ms,
  };
}

/*
 * resolveRecoveryDispatch is an optional synchronous trusted-host callback.
 * Given {db,job,decision} inside the caller's transaction, it returns
 * {dispatchInput,binding}. binding contains the selected successor's routeId,
 * accountId, poolId, bindingKey, billingType and boundary, plus the claim's
 * policyRevisionDigest, checkpointDigest and resumeFrom. The host resolves the
 * actual route and approved run input from current authoritative state, not from
 * a client assertion. It must verify that the payload selects that exact route,
 * account, boundary and checkpoint. This adapter validates those attestations
 * and the native run submission; it does not grant approval or start a provider.
 * The requested job.routeId is the recovery catalog route. The stored native
 * queue routeId is the validated run-submission fingerprint, as for queueRun.
 *
 * recoveryAdapter methods require this same DatabaseSync handle and an active
 * caller-owned transaction. They never start, commit or roll back a transaction.
 * The ordinary enqueue and stop methods retain their existing behavior.
 */
export function openWorkstationQueue(db,{clock=Date.now,resolveRecoveryDispatch=null}={}) {
  if(!db||typeof db.exec!=='function'||typeof db.prepare!=='function') {
    throw new TypeError('Workstation queue requires a SQLite DatabaseSync handle.');
  }
  if(typeof clock!=='function')throw new TypeError('Workstation queue clock must be a function.');
  if(resolveRecoveryDispatch!==null&&typeof resolveRecoveryDispatch!=='function')
    throw new TypeError('Recovery dispatch resolver must be a function.');

  db.exec('PRAGMA busy_timeout=5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS workstation_queue_jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      task_version TEXT NOT NULL,
      route_id TEXT NOT NULL,
      link_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued','dispatching','completed','held','failed','cancelled')),
      claim_id TEXT,
      reason TEXT,
      active_slot INTEGER CHECK(active_slot IS NULL OR active_slot=1),
      updated_at_ms INTEGER NOT NULL,
      dispatch_input TEXT,
      CHECK(state<>'queued' OR claim_id IS NULL),
      CHECK(state<>'dispatching' OR (claim_id IS NOT NULL AND active_slot=1))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS workstation_queue_one_active_slot
      ON workstation_queue_jobs(active_slot);
    CREATE TABLE IF NOT EXISTS workstation_queue_recovery_bindings (
      job_id TEXT PRIMARY KEY,
      claim_key TEXT NOT NULL,
      decision_digest TEXT NOT NULL,
      binding_digest TEXT NOT NULL,
      submission_fingerprint TEXT NOT NULL
    ) STRICT;
  `);

  const sql={
    byId:db.prepare('SELECT * FROM workstation_queue_jobs WHERE id=?'),
    count:db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_jobs'),
    insert:db.prepare(`INSERT INTO workstation_queue_jobs
      (id,task_id,task_version,route_id,link_id,state,updated_at_ms,dispatch_input) VALUES (?,?,?,?,?,'queued',?,?)`),
    next:db.prepare("SELECT * FROM workstation_queue_jobs WHERE state='queued' ORDER BY seq LIMIT 1"),
    forTask:db.prepare('SELECT * FROM workstation_queue_jobs WHERE task_id=? ORDER BY seq DESC LIMIT 1'),
    slotTaken:db.prepare('SELECT 1 AS taken FROM workstation_queue_jobs WHERE active_slot=1 LIMIT 1'),
    claim:db.prepare(`UPDATE workstation_queue_jobs SET state='dispatching',claim_id=?,reason=NULL,active_slot=1,updated_at_ms=?
      WHERE id=? AND state='queued'`),
    settle:db.prepare(`UPDATE workstation_queue_jobs SET state=?,reason=?,active_slot=NULL,updated_at_ms=?
      WHERE id=? AND state='dispatching' AND claim_id=?`),
    cancel:db.prepare(`UPDATE workstation_queue_jobs SET state='cancelled',reason='stopped',active_slot=NULL,updated_at_ms=?
      WHERE id=? AND state IN ('queued','held')`),
    cancelQueued:db.prepare(`UPDATE workstation_queue_jobs SET state='cancelled',reason='stopped',active_slot=NULL,updated_at_ms=?
      WHERE id=? AND state='queued'`),
    recoveryBinding:db.prepare(`SELECT claim_key AS claimKey,decision_digest AS decisionDigest,
      binding_digest AS bindingDigest,submission_fingerprint AS submissionFingerprint
      FROM workstation_queue_recovery_bindings WHERE job_id=?`),
    insertRecoveryBinding:db.prepare(`INSERT INTO workstation_queue_recovery_bindings
      (job_id,claim_key,decision_digest,binding_digest,submission_fingerprint) VALUES (?,?,?,?,?)`),
    dispatching:db.prepare("SELECT * FROM workstation_queue_jobs WHERE state='dispatching' ORDER BY seq"),
    interrupt:db.prepare(`UPDATE workstation_queue_jobs SET state='held',reason=?,updated_at_ms=?
      WHERE id=? AND state='dispatching'`),
    releaseAttestedStop:db.prepare(`UPDATE workstation_queue_jobs
      SET state='cancelled',reason='stop_attested',active_slot=NULL,updated_at_ms=?
      WHERE id=? AND state='held' AND reason='interrupted_unknown' AND active_slot=1`),
    recent:db.prepare(`SELECT * FROM (SELECT * FROM workstation_queue_jobs ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC`),
  };

  const now=()=>{
    const ms=clock();
    if(!Number.isSafeInteger(ms)||ms<0)fail(500,'INVALID_CLOCK','Invalid queue clock value.');
    return ms;
  };

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value=fn();
      db.exec('COMMIT');
      return value;
    } catch(error) {
      try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
      throw error;
    }
  }

  const load=id=>{
    const row=sql.byId.get(id);
    return row?toRecord(row):null;
  };

  function enqueueLocked(scope,dispatch) {
    const existing=sql.byId.get(scope.id);
    if(existing) {
      const same=existing.task_id===scope.taskId&&existing.task_version===scope.taskVersion
        &&existing.route_id===scope.routeId&&existing.link_id===scope.linkId&&existing.dispatch_input===dispatch;
      if(!same)fail(409,'QUEUE_ID_CONFLICT','Job id already exists with a different scope.');
      return {created:false,record:toRecord(existing)};
    }
    if(sql.count.get().n>=WORKSTATION_QUEUE_MAX_JOBS)fail(429,'QUEUE_FULL','Workstation queue is full.');
    sql.insert.run(scope.id,scope.taskId,scope.taskVersion,scope.routeId,scope.linkId,now(),dispatch);
    return {created:true,record:load(scope.id)};
  }

  function requireRecoveryTransaction(suppliedDb) {
    if(suppliedDb!==db||db.isTransaction!==true)
      throw new TypeError('Recovery queue adapter requires the same database and an active transaction.');
  }

  function recoveryDispatchBinding(decision) {
    const {claim,successor}=decision;
    return createHash('sha256').update(JSON.stringify([
      claim.version,claim.claimKey,claim.policyRevisionDigest,claim.checkpointDigest,
      claim.mode,claim.resumeFrom,claim.failedRouteId,claim.failedBindingKey,
      successor.routeId,successor.accountId,successor.poolId,successor.bindingKey,
      successor.billingType,successor.boundary,
    ])).digest('hex');
  }

  function validateRecoveryDecision(scope,decision) {
    const claim=decision?.claim,successor=decision?.successor;
    if(decision?.contract!==QUOTA_RECOVERY_CONTRACT||decision.decision!=='resume'||
        decision.executionAuthorized!==false||decision.dispatchAuthorized!==false||decision.authorityGranted!==false||
        !claim||!successor||claim.version!==QUOTA_RECOVERY_CLAIM_VERSION||claim.taskId!==scope.taskId||
        claim.targetRouteId!==scope.routeId||successor.routeId!==scope.routeId||
        claim.targetAccountId!==successor.accountId||claim.targetPoolId!==successor.poolId||
        claim.targetBindingKey!==successor.bindingKey||claim.sameRoute!==successor.sameRoute||
        typeof successor.sameRoute!=='boolean'||successor.sameRoute!==(claim.failedRouteId===successor.routeId)||
        !['switch-provider','wait-for-reset'].includes(claim.mode)||decision.mode!==claim.mode||
        (claim.mode==='wait-for-reset')!==successor.sameRoute||
        !['replay-immutable-input','transfer-verified-checkpoint'].includes(claim.resumeFrom)||
        !['subscription','local'].includes(successor.billingType)||
        ![claim.claimKey,claim.decisionDigest,claim.policyRevisionDigest,claim.checkpointDigest]
          .every(value=>typeof value==='string'&&DIGEST.test(value))) {
      fail(409,'RECOVERY_DECISION_INVALID','Recovery decision does not match the queue job.');
    }
    let record;
    try {
      record=db.prepare(`SELECT state,successor_id AS successorId,dispatch_binding AS dispatchBinding,route_id AS routeId
        FROM recovery_successors WHERE task_id=? AND prior_attempt_id=?`).get(scope.taskId,claim.priorAttemptId);
    } catch {
      fail(409,'RECOVERY_CLAIM_UNKNOWN','Recovery claim cannot be verified.');
    }
    const binding=recoveryDispatchBinding(decision);
    if(!record||record.state!=='dispatching'||record.successorId!==scope.id||
        record.routeId!==scope.routeId||record.dispatchBinding!==binding)
      fail(409,'RECOVERY_CLAIM_UNKNOWN','Recovery claim cannot be verified.');
    return binding;
  }

  const recoveryAdapter=Object.freeze({
    getInTransaction({db:suppliedDb,id}) {
      requireRecoveryTransaction(suppliedDb);
      return load(needToken(id,'job id'));
    },
    enqueueInTransaction({db:suppliedDb,job,decision}) {
      requireRecoveryTransaction(suppliedDb);
      const scope=parseJob(job);
      const claimBinding=validateRecoveryDecision(scope,decision);
      if(!resolveRecoveryDispatch)fail(409,'RECOVERY_DISPATCH_UNAVAILABLE','Recovery dispatch input is unavailable.');
      const resolved=resolveRecoveryDispatch({db,job:{...scope},decision});
      requireRecoveryTransaction(suppliedDb);
      if(!resolved||typeof resolved!=='object'||typeof resolved.then==='function'||!resolved.binding)
        fail(409,'RECOVERY_DISPATCH_UNAVAILABLE','Recovery dispatch input is unavailable.');
      const {claim,successor}=decision;
      const expected={routeId:successor.routeId,accountId:successor.accountId,poolId:successor.poolId,
        bindingKey:successor.bindingKey,billingType:successor.billingType,boundary:successor.boundary,
        policyRevisionDigest:claim.policyRevisionDigest,checkpointDigest:claim.checkpointDigest,resumeFrom:claim.resumeFrom};
      if(Object.keys(expected).some(key=>resolved.binding[key]!==expected[key]))
        fail(409,'RECOVERY_BINDING_MISMATCH','Recovery dispatch input does not match the selected scope.');
      const dispatch=JSON.stringify(resolved.dispatchInput);
      if(typeof dispatch!=='string')fail(409,'RECOVERY_DISPATCH_UNAVAILABLE','Recovery dispatch input is unavailable.');
      const payload=JSON.parse(dispatch);
      if(!payload||typeof payload!=='object'||Array.isArray(payload))
        fail(409,'RECOVERY_DISPATCH_UNAVAILABLE','Recovery dispatch input is unavailable.');
      // The current submission contract represents local models only. A
      // fixture or subscription cannot stand in for the selected destination.
      // The server must still revalidate a recovery binding before dispatch.
      if(successor.billingType!=='local'||successor.boundary!=='local'||
          !['ollama','opencode'].includes(payload.engine)||!['ollama','llamacpp'].includes(payload.backend))
        fail(409,'RECOVERY_BINDING_MISMATCH','Recovery dispatch input does not match the selected scope.');
      const submission=prepareRunSubmission(scope.taskId,payload);
      if(!submission||submission.requestId!==scope.id||String(payload.version)!==scope.taskVersion||
          !Object.hasOwn(payload,'routeRevision'))
        fail(409,'RECOVERY_BINDING_MISMATCH','Recovery dispatch input does not match the selected scope.');
      const bindingDigest=createHash('sha256').update(JSON.stringify([
        claim.claimKey,claim.decisionDigest,claimBinding,submission.fingerprint,dispatch,
      ])).digest('hex');
      const nativeScope={...scope,routeId:submission.fingerprint};
      const existing=sql.byId.get(scope.id),previous=sql.recoveryBinding.get(scope.id);
      if((existing&&!previous)||(!existing&&previous)||(previous&&
          (previous.claimKey!==claim.claimKey||previous.decisionDigest!==claim.decisionDigest||
           previous.bindingDigest!==bindingDigest||previous.submissionFingerprint!==submission.fingerprint)))
        fail(409,'QUEUE_ID_CONFLICT','Job id already exists with a different scope.');
      // If the caller mishandles an error and commits, an orphaned binding is a
      // hold. A queue row without its recovery binding could be executed.
      if(!existing) {
        if(sql.count.get().n>=WORKSTATION_QUEUE_MAX_JOBS)fail(429,'QUEUE_FULL','Workstation queue is full.');
        sql.insertRecoveryBinding.run(scope.id,claim.claimKey,claim.decisionDigest,bindingDigest,submission.fingerprint);
      }
      const result=enqueueLocked(nativeScope,dispatch);
      return {...result,targetRouteId:scope.routeId};
    },
    cancelQueuedInTransaction({db:suppliedDb,id}) {
      requireRecoveryTransaction(suppliedDb);
      needToken(id,'job id');
      sql.cancelQueued.run(now(),id);
      return load(id);
    },
  });

  return {
    recoveryAdapter,
    hasRecoveryBinding(id) {
      return !!sql.recoveryBinding.get(needToken(id,'job id'));
    },
    /** Idempotent by job.id. Returns {created,record}. Throws code QUEUE_ID_CONFLICT (409) or QUEUE_FULL (429). */
    enqueue(job,dispatchInput=null) {
      const scope=parseJob(job);
      const dispatch=dispatchInput===null?null:JSON.stringify(dispatchInput);
      return tx(()=>enqueueLocked(scope,dispatch));
    },

    /** Most recent WORKSTATION_QUEUE_LIST_LIMIT jobs, oldest first (insertion order). */
    list() {
      return sql.recent.all(WORKSTATION_QUEUE_LIST_LIMIT).map(toRecord);
    },

    hasActiveSlot() { return !!sql.slotTaken.get(); },

    next() {
      if(sql.slotTaken.get())return null;
      const row=sql.next.get();
      return row?toRecord(row):null;
    },

    forTask(taskId) {
      const row=sql.forTask.get(needToken(taskId,'task id'));
      return row?toRecord(row):null;
    },

    dispatchInput(id) {
      const row=sql.byId.get(needToken(id,'job id'));
      return row?.dispatch_input?JSON.parse(row.dispatch_input):null;
    },

    get(id) {
      return load(needToken(id,'job id'));
    },

    /** {won:true,record} only for a queued job while the global slot is free; otherwise {won:false,record:null}. */
    claim(id) {
      needToken(id,'job id');
      return tx(()=>{
        const row=sql.byId.get(id);
        if(!row||row.state!=='queued'||sql.slotTaken.get())return {won:false,record:null};
        sql.claim.run(randomUUID(),now(),id);
        return {won:true,record:load(id)};
      });
    },

    /** Only the winning claim of a dispatching job settles. Returns {settled,record}; record is null when not settled. */
    settle(id,claimId,{state,reason=null}={}) {
      needToken(id,'job id');
      needToken(claimId,'claim id');
      if(!OUTCOMES.has(state))throw new TypeError('Invalid settle outcome.');
      if(reason!==null&&(typeof reason!=='string'||!REASON.test(reason)||reason===WORKSTATION_QUEUE_UNCERTAIN_REASON)) {
        throw new TypeError('Invalid settle reason.');
      }
      return tx(()=>{
        const changed=sql.settle.run(state,reason,now(),id,claimId).changes===1;
        return {settled:changed,record:changed?load(id):null};
      });
    },

    /** Cancels queued/held. Any other state is returned unchanged (in-flight needs provider abort, then settle). Null if unknown. */
    stop(id) {
      needToken(id,'job id');
      return tx(()=>{
        sql.cancel.run(now(),id);
        return load(id);
      });
    },

    releaseAttestedStop(id) {
      needToken(id,'job id');
      return tx(()=>{
        const job=load(id);
        if(job?.state==='cancelled'&&job.reason==='stop_attested')return job;
        return sql.releaseAttestedStop.run(now(),id).changes===1?load(id):null;
      });
    },

    /** Host boot: every dispatching job becomes held/'interrupted_unknown' and keeps the slot. Never redispatches. */
    reconcileInterrupted(classify=()=>null) {
      return tx(()=>{
        const pending=sql.dispatching.all().map(toRecord);
        const at=now();
        for(const job of pending) {
          const safe=classify(job);
          if(safe&&(safe.state==='completed'||safe.state==='held'))
            sql.settle.run(safe.state,safe.reason??null,at,job.id,job.claimId);
          else sql.interrupt.run(WORKSTATION_QUEUE_UNCERTAIN_REASON,at,job.id);
        }
        return pending.map(job=>load(job.id));
      });
    },
  };
}
