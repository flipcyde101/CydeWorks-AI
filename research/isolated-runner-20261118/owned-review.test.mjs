import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createInferenceBroker} from '../../harness/inference-broker.mjs';
import {digest} from './runner-lifecycle.mjs';
import {ownedModelRoute} from './owned-model-connection.mjs';
import {callBroker} from './pilot.mjs';
import * as worker from './owned-qwen.mjs';

const fixturePatch = (prefix='') => ['limits.py','measurement.py'].map(file=>[
  'diff --git a/'+prefix+file+' b/'+prefix+file,
  '--- a/'+prefix+file, '+++ b/'+prefix+file, '@@ -1 +1 @@', '-old', '+new', '',
].join('\n')).join('');
const patch=fixturePatch();
const artifactHash=digest(patch);
const reviewReady={type:'ready',profile:'opencode-qwen-review',workReadOnly:true};
const model=port=>ownedModelRoute({pid:11,port,birthTicks:'638000000000000000',
  modelSha256:'a'.repeat(64),serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)});

test('the read-only prompt pins the exact checked two-file patch and fixture snapshot',()=>{
  const scope=worker.prepareTwoFileReviewScope({patch,artifactHash});
  assert.equal(scope.artifactHash,artifactHash);
  assert.equal(scope.promptDigest,digest(scope.prompt));
  assert.deepEqual(scope.fileDigests,worker.approvedTwoFileScope().fileDigests);
  assert.ok(scope.request.includes(JSON.stringify({patchSha256:artifactHash,patch})));
  assert.notEqual(scope.promptDigest,worker.approvedTwoFileScope().promptDigest);
  const nested=fixturePatch('src/');
  assert.equal(worker.prepareTwoFileReviewScope({patch:nested,artifactHash:digest(nested),layout:'nested'}).artifactHash,digest(nested));
  for(const invalid of [patch.replaceAll('limits.py','other.py'),patch.slice(patch.indexOf('diff --git a/measurement')),
    'arbitrary text',patch+'+α'.repeat(1400)]) {
    assert.throws(()=>worker.prepareTwoFileReviewScope({patch:invalid,artifactHash:digest(invalid)}),/checked patch/i);
  }
  assert.throws(()=>worker.prepareTwoFileReviewScope({patch,artifactHash:'0'.repeat(64)}),/checked patch/i);
});

test('the reviewer response is a bounded opinion and cannot carry patch or acceptance fields',()=>{
  assert.deepEqual(worker.decodeReviewOpinion('{"verdict":"needs-review","comment":"Check the lower bound."}'),
    {verdict:'needs-review',comment:'Check the lower bound.'});
  for(const raw of [null,'null','[]','{"verdict":"accepted","comment":"OK"}',
    '{"verdict":"looks-correct","comment":"OK","patch":"unapproved"}',
    '{"verdict":"looks-correct","comment":"  "}',
    JSON.stringify({verdict:'looks-correct',comment:'Text'+String.fromCharCode(0xd800)}),
    JSON.stringify({verdict:'looks-correct',comment:'Text'+String.fromCharCode(1)}),
    JSON.stringify({verdict:'looks-correct',comment:'x'.repeat(501)})])
    assert.throws(()=>worker.decodeReviewOpinion(raw),/review opinion/i);
});

test('the review relay refuses a changed prompt before model intent or completion',async()=>{
  const frames=[];
  let messages=0;
  const host={readModelMessage:async()=>++messages===1?reviewReady:{type:'model-request',promptDigest:'wrong'},
    sendModelMessage:(_identity,message)=>frames.push(message)};
  await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
    signal:new AbortController().signal,authorize(){},claim:{beginModelIntent:()=>assert.fail('unexpected intent')}}),/different scope/);
  assert.deepEqual(frames.map(frame=>[frame.type,frame.mode]),[['scope','review']]);
});

test('review cannot send its patch to a worker without a verified read-only profile frame',async()=>{
  for(const ready of [{type:'ready'}, {...reviewReady,workReadOnly:false}, {...reviewReady,profile:'opencode-qwen-two-file'}]){
    const host={readModelMessage:async()=>ready,sendModelMessage:()=>assert.fail('review leaked to a writable work tree')};
    await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
      signal:new AbortController().signal,authorize(){},claim:{}}),/read-only/i);
  }
});

