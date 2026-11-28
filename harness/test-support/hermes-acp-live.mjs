import {createHash} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {createHermesAcpTransport} from '../providers/hermes-acp-transport.mjs';
import {createHermesBrief} from '../providers/hermes.mjs';

// Qualification driver for one pinned, host-isolated Hermes ACP stdio process.
// It owns no launch path. The host supplies spawn() and, per process, teardown().
// Everything here is fail closed: a missing or unverified host fact blocks the
// run before any approved input reaches the engine, and an unverified outcome is
// reported as unresolved, never inferred. Nothing here assumes the real Hermes
// command, version or wire shape. The adapters still check the wire identity.
//
// host.spawn({role, pin, signal}) resolves to:
//   {readable, writable, cwd, attestation, observeModelActivity, teardown}
//   readable/writable  Node byte streams for the engine stdout/stdin.
//   cwd                absolute disposable source directory (no tools, no mcp).
//   attestation        exactly ATTESTATION_KEYS, every claim host-verified for
//                      this process before it was handed over.
//   observeModelActivity({processId, model, promptSha256, inFlight, signal})
//                      verifies this exact turn's active or idle state at the endpoint.
//   teardown()         resolves exactly TEARDOWN_KEYS after the host has ended the
//                      whole process tree, ended the pipes and measured and removed
//                      the scratch. It must be safe to call once only.

export const HERMES_ACP_QUALIFICATION_SCHEMA='cydeworks.hermes-acp-qualification.v1';

// Finite, local and synthetic. No numerals, so cited quantities stay trivial.
export const HERMES_ACP_SYNTHETIC_INPUT=Object.freeze({
  kind:'brief',
  request:'Summarize the synthetic shipping source in a short cited brief. Use exact source wording for each fact and include the signoff status.',
  source:['The synthetic shipping plan is ready.','Supervisor signoff is pending.',
    'Dana will confirm the carrier on Friday.'].join('\n'),
});

const PIN_KEYS=['agentVersion','model','toolSha256','modelEndpoint','timeoutMs','cleanupMs','spawnTimeoutMs',
  'hostDeadlineMs','maxScratchBytes','maxFrameBytes'];
const ATTESTATION_KEYS=['processId','networkNone','sourceReadonly','toolchainReadonly','toolSha256',
  'modelEndpointIdentity','scratchLimitBytes','hostDeadlineMs'];
const TEARDOWN_KEYS=['engineExited','processTree','scratch','forcedKill','modelRequests'];

const REASONS=['spawn-failed','spawn-timeout','spawn-contract-invalid','attestation-shape','attestation-process-identity',
  'network-none-unverified','source-readonly-unverified','toolchain-readonly-unverified','tool-identity-mismatch',
  'model-endpoint-mismatch','scratch-limit-mismatch','host-deadline-mismatch','process-identity-reused',
  'teardown-shape','teardown-failed','teardown-timeout','engine-exit-unverified','process-tree-unverified',
  'scratch-over-limit','scratch-not-removed','model-dispatch-unproven','brief-unsettled','brief-output-invalid',
  'prompt-input-mismatch','call-count-mismatch','spawn-cleanup-unresolved','model-in-flight-unproven','cancel-not-exercised',
  'cancel-acknowledgement-unverified','model-idle-unverified','channel-drain-unverified','cancelled-output-released'];
const ENUMS=new Set([HERMES_ACP_QUALIFICATION_SCHEMA,'qualified','blocked','failed','brief','cancel','unresolved',
  'not-attempted','not-exercised','none','cancelled','other',...REASONS]);

const hex64=/^[a-f0-9]{64}$/;
const sha=value=>createHash('sha256').update(String(value),'utf8').digest('hex');
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const identity=value=>typeof value==='string'&&/^[^\s\p{Cc}]{1,200}$/u.test(value);
const int=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;

// Exact own data properties only: no accessors, no extra keys, no missing keys.
function read(value,keys) {
  if(!record(value))return null;
  if(Reflect.ownKeys(value).length!==keys.length)return null;
  const out={};
  for(const key of keys) {
    const descriptor=Object.getOwnPropertyDescriptor(value,key);
    if(!descriptor||!('value' in descriptor))return null;
    out[key]=descriptor.value;
  }
  return out;
}

