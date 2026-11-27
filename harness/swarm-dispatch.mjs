import {prepareSwarmPlan,workerRequestId} from './swarm.mjs';

const hashPattern=/^[a-f0-9]{64}$/;
const idPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const validId=value=>typeof value==='string'&&idPattern.test(value);
const validHash=value=>typeof value==='string'&&hashPattern.test(value);
const workerTimeoutMs=195000;
const workerCleanupMs=10000;
// The owned reviewer can observe an already-dispatched response for 60 seconds after Stop.
const reviewerCleanupMs=70000;
const approvalTtlMs=420000;

function requirePair(plan,localRoute) {
  const builder=plan.nodes.find(node=>node.role==='builder');
  const reviewer=plan.nodes.find(node=>node.role==='reviewer');
  if(!validId(plan.parentTaskId)||plan.maxConcurrent!==1||plan.nodes.length!==2||
    !builder||!reviewer||!builder.writes.length||builder.dependsOn.length||reviewer.writes.length||
    reviewer.dependsOn.length!==1||reviewer.dependsOn[0]!==builder.id)
    throw Error('The pair requires one scoped builder followed by one read-only reviewer.');
  if(plan.nodes.some(node=>node.route.engine!==localRoute.engine||node.route.model!==localRoute.model))
    throw Error('The pair must use the qualified local worker route.');
  return {builder,reviewer};
}

function workerResult(job,outcome,operatorStop,builderReceiptId) {
  if(!outcome||outcome.requestId!==job.requestId||outcome.role!==job.role||outcome.scopeHash!==job.scopeHash||
     outcome.cleanup!=='verified'||!validId(outcome.receiptId)||outcome.receiptId===builderReceiptId)return {status:'unknown'};
  if(operatorStop||outcome.outcome==='stopped') {
    return {status:'stopped',receipt:{requestId:job.requestId,receiptId:outcome.receiptId,outcome:'stopped',cleanup:'verified'}};
  }
  if(job.role==='builder'&&outcome.outcome==='failed')
    return {status:'failed',receipt:{requestId:job.requestId,receiptId:outcome.receiptId,outcome:'failed',cleanup:'verified'}};
  if(outcome.outcome!=='passed'||!validHash(outcome.artifactHash)||outcome.reviewedArtifactHash!==job.reviewedArtifactHash)
    return {status:'failed'};
  return {status:'succeeded',artifactHash:outcome.artifactHash,
    receipt:{requestId:job.requestId,receiptId:outcome.receiptId,outcome:'passed',cleanup:'verified',
      ...(job.reviewedArtifactHash?{reviewedArtifactHash:job.reviewedArtifactHash}:{})}};
}

async function waitForCleanup(run,signal,cleanupMs) {
  let timer;
  let wait;
  const fallback=new Promise(resolve=>{
    wait=()=>{timer=setTimeout(()=>resolve(undefined),cleanupMs);};
    if(signal.aborted)wait();
    else signal.addEventListener('abort',wait,{once:true});
  });
  try{return await Promise.race([run,fallback]);}
  finally {clearTimeout(timer);signal.removeEventListener('abort',wait);}
}

