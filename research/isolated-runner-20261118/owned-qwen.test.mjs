import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {Agent,createServer,request} from 'node:http';
import {claimRun, reconcileClaim} from './runner-lifecycle.mjs';
import {approvedTwoFileScope,modelName,ownedModelPayload,readOwnedModelReply,requestLocalProposal} from './owned-qwen.mjs';
import {ownedModelRoute} from './owned-model-connection.mjs';
import {inspectOwnedFixture,readFixtureCheckpoint,reserveOwnedFixture} from './owned-fixture-claim.mjs';
import {buildScope,FIXED_CASES} from './verified-patch.mjs';
import {openClaimRegistry} from './durable-request-claims.mjs';
import {assertExpectedExistingSession} from './expected-session.mjs';
import {createInferenceBroker} from '../../harness/inference-broker.mjs';
import {callBroker} from './pilot.mjs';
import * as ownership from './opencode-stop-wsl.mjs';

test('the two-file local Qwen route requires a durable identity before opening a worker', async () => {
  assert.equal(ownership.LOCAL_QWEN_PROFILE, 'opencode-qwen-two-file');
  let spawned = 0;
  const adapter = ownership.createOpenCodeStopWslAdapter({
    profile: ownership.LOCAL_QWEN_PROFILE, spawnGuest() { spawned++; },
  });
  await assert.rejects(adapter.start(), /Durable identity/);
  assert.equal(spawned, 0);
  assert.equal(adapter.actualOpenCodeEnabled, false);
  assert.equal(adapter.qualificationScope, 'local-qwen-two-file');
  assert.throws(() => adapter.sendModelMessage({}, {}), /matching active/i);
});

const fakeModel = port => ({pid:11, port, birthTicks:'638000000000000000',
  modelSha256:'7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5',
  serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)});
const secondaryModelSha='cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046';

