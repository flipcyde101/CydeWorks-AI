import {fork} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile,readdir,realpath} from 'node:fs/promises';
import {Agent,request} from 'node:http';
import {dirname,isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {briefQualificationInputs} from '../brief-qualification.mjs';
import {receiptRunId,receiptAttemptId} from '../receipt-adapter.mjs';
import {validateReceiptExport} from '../receipt-contract.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const digest=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const isPort=value=>Number.isInteger(value)&&value>=1&&value<=65535;
const serverPath=fileURLToPath(new URL('../server.mjs',import.meta.url));

export function disposableOpenCodeMounts({platform,uid,root,mountinfo,statePath,stateEntries}) {
  if(platform!=='linux'||!Number.isInteger(uid)||uid===0)return false;
  const state=root+'/.state';
  if(statePath!==state||stateEntries.length!==0)return false;
  const mounts=mountinfo.trim().split('\n').map(line=>line.split(' '));
  const source=mounts.filter(row=>row[4]==='/'||row[4]===root||root.startsWith(row[4]+'/'))
    .sort((left,right)=>right[4].length-left[4].length)[0];
  const scratch=mounts.filter(row=>row[4]===state);
  return source?.[5].split(',').includes('ro')===true&&scratch.length===1&&
    scratch[0][5].split(',').includes('rw')&&scratch[0][scratch[0].indexOf('-')+1]==='tmpfs'&&
    !mounts.some(row=>row[4].startsWith(root+'/')&&row[4]!==state);
}

export async function requireDisposableOpenCodeState() {
  if(process.platform!=='linux')throw Error('OpenCode benchmark state needs an isolated scratch mount.');
  const root=await realpath(dirname(serverPath));
  const state=root+'/.state';
  const statePath=await realpath(state).catch(()=>null);
  const mountinfo=await readFile('/proc/self/mountinfo','utf8');
  const stateEntries=statePath===state?await readdir(state):[];
  if(!disposableOpenCodeMounts({platform:process.platform,uid:process.getuid(),root,mountinfo,statePath,stateEntries}))
    throw Error('OpenCode benchmark state needs read-only source and isolated writable scratch.');
}

function registeredCases(caseIds) {
  const {tracked,holdout}=briefQualificationInputs();
  let cases=[...tracked,...holdout];
  if(caseIds!==undefined){
    const invalid=()=>Error('Select a nonempty set of unique registered brief case IDs.');
    if(!Array.isArray(caseIds)||!caseIds.length||caseIds.length>cases.length)throw invalid();
    const requested=new Set(caseIds);
    cases=cases.filter(({caseId})=>requested.has(caseId));
    if(cases.length!==caseIds.length)throw invalid();
  }
  return cases.map(({caseId,taskText,sourceText})=>{
    const source=sourceText.split('\n').filter(line=>line.trim()).map((line,index)=>{
      const prefix='['+(index+1)+'] ';
      if(!line.startsWith(prefix))throw Error('Unexpected registered brief numbering.');
      return line.slice(prefix.length);
    }).join('\n');
    return {caseId,title:'Synthetic brief '+caseId,kind:'brief',request:taskText,source};
  });
}

async function readyPort(child,closed) {
  const timeout=AbortSignal.timeout(5000);
  return new Promise((resolve,reject)=>{
    const failed=()=>finish(Error('The disposable Work workspace did not start.'));
    const message=value=>{
      if(value?.type==='bfe-desktop-ready'&&isPort(value.port))finish(null,value.port);
    };
    function finish(error,value) {
      child.removeListener('message',message);
      timeout.removeEventListener('abort',failed);
      if(error)reject(error);else resolve(value);
    }
    child.on('message',message);
    timeout.addEventListener('abort',failed,{once:true});
    void closed.then(failed);
  });
}

function workApi(port) {
  const agent=new Agent({keepAlive:false,proxyEnv:{}});
  let cookie;
  return {
    close:()=>agent.destroy(),
    async login(key) {
      const {headers}=await this.call('/api/session',200,{key});
      const session=headers['set-cookie']?.[0]?.split(';')[0];
      if(!/^bfe_session=[a-f0-9]{64}$/.test(session??''))throw Error('Work did not issue an isolated session.');
      cookie=session;
    },
    call(path,expected,body) {
      return new Promise((resolve,reject)=>{
        const req=request({hostname:'127.0.0.1',port,path,method:body===undefined?'GET':'POST',
          agent,signal:AbortSignal.timeout(6000),headers:{Origin:'http://127.0.0.1:'+port,
            'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})}},res=>{
          const parts=[];
          let size=0;
          res.on('error',reject);
          res.on('data',part=>{
            size+=part.length;
            if(size>131072)req.destroy(Error('The Work response exceeded the benchmark limit.'));
            else parts.push(part);
          });
          res.on('end',()=>{
            if(res.statusCode!==expected)return reject(Error('Unexpected Work response status '+res.statusCode+'.'));
            try {
              resolve({headers:res.headers,value:JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(parts)))});
            }catch {reject(Error('The Work response was not valid JSON.'));}
          });
        });
        req.on('error',reject);
        req.end(body===undefined?undefined:JSON.stringify(body));
      });
    },
  };
}

