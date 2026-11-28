import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {PassThrough,Writable} from 'node:stream';
import test from 'node:test';
import {assertDigestOnlyReceipt,HERMES_ACP_SYNTHETIC_INPUT,normalizeHermesAcpPin,qualifyHermesAcp,
  verifyHermesAcpAttestation,verifyHermesAcpTeardown} from './test-support/hermes-acp-live.mjs';

// Contract tests for the injected qualification driver. The host and engine are
// in-process fakes. Nothing here launches Hermes, a model or any process.

const sha=value=>createHash('sha256').update(value,'utf8').digest('hex');
const wire=value=>Buffer.from(JSON.stringify(value)+'\n','utf8');
const reply=(id,result)=>({jsonrpc:'2.0',id,result});
const update=text=>({jsonrpc:'2.0',method:'session/update',params:{sessionId:'synthetic-session',
  update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
const goodText=JSON.stringify({points:[{text:'Supervisor signoff is pending.',refs:['2']}],projection:null});
const pin=Object.freeze({agentVersion:'1.2.3',model:'local/model-a',toolSha256:'a'.repeat(64),
  modelEndpoint:'endpoint-approved-1',timeoutMs:3000,cleanupMs:500,spawnTimeoutMs:500,hostDeadlineMs:10000,
  maxScratchBytes:1048576,maxFrameBytes:65536});
const HANG=Symbol('hang'),THROW=Symbol('throw');

function engineFixture({agentVersion='1.2.3',model='local/model-a',promptMode='complete',text=goodText}={}) {
  const input=new PassThrough();
  const frames=[];
  let modelRequests=0,promptText=null,promptId=null,modelInFlight=false;
  const send=(...values)=>{if(!input.writableEnded)input.write(Buffer.concat(values.map(wire)));};
  const output=new Writable({write(chunk,_encoding,done) {
    const message=JSON.parse(chunk.toString('utf8'));
    frames.push(message);
    if(message.method==='initialize')
      send(reply(message.id,{protocolVersion:1,agentInfo:{name:'hermes-agent',version:agentVersion}}));
    else if(message.method==='session/new')
      send(reply(message.id,{sessionId:'synthetic-session',models:{currentModelId:model}}));
    else if(message.method==='session/prompt') {
      modelRequests++;
      promptId=message.id;
      modelInFlight=promptMode!=='complete';
      promptText=message.params.prompt[0].text;
      if(promptMode==='complete')send(update(text),reply(message.id,{stopReason:'end_turn',
        usage:{inputTokens:30,outputTokens:12,cachedReadTokens:4}}));
    } else if(message.method==='session/cancel'&&['cancel','broken-drain'].includes(promptMode)) {
      modelInFlight=false;
      send(reply(promptId,{stopReason:'cancelled'}));
    }
    done();
  }});
  return {input,output,frames:()=>frames,modelRequests:()=>modelRequests,promptText:()=>promptText,
    modelInFlight:()=>modelInFlight,finish() {
      if(promptMode==='late-cancel')send(reply(promptId,{stopReason:'cancelled'}));
      if(promptMode==='broken-drain')input.destroy();
      else input.end();
    }};
}

const goodAttestation=role=>({processId:'process-'+role,networkNone:true,sourceReadonly:true,
  toolchainReadonly:true,toolSha256:pin.toolSha256,modelEndpointIdentity:pin.modelEndpoint,
  scratchLimitBytes:pin.maxScratchBytes,hostDeadlineMs:pin.hostDeadlineMs});
const goodTeardown=(engine,processId='process-brief')=>({engineExited:true,processTree:{verified:true,remaining:0},
  scratch:{bytes:1024,removed:true},forcedKill:false,
  modelRequests:{endpointIdentity:pin.modelEndpoint,count:engine.modelRequests(),processId,model:pin.model,
    promptSha256:engine.promptText()?sha(engine.promptText()):null}});

function hostFixture({engine=role=>({promptMode:role==='cancel'?'cancel':'complete'}),attestation={},
  inFlight={},idle={},teardown={},spawn:custom}={}) {
  const spawned=[],requests=[];
  const pick=(value,role)=>typeof value==='function'?value(role):value;
  return {spawned,requests,async spawn(request) {
    requests.push(request);
    if(custom)return custom(request);
    const {role}=request;
    const fake=engineFixture(pick(engine,role));
    const entry={role,engine:fake,teardowns:0};
    spawned.push(entry);
    const proof={...goodAttestation(role),...pick(attestation,role)};
    return {readable:fake.input,writable:fake.output,cwd:'/synthetic',attestation:proof,
      async observeModelActivity({inFlight:expected}) {
        await new Promise(resolve=>setImmediate(resolve));
        return {processId:proof.processId,model:pin.model,endpointIdentity:pin.modelEndpoint,
          promptSha256:fake.promptText()?sha(fake.promptText()):null,inFlight:fake.modelInFlight(),
          ...(expected?inFlight:idle)};
      },
      async teardown() {
        entry.teardowns++;
        const override=pick(teardown,role);
        if(override===THROW)throw Error('PRIVATE_HOST_DETAIL');
        if(override===HANG)return new Promise(()=>{});
        fake.finish();
        const defaults=goodTeardown(fake,proof.processId||'process-'+role);
        return {...defaults,...override,modelRequests:{...defaults.modelRequests,...override.modelRequests}};
      }};
  }};
}

test('a pinned brief and one explicit cancel yield a qualified digest-only receipt',{timeout:5000},async()=>{
  const host=hostFixture();
  const receipt=await qualifyHermesAcp({host,pin});
  assert.equal(receipt.verdict,'qualified');
  assert.deepEqual(receipt.reasons,[]);
  assert.deepEqual(host.requests.map(({role})=>role),['brief','cancel']);
  assert.ok(host.requests.every(request=>request.pin.toolSha256===pin.toolSha256&&request.signal instanceof AbortSignal));
  assert.deepEqual(host.spawned.map(entry=>entry.teardowns),[1,1]);

  const [brief,cancel]=host.spawned;
  assert.deepEqual(brief.engine.frames().map(frame=>frame.method),['initialize','session/new','session/prompt']);
  assert.deepEqual(brief.engine.frames()[1].params,{cwd:'/synthetic',mcpServers:[]});
  assert.deepEqual(cancel.engine.frames().map(frame=>frame.method),
    ['initialize','session/new','session/prompt','session/cancel']);
  assert.equal(cancel.engine.frames().filter(frame=>frame.method==='session/cancel').length,1);

  const [first,second]=receipt.processes;
  assert.equal(first.promptSha256,sha(brief.engine.promptText()));
  assert.equal(first.artifactSha256,sha('- Supervisor signoff is pending [2].'));
  assert.equal(first.lineCount,1);
  assert.equal(first.dispatchCount,1);
  assert.deepEqual(first.usage,{input:30,output:12,cached:4});
  assert.deepEqual(first.calls,{initialize:1,newSession:1,prompt:1,cancel:0});
  assert.equal(first.teardownVerified,true);
  assert.equal(first.adapterProcessExited,true);
  assert.equal(second.artifactSha256,null);
  assert.equal(second.settled,false);
  assert.equal(second.modelInFlight,true);
  assert.equal(second.cancelSent,true);
  assert.equal(second.cancelAcknowledged,true);
  assert.equal(second.modelIdleAfterCancel,true);
  assert.equal(second.channelDrained,true);
  assert.equal(second.wireStopReason,'cancelled');
  assert.deepEqual(second.calls,{initialize:1,newSession:1,prompt:1,cancel:1});
  assert.deepEqual(receipt.cancel,{attempts:1,outcome:'cancelled'});
  assert.notEqual(first.processSha256,second.processSha256);
  assert.equal(receipt.sourceSha256,sha(HERMES_ACP_SYNTHETIC_INPUT.source));
  assert.equal(receipt.requestSha256,sha(HERMES_ACP_SYNTHETIC_INPUT.request));
  assert.equal(receipt.modelEndpointSha256,sha(pin.modelEndpoint));
  assert.equal(receipt.toolSha256,pin.toolSha256);
  assert.match(receipt.pinSha256,/^[a-f0-9]{64}$/);

  assert.doesNotThrow(()=>assertDigestOnlyReceipt(receipt));
  const text=JSON.stringify(receipt);
  for(const canary of ['Supervisor','Dana','shipping','Summarize','process-brief','endpoint-approved','local/model','/synthetic'])
    assert.ok(!text.includes(canary),canary);
});

test('an unverified or mismatched host attestation blocks before any input reaches the engine',{timeout:5000},async()=>{
  const cases=[
    [{networkNone:undefined},'network-none-unverified'],
    [{networkNone:'true'},'network-none-unverified'],
    [{networkNone:false},'network-none-unverified'],
    [{sourceReadonly:false},'source-readonly-unverified'],
    [{toolchainReadonly:undefined},'toolchain-readonly-unverified'],
    [{toolSha256:'b'.repeat(64)},'tool-identity-mismatch'],
    [{modelEndpointIdentity:'endpoint-other'},'model-endpoint-mismatch'],
    [{scratchLimitBytes:pin.maxScratchBytes+1},'scratch-limit-mismatch'],
    [{hostDeadlineMs:undefined},'host-deadline-mismatch'],
    [{processId:''},'attestation-process-identity'],
    [{extra:true},'attestation-shape'],
  ];
  for(const [override,code] of cases) {
    const host=hostFixture({attestation:override});
    const receipt=await qualifyHermesAcp({host,pin});
    assert.equal(receipt.verdict,'blocked',code);
    assert.deepEqual(receipt.reasons,[code]);
    assert.equal(host.spawned.length,1,code);
    assert.equal(host.spawned[0].engine.frames().length,0,code);
    assert.equal(host.spawned[0].teardowns,1,code);
    assert.equal(receipt.processes.length,1);
    assert.equal(receipt.processes[0].attested,false);
    assert.equal(receipt.processes[0].promptSha256,null);
    assert.deepEqual(receipt.cancel,{attempts:0,outcome:'not-attempted'});
    assert.doesNotThrow(()=>assertDigestOnlyReceipt(receipt));
  }
});

test('the driver has no permissive default for a pin or a host',{timeout:5000},async()=>{
  const host=hostFixture();
  const incomplete={...pin};
  delete incomplete.maxScratchBytes;
  const bad=[incomplete,{...pin,extra:1},{...pin,toolSha256:'abc'},{...pin,timeoutMs:999},{...pin,timeoutMs:180001},
    {...pin,cleanupMs:249},{...pin,spawnTimeoutMs:249},{...pin,maxScratchBytes:0},{...pin,maxFrameBytes:63},
    {...pin,hostDeadlineMs:pin.timeoutMs+pin.cleanupMs-1},{...pin,model:'two words'},{...pin,agentVersion:''},undefined];
  for(const value of bad) {
    await assert.rejects(qualifyHermesAcp({host,pin:value}),/pin/i);
    assert.throws(()=>normalizeHermesAcpPin(value),/pin/i);
  }
  await assert.rejects(qualifyHermesAcp({pin}),/host/i);
  await assert.rejects(qualifyHermesAcp({host:{},pin}),/host/i);
  await assert.rejects(qualifyHermesAcp(),/pin/i);
  assert.equal(host.requests.length,0);
  assert.ok(Object.isFrozen(normalizeHermesAcpPin(pin)));
  assert.ok(Object.isFrozen(HERMES_ACP_SYNTHETIC_INPUT));
});

test('attestation and teardown evidence are read as exact own data properties',()=>{
  const accessor={...goodAttestation('brief')};
  Object.defineProperty(accessor,'networkNone',{get:()=>true,enumerable:true});
  assert.equal(verifyHermesAcpAttestation(accessor,pin),'attestation-shape');
  assert.equal(verifyHermesAcpAttestation(goodAttestation('brief'),pin),null);
  assert.equal(verifyHermesAcpAttestation(null,pin),'attestation-shape');
  assert.equal(verifyHermesAcpAttestation([],pin),'attestation-shape');
  const good=goodTeardown({modelRequests:()=>1,promptText:()=>goodText});
  assert.equal(verifyHermesAcpTeardown(good,pin).reason,null);
  assert.equal(verifyHermesAcpTeardown(good,pin).dispatchCount,1);
  assert.equal(verifyHermesAcpTeardown(undefined,pin).reason,'teardown-shape');
  assert.equal(verifyHermesAcpTeardown({...good,processTree:{verified:true}},pin).reason,'teardown-shape');
  assert.equal(verifyHermesAcpTeardown({...good,scratch:{bytes:0.5,removed:true}},pin).reason,'teardown-shape');
  const withoutDispatch={...good.modelRequests,count:0,promptSha256:null};
  assert.equal(verifyHermesAcpTeardown({...good,modelRequests:withoutDispatch},pin).dispatchCount,0);
  const uncorrelated={...withoutDispatch,count:1};
  assert.equal(verifyHermesAcpTeardown({...good,modelRequests:uncorrelated},pin).dispatchCount,null);
});

test('unproven process-tree, scratch or exit evidence fails the run and withholds the artifact',{timeout:8000},async()=>{
  const cases=[
    [{engineExited:false},'engine-exit-unverified'],
    [{processTree:{verified:true,remaining:1}},'process-tree-unverified'],
    [{processTree:{verified:false,remaining:0}},'process-tree-unverified'],
    [{scratch:{bytes:pin.maxScratchBytes+1,removed:true}},'scratch-over-limit'],
    [{scratch:{bytes:1,removed:false}},'scratch-not-removed'],
    [{extra:1},'teardown-shape'],
    [{forcedKill:'no'},'teardown-shape'],
  ];
  for(const [override,code] of cases) {
    const host=hostFixture({teardown:override});
    const receipt=await qualifyHermesAcp({host,pin});
    assert.equal(receipt.verdict,'failed',code);
    assert.ok(receipt.reasons.includes(code),code);
    assert.equal(receipt.processes.length,1,code);
    assert.equal(receipt.processes[0].artifactSha256,null,code);
    assert.equal(receipt.processes[0].teardownVerified,false,code);
    assert.deepEqual(receipt.cancel,{attempts:0,outcome:'not-attempted'});
    assert.equal(host.spawned.length,1);
  }
});

test('a throwing or unresponsive teardown is unresolved and never leaks host detail',{timeout:8000},async()=>{
  const thrown=await qualifyHermesAcp({host:hostFixture({teardown:THROW}),pin});
  assert.equal(thrown.verdict,'failed');
  assert.ok(thrown.reasons.includes('teardown-failed'));
  assert.equal(thrown.processes[0].artifactSha256,null);
  assert.ok(!JSON.stringify(thrown).includes('PRIVATE_HOST_DETAIL'));

  const hung=await qualifyHermesAcp({host:hostFixture({teardown:HANG}),pin});
  assert.equal(hung.verdict,'failed');
  assert.ok(hung.reasons.includes('teardown-timeout'));
  assert.ok(hung.reasons.includes('engine-exit-unverified'));
  assert.equal(hung.processes[0].artifactSha256,null);
  assert.equal(hung.processes[0].teardownSha256,null);
});

test('model dispatch must be observed at the approved endpoint, not inferred from output',{timeout:5000},async()=>{
  const host=hostFixture({teardown:{modelRequests:{endpointIdentity:pin.modelEndpoint,count:0}}});
  const receipt=await qualifyHermesAcp({host,pin});
  assert.equal(receipt.verdict,'failed');
  assert.deepEqual(receipt.reasons,['model-dispatch-unproven']);
  assert.equal(receipt.processes[0].settled,true);
  assert.equal(receipt.processes[0].artifactSha256,null);
  assert.equal(receipt.processes[0].dispatchCount,0);
  const wrongEndpoint=await qualifyHermesAcp({host:hostFixture({
    teardown:{modelRequests:{endpointIdentity:'endpoint-other',count:1}}}),pin});
  assert.equal(wrongEndpoint.verdict,'failed');
  assert.ok(wrongEndpoint.reasons.includes('model-endpoint-mismatch'));
  assert.equal(wrongEndpoint.processes[0].teardownVerified,true);
  assert.equal(wrongEndpoint.processes[0].dispatchCount,null);
  for(const modelRequests of [{processId:'unrelated-process'},{model:'local/other'},
    {promptSha256:'f'.repeat(64)},{count:2}]) {
    const wrong=await qualifyHermesAcp({host:hostFixture({teardown:{modelRequests}}),pin});
    assert.equal(wrong.verdict,'failed');
    assert.ok(wrong.reasons.includes('model-dispatch-unproven'));
    assert.equal(wrong.processes[0].artifactSha256,null);
  }
});

test('engine identity drift holds before the approved source is sent',{timeout:5000},async()=>{
  for(const engine of [{agentVersion:'9.9.9'},{model:'unexpected/other'}]) {
    const host=hostFixture({engine});
    const receipt=await qualifyHermesAcp({host,pin});
    assert.equal(receipt.verdict,'failed');
    assert.ok(receipt.reasons.includes('brief-unsettled'));
    assert.ok(host.spawned[0].engine.frames().every(frame=>frame.method!=='session/prompt'));
    assert.equal(host.spawned[0].engine.promptText(),null);
    assert.equal(host.spawned[0].teardowns,1);
    assert.equal(receipt.processes[0].artifactSha256,null);
    assert.equal(receipt.processes[0].promptSha256,null);
  }
});

test('output that is not a valid cited brief is withheld',{timeout:5000},async()=>{
  for(const text of ['not json',JSON.stringify({points:[{text:'Unsupported claim.',refs:['9']}],projection:null}),
    JSON.stringify({points:[{text:'Supervisor signoff is complete.',refs:['2']}],projection:null}),
    JSON.stringify({points:[],projection:null})]) {
    const receipt=await qualifyHermesAcp({host:hostFixture({engine:{text}}),pin});
    assert.equal(receipt.verdict,'failed');
    assert.deepEqual(receipt.reasons,['brief-output-invalid']);
    assert.equal(receipt.processes[0].artifactSha256,null);
    assert.equal(receipt.processes[0].summarySha256,null);
  }
});

test('spawn failure, spawn timeout and an invalid spawn result are blocked and cleaned up',{timeout:8000},async()=>{
  const failed=await qualifyHermesAcp({host:{async spawn(){throw Error('PRIVATE_HOST_DETAIL');}},pin});
  assert.equal(failed.verdict,'blocked');
  assert.deepEqual(failed.reasons,['spawn-failed','spawn-cleanup-unresolved']);
  assert.ok(!JSON.stringify(failed).includes('PRIVATE_HOST_DETAIL'));

  let lateTeardowns=0,signal;
  const slow=await qualifyHermesAcp({host:{spawn(request) {
    signal=request.signal;
    return new Promise(resolve=>setTimeout(()=>resolve({readable:new PassThrough(),
      writable:new Writable({write(_c,_e,done){done();}}),cwd:'/synthetic',attestation:{},
      async teardown(){lateTeardowns++;}}),700));
  }},pin});
  assert.equal(slow.verdict,'blocked');
  assert.deepEqual(slow.reasons,['spawn-timeout','spawn-cleanup-unresolved']);
  assert.equal(slow.processes[0].teardownVerified,false);
  assert.equal(signal.aborted,true);
  await new Promise(resolve=>setTimeout(resolve,900));
  assert.equal(lateTeardowns,1);

  let teardowns=0;
  const invalid=await qualifyHermesAcp({host:{async spawn(){return {readable:new PassThrough(),
    writable:new Writable({write(_c,_e,done){done();}}),cwd:'relative/path',
    attestation:goodAttestation('brief'),async teardown(){teardowns++;}};}},pin});
  assert.equal(invalid.verdict,'blocked');
  assert.ok(invalid.reasons.includes('spawn-contract-invalid'));
  assert.equal(teardowns,1);
});

test('a reused process identity is blocked before dispatch',{timeout:5000},async()=>{
  const host=hostFixture({attestation:{processId:'shared-process'}});
  const receipt=await qualifyHermesAcp({host,pin});
  assert.equal(receipt.verdict,'blocked');
  assert.deepEqual(receipt.reasons,['process-identity-reused']);
  assert.equal(receipt.processes.length,2);
  assert.equal(receipt.processes[0].attested,true);
  assert.equal(receipt.processes[1].attested,false);
  assert.equal(host.spawned[1].engine.frames().length,0);
  assert.equal(host.spawned[1].teardowns,1);
});

test('a cancel the engine finishes first is reported as not exercised',{timeout:5000},async()=>{
  const host=hostFixture({engine:{promptMode:'complete'}});
  const receipt=await qualifyHermesAcp({host,pin});
  assert.equal(receipt.verdict,'failed');
  assert.ok(receipt.reasons.includes('cancel-not-exercised'));
  assert.equal(receipt.cancel.outcome,'not-exercised');
  assert.equal(receipt.cancel.attempts,0);
  assert.equal(receipt.processes[1].artifactSha256,null);
  assert.ok(host.spawned[1].engine.frames().every(frame=>frame.method!=='session/cancel'));
});

test('a confirmed cancellation does not qualify when process teardown is unverified',{timeout:8000},async()=>{
  const host=hostFixture({teardown:role=>role==='cancel'?{processTree:{verified:true,remaining:2}}:{}});
  const receipt=await qualifyHermesAcp({host,pin});
  assert.equal(receipt.verdict,'failed');
  assert.ok(receipt.reasons.includes('process-tree-unverified'));
  assert.equal(receipt.processes.length,2);
  assert.equal(receipt.processes[0].teardownVerified,true);
  assert.equal(receipt.processes[0].artifactSha256,sha('- Supervisor signoff is pending [2].'));
  assert.equal(receipt.processes[1].teardownVerified,false);
  assert.deepEqual(receipt.cancel,{attempts:1,outcome:'cancelled'});
});

test('a written cancel without acknowledgement does not qualify',{timeout:5000},async()=>{
  for(const promptMode of ['hang','late-cancel']) {
    const host=hostFixture({engine:role=>({promptMode:role==='cancel'?promptMode:'complete'})});
    const receipt=await qualifyHermesAcp({host,pin});
    assert.equal(receipt.verdict,'failed');
    assert.deepEqual(receipt.reasons,['cancel-acknowledgement-unverified']);
    assert.equal(receipt.processes[1].cancelSent,true);
    assert.equal(receipt.processes[1].teardownVerified,true);
    assert.deepEqual(receipt.cancel,{attempts:1,outcome:'unresolved'});
  }
});

test('a cancelled response still needs model idle evidence and clean stdout',{timeout:5000},async()=>{
  const unobserved=await qualifyHermesAcp({host:hostFixture({idle:{inFlight:true}}),pin});
  assert.equal(unobserved.verdict,'failed');
  assert.deepEqual(unobserved.reasons,['model-idle-unverified']);
  assert.equal(unobserved.processes[1].cancelAcknowledged,true);
  assert.equal(unobserved.processes[1].modelIdleAfterCancel,false);
  const unclean=await qualifyHermesAcp({host:hostFixture({
    engine:role=>({promptMode:role==='cancel'?'broken-drain':'complete'})}),pin});
  assert.equal(unclean.verdict,'failed');
  assert.ok(unclean.reasons.includes('channel-drain-unverified'));
  assert.equal(unclean.processes[1].cancelAcknowledged,true);
  assert.equal(unclean.processes[1].teardownVerified,true);
});

test('a stale in-flight claim does not trigger an explicit cancel',{timeout:5000},async()=>{
  const host=hostFixture({inFlight:{promptSha256:'f'.repeat(64)}});
  const receipt=await qualifyHermesAcp({host,pin});
  assert.equal(receipt.verdict,'failed');
  assert.ok(receipt.reasons.includes('model-in-flight-unproven'));
  assert.equal(receipt.processes[1].teardownVerified,true);
  assert.deepEqual(receipt.cancel,{attempts:0,outcome:'not-exercised'});
});

test('the receipt guard accepts only digests, bounded counters and fixed words',()=>{
  assert.doesNotThrow(()=>assertDigestOnlyReceipt({a:sha('x'),b:1,c:null,d:true,e:'qualified',f:[sha('y'),'unresolved']}));
  for(const value of [{a:'free text'},{a:{b:['Supervisor signoff is pending.']}},{a:-1},{a:1.5},{a:undefined},
    {a:Number.MAX_SAFE_INTEGER+1},{'bad key':1},{a:()=>1},{a:'A'.repeat(64)},{a:new Array(65).fill(1)},
    {a:{b:{c:{d:{e:{f:{g:1}}}}}}}])
    assert.throws(()=>assertDigestOnlyReceipt(value),/digests only/,JSON.stringify(value));
});
