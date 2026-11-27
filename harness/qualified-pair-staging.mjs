import {createHash} from 'node:crypto';
import {prepareSwarmPlan,SwarmCoordinator,workerRequestId} from './swarm.mjs';
import {createSwarmDispatch} from './swarm-dispatch.mjs';
import {localPairCompletionTokenLimit} from './local-pair-policy.mjs';

const route=Object.freeze({engine:'opencode',model:'qwen3-4b-local'});
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
const hash=text=>createHash('sha256').update(text).digest('hex');

export function builderProof(replay) {
  if(replay?.outcome!=='completed'||replay.terminal?.cleanup!=='verified'||replay.terminal.modelOutcome!=='settled')return null;
  const {patch,checked}=replay.result??{};
  if(typeof patch!=='string'||!patch||Buffer.byteLength(patch)>65536||hash(patch)!==checked?.patchSha256||
     typeof checked.claimId!=='string'||!checked.claimId)return null;
  return {receiptId:checked.claimId,artifact:{patch,artifactHash:checked.patchSha256}};
}

// This database belongs to one launcher-owned fixed fixture. The browser
// cannot create a plan, choose a model or supply child inputs.
export function createQualifiedPairStaging({database,taskId,scopeHash,sourcePaths,builderRequest,
  readBuilder,startBuilder,startReviewer,readReviewer,workspaceBusy=()=>false,
  parentCompletionTokenCap=localPairCompletionTokenLimit}) {
  const spec={title:'Protected two-file builder and reviewer',parentTaskId:taskId,scopeHash,maxConcurrent:1,nodes:[
    {id:'build',role:'builder',request:builderRequest,route,dependsOn:[],writes:sourcePaths},
    {id:'review',role:'reviewer',request:'Review the checked two-file patch',route,dependsOn:['build'],writes:[]},
  ]};
  const cappedSpec={...spec,parentCompletionTokenCap};
  const prepared=prepareSwarmPlan(cappedSpec);
  // Legacy staging plans already used the same fixed two-worker bound and keep their exact approval digest.
  const legacyHash=parentCompletionTokenCap===localPairCompletionTokenLimit?prepareSwarmPlan(spec).planHash:null;
  const coordinator=new SwarmCoordinator(database);
  let builderRequestId;
  const readBuilderOutcome=job=>{
    if(job.requestId!==builderRequestId)return null;
    const replay=readBuilder(builderRequestId);
    const binding={requestId:job.requestId,scopeHash:job.scopeHash,role:'builder',cleanup:'verified'};
    if(replay?.outcome==='stopped'&&replay.terminal?.cleanup==='verified'&&['not-dispatched','settled'].includes(replay.terminal.modelOutcome))
      return {...binding,outcome:'stopped',receiptId:replay.terminal.receiptId};
    if(replay?.outcome==='failed'&&replay.terminal?.cleanup==='verified'&&replay.terminal.modelOutcome==='settled')
      return {...binding,outcome:'failed',receiptId:replay.terminal.receiptId};
    const proof=builderProof(replay);
    return proof?{...binding,outcome:'passed',receiptId:proof.receiptId,artifactHash:proof.artifact.artifactHash}:null;
  };
  const readArtifact=job=>{
    if(job.builderRequestId!==builderRequestId)return null;
    const proof=builderProof(readBuilder(builderRequestId));
    if(!proof||proof.receiptId!==job.builderReceiptId||proof.artifact.artifactHash!==job.reviewedArtifactHash)return null;
    return proof.artifact;
  };
  const dispatch=createSwarmDispatch({coordinator,localRoute:route,runner:{
    async run(job) {
      if(job.role==='reviewer') {
        const artifact=readArtifact(job);
        if(!artifact)throw Error('The protected builder result needs recovery.');
        return startReviewer(job,artifact);
      }
      if(job.requestId!==builderRequestId)throw Error('The builder request changed.');
      await startBuilder(job);
      return readBuilderOutcome(job);
    },
    recoverBuilder:readBuilderOutcome,
    recoverReview(job) {
      const artifact=readArtifact(job);
      return artifact?readReviewer(job,artifact):null;
    },
  }});
  const existing=database.prepare('SELECT id FROM swarm_plans LIMIT 2').all();
  if(existing.length>1)throw Error('The staged pair needs recovery.');
  const current=existing.length?dispatch.view(existing[0].id):dispatch.create(cappedSpec);
  if(current.planHash!==prepared.planHash&&current.planHash!==legacyHash)throw Error('The staged pair scope changed.');
  const {id}=current;
  builderRequestId=workerRequestId(id,'build');
  let approvalRevoked=false;
  function revokeApproval(){
    approvalRevoked=true;
    if(!dispatch.isActive())dispatch.revokeIdleApproval(id);
  }
  const readEvent=database.prepare('SELECT event,at FROM swarm_events WHERE swarm_id=? ORDER BY seq DESC LIMIT 1');
  const readStart=database.prepare("SELECT at FROM swarm_events WHERE swarm_id=? AND event='node.claimed' ORDER BY seq LIMIT 1");
  function status(){
    const view=dispatch.view(id),latest=readEvent.get(id);
    const at=latest?Date.parse(latest.at):null;
    return {...view,scopeHash,activity:{at,event:latest?.event??null,observedAt:Date.now(),
      startedAt:Date.parse(readStart.get(id)?.at??'')||null,
      finishedAt:['completed','stopped','needs-attention','needs-recovery'].includes(view.status)?at:null}};
  }
  async function act(action,body) {
    if(!['approve','run','stop'].includes(action))fail(404,'Unknown staged pair action.');
    const expected=action==='approve'?'confirm,id,planHash,scopeHash,version':'id,planHash,scopeHash,version';
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!==expected)
      fail(400,'Use the controls for this staged pair.');
    const saved=status();
    if(body.id!==id||body.version!==saved.version||body.planHash!==saved.planHash||body.scopeHash!==scopeHash)
      fail(409,'The staged pair changed. Refresh its status.');
    if(action==='approve'&&body.confirm!==true)fail(409,'Review and approve this exact pair.');
    try {
      if(action==='approve'){
        dispatch.approve(id,saved.planHash,scopeHash);
        approvalRevoked=false;
      }
      else if(action==='stop')dispatch.stop(id);
      else {
        if(workspaceBusy())fail(409,'Another workspace attempt is active.');
        if(approvalRevoked)fail(409,'Review and approve the plan in the current session.');
        const running=dispatch.runNext(id,scopeHash).finally(()=>{
          if(approvalRevoked)dispatch.revokeIdleApproval(id);
        });
        await Promise.race([running,new Promise(resolve=>setImmediate(resolve))]);
      }
    } catch(error) {
      if(error.status)throw error;
      if(error.code==='PARENT_COMPLETION_CAP_EXCEEDED')fail(409,error.message);
      fail(409,'The staged pair cannot proceed. Check its approval or recovery status.');
    }
    return status();
  }
  return {builderRequestId,status,act,revokeApproval,
    async recover(){dispatch.recoverInterrupted();await dispatch.recoverBuilder(id);return dispatch.recoverReview(id);},
    holdsWorker:()=>status().nodes.some(node=>['running','unknown'].includes(node.status)),
    isActive:dispatch.isActive,
    close:dispatch.close,
  };
}
