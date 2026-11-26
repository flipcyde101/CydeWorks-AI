import {createHash} from 'node:crypto';
import {existsSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {approvedTwoFileScope,requestLocalProposal} from '../research/isolated-runner-20261118/owned-qwen.mjs';
import {ownedModelRoute} from '../research/isolated-runner-20261118/owned-model-connection.mjs';
import {createOpenCodeStopWslAdapter,LOCAL_QWEN_PROFILE} from '../research/isolated-runner-20261118/opencode-stop-wsl.mjs';
import {checkOwnedProposal} from '../research/isolated-runner-20261118/owned-proposal-check.mjs';
import {applyFixturePatch,createFixtureBase,fixtureApplyStatus,fixtureReviewBranch,fixtureSourcePaths} from '../research/isolated-runner-20261118/verified-patch.mjs';
import {projectCheckedPatchReview,qualifiedTaskId} from './qualified-work.mjs';
import {openClaimRegistry} from '../research/isolated-runner-20261118/durable-request-claims.mjs';
import {inspectOwnedFixture,reserveOwnedFixture} from '../research/isolated-runner-20261118/owned-fixture-claim.mjs';
import {requireTwoFileModel} from './two-file-models.mjs';

const pins=Object.freeze({
  serverSha256:'740af7a7897cc7848cc9d8ee58e91889c10341f364c437f9b62bf4e254b4e7ac',
  workerSha256:'9ca0b9953d49997601655e54f846a3efa464f237e47c6f1b04716d0f2e64c4c2',
});
const runnerSourcePaths=Object.freeze([
  'durable-request-claims.mjs','expected-session.mjs','host-evidence-authenticator.mjs',
  'opencode-stop-guest.py','opencode-stop-wsl.mjs','owned-fixture-claim.mjs',
  'owned-model-connection.mjs','owned-proposal-check.mjs','owned-qwen.mjs','pilot.mjs',
  'protected-fixture-verifier.py','runner-lifecycle.mjs','verified-patch.mjs','fixtures/limits.py','fixtures/measurement.py',
].map(name=>'../research/isolated-runner-20261118/'+name));

const reject=(status,message)=>{throw Object.assign(Error(message),{status});};
const digest=text=>createHash('sha256').update(text).digest('hex');

export function validateTwoFileAction(action,body,scope) {
  if(action!=='start' && action!=='stop') reject(400,'Unknown two-file action.');
  const fields=action==='start'?['approved','approval','requestId']:['generation','requestId'];
  if (!body || Array.isArray(body) || typeof body!=='object' ||
      Object.keys(body).sort().join(',')!==fields.sort().join(',')) reject(400,'Use the controls for this task.');
  if (body.requestId!==scope.requestId) reject(409,'This task has changed. Reload its scope.');
  if (action==='start' && (body.approved!==true || body.approval!==scope.approval))
    reject(409,'Review and approve the current task and local route.');
  if (action==='stop' && (typeof body.generation!=='string' || !scope.generation || body.generation!==scope.generation))
    reject(409,'This attempt has changed. Refresh its status.');
}

export function createTwoFileStaging(env=process.env) {
  if(env.BFE_STAGING_RUNNER!=='qualified-qwen-two-file') return null;
  const scratch=env.TEMP,runKey=env.CYDEWORKS_PROOF_RUN;
  if(process.platform!=='win32' || env.BFE_TEST_MEMORY!=='1' || env.CYDEWORKS_OWNED_QWEN!=='1' ||
      !/^[a-f0-9]{12}$/.test(runKey) || !/^D:\\Codex\\Projects\\_scratch\\cydeworks-combined-[0-9a-f]{12}$/i.test(scratch) ||
      realpathSync.native(scratch).toLowerCase()!==scratch.toLowerCase())
    throw Error('Start this staging profile through the qualified Dell launcher.');
  const identity={pid:Number(env.CYDEWORKS_MODEL_PID),port:Number(env.CYDEWORKS_MODEL_PORT),
    birthTicks:env.CYDEWORKS_MODEL_BIRTH,workerSha256:env.CYDEWORKS_WORKER_SHA,
    modelSha256:env.CYDEWORKS_MODEL_SHA,serverSha256:env.CYDEWORKS_SERVER_SHA};
  if(Object.entries(pins).some(([key,value])=>identity[key]!==value)) throw Error('The staged runtime differs from the qualified build.');
  const model=requireTwoFileModel(identity.modelSha256);
  const snapshot=approvedTwoFileScope(),route=ownedModelRoute(identity);
  const layout=env.CYDEWORKS_FIXTURE_LAYOUT??'flat',sourcePaths=fixtureSourcePaths(layout);
  const suffix=layout==='nested'?'-nested':'';
  const prefix=join(scratch,runKey+'-browser'+suffix),baseRepoDir=prefix+'-base';
  const registryPath=prefix+'-requests.sqlite',journalPath=prefix+'.jsonl';
  const revisionFile=prefix+'.revision';
  let baseRevision;
  if(existsSync(revisionFile)) {
    baseRevision=readFileSync(revisionFile,'utf8');
    if(!/^[a-f0-9]{40}$/.test(baseRevision) || !existsSync(registryPath)) throw Error('The staging base needs recovery.');
  } else {
    baseRevision=createFixtureBase(baseRepoDir,snapshot.original,layout);
    openClaimRegistry(registryPath,{initialize:true}).close();
    writeFileSync(revisionFile,baseRevision,{flag:'wx',flush:true});
  }
  const requestId='browser-'+runKey+suffix;
  const taskId=qualifiedTaskId(requestId),decisionFile=prefix+'.review.json',recordFile=prefix+'.apply.json';
  const applyTarget={taskId,baseRepoDir,baseRevision,recordFile};
  const input={registryPath,journalPath,requestId,snapshot,route,baseRevision,layout};
  const approval=digest(JSON.stringify([requestId,snapshot.promptDigest,baseRevision,identity,LOCAL_QWEN_PROFILE]));
  const details={taskId,requestId,approval,baseRevision,request:snapshot.request,layout,
    files:Object.entries(snapshot.original).map(([name,source])=>({name:sourcePaths[name],source,sha256:snapshot.fileDigests[name]})),
    route:'OpenCode 1.18.34 / local '+model.label,modelSha256:model.sha256};
  let active=null;
  function changePhase(job,phase) {
    job.phase=phase;
    job.phaseChangedAt=Date.now();
  }
  function status() {
    if(active) return {...details,phase:active.phase,generation:active.generation,startedAt:active.startedAt,
      phaseChangedAt:active.phaseChangedAt,observedAt:Date.now()};
    const existing=inspectOwnedFixture(input);
    if(existing?.outcome==='completed') {
      const {checked,patch}=existing.result;
      const review=readReview(checked.patchSha256);
      const apply=review?.decision==='accepted'
        ? fixtureApplyStatus({...applyTarget,patchSha256:checked.patchSha256,reviewedAt:review.reviewedAt})
        : undefined;
      return {...details,phase:'completed',generation:null,patch,patchSha256:checked.patchSha256,
        ...(review?.unavailable?{reviewUnavailable:true,reason:'The saved review needs recovery.'}:{}),
        passedCases:checked.verification.passedCases,baseUnchanged:checked.baseUnchanged,
        patchReview:projectCheckedPatchReview(checked),
        startedAt:existing.startedAt,terminal:existing.terminal,decision:review?.decision??null,reviewedAt:review?.reviewedAt??null,apply};
    }
    if(existing) {
      const stopped=existing.outcome==='stopped';
      return {...details,phase:stopped?'stopped':'held',generation:null,startedAt:existing.startedAt,
        terminal:existing.terminal,reason:stopped?'Worker cleanup verified. The interrupted model outcome is unknown.':
          'Recover the existing attempt before any new work.'};
    }
    return {...details,phase:'ready',generation:null};
  }
  async function execute(job,reservation) {
    const host=createOpenCodeStopWslAdapter({profile:LOCAL_QWEN_PROFILE,guestPath:join(scratch,'opencode-stop-guest.py'),
      holdTimeoutMs:35000,stopTimeoutMs:9000});
    const signal=AbortSignal.any([job.control.signal,AbortSignal.timeout(195000)]);
    let worker,cleanup=null;
    try {
      worker=await host.start({nonce:reservation.nonce,signal,record:owned=>{
        worker=owned;reservation.recordWorker(owned);
      }});
      signal.throwIfAborted();
      const claim={...reservation.journal,beginModelIntent(value){
        reservation.journal.beginModelIntent(value);changePhase(job,'inference');
      }};
      const proposal=await requestLocalProposal({host,identity:worker,route:ownedModelRoute(identity,{signal}),scope:snapshot,signal,claim});
      signal.throwIfAborted();
      changePhase(job,'checking');
      cleanup=await host.stopAndVerify(worker);
      if(cleanup.cleanup!=='verified' || proposal.receipt.state!=='settled' || proposal.receipt.dispatched!==1)
        throw Error('Worker cleanup or inference settlement is incomplete.');
      const {checked,patch}=await checkOwnedProposal({python:env.CYDEWORKS_VERIFIER_PYTHON,scope:reservation.verification,
        claimId:reservation.journal.id,nonce:reservation.nonce,candidateFiles:proposal.candidate,original:snapshot.original,
        baseRepoDir,scratchRoot:scratch,signal,layout});
      reservation.publish(checked,signal,patch);
    } catch {
      if(worker && !cleanup) {
        try{cleanup=await host.stopAndVerify(worker);}catch{}
      }
      try {
        reservation.recordInterruption({operatorStop:job.operatorStop,cleanup:cleanup?.cleanup==='verified'?'verified':'unknown'});
      } catch { /* Without durable evidence the attempt stays held. */ }
    } finally {
      job.control.abort();
      try{reservation.close();}finally{active=null;}
    }
  }
  function act(action,body) {
    validateTwoFileAction(action,body,{requestId,approval,generation:active?.generation});
    if(action==='stop') {
      if (!active.control.signal.aborted) {
        active.operatorStop=true;
        changePhase(active,'stopping');
        active.control.abort();
      }
      return status();
    }
    if(active) return status();
    const reservation=reserveOwnedFixture(input);
    if(reservation.existing) return status();
    const job={control:new AbortController(),generation:reservation.nonce,phase:'starting',startedAt:reservation.startedAt,
      phaseChangedAt:reservation.startedAt,operatorStop:false};
    active=job;
    void execute(job,reservation).catch(()=>{});
    return status();
  }
  function readReview(patchSha256) {
    try {
      const recorded=JSON.parse(readFileSync(decisionFile,'utf8'));
      if(recorded?.requestId!==requestId || recorded.patchSha256!==patchSha256 ||
          !['accepted','rejected'].includes(recorded.decision) || !Number.isSafeInteger(recorded.reviewedAt) ||
          recorded.reviewedAt<0 || recorded.reviewedAt>8640000000000000)
        return {unavailable:true};
      return recorded;
    } catch(error) {
      if(error.code==='ENOENT')return null;
      return {unavailable:true};
    }
  }

  function review(body) {
    if(!body || Array.isArray(body) || typeof body!=='object' ||
        Object.keys(body).sort().join(',')!=='decision,patchSha256,requestId' ||
        !['accepted','rejected'].includes(body.decision))reject(400,'Review this checked patch before deciding.');
    const result=status();
    if(result.phase!=='completed' || body.requestId!==requestId || body.patchSha256!==result.patchSha256)
      reject(409,'The checked proposal changed. Review the current result.');
    if(result.reviewUnavailable)reject(409,'Recover the saved review before making a new decision.');
    if(result.decision && result.decision!==body.decision)reject(409,'The checked proposal already has a decision.');
    if(!result.decision) {
      const record={requestId,patchSha256:result.patchSha256,decision:body.decision,reviewedAt:Date.now()};
      writeFileSync(decisionFile,JSON.stringify(record),{flag:'wx',mode:0o600,flush:true});
    }
    return status();
  }

  function download(body) {
    if(!body || typeof body!=='object' || Array.isArray(body) ||
        Object.keys(body).sort().join(',')!=='patchSha256,requestId') reject(400,'Request the checked patch for this task.');
    if(body.requestId!==requestId) reject(409,'Reload the current task before downloading.');
    const result=status();
    if(result.phase!=='completed' || result.patchSha256!==body.patchSha256 || result.decision!=='accepted')
      reject(409,'Accept this checked patch before downloading.');
    return result.patch;
  }

  function apply(binding) {
    const existing=inspectOwnedFixture(input);
    if(active || existing?.outcome!=='completed' || binding.baseRevision!==baseRevision ||
        binding.branch!==fixtureReviewBranch(taskId) || binding.artifactHash!==existing.result.checked.patchSha256)
      reject(409,'The accepted patch or local destination changed. Refresh Work.');
    const {checked,patch}=existing.result;
    const review=readReview(checked.patchSha256);
    if(review?.decision!=='accepted') reject(409,'Accept the checked patch before applying it.');
    try {
      return applyFixturePatch({...applyTarget,layout,checked,patch,scratchRoot:scratch,
        patchSha256:checked.patchSha256,reviewedAt:review.reviewedAt});
    } catch {
      reject(409,'The review branch could not be created or verified. Refresh Work to check the saved state.');
    }
  }
  return {taskId,status,act,review,download,apply,runtimeSourcePaths:runnerSourcePaths,isActive:()=>!!active,close:()=>active?.control.abort()};
}