function ordered(value,depth=0) {
  if(depth>8)throw Error('Too deep.');
  if(Array.isArray(value))return value.map(item=>ordered(item,depth+1));
  if(record(value))return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key],depth+1)]));
  return value;
}
const digestOf=value=>{try {return sha(JSON.stringify(ordered(value)));} catch {return null;}};

export function normalizeHermesAcpPin(value) {
  const pin=read(value,PIN_KEYS);
  if(!pin||!identity(pin.agentVersion)||!identity(pin.model)||typeof pin.toolSha256!=='string'||
      !hex64.test(pin.toolSha256)||!identity(pin.modelEndpoint)||!int(pin.timeoutMs,1000,180000)||
      !int(pin.cleanupMs,250,5000)||!int(pin.spawnTimeoutMs,250,60000)||
      !int(pin.hostDeadlineMs,Number(pin.timeoutMs)+Number(pin.cleanupMs),600000)||
      !int(pin.maxScratchBytes,1,1073741824)||!int(pin.maxFrameBytes,64,1048576))
    throw new TypeError('Hermes ACP qualification needs one complete bounded pin.');
  return Object.freeze(pin);
}

// Returns a reason code, or null when every per-process fact matches the pin.
export function verifyHermesAcpAttestation(value,pin) {
  const claim=read(value,ATTESTATION_KEYS);
  if(!claim)return 'attestation-shape';
  if(!identity(claim.processId))return 'attestation-process-identity';
  if(claim.networkNone!==true)return 'network-none-unverified';
  if(claim.sourceReadonly!==true)return 'source-readonly-unverified';
  if(claim.toolchainReadonly!==true)return 'toolchain-readonly-unverified';
  if(claim.toolSha256!==pin.toolSha256)return 'tool-identity-mismatch';
  if(claim.modelEndpointIdentity!==pin.modelEndpoint)return 'model-endpoint-mismatch';
  if(claim.scratchLimitBytes!==pin.maxScratchBytes)return 'scratch-limit-mismatch';
  if(claim.hostDeadlineMs!==pin.hostDeadlineMs)return 'host-deadline-mismatch';
  return null;
}

// Returns {reason, dispatchCount, forcedKill, scratchBytes}; reason is null only
// when the host proved process-tree exit, bounded scratch removal and the
// request count seen at the approved model endpoint.
export function verifyHermesAcpTeardown(value,pin) {
  const bad=reason=>({reason,dispatchCount:null,forcedKill:null,scratchBytes:null});
  const evidence=read(value,TEARDOWN_KEYS);
  const tree=read(evidence?.processTree,['verified','remaining']);
  const scratch=read(evidence?.scratch,['bytes','removed']);
  const requests=read(evidence?.modelRequests,['endpointIdentity','count','processId','model','promptSha256']);
  if(!evidence||!tree||!scratch||typeof evidence.forcedKill!=='boolean'||
      !int(scratch.bytes,0,Number.MAX_SAFE_INTEGER)||
      typeof tree.remaining!=='number')return bad('teardown-shape');
  if(evidence.engineExited!==true)return bad('engine-exit-unverified');
  if(tree.verified!==true||tree.remaining!==0)return bad('process-tree-unverified');
  if(scratch.bytes>pin.maxScratchBytes)return bad('scratch-over-limit');
  if(scratch.removed!==true)return bad('scratch-not-removed');
  const dispatchValid=requests&&int(requests.count,0,1)&&identity(requests.processId)&&requests.model===pin.model&&
    ((requests.count===0&&requests.promptSha256===null)||
      (typeof requests.promptSha256==='string'&&hex64.test(requests.promptSha256)));
  const dispatchReason=dispatchValid&&requests.endpointIdentity!==pin.modelEndpoint?'model-endpoint-mismatch':null;
  return {reason:null,dispatchCount:dispatchValid&&!dispatchReason?requests.count:null,
    dispatchIdentity:dispatchValid&&!dispatchReason?requests:null,dispatchReason,
    forcedKill:evidence.forcedKill,scratchBytes:scratch.bytes};
}