test('review approval is rechecked at model intent after the worker requests the right prompt',async()=>{
  const frames=[];
  let reads=0,checks=0;
  const expected=worker.prepareTwoFileReviewScope({patch,artifactHash});
  const host={readModelMessage:async()=>++reads===1?reviewReady:{type:'model-request',promptDigest:expected.promptDigest},
    sendModelMessage:(_identity,message)=>frames.push(message)};
  await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
    signal:new AbortController().signal,authorize(){if(++checks===3)throw Error('Approval no longer current');},
    claim:{beginModelIntent:()=>assert.fail('unexpected intent')}}),/no longer current/);
  assert.equal(checks,3);
  assert.deepEqual(frames.map(frame=>frame.type),['scope']);
});

test('review rechecks the grant after the model-intent journal write',async()=>{
  let reads=0,recorded=false;
  const expected=worker.prepareTwoFileReviewScope({patch,artifactHash});
  const host={readModelMessage:async()=>++reads===1?reviewReady:{type:'model-request',promptDigest:expected.promptDigest},
    sendModelMessage(_identity,message){assert.equal(message.type,'scope');}};
  await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
    signal:new AbortController().signal,authorize(){if(recorded)throw Error('Grant expired while persisting');},
    claim:{beginModelIntent(){recorded=true;}}}),/expired while persisting/);
  assert.equal(recorded,true);
});

test('a verified peer receives no upstream request socket after approval expires during connection',()=>{
  let connected,released=false,destroyed=false;
  const socket={destroy(){destroyed=true;}};
  const gate=worker.connectApprovedReviewPeer((_options,callback)=>{connected=callback;},
    ()=>{throw Error('approval expired');},()=>{released=true;});
  let result;
  gate({},(error,value)=>{result={error,value};});
  connected(null,socket);
  assert.match(result.error.message,/approval/i);
  assert.equal(result.value,undefined);
  assert.equal(destroyed,true);
  assert.equal(released,false);
});

test('review prompt and opinion accept their exact byte and character limits',()=>{
  const scope=worker.prepareTwoFileReviewScope({patch,artifactHash});
  const scopeFrame={op:'model-data',nonce:'f'.repeat(36),
    message:{type:'scope',mode:'review',request:scope.request,fileDigests:scope.fileDigests}};
  const room=3500-Buffer.byteLength(JSON.stringify(scopeFrame))-1;
  const limitPatch=patch+'+'+'a'.repeat(room-1);
  assert.ok(worker.prepareTwoFileReviewScope({patch:limitPatch,artifactHash:digest(limitPatch)}));
  assert.throws(()=>worker.prepareTwoFileReviewScope({patch:limitPatch+'a',artifactHash:digest(limitPatch+'a')}),/checked patch/i);
  const opinion={verdict:'looks-correct',comment:'x'.repeat(500)};
  const text=JSON.stringify(opinion).padEnd(2400);
  assert.deepEqual(worker.decodeReviewOpinion(text),opinion);
  assert.throws(()=>worker.decodeReviewOpinion(text+' '),/review opinion/i);
  assert.throws(()=>worker.decodeReviewOpinion(Buffer.from(JSON.stringify(opinion))),/review opinion/i);
});

test('only settled model replies without tool or legacy function calls can be relayed',()=>{
  const receipt={state:'settled',completed:1,dispatched:1};
  const content='{"verdict":"looks-correct","comment":"Scoped opinion."}';
  const reply=fields=>({body:JSON.stringify({model:worker.modelName,choices:[{finish_reason:'stop',message:{content,...fields}}],
    usage:{prompt_tokens:8,completion_tokens:4,total_tokens:12}})});
  assert.deepEqual(worker.readCompletedLocalReply(reply({tool_calls:[]}),receipt),
    {text:content,usage:{prompt_tokens:8,completion_tokens:4,total_tokens:12}});
  assert.throws(()=>worker.readCompletedLocalReply(reply({}),{...receipt,state:'unknown'}),/settle/);
  for(const fields of [{tool_calls:[{id:'unknown'}]},{tool_calls:'unexpected'},{function_call:{name:'unknown'}}])
    assert.throws(()=>worker.readCompletedLocalReply(reply(fields),receipt),/incomplete/);
});

