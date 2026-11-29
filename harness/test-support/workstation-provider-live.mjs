// Single real local-model acceptance runner for the native Workstation queue.
// Prepared for isolated Linux cloud lab execution only. Importing this module
// starts no server, child process, filesystem write or network connection.
import {fork} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {Agent,request} from 'node:http';
import {isAbsolute,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {receiptAttemptId,receiptRunId} from '../receipt-adapter.mjs';
import {validateReceiptExport} from '../receipt-contract.mjs';
import {isPort,requireDisposableOpenCodeState} from './work-brief-benchmark.mjs';

export const DEFAULT_PROVIDER_PORT=19853;
export const DEFAULT_OPENCODE_PATH='/opencode';
export const DEFAULT_TIMEOUT_MS=180000;
export const MAX_TIMEOUT_MS=240000;

export const WORKSTATION_LIVE_PROOF_CASE=Object.freeze({
  caseId:'workstation-live-brief-v1',
  title:'Synthetic workstation queue brief',
  kind:'brief',
  request:'Summarize the rollout status and next step.',
  source:[
    'Staging rehearsal finished on Tuesday with zero failed checks.',
    'Production cutover stays pending until Dana signs the backup checklist.',
    'Dana will review the backup checklist on Thursday morning.',
  ].join('\n'),
});

const serverPath=fileURLToPath(new URL('../server.mjs',import.meta.url));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const digest=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const jobIdPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const controlChars=/[\u0000-\u001f\u007f]/;
const t3Pattern=/\bt3(?:code|-code)?\b/i;

const OPTION_KEYS=new Set([
  'route','modelRoute','providerPort','opencodePath','timeoutMs','onProgress',
  'model','engine','backend','modelDigest','modelFingerprint',
]);
const ROUTE_KEYS=new Set(['model','engine','backend','modelDigest','modelFingerprint']);
const JOB_STATES=new Set(['queued','dispatching','completed','held','failed','cancelled']);
const ACTIVE_JOB_STATES=new Set(['queued','dispatching']);
const TASK_STATES=new Set(['draft','running','review','failed','cancelled']);
const TERMINAL_TASK_STATES=new Set(['review','failed']);

function isPlainObject(value) {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const proto=Object.getPrototypeOf(value);
  return proto===Object.prototype||proto===null;
}

export function normalizeLiveProofOptions(options={}) {
  const invalid=()=>Error('A pinned local Work model route and bounded live-proof options are required.');
  if(!isPlainObject(options)||Reflect.ownKeys(options).some(key=>typeof key!=='string'||!OPTION_KEYS.has(key)))
    throw invalid();
  const hasRoute=options.route!==undefined;
  const hasModelRoute=options.modelRoute!==undefined;
  if(hasRoute&&hasModelRoute)throw invalid();
  const nested=hasRoute?options.route:hasModelRoute?options.modelRoute:null;
  if(nested!==null) {
    if(!isPlainObject(nested)||Reflect.ownKeys(nested).some(key=>typeof key!=='string'||!ROUTE_KEYS.has(key)))
      throw invalid();
    for(const key of ROUTE_KEYS)if(options[key]!==undefined)throw invalid();
  }
  const routeSource=nested??options;
  const {model,engine,backend}=routeSource;
  const llama=backend==='llamacpp';
  const identityField=llama?'fingerprint':'digest';
  const approvalField=llama?'modelFingerprint':'modelDigest';
  const unusedApprovalField=llama?'modelDigest':'modelFingerprint';
  const identity=routeSource[approvalField];
  const providerPort=options.providerPort??DEFAULT_PROVIDER_PORT;
  const opencodePath=engine==='opencode'?(options.opencodePath??DEFAULT_OPENCODE_PATH):options.opencodePath;
  const timeoutMs=options.timeoutMs??DEFAULT_TIMEOUT_MS;
  const onProgress=options.onProgress??(()=>{});
  if(!isPort(providerPort)||
     typeof model!=='string'||model==='fixture'||!model.trim()||model.length>100||controlChars.test(model)||
     !['ollama','opencode'].includes(engine)||!['ollama','llamacpp'].includes(backend)||
     (llama&&engine!=='opencode')||routeSource[unusedApprovalField]!=null||!digest.test(identity??'')||
     (engine==='opencode'&&(typeof opencodePath!=='string'||!opencodePath||opencodePath.length>1024||
       controlChars.test(opencodePath)||!isAbsolute(opencodePath)))||
     (engine!=='opencode'&&opencodePath!==undefined)||
     !Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>MAX_TIMEOUT_MS||
     typeof onProgress!=='function')
    throw invalid();
  return Object.freeze({
    providerPort,
    opencodePath:engine==='opencode'?opencodePath:null,
    timeoutMs,
    onProgress,
    route:Object.freeze({
      model,
      engine,
      backend,
      [approvalField]:identity,
    }),
    identityField,
    approvalField,
    identity,
  });
}

function mergeLiveProofOptions(defaults,overrides) {
  if(!isPlainObject(defaults)||!isPlainObject(overrides))
    throw Error('A pinned local Work model route and bounded live-proof options are required.');
  const merged={...defaults,...overrides};
  if(Object.hasOwn(overrides,'route'))delete merged.modelRoute;
  if(Object.hasOwn(overrides,'modelRoute'))delete merged.route;
  if(Object.hasOwn(overrides,'route')||Object.hasOwn(overrides,'modelRoute')) {
    for(const key of ROUTE_KEYS)if(!Object.hasOwn(overrides,key))delete merged[key];
  }
  return merged;
}

export function createWorkstationProviderLive(defaults={}) {
  if(!isPlainObject(defaults)||Reflect.ownKeys(defaults).some(key=>typeof key!=='string'||!OPTION_KEYS.has(key)))
    throw Error('A pinned local Work model route and bounded live-proof options are required.');
  const base={
    ...defaults,
    ...(isPlainObject(defaults.route)?{route:{...defaults.route}}:{}),
    ...(isPlainObject(defaults.modelRoute)?{modelRoute:{...defaults.modelRoute}}:{}),
  };
  return Object.freeze({
    run(overrides={}) {
      return runWorkstationProviderLive(mergeLiveProofOptions(base,overrides));
    },
  });
}

async function readyPort(child,closed) {
  const timeout=AbortSignal.timeout(8000);
  return new Promise((resolveReady,rejectReady)=>{
    const failed=()=>finish(Error('The disposable Work workspace did not start.'));
    const message=value=>{
      if(value?.type==='bfe-desktop-ready'&&isPort(value.port))finish(null,value.port);
    };
    function finish(error,value) {
      child.removeListener('message',message);
      timeout.removeEventListener('abort',failed);
      if(error)rejectReady(error);else resolveReady(value);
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
      if(!/^bfe_session=[a-f0-9]{64}$/.test(session??''))
        throw Error('Work did not issue an isolated session.');
      cookie=session;
    },
    call(path,expected,body) {
      const allowed=Array.isArray(expected)?expected:[expected];
      return new Promise((resolveCall,rejectCall)=>{
        const req=request({
          hostname:'127.0.0.1',
          port,
          path,
          method:body===undefined?'GET':'POST',
          agent,
          signal:AbortSignal.timeout(8000),
          headers:{
            Origin:'http://127.0.0.1:'+port,
            'Content-Type':'application/json',
            ...(cookie?{Cookie:cookie}:{}),
          },
        },res=>{
          const parts=[];
          let size=0;
          res.on('error',rejectCall);
          res.on('data',part=>{
            size+=part.length;
            if(size>131072)req.destroy(Error('The Work response exceeded the live proof limit.'));
            else parts.push(part);
          });
          res.on('end',()=>{
            if(!allowed.includes(res.statusCode))
              return rejectCall(Error('Unexpected Work response status '+res.statusCode+' for '+path+'.'));
            try {
              const text=new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(parts));
              resolveCall({status:res.statusCode,headers:res.headers,text,value:JSON.parse(text)});
            } catch {
              rejectCall(Error('The Work response was not valid JSON.'));
            }
          });
        });
        req.on('error',rejectCall);
        req.end(body===undefined?undefined:JSON.stringify(body));
      });
    },
  };
}

function assertLoopbackEndpoint(endpoint,expectedPort) {
  if(typeof endpoint!=='string')throw Error('The Work route did not report a loopback endpoint.');
  let parsed;
  try {parsed=new URL(endpoint);} catch {throw Error('The Work route reported an invalid endpoint URL.');}
  if(parsed.protocol!=='http:'||parsed.hostname!=='127.0.0.1'||
     (parsed.port||'80')!==String(expectedPort)||parsed.pathname!=='/'||
     parsed.username||parsed.password||parsed.search||parsed.hash||
     endpoint!=='http://127.0.0.1:'+expectedPort)
    throw Error('The Work route endpoint is not confined to the approved loopback port.');
}

async function verifyApprovedLoopbackRoute(api,{model,engine,backend,identityField,identity,providerPort}) {
  const {value:inventory}=await api.call('/api/models',200);
  if(!Array.isArray(inventory?.models))throw Error('Work returned an invalid model inventory.');
  for(const candidate of inventory.models) {
    if(candidate?.engine==='fixture')continue;
    if(candidate?.remote===true)throw Error('Work reported a remote model route during loopback verification.');
    if(candidate?.endpoint!=null) {
      let url;
      try {url=new URL(candidate.endpoint);} catch {throw Error('Work reported a malformed provider endpoint.');}
      if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.username||url.password||url.search||url.hash)
        throw Error('Work reported a non-loopback provider endpoint.');
    }
  }
  const matches=inventory.models.filter(row=>row.id===model&&row.engine===engine&&(row.backend??'ollama')===backend);
  const [row]=matches;
  if(matches.length!==1||row[identityField]!==identity||!digest.test(row.revision??''))
    throw Error('The approved Work model identity does not match the current local route.');
  if(row.readiness?.eligible!==true)
    throw Error('The approved Work model is held by readiness checks.');
  assertLoopbackEndpoint(row.endpoint,providerPort);
  if(backend==='ollama'&&(row.remote!==false||row.cloudDisabled!==true))
    throw Error('The local Ollama route does not confirm offline loopback configuration.');
  return row;
}

