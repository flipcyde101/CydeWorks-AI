import {createHash,randomUUID} from 'node:crypto';
import {localWorkerCompletionTokenLimit,localPairCompletionTokenLimit} from './local-pair-policy.mjs';

const roles=new Set(['planner','researcher','builder','reviewer']);
const identifier=/^[a-z][a-z0-9_-]{0,39}$/;
const digest=/^[a-f0-9]{64}$/;
const receiptIdPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const fail=message=>{throw new Error(message);};
const completionCapOf=plan=>plan.parentCompletionTokenCap??localPairCompletionTokenLimit;
const hash=value=>createHash('sha256').update(value).digest('hex');
export const workerRequestId=(swarmId,nodeId)=>'swarm-'+hash(JSON.stringify([swarmId,nodeId]));

function checkDispatchMode(plan,exclusive) {
  if((plan.parentTaskId!==undefined)!==exclusive)fail('Use the dispatcher for a managed pair.');
}

function storedReceipt(body) {
  if(body===null)return null;
  try {return JSON.parse(body);}
  catch {fail('The checked worker receipt needs recovery.');}
}

function checkedReceipt(id,plan,node,states,status,receipt) {
  const proofRequired=['succeeded','stopped'].includes(status);
  if(!proofRequired&&receipt===null)return null;
  const failedBuilder=status==='failed'&&node.role==='builder';
  const reviewsArtifact=node.role==='reviewer'&&status==='succeeded';
  const keys=reviewsArtifact?'cleanup,outcome,receiptId,requestId,reviewedArtifactHash':'cleanup,outcome,receiptId,requestId';
  const builder=states.find(item=>item.node_id===plan.nodes.find(item=>item.role==='builder')?.id);
  const builderReceipt=node.role==='reviewer'&&builder?storedReceipt(builder.receipt):null;
  if((!proofRequired&&!failedBuilder)||!receipt||typeof receipt!=='object'||Object.keys(receipt).sort().join(',')!==keys||
     receipt.requestId!==workerRequestId(id,node.id)||typeof receipt.receiptId!=='string'||!receiptIdPattern.test(receipt.receiptId)||
     receipt.cleanup!=='verified'||receipt.outcome!==(status==='succeeded'?'passed':status)||
     (node.role==='reviewer'&&(!builderReceipt||receipt.receiptId===builderReceipt.receiptId))||
     (reviewsArtifact&&(!digest.test(builder.artifact)||receipt.reviewedArtifactHash!==builder.artifact)))
    fail('The checked worker receipt needs recovery.');
  return {requestId:receipt.requestId,receiptId:receipt.receiptId,outcome:receipt.outcome,cleanup:receipt.cleanup,
    ...(reviewsArtifact?{reviewedArtifactHash:receipt.reviewedArtifactHash}:{})};
}

function stopWins({status,artifactHash,proof},stopRequested) {
  if(!stopRequested||status==='stopped'||status==='unknown')return {status,artifactHash,proof};
  if(!proof||!['succeeded','failed'].includes(status))return {status:'unknown',artifactHash:null,proof:null};
  return {status:'stopped',artifactHash:null,proof:{
    requestId:proof.requestId,receiptId:proof.receiptId,outcome:'stopped',cleanup:proof.cleanup,
  }};
}

