import {readFileSync,writeFileSync} from 'node:fs';
import {claimRun,digest,publishTerminalCheckpoint,reconcileClaim} from './runner-lifecycle.mjs';
import {openClaimRegistry} from './durable-request-claims.mjs';
import {buildScope,FIXED_CASES,isVerifiedPatch,validatePatchAllowlist} from './verified-patch.mjs';
import {modelName} from './owned-qwen.mjs';
import {LOCAL_QWEN_PROFILE} from './opencode-stop-wsl.mjs';

function storeOnce(path, value) {
  writeFileSync(path,JSON.stringify(value),{flag:'wx',mode:0o600,flush:true});
}

// A replacement controller can read its own anchor after the entire old host exits.
export function readFixtureCheckpoint(journalPath, nonce) {
  for (const stage of ['model-intent','owned']) {
    try {
      const checkpoint=JSON.parse(readFileSync(journalPath+'.'+stage,'utf8'));
      if (checkpoint.nonce!==nonce) return null;
      const state=reconcileClaim(journalPath,checkpoint);
      return state.bound && state.rows[checkpoint.sequence]?.state===stage ? checkpoint : null;
    } catch(error) { if(error.code!=='ENOENT') return null; }
  }
  return null;
}

function stableRoute({modelSha256,serverSha256,workerSha256}) {
  const identity={modelSha256,serverSha256,workerSha256};
  if (!Object.values(identity).every(value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)))
    throw Error('Pinned fixture binaries are required.');
  return identity;
}

function replayResult(journalPath, reservation, verification, layout) {
  const checkpoint=readFixtureCheckpoint(journalPath,reservation.claim.nonce);
  const state=checkpoint?reconcileClaim(journalPath,checkpoint):null;
  const startedAt=state?.rows?.find(row=>row.state==='timing')?.startedAt;
  let result=null,terminal=null,interrupted=null;
  if(state?.bound && reservation.claim.state==='completed') {
    try {
      const prepared=state.rows.at(-1);
      const saved=JSON.parse(readFileSync(journalPath+'.result','utf8'));
      const {checked,patch}=saved;
      if (prepared.state==='result-prepared' && prepared.artifactDigest===digest(saved) &&
          checked.claimId===checkpoint.id && checked.scopeHash===verification.scopeHash &&
          checked.verification.invocationNonce===checkpoint.nonce &&
          validatePatchAllowlist(patch,layout)===reservation.claim.resultHash &&
          checked.patchSha256===reservation.claim.resultHash) {
        result=saved;
        terminal={cleanup:'verified',modelOutcome:'settled',finishedAt:prepared.finishedAt??null};
      }
    } catch { /* Unreadable artifacts keep the result held. */ }
  }
  if(state?.bound && reservation.claim.state==='worker-recorded') {
    for(const outcome of ['stopped','failed'])try {
      const anchor=JSON.parse(readFileSync(journalPath+'.'+outcome,'utf8'));
      const proof=reconcileClaim(journalPath,anchor);
      const last=proof.rows?.at(-1);
      const beforeModel=last?.modelOutcome==='not-dispatched'&&!proof.rows?.some(row=>row.state==='model-intent');
      const intent=proof.rows?.find(row=>row.state==='model-intent');
      const settled=last?.modelOutcome==='settled'&&intent&&intent.promptDigest===proof.rows[0].scope.promptDigest&&
        proof.rows.some(row=>row.state==='proposal'&&row.sequence>intent.sequence&&row.sequence<last.sequence);
      const stopped=outcome==='stopped';
      if(proof.bound && anchor.id===checkpoint.id && anchor.nonce===checkpoint.nonce &&
          anchor.sequence===last.sequence && last.state==='interrupted' && last.operatorStop===stopped &&
          last.cleanup==='verified' && (settled||(stopped&&(last.modelOutcome==='unknown'||beforeModel))) &&
          Number.isSafeInteger(last.finishedAt) && last.finishedAt>=startedAt){
        terminal={cleanup:'verified',modelOutcome:last.modelOutcome,finishedAt:last.finishedAt,
          ...(beforeModel||settled?{receiptId:anchor.id}:{})};
        interrupted=outcome;
        break;
      }
    } catch { /* Without the bound terminal anchor, that outcome remains held. */ }
  }
  const recovery=reservation.claim.state==='completed' && !result
    ? {resolution:'unresolved',redispatchAllowed:false,automaticAction:'none',hold:'artifact-unavailable'}
    : reservation.recovery;
  return {existing:true,dispatchAuthorized:false,claim:reservation.claim,recovery,
    outcome:result?'completed':interrupted??'held',checkpointBound:Boolean(checkpoint),result,terminal,
    startedAt:Number.isSafeInteger(startedAt)?startedAt:null};
}

