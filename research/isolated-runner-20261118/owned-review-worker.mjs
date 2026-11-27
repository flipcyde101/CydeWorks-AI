import {randomUUID} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {claimRun} from './runner-lifecycle.mjs';
import {modelName,prepareTwoFileReviewScope,requestLocalReview} from './owned-qwen.mjs';
import {isLauncherModelRoute} from './owned-model-connection.mjs';
import {digestIdentity,LOCAL_QWEN_REVIEW_PROFILE} from './opencode-stop-wsl.mjs';

const sha256=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

// Private host entry point. The caller resolves the artifact from the protected
// builder replay and supplies the owned runner and its dedicated journal folder.
export async function executeOwnedReviewer({job,artifact,host,route,journalDirectory},
  {requestReview=requestLocalReview}={}) {
  if(job?.role!=='reviewer'||typeof job.requestId!=='string'||!/^swarm-[a-f0-9]{64}$/.test(job.requestId)||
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
  const journal=claimRun(join(journalDirectory,requestId+'.review.jsonl'),{
    requestId,scopeHash,artifactHash:scope.artifactHash,promptDigest:scope.promptDigest,model:modelName,profile:LOCAL_QWEN_REVIEW_PROFILE,
    modelSha256:route.identity.modelSha256,workerSha256:route.identity.workerSha256,serverSha256:route.identity.serverSha256,
  });
  const nonce=randomUUID();
  const receipt={requestId,role:'reviewer',scopeHash,receiptId:journal.id};
  let worker,workerCleanup='unknown',modelOutcome='not-dispatched',proposal,intent=false,releaseMismatch=false;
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
      proposal=await requestReview({host,identity:worker,route,patch,artifactHash,layout,signal,claim,authorize});
    } catch {
      // The filesystem claim is retained even when work or publication is uncertain.
    } finally {
      if(worker) {
        try {if((await host.stopAndVerify(worker)).cleanup==='verified'&&!releaseMismatch)workerCleanup='verified';}
        catch { /* An unconfirmed exit must hold the worker slot. */ }
      }
    }
    const cleanup=workerCleanup==='verified'&&modelOutcome!=='unknown'?'verified':'unknown';
    if(cleanup==='verified'&&!signal.aborted&&modelOutcome==='settled'&&proposal?.reviewedArtifactHash===scope.artifactHash&&
       sha256(proposal.opinionHash)&&['looks-correct','needs-review'].includes(proposal.opinion?.verdict)&&
       proposal.receipt?.state==='settled'&&proposal.receipt.dispatched===1&&proposal.receipt.completed===1) {
      const artifactHash=proposal.opinionHash;
      journal.append({state:'review-completed',cleanup,workerCleanup,modelOutcome,reviewedArtifactHash:scope.artifactHash,
        opinionHash:artifactHash,verdict:proposal.opinion.verdict});
      return {...receipt,cleanup,outcome:'passed',artifactHash,reviewedArtifactHash:scope.artifactHash};
    }
    const outcome=cleanup!=='verified'?'unknown':signal.aborted?'stopped':'failed';
    journal.append({state:'review-interrupted',cleanup,workerCleanup,modelOutcome,outcome});
    return {...receipt,cleanup,outcome};
  } finally {journal.close();}
}