async function findApprovedRoute(api,{model,engine,backend},identityField,identity) {
  const {value:inventory}=await api.call('/api/models',200);
  const matches=inventory.models.filter(row=>row.id===model&&row.engine===engine&&(row.backend??'ollama')===backend);
  const [row]=matches;
  if(matches.length!==1||row[identityField]!==identity||!digest.test(row.revision))
    throw Error('The approved Work model identity does not match the current local route.');
  if(row.readiness?.eligible!==true)throw Error('The approved Work model is held by readiness checks.');
  return row.revision;
}

async function pollAttempt(api,path,id,timeoutMs) {
  const expires=performance.now()+timeoutMs;
  let saved;
  do {
    const {value:task}=await api.call(path,200);
    if(task.attempts?.length!==1||task.attempts[0].id!==id||!['running','review','failed','cancelled'].includes(task.status))
      throw Error('The Work attempt ended outside the benchmark scope.');
    if(task.status!=='running')return task;
    saved=task;
    await delay(40);
  }while(performance.now()<expires);
  return saved;
}

async function finishAttempt(api,path,id,engine,timeoutMs) {
  const task=await pollAttempt(api,path,id,timeoutMs);
  if(task.status!=='running')return {task,deadlineReached:false};
  let stopRequested=false;
  try {
    if(engine==='opencode') {
      const control=task.live?.control;
      if(control?.attemptId!==id||control.owner!=='None')throw Error('Work terminal control is unavailable.');
      const {value:lease}=await api.call(path+'/terminal',200,{command:'take',attemptId:id,generation:control.generation});
      await api.call(path+'/terminal',200,{command:'stop',attemptId:id,generation:lease.generation,
        lease:lease.lease,confirm:true});
    }else await api.call(path+'/cancel',202,{version:task.version});
    stopRequested=true;
  }catch {
    // A regular finish can race Stop. Read back the attempt before recording it.
  }
  return {task:await pollAttempt(api,path,id,3000),deadlineReached:true,stopRequested};
}