// A receipt may hold only digests, bounded counters, booleans, null and fixed
// enum words. Any other string is a defect, so no source, output or host text
// can reach it.
export function assertDigestOnlyReceipt(value) {
  const bad=()=>Error('The qualification receipt must hold digests only.');
  const visit=(item,depth)=>{
    if(depth>6)throw bad();
    if(item===null||typeof item==='boolean')return;
    if(typeof item==='number'){if(!int(item,0,Number.MAX_SAFE_INTEGER))throw bad();return;}
    if(typeof item==='string'){if(hex64.test(item)||ENUMS.has(item))return;throw bad();}
    if(Array.isArray(item)){if(item.length>64)throw bad();for(const entry of item)visit(entry,depth+1);return;}
    if(record(item)){
      for(const [key,entry] of Object.entries(item)){
        if(!/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(key))throw bad();
        visit(entry,depth+1);
      }
      return;
    }
    throw bad();
  };
  visit(value,0);
  return value;
}

const expectedCitations = new Set([
  '- The synthetic shipping plan is ready [1].',
  '- Supervisor signoff is pending [2].',
  '- Dana will confirm the carrier on Friday [3].',
]);

function citedOutput(artifact) {
  if(!record(artifact)||typeof artifact.content!=='string'||typeof artifact.summary!=='string'||
      artifact.content.length>8192)return null;
  const rows=artifact.content.split('\n');
  if(!rows.includes('- Supervisor signoff is pending [2].')||new Set(rows).size!==rows.length||
      !rows.every(row=>expectedCitations.has(row)))return null;
  return {lines:rows.length};
}

async function spawnBounded(host,spawn,role,pin) {
  const controller=new AbortController();
  const timedOut=Symbol('timeout');
  let timer;
  const pending=Promise.resolve().then(()=>spawn.call(host,Object.freeze({role,pin,signal:controller.signal})));
  const limit=new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(timedOut);},pin.spawnTimeoutMs);});
  try {
    const value=await Promise.race([pending,limit]);
    if(value===timedOut) {
      // A process that arrives late still receives host teardown.
      pending.then(late=>typeof late?.teardown==='function'?late.teardown():undefined).catch(()=>{});
      return {reason:'spawn-timeout'};
    }
    return {spawned:value};
  } catch {
    return {reason:'spawn-failed'};
  } finally {
    clearTimeout(timer);
  }
}

const blankRecord=role=>({role,processSha256:null,attestationSha256:null,teardownSha256:null,attested:false,
  teardownVerified:false,forcedKill:null,scratchBytes:null,dispatchCount:null,
  calls:{initialize:0,newSession:0,prompt:0,cancel:0},promptSha256:null,settled:false,
  adapterProcessExited:false,channelDrained:false,modelInFlight:false,cancelSent:false,
  cancelAcknowledged:false,modelIdleAfterCancel:false,wireStopReason:'none',
  artifactSha256:null,summarySha256:null,lineCount:null,usage:null});

