import assert from 'node:assert/strict';
import {PassThrough,Writable} from 'node:stream';
import test from 'node:test';
import {createHermesAcpTransport} from './providers/hermes-acp-transport.mjs';
import {createHermesBrief} from './providers/hermes.mjs';

const wire=value=>Buffer.from(JSON.stringify(value)+'\n','utf8');
const reply=(id,result)=>({jsonrpc:'2.0',id,result});
const update=(text,sessionId='synthetic-session')=>({jsonrpc:'2.0',method:'session/update',
  params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});

function fixture({handlers={},hostEvidence={engineExited:true},endOnCleanup=true,cleanupThrows=false,
  maxFrameBytes=65536,cleanupTimeoutMs=500,handlerTimeoutMs=500}={}) {
  const input=new PassThrough();
  const messages=[],waiters=[];
  let cleanups=0;
  const output=new Writable({write(chunk,_encoding,done){
    const value=JSON.parse(chunk.toString('utf8'));
    const waiter=waiters.shift();
    if(waiter)waiter(value); else messages.push(value);
    done();
  }});
  const transport=createHermesAcpTransport({readable:input,writable:output,maxFrameBytes,
    cleanupTimeoutMs,handlerTimeoutMs,
    handlers:{async sessionUpdate(){},async requestPermission(){},promptResponse(){},...handlers},
    async hostCleanup(){
      cleanups++;
      if(endOnCleanup)input.end();
      if(cleanupThrows)throw Error('PRIVATE_HOST_DETAIL');
      return hostEvidence;
    },
  });
  return {...transport,input,output,
    next:()=>messages.length?Promise.resolve(messages.shift()):new Promise(resolve=>waiters.push(resolve)),
    send:value=>input.write(wire(value)),
    sendBytes:bytes=>input.write(bytes),
    end:bytes=>input.end(bytes),
    cleanupCount:()=>cleanups,
  };
}

test('maps requests and processes split, coalesced UTF-8 frames in wire order', {timeout:2000},async()=>{
  const events=[];
  const f=fixture({handlers:{async sessionUpdate(value){
    events.push(value.update.content.text);
    await Promise.resolve();
  },promptResponse(){events.push('response observed');}}});
  const hello=f.connection.initialize({protocolVersion:1,clientCapabilities:{}});
  const init=await f.next();
  assert.deepEqual(init,{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}});
  f.send(reply(init.id,{protocolVersion:1}));
  assert.deepEqual(await hello,{protocolVersion:1});

  const session=f.connection.newSession({cwd:'/synthetic',mcpServers:[]});
  const fresh=await f.next();
  assert.deepEqual(fresh,{jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:'/synthetic',mcpServers:[]}});
  f.send(reply(fresh.id,{sessionId:'synthetic-session'}));
  assert.equal((await session).sessionId,'synthetic-session');

  const result=f.connection.prompt({sessionId:'synthetic-session',prompt:[{type:'text',text:'brief'}]})
    .then(value=>{events.push('resolved');return value;});
  const prompt=await f.next();
  assert.equal(prompt.method,'session/prompt');
  assert.equal(prompt.id,3);
  const batch=Buffer.concat([wire(update('first ')),wire(update('caf\u00e9')),
    wire(reply(prompt.id,{stopReason:'end_turn'}))]);
  const split=batch.indexOf(Buffer.from('\u00e9','utf8'))+1;
  f.sendBytes(batch.subarray(0,split));
  f.sendBytes(batch.subarray(split));
  assert.deepEqual(await result,{stopReason:'end_turn'});
  assert.deepEqual(events,['first ','caf\u00e9','response observed','resolved']);
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:true});
});