function assertPublicJob(row,expectedTaskId) {
  if(!isPlainObject(row))throw Error('Work returned an invalid queue job record.');
  if(typeof row.id!=='string'||!jobIdPattern.test(row.id)||
     typeof row.taskId!=='string'||!JOB_STATES.has(row.state))
    throw Error('Work returned a malformed queue job state.');
  if(expectedTaskId!==undefined&&row.taskId!==expectedTaskId)
    throw Error('Work returned a queue job for a different task.');
  for(const key of Object.keys(row)) {
    if(/claim|source|prompt|secret|token/i.test(key))
      throw Error('Work exposed a forbidden field on a public queue job.');
  }
}

function assertNoPrivateLeak(text,scope,sourceLines,{forbidClaims=false,forbidRawDigests=false}={}) {
  if(text.includes(scope.source)||text.includes(scope.request)||text.includes(scope.title)||
     sourceLines.some(line=>text.includes(line)))
    throw Error('Work exposed synthetic task text in a metadata or receipt surface.');
  if(t3Pattern.test(text))
    throw Error('Work referenced T3 on a native Workstation surface.');
  if(forbidClaims&&/claimId|"source"|"prompt"/i.test(text))
    throw Error('Work exposed claim or prompt fields in the queue listing.');
  if(forbidRawDigests&&/[a-f0-9]{64}/.test(text))
    throw Error('Work exposed a raw 64-character digest in the receipt export.');
}