// The host supplies a qualified OS runner. Its result must come from the protected verifier
// and cleanup observer. Model text never enters workerResult or the coordination journal.
export function createSwarmDispatch({coordinator,runner,localRoute}) {
  if(typeof runner?.run!=='function'||localRoute?.engine!=='opencode'||!validId(localRoute.model))
    throw Error('A qualified local OpenCode runner is required.');
  const route=Object.freeze({engine:localRoute.engine,model:localRoute.model});
  const active=new Map();
  function view(id) {
    const state=coordinator.view(id);
    return {...state,
      nodes:state.nodes.map(node=>({...node,requestId:node.status==='pending'?null:workerRequestId(id,node.id),receipt:node.receipt??null}))};
  }
  function create(input) {
    const {plan}=prepareSwarmPlan(input);
    requirePair(plan,route);
    return coordinator.create(plan);
  }
  function approve(id,planHash,scopeHash) {
    requirePair(coordinator.view(id).plan,route);
    return coordinator.approve(id,planHash,scopeHash,approvalTtlMs,{exclusive:true});
  }
  async function runNext(id,scopeHash) {
    const state=coordinator.view(id);
    const {builder,reviewer}=requirePair(state.plan,route);
    if(state.plan.scopeHash!==scopeHash)throw Error('The approved source snapshot changed.');
    if(state.status==='completed')return view(id);
    const built=state.nodes.find(node=>node.id===builder.id);
    if(built.status==='succeeded'&&(!built.receipt||!validHash(built.artifactHash)))
      throw Error('The builder proof needs recovery.');
    const [claim]=coordinator.claimReady(id,scopeHash,{exclusive:true,expectedVersion:state.version});
    if(!claim)return view(id);
    const stop=new AbortController();
    const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(workerTimeoutMs)]);
    const authorize=()=>{
      signal.throwIfAborted();
      coordinator.validateDispatch(id,claim.nodeId,claim.claim,scopeHash);
    };
    const job=Object.freeze({requestId:workerRequestId(id,claim.nodeId),parentTaskId:state.plan.parentTaskId,
      role:claim.role,scopeHash,request:claim.request,route,writes:Object.freeze(claim.writes),
      ...(claim.nodeId===reviewer.id?{reviewedArtifactHash:built.artifactHash,builderRequestId:built.receipt.requestId,
        builderReceiptId:built.receipt.receiptId}:{}),signal,authorize,
      wasStopped:()=>coordinator.view(id).stopRequested===true});
    active.set(id,{stop,claim});
    try {
      let result;
      try {
        authorize();
        const outcome=await waitForCleanup(runner.run(job),signal,job.role==='reviewer'?reviewerCleanupMs:workerCleanupMs);
        result=workerResult(job,outcome,coordinator.view(id).stopRequested===true,built.receipt?.receiptId);
        if(signal.aborted&&result.status==='succeeded')result={status:'failed'};
      } catch {result={status:'unknown'};}
      const stored=coordinator.view(id);
      if(stored.nodes.find(node=>node.id===claim.nodeId)?.status==='running')
        coordinator.finish(id,claim.nodeId,claim.claim,result,{exclusive:true});
    } finally {active.delete(id);}
    return view(id);
  }
  function stop(id) {
    const running=active.get(id);
    if(!running)return coordinator.stopBetweenStages(id);
    coordinator.requestWorkerStop(id,running.claim.nodeId,running.claim.claim);
    running.stop.abort();
    return view(id);
  }
  async function recoverWorker(id,role) {
    const state=coordinator.view(id);
    const {builder,reviewer}=requirePair(state.plan,route);
    const recoveringBuilder=role==='builder';
    const recover=recoveringBuilder?runner.recoverBuilder:runner.recoverReview;
    if(state.status!=='needs-recovery'||typeof recover!=='function')return view(id);
    const built=state.nodes.find(node=>node.id===builder.id);
    const reviewState=state.nodes.find(node=>node.id===reviewer.id);
    if(recoveringBuilder?(built.status!=='unknown'||reviewState.status!=='pending'):
       (built.status!=='succeeded'||reviewState.status!=='unknown'))return view(id);
    const node=recoveringBuilder?builder:reviewer;
    const job=Object.freeze({requestId:workerRequestId(id,node.id),parentTaskId:state.plan.parentTaskId,
      role,scopeHash:state.plan.scopeHash,route,
      ...(!recoveringBuilder?{builderRequestId:built.receipt.requestId,builderReceiptId:built.receipt.receiptId,
        reviewedArtifactHash:built.artifactHash}:{})});
    let outcome;
    try {outcome=await recover.call(runner,job);}
    catch {return view(id);}
    if(outcome?.reviewedArtifactHash!==job.reviewedArtifactHash)return view(id);
    const result=workerResult(job,outcome,false,built.receipt?.receiptId);
    if(result.status!=='succeeded'&&result.status!=='stopped'&&!(recoveringBuilder&&result.status==='failed'&&result.receipt))return view(id);
    coordinator.recoverCompletedWorker(id,node.id,result,{role,expectedVersion:state.version,scopeHash:job.scopeHash});
    return view(id);
  }
  return {create,approve,view,runNext,stop,recoverBuilder:id=>recoverWorker(id,'builder'),recoverReview:id=>recoverWorker(id,'reviewer'),
    revokeIdleApproval:id=>coordinator.revokeIdleApproval(id),recoverInterrupted:()=>coordinator.recoverInterrupted(),
    isActive:()=>active.size>0,
    close(){for(const state of active.values())state.stop.abort();}};
}