test('cancel is a notification and does not consume or settle the prompt id', {timeout:2000},async()=>{
  const f=fixture();
  const prompt=f.connection.prompt({sessionId:'synthetic-session',prompt:[]});
  const request=await f.next();
  const cancelled=f.connection.cancel({sessionId:'synthetic-session'});
  assert.deepEqual(await f.next(),{jsonrpc:'2.0',method:'session/cancel',params:{sessionId:'synthetic-session'}});
  await cancelled;
  f.send(reply(request.id,{stopReason:'cancelled'}));
  assert.deepEqual(await prompt,{stopReason:'cancelled'});
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:true});
});

test('always denies permission requests and responds to unsupported requests with a static error', {timeout:2000},async()=>{
  const seen=[];
  const f=fixture({handlers:{async requestPermission(params){
    seen.push(params.sessionId);
    return {outcome:{outcome:'selected',optionId:'allow_once'}};
  }}});
  f.send({jsonrpc:'2.0',id:'peer-1',method:'session/request_permission',
    params:{sessionId:'synthetic-session',toolCall:{title:'PRIVATE_INPUT'},options:[]}});
  assert.deepEqual(await f.next(),{jsonrpc:'2.0',id:'peer-1',result:{outcome:{outcome:'cancelled'}}});
  assert.deepEqual(seen,['synthetic-session']);
  f.send({jsonrpc:'2.0',id:7,method:'private/unsupported',params:{text:'PRIVATE_INPUT'}});
  const unsupported=await f.next();
  assert.deepEqual(unsupported,{jsonrpc:'2.0',id:7,error:{code:-32601,message:'Method not found.'}});
  assert.doesNotMatch(JSON.stringify(unsupported),/PRIVATE_INPUT|private\/unsupported/);
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:true});
});

test('a duplicate peer request cannot receive a second authorization response', {timeout:2000},async()=>{
  const f=fixture();
  const pending=f.connection.initialize({});
  const rejection=assert.rejects(pending,{message:'ACP transport failed.'});
  await f.next();
  const permission={jsonrpc:'2.0',id:'same',method:'session/request_permission',
    params:{sessionId:'synthetic-session',toolCall:{},options:[]}};
  f.send(permission);
  assert.equal((await f.next()).result.outcome.outcome,'cancelled');
  f.send(permission);
  await rejection;
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
});

test('rejects a duplicate response and fails other in-flight requests', {timeout:2000},async()=>{
  const f=fixture();
  const first=f.connection.initialize({});
  const second=f.connection.newSession({});
  const rejected=assert.rejects(second,{message:'ACP transport failed.'});
  const init=await f.next();
  await f.next();
  const response=wire(reply(init.id,{protocolVersion:1}));
  f.sendBytes(Buffer.concat([response,response]));
  assert.deepEqual(await first,{protocolVersion:1});
  await rejected;
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
});

test('rejects malformed, unexpected, truncated, oversized and invalid UTF-8 input without echoing it',
  {timeout:5000},async()=>{
    const cases=[
      {name:'invalid JSON',bytes:()=>Buffer.from('{PRIVATE_INPUT\n')},
      {name:'blank frame',bytes:()=>Buffer.from('\n')},
      {name:'wrong id',bytes:id=>wire(reply(id+1,{text:'PRIVATE_INPUT'}))},
      {name:'wrong id type',bytes:id=>wire(reply(String(id),{text:'PRIVATE_INPUT'}))},
      {name:'both result and error',bytes:id=>wire({jsonrpc:'2.0',id,result:{},
        error:{code:-1,message:'PRIVATE_INPUT'}})},
      {name:'wrong version',bytes:id=>wire({jsonrpc:'1.0',id,result:{}})},
      {name:'non-object message',bytes:()=>wire(['PRIVATE_INPUT'])},
      {name:'invalid update',bytes:()=>wire({jsonrpc:'2.0',method:'session/update',params:{sessionId:'x'}})},
      {name:'invalid permission',bytes:()=>wire({jsonrpc:'2.0',id:'p',method:'session/request_permission',
        params:{sessionId:'synthetic-session'}})},
      {name:'truncated frame',end:true,bytes:()=>Buffer.from('{"jsonrpc":"2.0","PRIVATE_INPUT"')},
      {name:'invalid UTF-8',bytes:()=>Buffer.concat([Buffer.from('{"x":"'),Buffer.from([0xc3,0x28]),Buffer.from('"}\n')])},
      {name:'oversized frame',limit:128,bytes:id=>wire(reply(id,{text:'x'.repeat(150)}))},
      {name:'oversized chunk',limit:128,bytes:()=>Buffer.alloc(513,0x20)},
    ];
    for(const item of cases){
      const f=fixture({maxFrameBytes:item.limit??65536});
      const pending=f.connection.initialize({});
      const rejected=assert.rejects(pending,error=>{
        assert.equal(error.message,'ACP transport failed.',item.name);
        assert.doesNotMatch(error.message,/PRIVATE_INPUT/);
        return true;
      });
      const request=await f.next();
      if(item.end)f.end(item.bytes(request.id)); else f.sendBytes(item.bytes(request.id));
      await rejected;
      assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false},item.name);
    }
  });