function fixtureScope({requestId,snapshot,route,baseRevision}) {
  const verification=buildScope({baseRevision,baseFileDigests:snapshot.fileDigests,cases:FIXED_CASES});
  return {requestId,model:modelName,profile:LOCAL_QWEN_PROFILE,fileDigests:snapshot.fileDigests,
    promptDigest:snapshot.promptDigest,route:stableRoute(route.identity),verification};
}

// Viewing a task must never reserve, launch or resume an attempt.
export function inspectOwnedFixture(input) {
  const scope=fixtureScope(input);
  const registry=openClaimRegistry(input.registryPath);
  try {
    const prior=registry.inspect({requestId:input.requestId,scope});
    return prior.found ? replayResult(input.journalPath,prior,scope.verification,input.layout) : null;
  } finally {registry.close();}
}

// Exclusive journal creation also fences uncertain storage.
export function reserveOwnedFixture({registryPath,journalPath,requestId,snapshot,route,baseRevision,layout}) {
  const scope=fixtureScope({requestId,snapshot,route,baseRevision});
  const {verification}=scope;
  const registry=openClaimRegistry(registryPath);
  const base={requestId,scope};
  let journal;
  try {
    let reservation;
    try {reservation=registry.reserve(base);}
    catch(error) {
      // A preview claim from the earlier format included the model's transient PID and port.
      if (error.code!=='SCOPE_MISMATCH') throw error;
      const old=reconcileClaim(journalPath).rows?.[0]?.scope;
      if (!old?.route?.pid || digest({...old,route:stableRoute(old.route)})!==digest(scope)) throw error;
      reservation=registry.reserve({requestId,scope:old});
    }
    if(reservation.outcome==='existing') {
      registry.close();
      return replayResult(journalPath,reservation,verification,layout);
    }
    const owner={...base,ownerToken:reservation.ownerToken};
    journal=claimRun(journalPath,scope);
    const {nonce}=registry.recordDispatchIntent(owner);
    journal.beginDispatch(nonce);
    const startedAt=Date.now();
    journal.append({state:'timing',startedAt});
    let modelIntent=false;
    const anchoredJournal={...journal,beginModelIntent(promptDigest) {
      modelIntent=true;
      journal.beginModelIntent(promptDigest);
      storeOnce(journalPath+'.model-intent',journal.checkpoint());
    }};
    return {existing:false,journal:anchoredJournal,nonce,verification,startedAt,
      recordWorker(identity) {
        const {pid,start}=identity.init;
        if(identity.nonce!==nonce || !/^[0-9]+$/.test(String(start))) throw Error('Worker birth identity did not match.');
        registry.recordWorkerIdentity({...owner,nonce,birthIdentity:{pid,creationTime:String(start),bootId:identity.bootId}});
        const {pid:modelPid,port,birthTicks}=route.identity;
        journal.append({state:'owned',identity,modelInstance:{pid:modelPid,port,birthTicks}});
        storeOnce(journalPath+'.owned',journal.checkpoint());
      },
      recordInterruption({operatorStop,cleanup,modelSettled=false}) {
        if(typeof operatorStop!=='boolean' || typeof modelSettled!=='boolean'||(modelSettled&&!modelIntent)||
            !['verified','unknown'].includes(cleanup))throw Error('Invalid interruption evidence.');
        const modelOutcome=modelSettled?'settled':modelIntent?'unknown':'not-dispatched';
        journal.append({state:'interrupted',operatorStop,cleanup,modelOutcome,finishedAt:Date.now()});
        if(cleanup==='verified'&&(operatorStop||modelSettled)){
          const suffix=operatorStop?'.stopped':'.failed';
          publishTerminalCheckpoint(journalPath+suffix,journal.checkpoint());
        }
      },
      publish(checked,signal,patch) {
        signal.throwIfAborted();
        if(!isVerifiedPatch(checked) || checked.claimId!==journal.id || checked.scopeHash!==verification.scopeHash ||
            checked.verification?.invocationNonce!==nonce || checked.verification.passedCases!==FIXED_CASES.length ||
            !checked.verification.provenanceAuthenticated || !checked.baseUnchanged)
          throw Error('Verified result does not belong to this request.');
        if (validatePatchAllowlist(patch,layout)!==checked.patchSha256) throw Error('Checked patch bytes changed.');
        const result={checked,patch};
        storeOnce(journalPath+'.result',result);
        signal.throwIfAborted();
        journal.append({state:'result-prepared',artifactDigest:digest(result),patchSha256:checked.patchSha256,finishedAt:Date.now()});
        signal.throwIfAborted();
        // The database commit is the point at which readers may retrieve the prepared artifact.
        return registry.recordHostCompletion({...owner,hostEvidence:{authority:'host',cleanup:'verified',inference:'settled',resultHash:checked.patchSha256}});
      },
      close() { try {journal.close();} finally {registry.close();} },
    };
  } catch(error) { try {journal?.close();} finally {registry.close();} throw error; }
}