async function readQueueSnapshot(api,path,taskId,jobId) {
  const {text:queueText,value:queueBody}=await api.call('/api/workstation/queue',200);
  if(!Array.isArray(queueBody?.jobs))throw Error('Work returned an invalid workstation queue listing.');
  for(const entry of queueBody.jobs)assertPublicJob(entry);
  const jobRow=queueBody.jobs.find(entry=>entry.id===jobId);
  if(!jobRow)throw Error('The submitted workstation queue job was missing from the queue listing.');
  assertPublicJob(jobRow,taskId);
  const {text:taskText,value:task}=await api.call(path,200);
  if(task?.id!==taskId||!TASK_STATES.has(task.status)||!Array.isArray(task.attempts)||task.attempts.length>1)
    throw Error('The queued Work task entered an unexpected state.');
  const summary=task.workstation?.queue;
  if(summary!=null) {
    if(summary.id!==jobId||!JOB_STATES.has(summary.state)||
       !(summary.reason==null||typeof summary.reason==='string')||
       !Number.isSafeInteger(summary.updatedAtMs)||summary.updatedAtMs<=0)
      throw Error('The task workstation queue summary is malformed.');
  }
  return {job:jobRow,queueText,task,taskText};
}

function isSettledSnapshot(snapshot) {
  return !ACTIVE_JOB_STATES.has(snapshot.job.state)&&
    snapshot.task.status!=='running'&&
    snapshot.task.workstation?.queue!=null&&
    !ACTIVE_JOB_STATES.has(snapshot.task.workstation.queue.state);
}