// Preapproved synthetic cases only. The caller owns the sandbox and model.
// Work creates the attempts and receipts. The reviewer owns every decision.
export async function runWorkBriefBenchmark({route,providerPort,opencodePath,caseIds,onCase=()=>{},timeoutMs=180000}) {
  const {model,engine,backend}=route??{};
  const llama=backend==='llamacpp';
  const identityField=llama?'fingerprint':'digest';
  const approvalField=llama?'modelFingerprint':'modelDigest';
  const identity=route?.[approvalField];
  if(!isPort(providerPort)||typeof model!=='string'||model==='fixture'||!model.trim()||model.length>100||
    !['ollama','opencode'].includes(engine)||!['ollama','llamacpp'].includes(backend)||
    (llama&&engine!=='opencode')||!digest.test(identity??'')||
    (engine==='opencode'&&(typeof opencodePath!=='string'||!isAbsolute(opencodePath)))||
    !Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>180000||typeof onCase!=='function')
    throw Error('A pinned local Work model and bounded benchmark options are required.');
  const cases=registeredCases(caseIds);
  if(engine==='opencode')await requireDisposableOpenCodeState();
  const key=randomBytes(32).toString('hex');
  const env=Object.fromEntries(['PATH','HOME','TMPDIR','LC_ALL','SystemRoot','WINDIR','ComSpec','PATHEXT']
    .filter(name=>process.env[name]!==undefined).map(name=>[name,process.env[name]]));
  Object.assign(env,{BFE_PORT:'0',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:key,BFE_DESKTOP_BOOTSTRAP:'1',
    BFE_OLLAMA_PORT:llama?'1':String(providerPort),
    ...(llama?{BFE_LLAMACPP_PORT:String(providerPort)}:{}),
    ...(engine==='opencode'?{BFE_OPENCODE_EXECUTABLE:opencodePath}:{})});
  const child=fork(serverPath,[],{env,execArgv:[],windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  const closed=new Promise(resolve=>{
    child.once('error',()=>resolve());
    child.once('exit',()=>resolve());
  });
  let api;
  try {
    const port=await readyPort(child,closed);
    api=workApi(port);
    await api.login(key);
    const results=[];
    let batchRevision;
    for(const {caseId,...scope} of cases) {
      let row;
      if(scope.source==='') {
        await api.call('/api/tasks',400,scope);
        row={caseId,state:'missing-source',dispatched:false};
      }else{
        const routeRevision=await findApprovedRoute(api,route,identityField,identity);
        batchRevision??=routeRevision;
        if(batchRevision!==routeRevision)throw Error('The Work route changed during the benchmark.');
        const {value:created}=await api.call('/api/tasks',201,scope);
        if(!uuid.test(created.id)||created.sourceHash!==hash(scope.source)||created.source!==scope.source||
           created.request!==scope.request||created.status!=='draft'||created.attempts?.length!==0)
          throw Error('Work returned a different source scope.');
        const path='/api/tasks/'+created.id;
        const requestId=randomUUID();
        const {value:started}=await api.call(path+'/run',202,{
          requestId,version:created.version,sourceHash:created.sourceHash,approve:true,
          model,engine,backend,[approvalField]:identity,routeRevision,
        });
        const submission=started.runSubmission;
        if(!submission||submission.requestId!==requestId||submission.taskId!==created.id||
           !uuid.test(submission.attemptId)||submission.replayed!==false)
          throw Error('Work returned a different run identity.');
        const {task,deadlineReached,stopRequested}=await finishAttempt(api,path,submission.attemptId,engine,timeoutMs);
        const {value:receipt}=await api.call(path+'/receipt',200);
        const attempt=task.attempts[0];
        if(!validateReceiptExport(receipt).ok||!receipt.available||receipt.run.accepted!==false||
           receipt.run.runId!==receiptRunId(task.id)||receipt.run.attempts.length!==1||
           receipt.run.attempts[0].attemptId!==receiptAttemptId(task.id,attempt.id)||
           attempt.model!==model||attempt.backend!==backend||attempt.provider!==engine)
          throw Error('Work returned a receipt outside the approved attempt.');
        const executionIdentity=attempt[approvalField];
        if(executionIdentity!==identity||attempt.observedRouteRevision!==routeRevision)
          throw Error('Work did not report the pinned execution identity.');
        row={caseId,state:task.status,taskId:task.id,attemptId:attempt.id,receivedRouteRevision:routeRevision,
          dispatched:typeof attempt.execution?.dispatchedAt==='string',
          modelIdentity:executionIdentity,sourceSha256:created.sourceHash,elapsedMs:attempt.elapsedMs??null,
          proposal:attempt.artifact??null,accepted:false,outcomeKnown:receipt.run.attempts[0].outcomeKnown,
          diagnostic:/^BRIEF_DIAG_(?:PARSE|SHAPE|POINT|REFERENCE|QUANTITY|PROJECTION|OTHER|NO_HOST_PROJECTION|INCOMPLETE|EMPTY_OUTPUT)$/.test(attempt.problem ?? '')
            ? attempt.problem : null,
          usage:receipt.evidence.attempts[0].usage,...(deadlineReached?{deadlineReached,stopRequested}:{})};
      }
      results.push(row);
      await onCase(structuredClone(row));
      if(row.outcomeKnown===false||row.deadlineReached)break;
    }
    return results;
  } finally {
    api?.close();
    if(child.connected)child.disconnect();
    const force=setTimeout(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();},3000);
    try {await closed;}finally{clearTimeout(force);}
  }
}