test('a protected fixture binds the second model name to its pinned digest in the durable claim',t=>{
  const root=mkdtempSync(join(tmpdir(),'two-file-profile-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const registryPath=join(root,'claims.sqlite'),journalPath=join(root,'claim.jsonl');
  openClaimRegistry(registryPath,{initialize:true}).close();
  const identity={...fakeModel(12345),modelSha256:secondaryModelSha};
  const input={registryPath,journalPath,requestId:'second-local-model',snapshot:approvedTwoFileScope(),
    baseRevision:'1'.repeat(40),route:{identity}};
  const reservation=reserveOwnedFixture(input);
  reservation.close();
  const persisted=reconcileClaim(journalPath).rows[0].scope;
  assert.equal(persisted.model,'qwen25-coder-1.5b');
  assert.equal(persisted.route.modelSha256,secondaryModelSha);
  const swap={...identity,modelSha256:'7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5'};
  assert.throws(()=>reserveOwnedFixture({...input,route:{identity:swap}}),error=>error.code==='SCOPE_MISMATCH');
  assert.throws(()=>reserveOwnedFixture({...input,route:{identity:{...identity,modelSha256:'0'.repeat(64)}}}),
    /Unrecognized two-file model digest/);
});

test('an unrecognized pinned digest is refused before the relay or broker is used',async()=>{
  const route=ownedModelRoute({...fakeModel(12345),modelSha256:'0'.repeat(64)});
  let relayCalls=0;
  const host={readModelMessage(){relayCalls++;}};
  await assert.rejects(requestLocalProposal({route,host,signal:AbortSignal.timeout(100)}),/Unrecognized two-file model digest/);
  assert.equal(relayCalls,0);
});

test('the broker rejects an invalid connection factory or request limit before accepting work', async () => {
  const destination = 'http://127.0.0.1:45123';
  for (const [options, error] of [
    [{connectUpstream: 'wrong'}, /connection factory/],
    [{maxRequests: 0}, /request limit/],
    [{maxRequests: 1.5}, /request limit/],
    [{maxRequests: Number.NaN}, /request limit/],
  ]) {
    let opened;
    try {
      await assert.rejects(async () => {
        opened = await createInferenceBroker(destination, {model: modelName, ...options});
      }, error);
    } finally {
      await opened?.close();
    }
  }
});

test('upstream session identity and optional lifecycle revision are independent recovery constraints', () => {
  const check = (constraint, entry) => assertExpectedExistingSession({constraint, entry, message:'Session changed'});
  const original = {sessionId:'a', lifecycleRevision:3};
  check(undefined, undefined);
  check({sessionId:'a'}, original);
  check(original, original);
  check({sessionId:'a', lifecycleRevision:null}, {sessionId:'a'});
  for (const changed of [{sessionId:'b', lifecycleRevision:3}, {sessionId:'a', lifecycleRevision:4}, undefined])
    assert.throws(() => check(original, changed), /Session changed/);
});

test('TCP peer identity is established before HTTP headers or prompt bytes are released',async t=>{
  let bytes=0;
  const server=createServer((req,res)=>{req.resume();res.end('ok');});
  server.on('connection',s=>s.on('data',d=>{bytes+=d.length;}));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const port=server.address().port;
  const response = async (route,targetPort=port) => {
    const agent=new Agent({keepAlive:false,proxyEnv:{}});
    agent.createConnection=route.connectUpstream;
    try { await new Promise((resolve,reject)=>{
      const req=request({agent,method:'POST',hostname:'127.0.0.1',port:targetPort},res=>{
        res.resume();res.once('end',resolve);
      });
      req.once('error',reject);req.end('test prompt');
    }); } finally {agent.destroy();}
  };
  let inspected=0;
  const rejected=ownedModelRoute(fakeModel(port),{checkPeer:async()=>{inspected++;throw Error('stale PID');}});
  await assert.rejects(response(rejected),/ownership/);
  assert.equal(rejected.peerEvidence().reason,'owner-query-error');
  assert.equal(JSON.stringify(rejected.peerEvidence()).includes('stale PID'),false);
  await assert.rejects(response(rejected,port===65535?port-1:port+1),/Endpoint/);
  assert.equal(inspected,1); assert.equal(bytes,0);
  const accepted=ownedModelRoute(fakeModel(port),{checkPeer:async facts=>{
    assert.equal(bytes,0);assert.equal(facts.model.port,port);assert.ok(facts.localPort>0);
  }});
  await response(accepted);assert.ok(bytes>0);
  assert.equal(accepted.peerEvidence().stage,'verified');
});

test('TCP peer identity inspection starts before opening the model socket and still checks its exact port',async t=>{
  let connections=0,verified=false,closed=0,bytes=0;
  const server=createServer((req,res)=>{req.resume();res.end('ok');});
  server.on('connection',socket=>{
    connections++;
    socket.on('data',chunk=>{assert.equal(verified,true);bytes+=chunk.length;});
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const ready=Promise.withResolvers(),start=Promise.withResolvers();
  const port=server.address().port;
  const route=ownedModelRoute(fakeModel(port),{preparePeer:async({signal})=>{
    start.resolve();await ready.promise;signal.throwIfAborted();
    return {verify:async({localPort})=>{
      assert.ok(localPort>0);assert.equal(bytes,0);verified=true;
    },close:()=>{closed++;}};
  }});
  const agent=new Agent({keepAlive:false,proxyEnv:{}});agent.createConnection=route.connectUpstream;
  t.after(()=>agent.destroy());
  const reply=new Promise((resolve,reject)=>{
    const req=request({agent,hostname:'127.0.0.1',port},res=>{res.resume();res.on('end',resolve);});
    req.on('error',reject);req.end();
  });
  await Promise.race([start.promise,reply.then(()=>{throw Error('Socket opened before inspector startup');})]);
  assert.equal(connections,0);
  ready.resolve();
  await reply;
  assert.equal(connections,1);assert.ok(bytes>0);assert.equal(closed,1);
});

test('TCP peer identity cancellation during inspector preparation never opens a connection',async t=>{
  let connections=0,closes=0;
  const server=createServer();server.on('connection',()=>{connections++;});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const port=server.address().port,controller=new AbortController();
  const began=Promise.withResolvers(),release=Promise.withResolvers();
  const route=ownedModelRoute(fakeModel(port),{signal:controller.signal,preparePeer:async({signal})=>{
    began.resolve();await release.promise;assert.ok(signal.aborted);
    return {verify:()=>assert.fail('Cancelled inspector verified a socket'),close:()=>{closes++;}};
  }});
  const agent=new Agent({keepAlive:false,proxyEnv:{}});agent.createConnection=route.connectUpstream;
  t.after(()=>agent.destroy());
  const failure=new Promise(resolve=>{
    const req=request({agent,hostname:'127.0.0.1',port});req.once('error',resolve);req.end();
  });
  await began.promise;controller.abort();
  assert.match((await failure).message,/cancelled/);release.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(connections,0);assert.equal(closes,1);assert.equal(route.peerEvidence().reason,'cancelled');
});

test('concurrent broker submissions produce at most one actual upstream request',async t=>{
  let attempts=0;
  const provider=createServer((req,res)=>{
    attempts++;req.resume();res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({model:modelName,choices:[{finish_reason:'stop',message:{content:'ok'}}]}));
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const broker=await createInferenceBroker('http://127.0.0.1:'+provider.address().port,{model:modelName,maxRequests:1});
  t.after(()=>broker.close());
  const send=()=>callBroker(broker,{model:modelName,messages:[{role:'user',content:'same request'}]},AbortSignal.timeout(3000));
  const responses=await Promise.all([send(),send()]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.equal(attempts,1);
});

test('the broker client accepts only the alias bound to each protected broker',async t=>{
  const aliases=[modelName,'qwen25-coder-1.5b'];
  const upstreamModels=[];
  const provider=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const {model}=JSON.parse(Buffer.concat(chunks));
    upstreamModels.push(model);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({model,choices:[{finish_reason:'stop',message:{content:'ok'}}]}));
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  for(const model of aliases) {
    const other=aliases.find(alias=>alias!==model);
    const broker=await createInferenceBroker('http://127.0.0.1:'+provider.address().port,{model,maxRequests:1});
    try {
      const send=selected=>callBroker(broker,{model:selected,messages:[{role:'user',content:'synthetic'}]},
        AbortSignal.timeout(3000));
      await assert.rejects(send(other),/unapproved inference operation/);
      assert.equal(broker.settlement().dispatched,0);
      const response=await send(model);
      assert.equal(response.status,200);
      assert.equal(JSON.parse(response.body).model,model);
      assert.equal(broker.settlement().completed,1);
    } finally {await broker.close();}
  }
  assert.deepEqual(upstreamModels,aliases);
});

test('the owned request uses the selected alias and a single nonstreaming user message',()=>{
  const prompt='synthetic approved input';
  for (const model of [modelName,'qwen25-coder-1.5b']) {
    assert.deepEqual(ownedModelPayload(model,prompt),{
      model,stream:false,temperature:0,chat_template_kwargs:{enable_thinking:false},
      response_format:{type:'json_object'},messages:[{role:'user',content:prompt}],
    });
  }
});

test('the owned reply requires the exact model and a single finished, tool-free choice',()=>{
  const model='qwen25-coder-1.5b',text='é'.repeat(1200);
  const choice={finish_reason:'stop',message:{content:text,tool_calls:[]}};
  const body={model,choices:[choice],usage:{prompt_tokens:0,completion_tokens:2,total_tokens:-1}};
  const receipt={state:'settled',dispatched:1,completed:1,records:[{format:'json',responseComplete:true}]};
  const read=value=>readOwnedModelReply(JSON.stringify(value),model,receipt);
  assert.deepEqual(read(body),{text,usage:{prompt_tokens:0,completion_tokens:2}});
  assert.throws(()=>readOwnedModelReply('invalid synthetic response',model,receipt),
    {message:'Local model returned invalid response JSON.'});
  for (const invalid of [{...receipt,state:'unknown'},{...receipt,dispatched:2},{...receipt,completed:0},
    {...receipt,records:[{format:'sse',responseComplete:true}]},
    {...receipt,records:[{format:'json',responseComplete:false}]}]) {
    assert.throws(()=>readOwnedModelReply(JSON.stringify(body),model,invalid),/did not settle exactly once/);
  }
  for(const invalid of [
    null,{...body,model:modelName},{...body,model:undefined},{...body,choices:undefined},
    {...body,choices:{0:choice,length:1}},{...body,choices:[]},{...body,choices:[choice,choice]},
    {...body,choices:[{...choice,finish_reason:'length'}]},
    {...body,choices:[{...choice,finish_reason:undefined}]},
    {...body,choices:[{...choice,message:{content:42}}]},
    {...body,choices:[{...choice,message:{content:text+'x'}}]},
    {...body,choices:[{...choice,message:{content:text,tool_calls:[{}]}}]},
    {...body,choices:[{...choice,message:{content:text,tool_calls:{}}}]},
    {...body,choices:[{...choice,message:{content:text,function_call:{name:'synthetic'}}}]},
  ]) assert.throws(()=>read(invalid),/incomplete two-file response/);
});

test('a missing, copied or test-only route cannot reach the worker or send prompt bytes',async()=>{
  const made = ownedModelRoute(fakeModel(45123));
  assert.equal(typeof made.connectUpstream,'function');
  const host = {readModelMessage(){throw Error('Touched worker');}};
  for (const route of [undefined,{endpoint:made.endpoint},{...made},
    ownedModelRoute(fakeModel(45123),{checkPeer:async()=>{}}),
    ownedModelRoute(fakeModel(45123),{preparePeer:async()=>({verify:async()=>{},close(){}})})]) {
    await assert.rejects(requestLocalProposal({route,host}), /launcher-issued/);
  }
});

test('Windows withholds HTTP bytes from a real loopback listener owned by the wrong process',
  {skip:process.platform!=='win32',timeout:16000},async t=>{
    let bytes=0,connections=0;
    const server=createServer();
    server.on('connection',socket=>{
      connections++;
      socket.on('data',buffer=>{bytes+=buffer.length;});
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const port=server.address().port;
    const route=ownedModelRoute({...fakeModel(port),pid:process.pid});
    const agent=new Agent({keepAlive:false,proxyEnv:{}});
    agent.createConnection=route.connectUpstream;
    t.after(()=>agent.destroy());
    await assert.rejects(new Promise((resolve,reject)=>{
      const req=request({agent,hostname:'127.0.0.1',port,method:'POST'},resolve);
      req.once('error',reject);
      req.end('Synthetic private fixture prompt.');
    }),/Connected socket ownership could not be verified/);
    assert.equal(connections,1);
    assert.equal(bytes,0);
  });

test('a local 502 records its transport boundary and leaves prompt bytes and model outcome private',async t=>{
  let bytes=0;
  const receiver=createServer();
  receiver.on('connection',socket=>socket.on('data',data=>{bytes+=data.length;}));
  receiver.listen(0,'127.0.0.1');await once(receiver,'listening');
  t.after(()=>new Promise(resolve=>receiver.close(resolve)));
  const scope=approvedTwoFileScope(),route=ownedModelRoute(fakeModel(receiver.address().port));
  const replies=[{type:'ready'},{type:'model-request',promptDigest:scope.promptDigest}];
  const host={readModelMessage:async()=>replies.shift(),sendModelMessage(){}};
  const rows=[];
  const claim={beginModelIntent:d=>{assert.equal(d,scope.promptDigest);rows.push('intent');},append:r=>rows.push(r)};
  await assert.rejects(requestLocalProposal({host,identity:{},route,scope,signal:AbortSignal.timeout(18000),claim}),/HTTP 502/);
  assert.equal(bytes,0);assert.equal(rows.length,2);assert.equal(rows[0],'intent');
  const row=rows[1];
  assert.equal(row.state,'model-transport-failed');assert.equal(row.httpStatus,502);
  assert.equal(row.upstreamStatus,null);assert.equal(row.brokerEvidence,'upstream-error');
  assert.equal(row.peer.stage,'failed');assert.ok(Number.isSafeInteger(row.peer.elapsedMs));
  assert.deepEqual(Object.keys(row.peer).sort(),['elapsedMs','reason','stage']);
  assert.ok(!JSON.stringify(row).includes(scope.request));
});

for(const boundary of ['before worker release','after model intent','before result publication']) {
  test('same stable request stays held following interruption '+boundary,t=>{
    const dir=mkdtempSync(join(tmpdir(),'qwen-reserve-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const registryPath=join(dir,'claims.sqlite'),journalPath=join(dir,'one.jsonl');
    openClaimRegistry(registryPath,{initialize:true}).close();
    const snapshot=approvedTwoFileScope();
    const input={registryPath,journalPath,requestId:'same-request',snapshot,baseRevision:'1'.repeat(40),
      route:{identity:fakeModel(12345)}};
    const active=reserveOwnedFixture(input);
    const duplicate=reserveOwnedFixture(input);
    assert.equal(duplicate.existing,true);assert.equal(duplicate.dispatchAuthorized,false);
    if(boundary!=='before worker release') {
      active.recordWorker({init:{pid:123,start:42},bootId:'same-boot',nonce:active.nonce});
      active.journal.beginModelIntent(snapshot.promptDigest);
    }
    if(boundary==='before result publication') {
      const stopped=AbortSignal.abort(Error('Stop wins'));
      assert.throws(()=>active.publish({},stopped),/Stop wins/);
      assert.throws(()=>active.publish({claimId:active.journal.id},new AbortController().signal),/does not belong/);
    }
    const seen=active.journal.checkpoint();
    active.close();
    const found=reserveOwnedFixture(input);
    assert.equal(found.existing,true);assert.equal(found.recovery.redispatchAllowed,false);
    assert.equal(found.claim.resultHash,null);
    assert.equal(reconcileClaim(journalPath,seen).bound,true);
    const afterRestart=reserveOwnedFixture({...input,route:{identity:{...fakeModel(23456),pid:12,birthTicks:'638000000000000001'}}});
    assert.equal(afterRestart.existing,true);
    assert.equal(afterRestart.dispatchAuthorized,false);
    assert.equal(afterRestart.result,null);
    assert.equal(afterRestart.checkpointBound,boundary!=='before worker release');
    assert.throws(()=>reserveOwnedFixture({...input,route:{identity:{...fakeModel(23456),modelSha256:secondaryModelSha}}}),
      error=>error.code==='SCOPE_MISMATCH');
  });
}

test('a corrupt model checkpoint holds recovery even if the earlier worker checkpoint is valid',t=>{
  const dir=mkdtempSync(join(tmpdir(),'qwen-anchor-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journalPath=join(dir,'events'),registryPath=join(dir,'claims.sqlite');
  openClaimRegistry(registryPath,{initialize:true}).close();
  const snapshot=approvedTwoFileScope(),input={registryPath,journalPath,requestId:'one',snapshot,
    baseRevision:'1'.repeat(40),route:{identity:fakeModel(12345)}};
  const active=reserveOwnedFixture(input);
  active.recordWorker({nonce:active.nonce,bootId:'boot',init:{pid:123,start:42}});
  const worker=readFixtureCheckpoint(journalPath,active.nonce);
  active.journal.beginModelIntent(snapshot.promptDigest);
  const intent=readFixtureCheckpoint(journalPath,active.nonce);
  active.close();
  assert.ok(intent.sequence>worker.sequence);
  assert.equal(readFixtureCheckpoint(journalPath,'other'),null);
  writeFileSync(journalPath+'.model-intent',JSON.stringify(worker));
  assert.equal(readFixtureCheckpoint(journalPath,active.nonce),null);
  writeFileSync(journalPath+'.model-intent','invalid');
  const replay=reserveOwnedFixture(input);
  assert.equal(replay.checkpointBound,false);
  assert.equal(replay.dispatchAuthorized,false);
  assert.equal(replay.outcome,'held');
});

test('durable checkpoints request a disk flush and unresolved replay cannot read result contents',t=>{
  const dir=mkdtempSync(join(tmpdir(),'qwen-storage-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journalPath=join(dir,'events'),registryPath=join(dir,'claims.sqlite');
  const input={registryPath,journalPath,requestId:'disk-check',snapshot:approvedTwoFileScope(),
    baseRevision:'1'.repeat(40),route:{identity:fakeModel(12345)}};
  openClaimRegistry(registryPath,{initialize:true}).close();
  for(const invalid of ['', 'A'.repeat(64), 10, null])
    assert.throws(()=>reserveOwnedFixture({...input,route:{identity:{...input.route.identity,modelSha256:invalid}}}),/Pinned fixture binaries/);
  const writes=[],reads=[],write=fs.writeFileSync,read=fs.readFileSync;
  const writeMock=t.mock.method(fs,'writeFileSync',function(path,bytes,opts){
    if(typeof path==='string' && path.startsWith(journalPath+'.')) writes.push([path,opts?.flush]);
    return write.call(this,path,bytes,opts);
  });
  const readMock=t.mock.method(fs,'readFileSync',function(path,...args){
    if(path===journalPath+'.result') reads.push(path);
    return read.call(this,path,...args);
  });
  syncBuiltinESMExports();
  try {
    const active=reserveOwnedFixture(input);
    try {
      active.recordWorker({nonce:active.nonce,bootId:'boot',init:{pid:123,start:42}});
      active.journal.beginModelIntent(input.snapshot.promptDigest);
    } finally { active.close(); }
    assert.deepEqual(writes,[[journalPath+'.owned',true],[journalPath+'.model-intent',true]]);
    assert.equal(reserveOwnedFixture(input).outcome,'held');
    assert.deepEqual(reads,[]);
  } finally {
    writeMock.mock.restore();readMock.mock.restore();syncBuiltinESMExports();
  }
});

test('a preview claim with a process-bound scope stays held when the model service restarts',t=>{
  const dir=mkdtempSync(join(tmpdir(),'qwen-legacy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const journalPath=join(dir,'events'),registryPath=join(dir,'claims.sqlite');
  const snapshot=approvedTwoFileScope(),baseRevision='1'.repeat(40),requestId='legacy-claim';
  const scope={requestId,model:modelName,profile:ownership.LOCAL_QWEN_PROFILE,fileDigests:snapshot.fileDigests,
    promptDigest:snapshot.promptDigest,route:fakeModel(12345),
    verification:buildScope({baseRevision,baseFileDigests:snapshot.fileDigests,cases:FIXED_CASES})};
  const registry=openClaimRegistry(registryPath,{initialize:true});
  const original=registry.reserve({requestId,scope});
  const journal=claimRun(journalPath,scope);
  const issued=registry.recordDispatchIntent({requestId,scope,ownerToken:original.ownerToken});
  journal.beginDispatch(issued.nonce);journal.close();registry.close();
  const input={registryPath,journalPath,requestId,snapshot,baseRevision,route:{identity:fakeModel(23456)}};
  const journalBefore=readFileSync(journalPath,'utf8');
  const inspected=inspectOwnedFixture(input);
  assert.equal(inspected.outcome,'held');
  assert.equal(inspected.dispatchAuthorized,false);
  assert.equal(inspected.claim.nonce,issued.nonce);
  assert.equal(readFileSync(journalPath,'utf8'),journalBefore);
  assert.throws(()=>inspectOwnedFixture({...input,route:{identity:{...input.route.identity,modelSha256:secondaryModelSha}}}),
    error=>error.code==='SCOPE_MISMATCH');
  const recovered=reserveOwnedFixture(input);
  assert.equal(recovered.existing,true);
  assert.equal(recovered.dispatchAuthorized,false);
  assert.equal(recovered.outcome,'held');
  assert.equal(recovered.claim.nonce,issued.nonce);
});

test('one model intent belongs to the originally acknowledged claim prefix', t => {
  const directory = mkdtempSync(join(tmpdir(), 'owned-qwen-claim-'));
  t.after(() => rmSync(directory, {recursive:true, force:true}));
  const path = join(directory, 'request-a');
  const scope = approvedTwoFileScope();
  assert.ok(Object.isFrozen(scope.original) && Object.isFrozen(scope.fileDigests));
  const claim = claimRun(path, {requestId:'request-a', promptDigest:scope.promptDigest});
  t.after(() => claim.close());
  const nonce = '112bc751-aeef-4953-9697-fab8f34f5a62';
  claim.beginDispatch(nonce);
  claim.beginModelIntent(scope.promptDigest);
  const acknowledged = claim.checkpoint();
  assert.throws(() => claim.beginModelIntent(scope.promptDigest), /intent/);
  assert.throws(() => claimRun(path, {}), {code:'EEXIST'});
  claim.append({state:'interrupted', modelOutcome:'unknown'});
  assert.equal(reconcileClaim(path, acknowledged).bound, true);
  for (const edit of [{id:'other'}, {nonce:'other'}, {scopeHash:'0'.repeat(64)}, {sequence:0}, {digest:'0'.repeat(64)}])
    assert.equal(reconcileClaim(path, {...acknowledged,...edit}).bound, false);
  claim.close();
  const original = readFileSync(path, 'utf8');
  writeFileSync(path, original.replace('request-a', 'request-b'));
  assert.equal(reconcileClaim(path, acknowledged).bound, false);
});