async function pollUntilSettled(api,path,taskId,jobId,timeoutMs) {
  const expires=performance.now()+timeoutMs;
  let latest;
  do {
    latest=await readQueueSnapshot(api,path,taskId,jobId);
    if(isSettledSnapshot(latest))return {...latest,settled:true};
    await delay(50);
  } while(performance.now()<expires);
  return {...latest,settled:false};
}

async function stopTimedOutRun(api,path,snapshot,engine) {
  try {
    if(snapshot.job.state==='queued'&&snapshot.task.status==='draft') {
      await api.call(path+'/queue-stop',[200,409],{jobId:snapshot.job.id});
      return;
    }
    if(snapshot.task.status==='running') {
      const attemptId=snapshot.task.attempts?.[0]?.id;
      if(engine==='opencode'&&attemptId) {
        const control=snapshot.task.live?.control;
        if(control?.attemptId===attemptId&&control.owner==='None') {
          const {value:lease}=await api.call(path+'/terminal',200,{
            command:'take',attemptId,generation:control.generation,
          });
          await api.call(path+'/terminal',200,{
            command:'stop',attemptId,generation:lease.generation,lease:lease.lease,confirm:true,
          });
        }
      } else {
        await api.call(path+'/cancel',[202,409],{version:snapshot.task.version});
      }
    }
  } catch {
    // A regular completion can race timeout teardown.
  }
}