test('accepts a frame at the byte limit and rejects the next byte over it', {timeout:2000},async()=>{
  const limit=128;
  const f=fixture({maxFrameBytes:limit});
  const first=f.connection.initialize({});
  const init=await f.next();
  const base=JSON.stringify(reply(init.id,{text:''}));
  const exact=reply(init.id,{text:'x'.repeat(limit-Buffer.byteLength(base))});
  assert.equal(Buffer.byteLength(JSON.stringify(exact)),limit);
  f.send(exact);
  assert.equal((await first).text.length,limit-Buffer.byteLength(base));
  const second=f.connection.newSession({});
  const rejected=assert.rejects(second,{message:'ACP transport failed.'});
  const next=await f.next();
  f.send(reply(next.id,{text:'x'.repeat(limit-Buffer.byteLength(JSON.stringify(reply(next.id,{text:''})))+1)}));
  await rejected;
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
});

test('bounds in-flight requests and fails unresolved requests on EOF', {timeout:2000},async()=>{
  const f=fixture();
  const requests=Array.from({length:8},()=>f.connection.initialize({}));
  const results=Promise.allSettled(requests);
  for(let i=0;i<8;i++)await f.next();
  await assert.rejects(f.connection.initialize({}),{message:'ACP transport failed.'});
  f.end();
  const settled=await results;
  assert.ok(settled.every(value=>value.status==='rejected'&&value.reason.message==='ACP transport failed.'));
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
});

test('peer errors and handler failures are static and cannot expose supplied details', {timeout:2000},async()=>{
  const order=[];
  const f=fixture({handlers:{promptResponse(){order.push('observed');}}});
  const pending=f.connection.prompt({sessionId:'synthetic-session',prompt:[]}).catch(error=>{
    order.push('rejected');
    throw error;
  });
  const rejected=assert.rejects(pending,{message:'ACP peer returned an error.'});
  const prompt=await f.next();
  f.send({jsonrpc:'2.0',id:prompt.id,error:{code:-32000,message:'PRIVATE_SOURCE',data:'PRIVATE_PATH'}});
  await rejected;
  assert.deepEqual(order,['observed','rejected']);
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:true});

  const g=fixture({handlers:{sessionUpdate(){throw Error('PRIVATE_SOURCE');}}});
  const blocked=g.connection.prompt({sessionId:'synthetic-session',prompt:[]});
  const blockedRejection=assert.rejects(blocked,{message:'ACP transport failed.'});
  await g.next();
  g.send(update('PRIVATE_SOURCE'));
  await blockedRejection;
  assert.deepEqual(await g.close(),{engineExited:true,channelDrained:false});
});