async function runProcess({host,spawn,role,pin,previousIds}) {
  const input=HERMES_ACP_SYNTHETIC_INPUT;
  const out={role,reasons:new Set(),blocked:false,cancelOutcome:null,record:blankRecord(role)};
  const rec=out.record;
  // A pre-dispatch reason blocks the run: the approved input never reached the engine.
  const fail=(reason,preDispatch=false)=>{out.reasons.add(reason);if(preDispatch)out.blocked=true;};

  const started=await spawnBounded(host,spawn,role,pin);
  if(started.reason){fail(started.reason,true);fail('spawn-cleanup-unresolved');return out;}
  const spawned=started.spawned;
  const readable=spawned?.readable,writable=spawned?.writable,cwd=spawned?.cwd;
  const teardownFn=spawned?.teardown,attestation=spawned?.attestation;
  const observeModelActivity=spawned?.observeModelActivity;

  let teardownPromise;
  const teardownOnce=()=>teardownPromise??=Promise.resolve()
    .then(()=>teardownFn.call(spawned)).then(value=>({ok:true,value}),()=>({ok:false}));
  const boundedTeardown=async()=>{
    if(typeof teardownFn!=='function')return {ok:false};
    let timer;
    try {
      return await Promise.race([teardownOnce(),
        new Promise(resolve=>{timer=setTimeout(()=>resolve({ok:false,timedOut:true}),pin.cleanupMs);})]);
    } finally {
      clearTimeout(timer);
    }
  };
  const settleTeardown=async()=>{
    const done=await boundedTeardown();
    const check=done.ok?verifyHermesAcpTeardown(done.value,pin)
      :{reason:done.timedOut?'teardown-timeout':'teardown-failed',dispatchCount:null};
    rec.teardownSha256=done.ok?digestOf(done.value):null;
    if(check.reason)fail(check.reason);
    else {
      rec.teardownVerified=true;rec.forcedKill=check.forcedKill;
      rec.scratchBytes=check.scratchBytes;
    }
    if(check.dispatchReason)fail(check.dispatchReason);
    return check;
  };

  if(typeof teardownFn!=='function'||typeof cwd!=='string'||!isAbsolute(cwd)||!readable||!writable||
      (role==='cancel'&&typeof observeModelActivity!=='function')) {
    fail('spawn-contract-invalid',true);
    await settleTeardown();
    return out;
  }
  let problem=verifyHermesAcpAttestation(attestation,pin);
  if(!problem&&previousIds.has(attestation.processId))problem='process-identity-reused';
  if(problem) {
    fail(problem,true);
    await settleTeardown();
    return out;
  }
  previousIds.add(attestation.processId);
  rec.attested=true;
  rec.processSha256=sha(attestation.processId);
  rec.attestationSha256=digestOf(attestation);

  const calls=rec.calls;
  const stop=new AbortController();
  const observation=new AbortController();
  let promptText=null;
  let promptReply;
  function checkModelActivity(inFlight,signal) {
    const dispatch={processId:attestation.processId,model:pin.model,promptSha256:sha(promptText)};
    return Promise.resolve().then(()=>observeModelActivity.call(spawned,{...dispatch,inFlight,signal}))
      .then(evidence=>{
        const seen=read(evidence,['processId','model','promptSha256','endpointIdentity','inFlight']);
        return !signal.aborted&&seen?.inFlight===inFlight&&seen.endpointIdentity===pin.modelEndpoint&&
          seen.processId===dispatch.processId&&seen.model===dispatch.model&&seen.promptSha256===dispatch.promptSha256;
      }).catch(()=>false);
  }
  const runner=createHermesBrief({agentVersion:pin.agentVersion,timeoutMs:pin.timeoutMs,cleanupMs:pin.cleanupMs,
    open(handlers) {
      const transport=createHermesAcpTransport({readable,writable,handlers,maxFrameBytes:pin.maxFrameBytes,
        cleanupTimeoutMs:pin.cleanupMs-100,
        async hostCleanup() {
          const done=await teardownOnce();
          return {engineExited:done.ok&&read(done.value,TEARDOWN_KEYS)?.engineExited===true};
        }});
      const wire=transport.connection;
      return {cwd,async close() {
        const cleanup=await transport.close();
        rec.channelDrained=cleanup.channelDrained===true;
        return cleanup;
      },connection:{
        initialize:params=>{calls.initialize++;return wire.initialize(params);},
        newSession:params=>{calls.newSession++;return wire.newSession(params);},
        prompt:params=>{
          calls.prompt++;
          promptText=params?.prompt?.[0]?.text??null;
          promptReply=wire.prompt(params);
          promptReply.then(value=>{rec.wireStopReason=value?.stopReason==='cancelled'?'cancelled':'other';},()=>{});
          if(role==='cancel') {
            checkModelActivity(true,observation.signal)
              .then(seen=>{
                if(observation.signal.aborted||rec.wireStopReason!=='none'||!seen)return;
                rec.modelInFlight=true;
                stop.abort();
              }).catch(()=>{});
          }
          return promptReply;
        },
        async cancel(params) {
          if(role==='cancel'&&!stop.signal.aborted)return;
          calls.cancel++;
          if(role!=='cancel')return wire.cancel(params);
          const cancelPhase=new AbortController();
          let timer;
          try {
            const observed=wire.cancel(params).then(async()=>{
              if(cancelPhase.signal.aborted||teardownPromise)return;
              rec.cancelSent=true;
              const value=await promptReply;
              if(cancelPhase.signal.aborted||teardownPromise||value?.stopReason!=='cancelled')return;
              rec.cancelAcknowledged=true;
              if(await checkModelActivity(false,cancelPhase.signal)&&!cancelPhase.signal.aborted&&!teardownPromise)
                rec.modelIdleAfterCancel=true;
            }).catch(()=>{});
            await Promise.race([observed,
              new Promise(resolve=>{timer=setTimeout(()=>{cancelPhase.abort();resolve();},pin.cleanupMs-100);})]);
          } finally {
            clearTimeout(timer);
            cancelPhase.abort();
          }
        },
      }};
    }});

  let result;
  try {
    result=await runner.run({kind:input.kind,model:pin.model,request:input.request,source:input.source},
      {signal:stop.signal});
  } catch {
    result={artifact:null,settled:false,processExited:false,usage:null};
  } finally {
    observation.abort();
  }
  const teardown=await settleTeardown();
  rec.settled=result.settled===true;
  rec.adapterProcessExited=result.processExited===true;
  rec.promptSha256=promptText===null?null:sha(promptText);
  if(teardown.dispatchIdentity?.processId===attestation.processId&&
     teardown.dispatchIdentity?.promptSha256===rec.promptSha256)rec.dispatchCount=teardown.dispatchCount;
  else rec.dispatchCount=null;
  if(!rec.adapterProcessExited)fail('engine-exit-unverified');
  if(!rec.channelDrained)fail('channel-drain-unverified');
  if(calls.initialize!==1||calls.newSession>1||calls.prompt>1||calls.cancel>1||(role==='brief'&&calls.cancel>0))
    fail('call-count-mismatch');
  if(promptText!==null) {
    const lines=input.source.split('\n');
    if(!promptText.includes(JSON.stringify(input.request))||!lines.every(line=>promptText.includes(JSON.stringify(line))))
      fail('prompt-input-mismatch');
  }

  if(role==='brief') {
    if(calls.prompt!==1||!rec.settled)fail('brief-unsettled');
    const cited=rec.settled?citedOutput(result.artifact):null;
    if(rec.settled&&!cited)fail('brief-output-invalid');
    if(rec.dispatchCount!==1)fail('model-dispatch-unproven');
    if(out.reasons.size===0) {
      rec.artifactSha256=sha(result.artifact.content);
      rec.summarySha256=sha(result.artifact.summary);
      rec.lineCount=cited.lines;
      const usage=result.usage;
      if(usage)rec.usage={input:usage.input,output:usage.output,cached:usage.cached};
    }
  } else {
    if(result.artifact!==null&&calls.cancel>0)fail('cancelled-output-released');
    if(!rec.modelInFlight)fail('model-in-flight-unproven');
    if(rec.dispatchCount!==1)fail('model-dispatch-unproven');
    if(calls.cancel===0||rec.settled){fail('cancel-not-exercised');out.cancelOutcome='not-exercised';}
    else if(!rec.cancelSent||!rec.cancelAcknowledged) {
      fail('cancel-acknowledgement-unverified');
      out.cancelOutcome='unresolved';
    } else if(!rec.modelIdleAfterCancel) {
      fail('model-idle-unverified');
      out.cancelOutcome='unresolved';
    } else out.cancelOutcome='cancelled';
  }
  return out;
}