function text(value,max,label) {
  if(typeof value!=='string'||!value.trim()||value.length>max)fail('Invalid '+label+'.');
  return value.trim();
}
function workspacePath(value) {
  const item=text(value,240,'file ownership path');
  if(item!==value||item.startsWith('/')||/[\x00-\x1f<>:"\\|?*]/.test(item)||
    item.split('/').some(part=>!part||part==='.'||part==='..'||part.endsWith('.')||part.endsWith(' ')||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(part))) {
    fail('File ownership must use a relative path without traversal.');
  }
  return item;
}
function overlaps(first,second) {
  const a=first,b=second;
  return a===b||a.startsWith(b+'/')||b.startsWith(a+'/');
}

export function prepareSwarmPlan(input) {
  if(!input||typeof input!=='object'||Array.isArray(input))fail('A swarm plan is required.');
  const title=text(input.title,120,'plan title');
  if(typeof input.scopeHash!=='string'||!digest.test(input.scopeHash))fail('A source snapshot hash is required.');
  if(!Number.isInteger(input.maxConcurrent)||input.maxConcurrent<1||input.maxConcurrent>16)fail('Choose between 1 and 16 concurrent agents.');
  if(!Array.isArray(input.nodes)||input.nodes.length<1||input.nodes.length>64)fail('A swarm requires between 1 and 64 tasks.');
  let totalWrites=0;
  const nodes=input.nodes.map(node=>{
    if(!node||typeof node!=='object'||Array.isArray(node)||typeof node.id!=='string'||!identifier.test(node.id))fail('Invalid task identifier.');
    if(!roles.has(node.role))fail('Choose a supported agent role.');
    if(!node.route||typeof node.route!=='object'||Array.isArray(node.route)||
      typeof node.route.engine!=='string'||!/^[a-z][a-z0-9_-]{0,39}$/.test(node.route.engine))fail('Choose a valid agent engine.');
    const route={engine:node.route.engine,model:text(node.route.model,100,'agent model')};
    if(!Array.isArray(node.dependsOn)||!Array.isArray(node.writes)||node.dependsOn.length>64||node.writes.length>64)fail('Dependencies and file ownership must be lists.');
    totalWrites+=node.writes.length;
    if(totalWrites>256)fail('A swarm can have at most 256 file ownership entries.');
    if(node.dependsOn.some(id=>typeof id!=='string'||!identifier.test(id)))fail('Invalid dependency identifier.');
    const dependsOn=[...new Set(node.dependsOn)].sort();
    const writes=[...new Set(node.writes.map(workspacePath))].sort();
    if(dependsOn.length!==node.dependsOn.length||writes.length!==node.writes.length)fail('Duplicate dependencies or file ownership entries are not allowed.');
    return {id:node.id,role:node.role,request:text(node.request,2000,'agent request'),route,dependsOn,writes};
  });
  const byId=new Map(nodes.map(node=>[node.id,node]));
  if(byId.size!==nodes.length)fail('Task identifiers must be unique.');
  for(const node of nodes)for(const dep of node.dependsOn)if(!byId.has(dep)||dep===node.id)fail('A task dependency is missing or self-referential.');
  const visiting=new Set(),visited=new Set();
  function visit(id) {
    if(visiting.has(id))fail('Task dependencies contain a cycle.');
    if(visited.has(id))return;
    visiting.add(id);
    for(const dep of byId.get(id).dependsOn)visit(dep);
    visiting.delete(id);visited.add(id);
  }
  for(const node of nodes)visit(node.id);
  function depends(node,target) {
    const stack=[...node.dependsOn],seen=new Set();
    while(stack.length) {
      const id=stack.pop();
      if(id===target)return true;
      if(seen.has(id))continue;
      seen.add(id);
      stack.push(...byId.get(id).dependsOn);
    }
    return false;
  }
  const ownership=nodes.map(node=>node.writes.map(path=>path.normalize('NFC').toLowerCase()));
  for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++) {
    const a=nodes[i],b=nodes[j];
    if(ownership[i].some(x=>ownership[j].some(y=>overlaps(x,y)))&&!depends(a,b.id)&&!depends(b,a.id)) {
      fail('Tasks with overlapping file ownership need an explicit dependency.');
    }
  }
  const plan={version:1,title,scopeHash:input.scopeHash,maxConcurrent:input.maxConcurrent,nodes};
  if(input.parentTaskId!==undefined)plan.parentTaskId=text(input.parentTaskId,80,'parent task identifier');
  if(input.parentCompletionTokenCap!==undefined) {
    const cap=input.parentCompletionTokenCap;
    if(plan.parentTaskId===undefined||!Number.isSafeInteger(cap)||cap<0||cap>localPairCompletionTokenLimit)
      fail('Invalid parent completion token cap.');
    plan.parentCompletionTokenCap=cap;
  }
  return {plan,planHash:hash(JSON.stringify(plan))};
}

