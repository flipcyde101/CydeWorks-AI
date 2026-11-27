import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {claimRun,digest,publishTerminalCheckpoint,reconcileClaimText} from './runner-lifecycle.mjs';
import {modelName,prepareTwoFileReviewScope,requestLocalReview} from './owned-qwen.mjs';
import {isLauncherModelRoute} from './owned-model-connection.mjs';
import {digestIdentity,LOCAL_QWEN_REVIEW_PROFILE,validateOwnedIdentity} from './opencode-stop-wsl.mjs';

const sha256=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const requestPattern=/^swarm-[a-f0-9]{64}$/;
const workerJournal=(directory,id)=>join(directory,id+'.review.jsonl');
const sameFile=(left,right)=>left.dev===right.dev&&left.ino===right.ino&&left.size===right.size&&
  left.mtimeNs===right.mtimeNs&&left.ctimeNs===right.ctimeNs;

function readSnapshot(path,maximum) {
  const before=lstatSync(path,{bigint:true});
  if(!before.isFile()||before.size<1n||before.size>BigInt(maximum))throw Error('Invalid review snapshot.');
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const opened=fstatSync(fd,{bigint:true});
    if(!opened.isFile()||!sameFile(before,opened))throw Error('The review snapshot changed.');
    const bytes=Buffer.alloc(maximum+1);
    let used=0;
    while(used<bytes.length) {
      const count=readSync(fd,bytes,used,bytes.length-used,used);
      if(count===0)break;
      used+=count;
    }
    if(used>maximum||BigInt(used)!==opened.size||!sameFile(opened,fstatSync(fd,{bigint:true})))
      throw Error('The review snapshot changed.');
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,used));
  } finally {closeSync(fd);}
}

function journalScope(job,scope,route) {
  const {modelSha256,workerSha256,serverSha256}=route.identity;
  return {requestId:job.requestId,scopeHash:job.scopeHash,artifactHash:scope.artifactHash,promptDigest:scope.promptDigest,
    model:modelName,profile:LOCAL_QWEN_REVIEW_PROFILE,modelSha256,workerSha256,serverSha256};
}

// Reopen only a terminal checkpoint in the host's private journal directory.
// An append without its flushed completion anchor is still an uncertain attempt.
export function readOwnedReviewerCompletion({job,artifact,route,journalDirectory}) {
  if(job?.role!=='reviewer'||typeof job.requestId!=='string'||!requestPattern.test(job.requestId)||
     !sha256(job.scopeHash)||!sha256(job.reviewedArtifactHash)||artifact?.artifactHash!==job.reviewedArtifactHash||
     job.route?.engine!=='opencode'||job.route.model!==modelName||typeof journalDirectory!=='string'||
     !isAbsolute(journalDirectory)||!isLauncherModelRoute(route))return null;
  try {
    const path=workerJournal(journalDirectory,job.requestId),anchorPath=path+'.complete';
    const anchor=JSON.parse(readSnapshot(anchorPath,2048));
    const replay=reconcileClaimText(readSnapshot(path,65536),anchor);
    if(!replay.bound||replay.rows.length!==anchor.sequence+1)return null;
    const scope=prepareTwoFileReviewScope(artifact);
    const [initial,launch,owned]=replay.rows;
    const last=replay.rows.at(-1);
    if(initial.scopeHash!==digest(journalScope(job,scope,route))||launch?.state!=='launching'||
       owned?.state!=='owned'||owned.identity?.profile!==LOCAL_QWEN_REVIEW_PROFILE||
       !validateOwnedIdentity(owned.identity,launch.nonce)||last.cleanup!=='verified'||last.workerCleanup!=='verified')return null;
    const intents=replay.rows.filter(row=>row.state==='model-intent');
    const settlements=replay.rows.filter(row=>row.state==='review-model-settlement');
    const settled=intents.length===1&&intents[0].promptDigest===scope.promptDigest&&settlements.length===1&&
      intents[0].sequence<settlements[0].sequence&&settlements[0].sequence===last.sequence-1&&
      settlements[0].modelOutcome===last.modelOutcome;
    const result={requestId:job.requestId,role:'reviewer',scopeHash:job.scopeHash,receiptId:initial.id,
      reviewedArtifactHash:scope.artifactHash,cleanup:'verified'};
    if(last.state==='review-completed'&&settled&&last.modelOutcome==='settled'&&last.reviewedArtifactHash===scope.artifactHash&&
       sha256(last.opinionHash)&&['looks-correct','needs-review'].includes(last.verdict))
      return {...result,outcome:'passed',artifactHash:last.opinionHash};
    const neverDispatched=!intents.length&&!settlements.length&&last.modelOutcome==='not-dispatched';
    if(last.state==='review-interrupted'&&last.outcome==='stopped'&&
       (neverDispatched||(settled&&['settled','not-dispatched'].includes(last.modelOutcome))))return {...result,outcome:'stopped'};
  } catch { /* Malformed or unavailable proof cannot release a worker. */ }
  return null;
}