// Runs one brief process, then one cancellation process, each against a freshly
// attested host process. It stops at the first process with any reason.
export async function qualifyHermesAcp({host,pin:rawPin}={}) {
  const pin=normalizeHermesAcpPin(rawPin);
  if(!record(host)||typeof host.spawn!=='function')
    throw new TypeError('Hermes ACP qualification needs a host spawn contract.');
  const spawn=host.spawn;
  const previousIds=new Set(),processes=[],reasons=new Set();
  let blocked=false,cancel={attempts:0,outcome:'not-attempted'};

  for(const role of ['brief','cancel']) {
    const out=await runProcess({host,spawn,role,pin,previousIds});
    processes.push(out.record);
    for(const reason of out.reasons)reasons.add(reason);
    blocked||=out.blocked;
    if(role==='cancel')cancel={attempts:out.record.calls.cancel,outcome:out.cancelOutcome??'not-attempted'};
    if(out.reasons.size)break;
  }
  const verdict=reasons.size===0?'qualified':blocked?'blocked':'failed';
  const input=HERMES_ACP_SYNTHETIC_INPUT;
  return assertDigestOnlyReceipt({
    schema:HERMES_ACP_QUALIFICATION_SCHEMA,
    verdict,
    reasons:REASONS.filter(reason=>reasons.has(reason)),
    pinSha256:digestOf(pin),
    toolSha256:pin.toolSha256,
    modelEndpointSha256:sha(pin.modelEndpoint),
    sourceSha256:sha(input.source),
    requestSha256:sha(input.request),
    processes,
    cancel,
  });
}