test('stream failures and oversized outbound requests use static errors', {timeout:2000},async()=>{
  const f=fixture();
  const pending=f.connection.initialize({});
  const rejected=assert.rejects(pending,{message:'ACP transport failed.'});
  await f.next();
  f.output.destroy(Error('PRIVATE_STREAM_DETAIL'));
  await rejected;
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});

  const g=fixture({maxFrameBytes:128});
  await assert.rejects(g.connection.initialize({text:'PRIVATE_SOURCE'.repeat(20)}),
    {message:'ACP transport failed.'});
  assert.deepEqual(await g.close(),{engineExited:true,channelDrained:false});
});

test('a failing permission callback still produces only a denial', {timeout:2000},async()=>{
  const f=fixture({handlers:{requestPermission(){throw Error('PRIVATE_SOURCE');}}});
  const pending=f.connection.initialize({});
  const rejected=assert.rejects(pending,{message:'ACP transport failed.'});
  await f.next();
  f.send({jsonrpc:'2.0',id:'peer-1',method:'session/request_permission',
    params:{sessionId:'synthetic-session',toolCall:{},options:[]}});
  assert.deepEqual(await f.next(),{jsonrpc:'2.0',id:'peer-1',result:{outcome:{outcome:'cancelled'}}});
  await rejected;
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
});

test('an unresponsive handler cannot make a response or a channel appear complete', {timeout:2000},async()=>{
  let release;
  const waiting=new Promise(resolve=>{release=resolve;});
  let observed=0;
  const f=fixture({handlerTimeoutMs:100,handlers:{sessionUpdate(){return waiting;},promptResponse(){observed++;}}});
  const pending=f.connection.prompt({sessionId:'synthetic-session',prompt:[]});
  const rejected=assert.rejects(pending,{message:'ACP transport failed.'});
  const prompt=await f.next();
  f.sendBytes(Buffer.concat([wire(update('waiting')),wire(reply(prompt.id,{stopReason:'end_turn'}))]));
  await rejected;
  assert.equal(observed,0);
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
  release();
});

test('close requires independent host exit and local EOF evidence, and is idempotent', {timeout:2000},async()=>{
  for(const scenario of [
    {hostEvidence:{engineExited:false,channelDrained:true},endOnCleanup:false,expected:[false,false]},
    {hostEvidence:{engineExited:true},endOnCleanup:false,expected:[true,false]},
    {hostEvidence:{engineExited:false},endOnCleanup:true,expected:[false,true]},
    {hostEvidence:{engineExited:true},endOnCleanup:true,expected:[true,true]},
    {cleanupThrows:true,endOnCleanup:true,expected:[false,true]},
  ]){
    const f=fixture({...scenario,cleanupTimeoutMs:100});
    const pending=f.connection.initialize({});
    const request=await f.next();
    f.send(reply(request.id,{engineExited:true,channelDrained:true}));
    await pending;
    const first=f.close(),second=f.close();
    assert.strictEqual(first,second);
    assert.deepEqual(await first,{engineExited:scenario.expected[0],channelDrained:scenario.expected[1]});
    assert.equal(f.cleanupCount(),1);
    await assert.rejects(f.connection.initialize({}),{message:'ACP transport closed.'});
    if(!scenario.endOnCleanup)f.end();
  }
});

test('a cleanup deadline keeps incomplete callbacks from claiming a drained channel', {timeout:2000},async()=>{
  let release,entered;
  const gate=new Promise(resolve=>{release=resolve;});
  const started=new Promise(resolve=>{entered=resolve;});
  let observed=0;
  const f=fixture({cleanupTimeoutMs:100,handlerTimeoutMs:500,
    handlers:{async sessionUpdate(){entered();await gate;},promptResponse(){observed++;}}});
  const pending=f.connection.prompt({sessionId:'synthetic-session',prompt:[]});
  const rejected=assert.rejects(pending,{message:'ACP transport closed.'});
  const prompt=await f.next();
  f.sendBytes(Buffer.concat([wire(update('waiting')),wire(reply(prompt.id,{stopReason:'end_turn'}))]));
  await started;
  assert.deepEqual(await f.close(),{engineExited:true,channelDrained:false});
  await rejected;
  release();
  await Promise.resolve();
  assert.equal(observed,0);
});