test('valid outer JSON cannot relay an unpaired Unicode scalar inside the raw opinion',()=>{
  const content='{"verdict":"looks-correct","comment":"'+String.fromCharCode(0xd800)+'","comment":"Bounded opinion"}';
  const body=JSON.stringify({model:worker.modelName,choices:[{finish_reason:'stop',message:{content}}]});
  assert.equal(body.isWellFormed(),true);
  assert.throws(()=>worker.readCompletedLocalReply({body},{state:'settled',completed:1,dispatched:1}),/incomplete/);
});

test('the broker rejects malformed upstream UTF-8 before the candidate review text is read',async t=>{
  const content='{"verdict":"looks-correct","comment":"synthetic opinion"}';
  const payload=Buffer.from(JSON.stringify({model:worker.modelName,
    choices:[{index:0,finish_reason:'stop',message:{content}}]}));
  const provider=createServer((request,response)=>{
    request.resume();
    response.writeHead(200,{'Content-Type':'application/json'});
    response.end(payload);
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const upstream='http://127.0.0.1:'+provider.address().port;
  const getReply=async()=>{
    const signal=AbortSignal.timeout(3000);
    const broker=await createInferenceBroker(upstream,{model:worker.modelName,maxRequests:1,signal});
    try {
      const reply=await callBroker(broker,{model:worker.modelName,stream:false,
        messages:[{role:'user',content:'synthetic'}]},signal);
      return {reply,settlement:broker.settlement()};
    } finally {await broker.close();}
  };
  const valid=await getReply();
  assert.equal(worker.readCompletedLocalReply(valid.reply,valid.settlement).text,content);
  payload[payload.indexOf('synthetic opinion')]=0xff;
  const malformed=await getReply();
  assert.equal(malformed.reply.status,200);
  assert.equal(malformed.settlement.state,'unknown');
  assert.throws(()=>worker.readCompletedLocalReply(malformed.reply,malformed.settlement),/settle/);
});

test('operator abort leaves an attested socket readable for bounded model observation',async t=>{
  const provider=createServer();
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(()=>new Promise(resolve=>{provider.closeAllConnections();provider.close(resolve);}));
  const controller=new AbortController();
  const held=ownedModelRoute(model(provider.address().port).identity,{
    signal:controller.signal,checkPeer:async()=>{},
  });
  const serverSocket=once(provider,'connection');
  const socket=await new Promise((resolve,reject)=>held.connectUpstream(
    {host:'127.0.0.1',port:provider.address().port},(error,connection)=>error?reject(error):resolve(connection)));
  const [peer]=await serverSocket;
  try {
    socket.on('error',()=>{});
    controller.abort();
    assert.equal(socket.destroyed,false,'an attested socket must survive operator abort until its owner ends observation');
    const read=once(socket,'data');
    peer.write('synthetic settlement evidence');
    assert.equal(String((await read)[0]),'synthetic settlement evidence');
  } finally {socket.destroy();peer.destroy();}
});

test('a buffered ready frame cannot start the reviewer after Stop',async()=>{
  const controller=new AbortController(),sent=[];
  const host={async readModelMessage(){controller.abort();return reviewReady;},
    sendModelMessage(_identity,message){sent.push(message.type);}};
  await assert.rejects(worker.requestLocalReview({host,identity:{},route:model(45123),patch,artifactHash,
    signal:controller.signal,authorize(){},claim:{}}));
  assert.deepEqual(sent,[]);
});

test('the local relay rejects a reported completion count above its reserved worker limit',()=>{
  const receipt={state:'settled',completed:1,dispatched:1};
  const reply=completion_tokens=>({body:JSON.stringify({model:worker.modelName,choices:[
    {finish_reason:'stop',message:{content:'synthetic scoped response'}}],usage:{completion_tokens}})});
  assert.equal(worker.readCompletedLocalReply(reply(512),receipt).usage.completion_tokens,512);
  for(const invalid of [513,-1,null,512.5,'512'])
    assert.throws(()=>worker.readCompletedLocalReply(reply(invalid),receipt),/completion token bound/i);
});
