import assert from 'node:assert/strict';
import test from 'node:test';
import {createGeminiStream} from './gemini-stream.mjs';

const scope=(overrides={})=>({
  contents:'Summarize these synthetic notes.',signal:new AbortController().signal,
  connectionSignal:new AbortController().signal,...overrides,
});
const model='gemini-stream-fixture';
const stream=(...chunks)=>async function*(){yield* chunks;};
const candidate=(parts,finishReason)=>({candidates:[{index:0,content:{parts},finishReason}]});

test('Gemini requires a configured SDK method and accepts the inclusive deadline bound',()=>{
  const models={generateContentStream:stream()};
  assert.doesNotThrow(()=>createGeminiStream({model,models,deadlineMs:180_000}));
  const configurationError={name:'TypeError',message:'Configure one Gemini model and a bounded SDK client.'};
  assert.throws(()=>createGeminiStream({model,models:{}}), configurationError);
  for(const invalidModel of ['gemini/',Object(model)])
    assert.throws(()=>createGeminiStream({model:invalidModel,models}),configurationError);
  for(const deadlineMs of [0,1.5,180_001,Infinity])
    assert.throws(()=>createGeminiStream({model,models,deadlineMs}),TypeError);
});

test('Gemini requests one text stream and counts cumulative observations once',async()=>{
  const requests=[];
  const generate=stream(
    {...candidate([{text:'Reviewed '},{text:'Private reasoning',thought:true}]),usageMetadata:{promptTokenCount:20,candidatesTokenCount:1}},
    {...candidate([{text:'sample.'}],'STOP'),usageMetadata:{promptTokenCount:20,candidatesTokenCount:4,cachedContentTokenCount:0}},
    {usageMetadata:{totalTokenCount:24}},
  );
  const run=createGeminiStream({model,models:{generateContentStream(request){requests.push(request);return generate();}}});
  const output=await run(scope());
  assert.equal(requests.length,1);
  assert.equal(requests[0].model,model);
  assert.equal(requests[0].config.automaticContinuation,false);
  assert.deepEqual(requests[0].config.automaticFunctionCalling,{disable:true});
  assert.deepEqual(requests[0].config.httpOptions.retryOptions,{attempts:1});
  assert.deepEqual(output,{status:'settled',reason:null,dispatchAttempted:true,text:'Reviewed sample.',
    usage:{evidence:'provider reported',input:20,output:4,cached:0,reasoning:null,total:24},cost:null});
});

test('missing and contradictory usage stay unknown independently of completed text',async()=>{
  const missing=createGeminiStream({model,models:{generateContentStream:stream(candidate([{text:'Done'}],'STOP'))}});
  assert.equal((await missing(scope())).usage,null);
  const run=createGeminiStream({model,models:{generateContentStream:stream(
    {usageMetadata:{promptTokenCount:7,candidatesTokenCount:2,cachedContentTokenCount:-1,thoughtsTokenCount:'5'}},
    {...candidate([{text:'Done'}],'STOP'),usageMetadata:{promptTokenCount:6,candidatesTokenCount:3}},
    {usageMetadata:{promptTokenCount:7}},
  )}});
  const {usage}=await run(scope());
  assert.equal(usage.input,null);
  assert.equal(usage.output,3);
  assert.equal(usage.cached,null);
  assert.equal(usage.reasoning,null);
});

test('missing terminal evidence and unexpected output never yield a usable proposal',async()=>{
  for(const chunk of [candidate([{text:'unfinished'}]),candidate([{functionCall:{name:'unapproved'}}],'STOP'),
    candidate([{text:'continue',functionCall:{name:'unapproved'}}],'STOP'),
    candidate([{text:'first'},{text:'with data',thought:true,inlineData:{mimeType:'image/png'}}],'STOP'),
    candidate([{text:'continued'}],'CONTINUATION')]){
    const run=createGeminiStream({model,models:{generateContentStream:stream(chunk)}});
    const output=await run(scope());
    assert.equal(output.status,'unknown');
    assert.equal(output.text,null);
    assert.equal(output.usage,null);
  }
});

test('auth and quota responses hold with static reasons and no retry',async()=>{
  for(const [status,reason] of [[401,'authentication'],[403,'authentication'],[429,'quota'],[502,'stream-unverified']]){
    let attempts=0;
    const run=createGeminiStream({model,models:{async generateContentStream(){
      attempts++;
      throw Object.assign(Error('private provider details'),{status});
    }}});
    const output=await run(scope());
    assert.equal(attempts,1);
    assert.equal(output.reason,reason);
    assert.equal(output.cost,null);
    assert.doesNotMatch(JSON.stringify(output),/private provider details/);
  }
});

test('revocation before dispatch holds and never calls the SDK',async()=>{
  const revoked=new AbortController();
  revoked.abort();
  let attempts=0;
  const run=createGeminiStream({model,models:{generateContentStream(){attempts++;}}});
  assert.equal((await run(scope({connectionSignal:revoked.signal}))).reason,'connection-revoked');
  assert.equal((await run({contents:'Missing approval signals'})).dispatchAttempted,false);
  assert.equal(attempts,0);
});

test('Stop and revocation during a stalled stream return an unknown provider outcome',async()=>{
  for(const target of ['signal','connectionSignal']){
    const abort=new AbortController(),stalled=Promise.withResolvers(),started=Promise.withResolvers();
    let returnCalls=0,signal;
    const run=createGeminiStream({model,models:{generateContentStream(options){
      signal=options.config.abortSignal;
      return {
        [Symbol.asyncIterator](){return this;},
        next(){started.resolve();return stalled.promise;},
        return(){returnCalls++;return {done:true};},
      };
    }}});
    const running=run(scope({[target]:abort.signal}));
    await started.promise;
    abort.abort();
    const output=await running;
    assert.equal(output.status,'unknown');
    assert.equal(output.reason,target==='signal'?'stopped':'connection-revoked');
    assert.equal(output.dispatchAttempted,true);
    assert.equal(output.cost,null);
    assert.equal(signal.aborted,true);
    await Promise.resolve();
    assert.equal(returnCalls,1);
    stalled.reject(Error('late provider closure'));
  }
});