// Private host entry point. The caller resolves the artifact from the protected
// builder replay and supplies the owned runner and its dedicated journal folder.
export async function executeOwnedReviewer({job,artifact,host,route,journalDirectory},
  {requestReview=requestLocalReview}={}) {
  if(job?.role!=='reviewer'||typeof job.requestId!=='string'||!requestPattern.test(job.requestId)||
     !sha256(job.scopeHash)||!Array.isArray(job.writes)||job.writes.length||
     job.route?.engine!=='opencode'||job.route.model!==modelName||typeof job.authorize!=='function'||
     !sha256(job.reviewedArtifactHash)||artifact?.artifactHash!==job.reviewedArtifactHash||
     host?.profile!==LOCAL_QWEN_REVIEW_PROFILE||
     typeof journalDirectory!=='string'||!isAbsolute(journalDirectory)||!isLauncherModelRoute(route))
    throw Error('The owned review scope is invalid.');
  const {signal,authorize,requestId,scopeHash}=job;
  signal.throwIfAborted();
  authorize();
  const {patch,artifactHash,layout}=artifact;
  const scope=prepareTwoFileReviewScope({patch,artifactHash,layout});
  const path=workerJournal(journalDirectory,requestId);
  const journal=claimRun(path,journalScope(job,scope,route));
  const checkpoint=()=>publishTerminalCheckpoint(path+'.complete',journal.checkpoint());
  const nonce=randomUUID();
  const receipt={requestId,role:'reviewer',scopeHash,receiptId:journal.id};
  let worker,workerCleanup='unknown',modelOutcome='not-dispatched',proposal,intent=false,releaseMismatch=false,liveWorkerStop=false;
  let stopping;
  const stopWorker=()=>{
    stopping??=(async()=>{
      try {
        const stop=await host.stopAndVerify(worker);
        if(stop.cleanup==='verified'&&!releaseMismatch){
          workerCleanup='verified';
          const live=stop.evidence?.liveStop;
          liveWorkerStop=stop.evidence?.confirmedAbsent===true&&live?.sameBoot===true&&
            live.pendingModelRequest===true&&Array.isArray(live.signalled)&&live.signalled.includes('init');
        }
      } catch { /* An unconfirmed exit must hold the worker slot. */ }
    })();
  };
  try {
    try {
      journal.beginDispatch(nonce);
      const released=await host.start({nonce,signal,record:identity=>{
        if(worker||identity?.nonce!==nonce||identity.profile!==LOCAL_QWEN_REVIEW_PROFILE)
          throw Error('The held worker identity changed.');
        worker=structuredClone(identity);
        signal.throwIfAborted();
        authorize();
        journal.append({state:'owned',identity:worker});
        signal.throwIfAborted();
        authorize();
      }});
      if(!worker||!released||digestIdentity(released)!==digestIdentity(worker)) {
        releaseMismatch=true;
        throw Error('The released worker did not match its durable identity.');
      }
      signal.throwIfAborted();
      const claim={...journal,
        beginModelIntent(promptDigest){
          modelOutcome='unknown';
          journal.beginModelIntent(promptDigest);
          intent=true;
        },
        recordModelSettlement(outcome){
          if(!intent)return;
          if(!['not-dispatched','settled','unknown'].includes(outcome))throw Error('Invalid model settlement.');
          journal.append({state:'review-model-settlement',modelOutcome:outcome});
          modelOutcome=outcome;
        },
      };
      signal.addEventListener('abort',stopWorker,{once:true});
      proposal=await requestReview({host,identity:worker,route,patch,artifactHash,layout,signal,claim,authorize});
    } catch {
      // The filesystem claim is retained even when work or publication is uncertain.
    } finally {
      signal.removeEventListener('abort',stopWorker);
      if(worker){
        stopWorker();
        await stopping;
      }
    }
    const cleanup=workerCleanup==='verified'&&modelOutcome!=='unknown'?'verified':'unknown';
    if(cleanup==='verified'&&!signal.aborted&&modelOutcome==='settled'&&proposal?.reviewedArtifactHash===scope.artifactHash&&
       sha256(proposal.opinionHash)&&['looks-correct','needs-review'].includes(proposal.opinion?.verdict)&&
       proposal.receipt?.state==='settled'&&proposal.receipt.dispatched===1&&proposal.receipt.completed===1) {
      const artifactHash=proposal.opinionHash;
      journal.append({state:'review-completed',cleanup,workerCleanup,modelOutcome,reviewedArtifactHash:scope.artifactHash,
        opinionHash:artifactHash,verdict:proposal.opinion.verdict});
      checkpoint();
      return {...receipt,cleanup,outcome:'passed',artifactHash,reviewedArtifactHash:scope.artifactHash};
    }
    const outcome=cleanup!=='verified'?'unknown':signal.aborted?'stopped':'failed';
    journal.append({state:'review-interrupted',cleanup,workerCleanup,modelOutcome,outcome,
      ...(liveWorkerStop?{liveWorkerStop:true}:{})});
    if(outcome==='stopped')checkpoint();
    return {...receipt,cleanup,outcome};
  } finally {journal.close();}
}