// This coordinator has no model, shell, network or filesystem execution.
// An independently qualified broker must consume claims and enforce scope.
export class SwarmCoordinator {
  constructor(db,{clock=()=>Number(process.hrtime.bigint()/1000000n),nonce=randomUUID}={}) {
    this.db=db;this.clock=clock;this.nonce=nonce;this.grants=new Map();
    db.exec(`CREATE TABLE IF NOT EXISTS swarm_plans (
      id TEXT PRIMARY KEY, definition TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, grant_id TEXT
    ); CREATE TABLE IF NOT EXISTS swarm_nodes (
      swarm_id TEXT NOT NULL, node_id TEXT NOT NULL, status TEXT NOT NULL, claim TEXT, artifact TEXT,
      PRIMARY KEY(swarm_id,node_id)
    ); CREATE TABLE IF NOT EXISTS swarm_events (
      swarm_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL, node_id TEXT, at TEXT NOT NULL,
      PRIMARY KEY(swarm_id,seq)
    ); CREATE TABLE IF NOT EXISTS swarm_worker_receipts (
      swarm_id TEXT NOT NULL, node_id TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(swarm_id,node_id)
    ); CREATE TABLE IF NOT EXISTS swarm_worker_stops (
      swarm_id TEXT PRIMARY KEY, node_id TEXT NOT NULL
    )`);
    this.readPlan=db.prepare('SELECT * FROM swarm_plans WHERE id=?');
    this.readNodes=db.prepare('SELECT n.*,r.body AS receipt FROM swarm_nodes n LEFT JOIN swarm_worker_receipts r USING(swarm_id,node_id) WHERE n.swarm_id=?');
    this.readStop=db.prepare('SELECT node_id FROM swarm_worker_stops WHERE swarm_id=?');
    this.readParentCapConflict=db.prepare(`SELECT 1 FROM swarm_plans
      WHERE json_extract(definition,'$.parentTaskId')=?
        AND COALESCE(json_extract(definition,'$.parentCompletionTokenCap'),?)<>? LIMIT 1`);
    this.countParentClaims=db.prepare(`SELECT COUNT(*) AS claimed FROM swarm_nodes AS n
      JOIN swarm_plans AS p ON p.id=n.swarm_id
      WHERE json_extract(p.definition,'$.parentTaskId')=? AND n.status<>'pending'`);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const value=fn();this.db.exec('COMMIT');return value;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  event(id,name,nodeId=null) {
    const row=this.readPlan.get(id);
    const version=row.version+1;
    this.db.prepare('UPDATE swarm_plans SET version=? WHERE id=?').run(version,id);
    this.db.prepare('INSERT INTO swarm_events VALUES (?,?,?,?,?)').run(id,version,name,nodeId,new Date().toISOString());
  }
  create(input) {
    const {plan,planHash}=prepareSwarmPlan(input),id=this.nonce();
    this.transaction(()=>{
      if(plan.parentTaskId!==undefined&&this.readParentCapConflict.get(
        plan.parentTaskId,localPairCompletionTokenLimit,completionCapOf(plan)))
        fail('The parent completion token cap is already set.');
      this.db.prepare('INSERT INTO swarm_plans VALUES (?,?,?,?,?,?)').run(id,JSON.stringify(plan),planHash,'draft',0,null);
      const insert=this.db.prepare('INSERT INTO swarm_nodes VALUES (?,?,?,?,?)');
      for(const node of plan.nodes)insert.run(id,node.id,'pending',null,null);
      this.event(id,'plan.created');
    });
    return this.view(id);
  }
  view(id) {
    const row=this.readPlan.get(id);
    if(!row)fail('Swarm not found.');
    const rows=this.readNodes.all(id),states=new Map(rows.map(node=>[node.node_id,node]));
    const plan=JSON.parse(row.definition);
    return {id,version:row.version,status:row.status,planHash:row.digest,plan,
      ...(plan.parentTaskId!==undefined&&this.readStop.get(id)?{stopRequested:true}:{}),
      nodes:plan.nodes.map(node=>{
        const state=states.get(node.id);
        const proof=plan.parentTaskId===undefined?null:checkedReceipt(id,plan,node,rows,state.status,storedReceipt(state.receipt));
        if(proof&&state.status==='succeeded'&&!digest.test(state.artifact))fail('The checked worker artifact needs recovery.');
        return {id:node.id,status:state.status,artifactHash:state.artifact,
          ...(proof?{receipt:proof}:{})};
      })};
  }
  approve(id,planHash,scopeHash,ttlMs=3600000,{exclusive=false}={}) {
    if(!Number.isSafeInteger(ttlMs)||ttlMs<1||ttlMs>86400000)fail('The approval duration is invalid.');
    const grantId=this.nonce();
    this.transaction(()=>{
      const row=this.readPlan.get(id);
      if(!row)fail('Swarm not found.');
      const plan=JSON.parse(row.definition);
      checkDispatchMode(plan,exclusive);
      if(row.digest!==planHash||hash(row.definition)!==row.digest||plan.scopeHash!==scopeHash)fail('The plan or source snapshot changed.');
      if(!['draft','needs-approval'].includes(row.status))fail('This plan cannot be approved in its current state.');
      this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=? WHERE id=?').run('approved',grantId,id);
      this.event(id,'plan.approved');
    });
    this.grants.set(id,{grantId,planHash,scopeHash,deadline:this.clock()+ttlMs});
    return this.view(id);
  }
  claimReady(id,scopeHash,{exclusive=false,expectedVersion}={}) {
    const grant=this.grants.get(id);
    const result=this.transaction(()=>{
      const row=this.readPlan.get(id);
      const plan=row?JSON.parse(row.definition):null;
      if(plan)checkDispatchMode(plan,exclusive);
      if(!grant||!row||row.grant_id!==grant.grantId)return {error:'Swarm approval is missing or expired.'};
      if(this.clock()>=grant.deadline) {
        if(['approved','running'].includes(row.status)) {
          const running=this.readNodes.all(id).some(node=>node.status==='running');
          this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=NULL WHERE id=?').run(running?'needs-attention':'needs-approval',id);
          this.event(id,'approval.expired');
        }
        return {error:'Swarm approval is missing or expired.'};
      }
      if(row.digest!==grant.planHash||hash(row.definition)!==row.digest||grant.scopeHash!==scopeHash||
        (expectedVersion!==undefined&&row.version!==expectedVersion))fail('The approved plan or source snapshot changed.');
      if(!['approved','running'].includes(row.status))fail('This swarm needs attention before further work.');
      const states=new Map(this.readNodes.all(id).map(node=>[node.node_id,node]));
      if([...states.values()].some(node=>['unknown','failed'].includes(node.status)))fail('A previous agent outcome needs review.');
      if(this.db.prepare(`SELECT 1 FROM swarm_nodes n JOIN swarm_plans p ON n.swarm_id=p.id
        WHERE n.status IN ('running','unknown') AND (? OR json_type(p.definition,'$.parentTaskId')='text') LIMIT 1`).get(Number(exclusive)))
        fail('The worker is active or an earlier claim needs recovery.');
      let slots=plan.maxConcurrent-[...states.values()].filter(node=>node.status==='running').length;
      if(exclusive)slots=Math.min(slots,1);
      const claims=[];
      for(const node of plan.nodes) {
        if(slots<=0)break;
        if(states.get(node.id).status!=='pending'||!node.dependsOn.every(dep=>states.get(dep).status==='succeeded'))continue;
        if(exclusive) {
          const {claimed}=this.countParentClaims.get(plan.parentTaskId);
          // A durable claim reserves the worker's full output limit, even after Stop or restart.
          const workersAllowed=Math.floor(completionCapOf(plan)/localWorkerCompletionTokenLimit);
          if(claimed>=workersAllowed)
            throw Object.assign(Error('The parent completion token allowance is exhausted.'),{code:'PARENT_COMPLETION_CAP_EXCEEDED'});
        }
        const claim=this.nonce();
        this.db.prepare('UPDATE swarm_nodes SET status=?,claim=? WHERE swarm_id=? AND node_id=? AND status=?')
          .run('running',claim,id,node.id,'pending');
        claims.push({nodeId:node.id,claim,role:node.role,request:node.request,route:node.route,writes:node.writes,
          approval:{grantId:grant.grantId,planHash:grant.planHash,scopeHash:grant.scopeHash,deadline:grant.deadline}});
        this.event(id,'node.claimed',node.id);
        slots--;
      }
      if(claims.length)this.db.prepare('UPDATE swarm_plans SET status=? WHERE id=?').run('running',id);
      return {claims};
    });
    if(result.error){this.grants.delete(id);fail(result.error);}
    return result.claims;
  }
  validateDispatch(id,nodeId,claim,scopeHash) {
    return this.transaction(()=>{
      const grant=this.grants.get(id),row=this.readPlan.get(id);
      if(!grant||!row||row.grant_id!==grant.grantId||this.clock()>=grant.deadline||
        row.digest!==grant.planHash||hash(row.definition)!==row.digest||grant.scopeHash!==scopeHash||row.status!=='running') {
        fail('The agent approval is missing, expired or changed.');
      }
      const node=this.readNodes.all(id).find(item=>item.node_id===nodeId);
      if(!node||node.status!=='running'||node.claim!==claim)fail('The agent claim is no longer valid.');
      return {planHash:grant.planHash,scopeHash:grant.scopeHash,grantId:grant.grantId,deadline:grant.deadline};
    });
  }
  requestWorkerStop(id,nodeId,claim) {
    this.transaction(()=>{
      const row=this.readPlan.get(id);
      if(!row)fail('Swarm not found.');
      checkDispatchMode(JSON.parse(row.definition),true);
      const node=this.readNodes.all(id).find(item=>item.node_id===nodeId);
      if(!node||node.status!=='running'||node.claim!==claim||!['running','stopping','needs-attention'].includes(row.status))
        fail('Stop requires the current worker controller.');
      const previous=this.readStop.get(id);
      if(previous?.node_id===nodeId)return;
      if(previous)fail('Another Stop is already pending.');
      this.db.prepare('INSERT INTO swarm_worker_stops VALUES (?,?)').run(id,nodeId);
      this.db.prepare('UPDATE swarm_plans SET status=? WHERE id=?').run('stopping',id);
      this.event(id,'node.stop-requested',nodeId);
    });
  }
  stopBetweenStages(id) {
    this.transaction(()=>{
      const row=this.readPlan.get(id);
      if(row)checkDispatchMode(JSON.parse(row.definition),true);
      if(row?.status==='stopped')return;
      if(!row||!['approved','running','needs-approval'].includes(row.status)||
         this.readNodes.all(id).some(node=>['running','unknown'].includes(node.status)))
        fail('Stop requires an idle plan or the current worker controller.');
      this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=NULL WHERE id=?').run('stopped',id);
      this.event(id,'plan.stopped');
    });
    this.grants.delete(id);
    return this.view(id);
  }
  finish(id,nodeId,claim,{status,artifactHash=null,receipt=null},{exclusive=false}={}) {
    if(!['succeeded','failed'].includes(status)&&!(exclusive&&['stopped','unknown'].includes(status)))
      fail('Unsupported agent outcome.');
    if(!exclusive&&receipt!==null)fail('Only a managed pair can store a worker receipt.');
    if(status==='succeeded'&&(typeof artifactHash!=='string'||!digest.test(artifactHash)))fail('A verified artifact hash is required.');
    if(status!=='succeeded'&&artifactHash!==null)fail('An incomplete agent cannot provide an accepted artifact.');
    const result=this.transaction(()=>{
      const row=this.readPlan.get(id);
      if(!row)fail('Swarm not found.');
      const plan=JSON.parse(row.definition);
      checkDispatchMode(plan,exclusive);
      const before=this.readNodes.all(id);
      const node=before.find(item=>item.node_id===nodeId);
      if(!node||node.claim!==claim)fail('The agent claim is no longer valid.');
      const spec=plan.nodes.find(item=>item.id===nodeId);
      const proof=exclusive?checkedReceipt(id,plan,spec,before,status,receipt):null;
      const out=stopWins({status,artifactHash,proof},exclusive&&this.readStop.get(id)?.node_id===nodeId);
      const receiptBody=out.proof===null?null:JSON.stringify(out.proof);
      if(node.status===out.status&&node.artifact===out.artifactHash&&node.receipt===receiptBody)return {duplicate:true};
      if(node.status!=='running')fail('The agent outcome conflicts with an earlier result.');
      this.#recordOutcome(id,nodeId,out,receiptBody,'node.'+out.status);
      const states=this.readNodes.all(id);
      const grant=this.grants.get(id),validGrant=grant&&this.clock()<grant.deadline;
      const next=states.some(item=>item.status==='unknown')?'needs-recovery'
        :states.some(item=>item.status==='stopped')?'stopped'
        :states.some(item=>item.status==='failed')?'needs-attention'
        :states.every(item=>item.status==='succeeded')?'completed'
        :validGrant?'running':states.some(item=>item.status==='running')?'needs-attention':'needs-approval';
      const closedGrant=['completed','needs-approval','needs-recovery','stopped'].includes(next);
      this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=CASE WHEN ? THEN NULL ELSE grant_id END WHERE id=?').run(next,Number(closedGrant),id);
      return {duplicate:false,closedGrant};
    });
    if(result.closedGrant)this.grants.delete(id);
    return {duplicate:result.duplicate};
  }
  #recordOutcome(id,nodeId,out,receiptBody,event) {
    this.db.prepare('UPDATE swarm_nodes SET status=?,artifact=? WHERE swarm_id=? AND node_id=?')
      .run(out.status,out.artifactHash,id,nodeId);
    if(receiptBody!==null)this.db.prepare('INSERT INTO swarm_worker_receipts VALUES (?,?,?)').run(id,nodeId,receiptBody);
    this.event(id,event,nodeId);
  }
  // Recovery accepts one trusted terminal result for its unchanged claim.
  // It creates neither an approval nor another claim.
  recoverCompletedWorker(id,nodeId,{status,artifactHash=null,receipt},{role,expectedVersion,scopeHash}) {
    if(status!=='stopped'&&status!=='succeeded'&&!(status==='failed'&&role==='builder'&&receipt))
      fail('Verified worker completion is required.');
    if(status==='succeeded'?(typeof artifactHash!=='string'||!digest.test(artifactHash)):artifactHash!==null)
      fail('The recovered worker artifact is invalid.');
    this.transaction(()=>{
      const row=this.readPlan.get(id);
      if(!row||row.status!=='needs-recovery'||row.version!==expectedVersion)return;
      const plan=JSON.parse(row.definition);
      checkDispatchMode(plan,true);
      if(plan.scopeHash!==scopeHash||row.digest!==hash(row.definition))fail('The approved source snapshot changed.');
      const spec=plan.nodes.find(item=>item.id===nodeId),before=this.readNodes.all(id);
      const node=before.find(item=>item.node_id===nodeId);
      const peer=before.find(item=>item.node_id!==nodeId);
      if(!['builder','reviewer'].includes(role)||spec?.role!==role||node?.status!=='unknown'||before.length!==2||
         peer?.status!==(role==='builder'?'pending':'succeeded'))return;
      const proof=checkedReceipt(id,plan,spec,before,status,receipt);
      const out=stopWins({status,artifactHash,proof},this.readStop.get(id)?.node_id===nodeId);
      this.#recordOutcome(id,nodeId,out,JSON.stringify(out.proof),'node.recovered');
      const stage=out.status==='stopped'?'stopped':out.status==='failed'?'needs-attention':role==='builder'?'needs-approval':'completed';
      this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=NULL WHERE id=?').run(stage,id);
    });
    return this.view(id);
  }
  revokeIdleApproval(id) {
    this.transaction(()=>{
      const row=this.readPlan.get(id);
      if(!row||!row.grant_id||!['approved','running'].includes(row.status)||
         this.readNodes.all(id).some(node=>node.status==='running'))return;
      this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=NULL WHERE id=?').run('needs-approval',id);
      this.event(id,'approval.expired');
      this.grants.delete(id);
    });
  }
  recoverInterrupted() {
    return this.transaction(()=>{
      const rows=this.db.prepare("SELECT id FROM swarm_plans WHERE grant_id IS NOT NULL OR status IN ('approved','running','stopping') OR EXISTS (SELECT 1 FROM swarm_nodes WHERE swarm_id=swarm_plans.id AND status='running')").all();
      for(const {id} of rows) {
        this.db.prepare("UPDATE swarm_nodes SET status='unknown',claim=NULL WHERE swarm_id=? AND status='running'").run(id);
        const nodes=this.readNodes.all(id);
        const unknown=nodes.some(node=>node.status==='unknown'),failed=nodes.some(node=>node.status==='failed');
        const next=unknown?'needs-recovery':failed?'needs-attention':'needs-approval';
        this.db.prepare('UPDATE swarm_plans SET status=?,grant_id=NULL WHERE id=?').run(next,id);
        this.event(id,unknown?'swarm.interrupted':failed?'swarm.needs-attention':'approval.expired');
        this.grants.delete(id);
      }
      return rows.length;
    });
  }
}
