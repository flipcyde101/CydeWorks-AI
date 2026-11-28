import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {codexSubscriptionScopeDigest} from './native-subscription-dispatch.mjs';

const HEX = /^[a-f0-9]{64}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_AGE = 300_000;
const RECHECK = 30_000;
const MAX_TIME = 8_640_000_000_000_000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reject = (status, message) => { throw Object.assign(Error(message), {status}); };

// Internal only. Missing windows and reset times never become invented capacity.
export function assessNativeCapacity(result, now) {
  if (!result || result.teardown !== 'process-exit-verified' || !HEX.test(result.accountBinding ?? '') ||
      !Number.isSafeInteger(now)) return {state:'unavailable', recheckAtMs:null};
  const quota = result.quota;
  if (!quota || !Number.isSafeInteger(quota.observedAtMs) || quota.observedAtMs > now ||
      now - quota.observedAtMs >= MAX_AGE || !Array.isArray(quota.windows) ||
      quota.windows.length < 1 || quota.windows.length > 2) {
    return result.reason === 'rate-limit' || result.rateLimit?.observed === true
      ? {state:'limited', recheckAtMs:now + RECHECK} : {state:'unavailable', recheckAtMs:null};
  }
  const names = new Set();
  for (const row of quota.windows) {
    if (!row || !['five-hour','weekly'].includes(row.window) || names.has(row.window) ||
        !Number.isFinite(row.remainingPercent) || row.remainingPercent < 0 || row.remainingPercent > 100 ||
        !(row.resetAtMs === null || Number.isSafeInteger(row.resetAtMs) && row.resetAtMs > now && row.resetAtMs <= MAX_TIME))
      return {state:'unavailable', recheckAtMs:null};
    names.add(row.window);
  }
  const blocked = quota.windows.filter(row => row.remainingPercent === 0);
  if (blocked.length || result.reason === 'rate-limit' || result.rateLimit?.observed === true ||
      result.reason === 'quota-exhausted') {
    const known = blocked.length && blocked.every(row => row.resetAtMs !== null);
    return {state:'limited', recheckAtMs:known ? Math.max(...blocked.map(row=>row.resetAtMs)) : now + RECHECK};
  }
  return result.status === 'ready' ? {state:'ready', recheckAtMs:null} : {state:'unavailable', recheckAtMs:null};
}

export function automaticFingerprint(taskId, input) {
  return digest(['native-automatic-v1',taskId,input.requestId,input.version,input.sourceHash,
    input.policyVersion,input.model,input.scopeDigest,input.accountBinding,input.requestedModel??null,
    input.target??'subscription',input.local??null,input.nativeRecheckAtMs??null]);
}

export function holdsLegacyRecovery(queue,db,jobId,automatic) {
  return queue.hasRecoveryBinding?.(jobId)===true ||
    !!db.prepare('SELECT 1 AS found FROM workstation_queue_recovery_bindings WHERE job_id=?').get(jobId);
}