export async function runWorkstationProviderLive(options={}) {
  const config=normalizeLiveProofOptions(options);
  const {providerPort,opencodePath,timeoutMs,onProgress,route,identityField,approvalField,identity}=config;
  const {model,engine,backend}=route;
  const llama=backend==='llamacpp';
  if(engine==='opencode')await requireDisposableOpenCodeState();
  const key=randomBytes(32).toString('hex');
  const env=Object.fromEntries(['PATH','HOME','TMPDIR','LC_ALL','SystemRoot','WINDIR','ComSpec','PATHEXT']
    .filter(name=>process.env[name]!==undefined).map(name=>[name,process.env[name]]));
  Object.assign(env,{
    BFE_PORT:'0',
    BFE_TEST_MEMORY:'1',
    BFE_TEST_KEY:key,
    BFE_DESKTOP_BOOTSTRAP:'1',
    BFE_OLLAMA_PORT:llama?(providerPort===1?'2':'1'):String(providerPort),
    ...(llama?{BFE_LLAMACPP_PORT:String(providerPort)}:{}),
    ...(engine==='opencode'?{BFE_OPENCODE_EXECUTABLE:opencodePath}:{}),
  });
  const child=fork(serverPath,[],{env,execArgv:[],windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  const closed=new Promise(resolveClose=>{
    child.once('error',()=>resolveClose());
    child.once('exit',()=>resolveClose());
  });
  let api;
  try {
    const port=await readyPort(child,closed);
    api=workApi(port);
    await api.login(key);
    const selectedRoute=await verifyApprovedLoopbackRoute(api,{
      model,engine,backend,identityField,identity,providerPort,
    });
    const routeRevision=selectedRoute.revision;
    const {caseId,...scope}=WORKSTATION_LIVE_PROOF_CASE;
    const sourceLines=scope.source.split('\n').filter(Boolean);
    const {value:created}=await api.call('/api/tasks',201,scope);
    if(!uuid.test(created?.id??'')||created.sourceHash!==sha256(scope.source)||
       created.source!==scope.source||created.request!==scope.request||
       created.kind!=='brief'||created.status!=='draft'||
       !Number.isSafeInteger(created.version)||created.version<1||
       created.attempts?.length!==0||(created.workstation?.queue??null)!==null)
      throw Error('Work returned a different task scope.');
    const path='/api/tasks/'+created.id;
    const requestId=randomUUID();
    const approvalBody={
      requestId,
      version:created.version,
      sourceHash:created.sourceHash,
      approve:true,
      model,
      engine,
      backend,
      [approvalField]:identity,
      routeRevision,
    };
    const {value:queued}=await api.call(path+'/queue',202,approvalBody);
    assertPublicJob(queued?.job,created.id);
    const submittedJob=queued.job;
    await onProgress({phase:'queued',taskId:created.id,jobId:submittedJob.id,jobState:submittedJob.state});

    const outcome=await pollUntilSettled(api,path,created.id,submittedJob.id,timeoutMs);
    if(!outcome.settled) {
      await stopTimedOutRun(api,path,outcome,engine);
      await pollUntilSettled(api,path,created.id,submittedJob.id,5000).catch(()=>{});
      throw Error('The Workstation live queue proof timed out after '+timeoutMs+' ms.');
    }
    const {job:settledJob,queueText,task,taskText}=outcome;
    assertNoPrivateLeak(queueText,scope,sourceLines,{forbidClaims:true});
    if(/claim|secret|token/i.test(JSON.stringify(task.workstation??null))||t3Pattern.test(taskText))
      throw Error('Work exposed internal claim or T3 metadata in the task view.');
    if(task.workstation?.queue?.id!==submittedJob.id||task.workstation.queue.state!==settledJob.state)
      throw Error('The task workstation queue summary does not match the settled queue job.');

    if(!TERMINAL_TASK_STATES.has(task.status)||task.attempts.length!==1)
      throw Error('The queued Work attempt did not finish in review or failed state (got '+task.status+').');
    const expectedJobStates=task.status==='review'?['completed']:['failed','completed'];
    if(!expectedJobStates.includes(settledJob.state))
      throw Error('The queue job settled in unexpected state '+settledJob.state+' for task status '+task.status+'.');

    const [attempt]=task.attempts;
    if(!uuid.test(attempt?.id??'')||attempt.model!==model||attempt.provider!==engine||attempt.backend!==backend)
      throw Error('Work recorded an attempt outside the approved route.');
    const executionIdentity=attempt[approvalField];
    if(executionIdentity!==identity||attempt.approvedRouteRevision!==routeRevision||
       attempt.observedRouteRevision!==routeRevision)
      throw Error('Work did not preserve the exact approved digest and route revision.');
    if(attempt.execution?.phase!=='settled'||typeof attempt.execution.dispatchedAt!=='string'||
       !Number.isFinite(Date.parse(attempt.execution.dispatchedAt)))
      throw Error('Work did not record a settled provider dispatch.');

    const {text:receiptText,value:receipt}=await api.call(path+'/receipt',200);
    assertNoPrivateLeak(receiptText,scope,sourceLines,{forbidRawDigests:true});
    if(!validateReceiptExport(receipt).ok||receipt.available!==true||
       receipt.run.accepted!==false||receipt.run.attemptsComplete!==true||
       receipt.run.runId!==receiptRunId(task.id)||
       receipt.run.attempts.length!==1||receipt.evidence.attempts.length!==1)
      throw Error('Work returned an invalid or incomplete receipt export.');

    const [runAttempt]=receipt.run.attempts;
    const [attemptEvidence]=receipt.evidence.attempts;
    const expectedProvider=engine==='opencode'?'opencode+'+backend:engine;
    const expectedReceiptStatus=task.status==='review'?'succeeded':'failed';
    const expectedUsageEvidence=engine==='opencode'?'OpenCode reported':'provider reported';
    if(runAttempt.attemptId!==receiptAttemptId(task.id,attempt.id)||
       attemptEvidence.attemptId!==runAttempt.attemptId||
       runAttempt.provider!==expectedProvider||runAttempt.model!=='withheld'||
       runAttempt.status!==expectedReceiptStatus||runAttempt.outcomeKnown!==true||
       attemptEvidence.backend!==backend||attemptEvidence.executionPhase!=='settled'||
       attemptEvidence.outcomeBasis!=='provider-settled'||attemptEvidence.recovery!=='none'||
       attemptEvidence.usage?.evidence!==expectedUsageEvidence||
       receipt.evidence.inputIdentity?.basis!=='attempt-scope-hash-recomputed'||
       receipt.evidence.inputIdentity?.attemptsVerified!==1)
      throw Error('Work receipt did not confirm known real-provider settlement for the approved input.');

    const result={
      caseId,
      taskId:task.id,
      attemptId:attempt.id,
      jobId:settledJob.id,
      jobState:settledJob.state,
      state:task.status,
      endpoint:selectedRoute.endpoint,
      loopbackOnly:true,
      engine,
      backend,
      model,
      identityField:approvalField,
      modelIdentity:executionIdentity,
      approvedRouteRevision:attempt.approvedRouteRevision,
      observedRouteRevision:attempt.observedRouteRevision,
      receivedRouteRevision:routeRevision,
      sourceSha256:created.sourceHash,
      dispatched:true,
      dispatchedAt:attempt.execution.dispatchedAt,
      executionPhase:attempt.execution.phase,
      elapsedMs:attempt.elapsedMs??null,
      accepted:false,
      receipt:{
        formatVersion:receipt.formatVersion,
        runId:receipt.run.runId,
        attemptId:runAttempt.attemptId,
        provider:runAttempt.provider,
        status:runAttempt.status,
        outcomeKnown:runAttempt.outcomeKnown,
        outcomeBasis:attemptEvidence.outcomeBasis,
        attemptsVerified:receipt.evidence.inputIdentity.attemptsVerified,
        usage:attemptEvidence.usage,
      },
      review:{
        evaluated:false,
        requiresHumanReview:true,
        proposalPresent:attempt.artifact!=null,
        structuralChecks:Array.isArray(attempt.checks)?attempt.checks:[],
        problem:attempt.problem??null,
      },
      proposal:attempt.artifact??null,
      outcomeKnown:runAttempt.outcomeKnown,
      usage:attemptEvidence.usage,
    };
    await onProgress({phase:'settled',taskId:task.id,jobId:settledJob.id,jobState:settledJob.state,state:task.status});
    return result;
  } finally {
    api?.close();
    if(child.connected)child.disconnect();
    const force=setTimeout(()=>{
      if(child.exitCode===null&&child.signalCode===null)child.kill();
    },3000);
    try {await closed;} finally {clearTimeout(force);}
  }
}

export function parseCliArgs(argv) {
  const map=new Map([
    ['--provider-port','providerPort'],
    ['--opencode-path','opencodePath'],
    ['--timeout-ms','timeoutMs'],
    ['--model','model'],
    ['--engine','engine'],
    ['--backend','backend'],
    ['--model-fingerprint','modelFingerprint'],
    ['--model-digest','modelDigest'],
  ]);
  if(!Array.isArray(argv)||argv.length===0||argv.length%2!==0)
    throw Error('Supply --key value arguments for the Workstation live queue proof.');
  const out={};
  for(let index=0;index<argv.length;index+=2) {
    const flag=argv[index],raw=argv[index+1];
    const key=map.get(flag);
    if(!key||typeof raw!=='string'||Object.hasOwn(out,key))
      throw Error('Unsupported or duplicate CLI option.');
    if(key==='providerPort'||key==='timeoutMs') {
      if(!/^\d{1,9}$/.test(raw))throw Error('Numeric CLI option must be a base-10 integer.');
      out[key]=Number(raw);
    } else {
      out[key]=raw;
    }
  }
  return normalizeLiveProofOptions(out);
}

async function main() {
  try {
    const parsed=parseCliArgs(process.argv.slice(2));
    const result=await runWorkstationProviderLive({
      providerPort:parsed.providerPort,
      ...(parsed.opencodePath!==null?{opencodePath:parsed.opencodePath}:{}),
      timeoutMs:parsed.timeoutMs,
      route:parsed.route,
    });
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
  } catch(error) {
    const message=typeof error?.message==='string'&&!controlChars.test(error.message)&&error.message.length<=300
      ? error.message : 'Workstation live provider proof failed.';
    process.stderr.write(message+'\n');
    process.exitCode=1;
  }
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