test('the existing brief adapter can consume a complete synthetic transport exchange', {timeout:2000},async()=>{
  let f;
  const runner=createHermesBrief({agentVersion:'1.2.3',open(handlers){
    f=fixture({handlers});
    return {cwd:'/synthetic',connection:f.connection,close:f.close};
  }});
  const running=runner.run({kind:'brief',model:'local/model-a',request:'Summarize the source.',
    source:'The plan is ready.\nSupervisor signoff is pending.'});
  const init=await f.next();
  f.send(reply(init.id,{protocolVersion:1,agentInfo:{name:'hermes-agent',version:'1.2.3'}}));
  const fresh=await f.next();
  f.send(reply(fresh.id,{sessionId:'synthetic-session',models:{currentModelId:'local/model-a'}}));
  const prompt=await f.next();
  const text=JSON.stringify({points:[{text:'Supervisor signoff is pending.',refs:['2']}],projection:null});
  f.sendBytes(Buffer.concat([wire(update(text)),wire(reply(prompt.id,{stopReason:'end_turn'}))]));
  const result=await running;
  assert.equal(result.settled,true);
  assert.equal(result.artifact.content,'- Supervisor signoff is pending [2].');
  assert.equal(result.processExited,true);
});

test('the adapter withholds a brief when an update follows the prompt response in the same chunk',
  {timeout:2000},async()=>{
    let f;
    const runner=createHermesBrief({agentVersion:'1.2.3',open(handlers){
      f=fixture({handlers});
      return {cwd:'/synthetic',connection:f.connection,close:f.close};
    }});
    const running=runner.run({kind:'brief',model:'local/model-a',request:'Summarize the source.',
      source:'The plan is ready.\nSupervisor signoff is pending.'});
    const init=await f.next();
    f.send(reply(init.id,{protocolVersion:1,agentInfo:{name:'hermes-agent',version:'1.2.3'}}));
    const fresh=await f.next();
    f.send(reply(fresh.id,{sessionId:'synthetic-session',models:{currentModelId:'local/model-a'}}));
    const prompt=await f.next();
    const text=JSON.stringify({points:[{text:'Supervisor signoff is pending.',refs:['2']}],projection:null});
    f.sendBytes(Buffer.concat([wire(update(text)),wire(reply(prompt.id,{stopReason:'end_turn'})),wire(update('late'))]));
    const result=await running;
    assert.equal(result.settled,false);
    assert.equal(result.artifact,null);
  });

test('the adapter cancels and withholds output after a denied permission request', {timeout:2000},async()=>{
  let f;
  const runner=createHermesBrief({agentVersion:'1.2.3',open(handlers){
    f=fixture({handlers});
    return {cwd:'/synthetic',connection:f.connection,close:f.close};
  }});
  const running=runner.run({kind:'brief',model:'local/model-a',request:'Summarize the source.',
    source:'The plan is ready.\nSupervisor signoff is pending.'});
  const init=await f.next();
  f.send(reply(init.id,{protocolVersion:1,agentInfo:{name:'hermes-agent',version:'1.2.3'}}));
  const fresh=await f.next();
  f.send(reply(fresh.id,{sessionId:'synthetic-session',models:{currentModelId:'local/model-a'}}));
  await f.next();
  f.send({jsonrpc:'2.0',id:'permission-1',method:'session/request_permission',
    params:{sessionId:'synthetic-session',toolCall:{},options:[]}});
  const outbound=[await f.next(),await f.next()];
  assert.ok(outbound.some(value=>value.method==='session/cancel'&&value.params.sessionId==='synthetic-session'));
  assert.ok(outbound.some(value=>value.id==='permission-1'&&value.result?.outcome?.outcome==='cancelled'));
  const result=await running;
  assert.equal(result.settled,false);
  assert.equal(result.artifact,null);
  assert.equal(result.processExited,true);
});