export function openNativeAutomatic(db, {queue, policy, clock=Date.now} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_automatic_host (id INTEGER PRIMARY KEY CHECK(id=1), binding_key TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS native_automatic_policy (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, account_binding TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS native_automatic_waits (
      job_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, task_version TEXT NOT NULL,
      recheck_at_ms INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('waiting','successor','cancelled','held')),
      successor_id TEXT UNIQUE
    ) STRICT;`);
  db.prepare('INSERT OR IGNORE INTO native_automatic_host VALUES (1,?)').run(randomBytes(32).toString('hex'));
  const key = db.prepare('SELECT binding_key FROM native_automatic_host WHERE id=1').get()?.binding_key;
  if (!HEX.test(key ?? '')) throw Error('Native account binding is unavailable.');
  const binding = db.prepare('SELECT version,account_binding AS accountBinding FROM native_automatic_policy WHERE id=1');
  const putBinding = db.prepare(`INSERT INTO native_automatic_policy VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET version=excluded.version,account_binding=excluded.account_binding`);
  const getWait = db.prepare('SELECT * FROM native_automatic_waits WHERE job_id=?');
  const due = db.prepare("SELECT * FROM native_automatic_waits WHERE state='waiting' ORDER BY recheck_at_ms,job_id LIMIT 1");
  const waitingTask = db.prepare("SELECT job_id FROM native_automatic_waits WHERE task_id=? AND state='waiting' LIMIT 1");
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  function currentBinding() {
    const saved=policy.get(), bound=binding.get();
    return saved.enabled && saved.allowedRoutes.includes('codex-subscription') && bound?.version===saved.version &&
      HEX.test(bound.accountBinding ?? '') ? {policy:saved,accountBinding:bound.accountBinding} : null;
  }
  function validate(task,input) {
    const bound=currentBinding();
    return !!bound && bound.policy.version===input.policyVersion && bound.accountBinding===input.accountBinding &&
      (input.target!=='local' || bound.policy.mode==='switch-provider' && bound.policy.allowedRoutes.includes('local')) &&
      (input.target===undefined || input.target==='subscription' || input.target==='local') &&
      task && String(task.version)===String(input.version) && task.sourceHash===input.sourceHash &&
      codexSubscriptionScopeDigest(task,input.model)===input.scopeDigest;
  }
  function canSwitch(task,input) {
    const bound=currentBinding();
    return validate(task,input) && bound.policy.mode==='switch-provider' && bound.policy.allowedRoutes.includes('local');
  }
  return {
    accountBindingKey:Buffer.from(key,'hex'),
    savePolicy(input,evidence) {
      return tx(()=>{
        const needsAccount=input?.enabled===true && Array.isArray(input.allowedRoutes) && input.allowedRoutes.includes('codex-subscription');
        if (needsAccount && (!HEX.test(evidence?.accountBinding ?? '') || evidence.teardown!=='process-exit-verified'))
          reject(409,'Refresh the signed-in subscription before saving this policy.');
        const saved=policy.save(input);
        putBinding.run(saved.version,needsAccount?evidence.accountBinding:null);
        return saved;
      });
    },
    makeInput(task,data,evidence=null) {
      if (!data || !['policyVersion,requestId,sourceHash,version','model,policyVersion,requestId,sourceHash,version']
          .includes(Object.keys(data).sort().join(',')) ||
          !Number.isSafeInteger(data.policyVersion) || (data.model!==undefined && !MODEL.test(data.model)) ||
          !UUID.test(data.requestId ?? '') || !Number.isSafeInteger(data.version) || data.version<0 || !HEX.test(data.sourceHash ?? ''))
        reject(400,'Use a valid automatic Work submission.');
      const previous=queue.get(data.requestId);
      if (previous) {
        const prior=queue.dispatchInput(data.requestId);
        if (!prior?.automatic || previous.taskId!==task.id ||
            ['requestId','version','sourceHash','policyVersion'].some(key=>prior[key]!==data[key]) ||
            (prior.requestedModel??(Object.hasOwn(prior,'requestedModel')?null:prior.model))!==(data.model??null))
          reject(409,'This queue request belongs to different work.');
        return prior;
      }
      const bound=currentBinding();
      if (!bound || bound.policy.version!==data.policyVersion) reject(409,'The saved automatic policy is unavailable or changed.');
      if(evidence?.accountBinding!==bound.accountBinding || evidence.teardown!=='process-exit-verified')
        reject(409,'The current subscription account could not be verified.');
      const inventory=evidence.modelInventory;
      if(!inventory || !Array.isArray(inventory.models) || inventory.models.some(model=>!MODEL.test(model)))
        reject(409,'The provider model inventory is unavailable. Refresh and try again.');
      const model=data.model??inventory.defaultModel;
      if(!MODEL.test(model??'') || !inventory.models.includes(model))
        reject(409,data.model?'The requested model is not in the provider inventory.':
          'The provider did not report one usable default model. Enter a supported model override.');
      const scopeDigest=codexSubscriptionScopeDigest(task,model);
      if (data.version!==task.version || data.sourceHash!==task.sourceHash || !scopeDigest)
        reject(409,'The task scope changed or is unsupported.');
      return {...data,model,requestedModel:data.model??null,automatic:true,scopeDigest,accountBinding:bound.accountBinding};
    },
    validate,canSwitch,
    waitingForTask(taskId) { return !!waitingTask.get(taskId); },
    nextWait() { return due.get() ?? null; },
    defer(job,input,taskVersion,recheckAtMs,saveTask=null) {
      return tx(()=>{
        const changed=db.prepare(`UPDATE workstation_queue_jobs SET state='held',reason='quota_wait',active_slot=NULL,updated_at_ms=?
          WHERE id=? AND state='dispatching' AND claim_id=?`).run(clock(),job.id,job.claimId);
        if (changed.changes!==1) return false;
        if(saveTask)saveTask();
        db.prepare(`INSERT INTO native_automatic_waits VALUES (?,?,?,?, 'waiting',NULL)
          ON CONFLICT(job_id) DO NOTHING`).run(job.id,job.taskId,String(taskVersion),recheckAtMs);
        return true;
      });
    },
    stopWait(id) {
      return tx(()=>{
        const changed=db.prepare("UPDATE native_automatic_waits SET state='cancelled' WHERE job_id=? AND state='waiting'").run(id);
        if (!changed.changes) return null;
        db.prepare("UPDATE workstation_queue_jobs SET state='cancelled',reason='stopped',updated_at_ms=? WHERE id=? AND state='held' AND reason='quota_wait'")
          .run(clock(),id);
        return queue.get(id);
      });
    },
    updateWait(id,state,recheckAtMs=null) {
      if (state==='waiting') db.prepare("UPDATE native_automatic_waits SET recheck_at_ms=? WHERE job_id=? AND state='waiting'").run(recheckAtMs,id);
      else tx(()=>{
        const changed=db.prepare("UPDATE native_automatic_waits SET state='held' WHERE job_id=? AND state='waiting'").run(id);
        if(changed.changes) db.prepare("UPDATE workstation_queue_jobs SET reason=?,updated_at_ms=? WHERE id=? AND state='held' AND reason='quota_wait'")
          .run(state,clock(),id);
      });
    },
    switchSuccessor(job,task,input,local,taskVersion,recheckAtMs,saveTask=null) {
      return tx(()=>{
        if(!canSwitch(task,{...input,version:task.version}) || !local || local.engine!=='ollama' ||
            local.backend!=='ollama' || typeof local.model!=='string' || !local.model || local.model.length>100 ||
            !HEX.test(local.modelDigest??'') || !HEX.test(local.routeRevision??'') ||
            !Number.isSafeInteger(local.observedAtMs) || local.observedAtMs>clock() || clock()-local.observedAtMs>=30_000 ||
            !Number.isSafeInteger(recheckAtMs) ||
            db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_jobs').get().n>=500) return null;
        const changed=db.prepare(`UPDATE workstation_queue_jobs SET state='held',reason='quota_switched',active_slot=NULL,updated_at_ms=?
          WHERE id=? AND state='dispatching' AND claim_id=?`).run(clock(),job.id,job.claimId);
        if(changed.changes!==1)return null;
        if(saveTask)saveTask();
        const next={...input,requestId:randomUUID(),version:taskVersion,target:'local',local,nativeRecheckAtMs:recheckAtMs};
        db.prepare(`INSERT INTO workstation_queue_jobs
          (id,task_id,task_version,route_id,link_id,state,updated_at_ms,dispatch_input) VALUES (?,?,?,?,?,'queued',?,?)`)
          .run(next.requestId,task.id,String(taskVersion),automaticFingerprint(task.id,next),job.linkId,clock(),JSON.stringify(next));
        db.prepare("INSERT INTO native_automatic_waits VALUES (?,?,?,?, 'successor',?)")
          .run(job.id,task.id,String(taskVersion),recheckAtMs,next.requestId);
        return next.requestId;
      });
    },
    successor(wait,task,input) {
      return tx(()=>{
        const current=getWait.get(wait.job_id), previous=queue.get(wait.job_id);
        if (!current || current.state!=='waiting' || previous?.state!=='held' || previous.reason!=='quota_wait' ||
            !validate(task,{...input,version:Number(current.task_version)})) return null;
        if (db.prepare('SELECT COUNT(*) AS n FROM workstation_queue_jobs').get().n>=500) return null;
        const {local,nativeRecheckAtMs,...original}=input;
        const next={...original,requestId:randomUUID(),version:Number(current.task_version),target:'subscription'};
        db.prepare(`INSERT INTO workstation_queue_jobs
          (id,task_id,task_version,route_id,link_id,state,updated_at_ms,dispatch_input) VALUES (?,?,?,?,?,'queued',?,?)`)
          .run(next.requestId,task.id,String(next.version),automaticFingerprint(task.id,next),previous.linkId,clock(),JSON.stringify(next));
        db.prepare("UPDATE native_automatic_waits SET state='successor',successor_id=? WHERE job_id=? AND state='waiting'")
          .run(next.requestId,wait.job_id);
        return next.requestId;
      });
    },
  };
}
