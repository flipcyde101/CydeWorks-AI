import {TextDecoder} from 'node:util';

// This is only the pipe boundary. The host owns process isolation and cleanup.
const MAX_PENDING=8;
const MAX_REQUESTS=64;
const MAX_PEER_REQUESTS=128;
const MAX_FRAMES=4096;
const MAX_WRITES=16;
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const identity=value=>typeof value==='string'&&/^[^\s\p{Cc}]{1,200}$/u.test(value);
const peerId=value=>(Number.isSafeInteger(value)&&value>=0)||
  (typeof value==='string'&&/^[^\p{Cc}]{1,128}$/u.test(value));
const transportError=()=>Error('ACP transport failed.');
const closedError=()=>Error('ACP transport closed.');
const ignoreLateError=()=>{};

function deferred() {
  let resolve;
  const promise=new Promise(done=>{resolve=done;});
  return {promise,resolve};
}

// The adapter supplies handlers and consumes {connection, close}. Pipes must be
// Node byte streams. A chunk may contain at most four maximum-sized frames.
// hostCleanup must independently observe the expected process exit. Its
// engineExited flag and the locally observed, fully processed EOF are separate.
// No field in a peer message, or a host channelDrained flag, supplies that EOF.
export function createHermesAcpTransport({readable,writable,handlers,hostCleanup,
  maxFrameBytes=65536,cleanupTimeoutMs=3000,handlerTimeoutMs=3000}={}) {
  if(!readable||['on','removeListener','pause','resume'].some(name=>typeof readable[name]!=='function')||
      !writable||['on','removeListener','write'].some(name=>typeof writable[name]!=='function')||
      readable.destroyed===true||readable.readableEnded===true||writable.destroyed===true||writable.writableEnded===true||
      !record(handlers)||['sessionUpdate','requestPermission','promptResponse'].some(name=>typeof handlers[name]!=='function')||
      typeof hostCleanup!=='function'||!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<64||maxFrameBytes>1048576||
      !Number.isSafeInteger(cleanupTimeoutMs)||cleanupTimeoutMs<20||cleanupTimeoutMs>5000||
      !Number.isSafeInteger(handlerTimeoutMs)||handlerTimeoutMs<20||handlerTimeoutMs>5000)
    throw Error('ACP transport needs bounded host-owned pipes and handlers.');

  const frame=Buffer.allocUnsafe(maxFrameBytes);
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const drained=deferred();
  const pending=new Map();
  const peerRequests=new Set();
  let frameBytes=0,frameCount=0,requestCount=0,writeCount=0;
  let processing=false,ended=false,failed=false,closing=false,closed=false;
  let drainedValue,closePromise;
  let writeTail=Promise.resolve();

  function markDrained(value) {
    if(drainedValue!==undefined)return;
    drainedValue=value;
    drained.resolve();
  }

  function rejectPending(error) {
    for(const entry of pending.values())entry.reject(error());
    pending.clear();
  }

  function fail() {
    if(failed||closed)return;
    failed=true;
    rejectPending(transportError);
    markDrained(false);
    try {readable.pause();} catch {}
  }

  function maybeDrained() {
    if(!ended||processing||writeCount!==0||drainedValue!==undefined)return;
    if(frameBytes!==0||(!closing&&pending.size!==0))return fail();
    markDrained(!failed);
  }

  async function invoke(handler,value) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(()=>handler(value)),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(transportError()),handlerTimeoutMs);}),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function send(message) {
    if(failed||closed)return Promise.reject(transportError());
    let encoded;
    try {
      const json=JSON.stringify(message);
      if(typeof json!=='string'||Buffer.byteLength(json,'utf8')>maxFrameBytes)throw transportError();
      encoded=Buffer.from(json+'\n','utf8');
    } catch {
      return Promise.reject(transportError());
    }
    if(writeCount>=MAX_WRITES)return Promise.reject(transportError());
    writeCount++;
    const writing=writeTail.then(()=>new Promise((resolve,reject)=>{
      if(failed||closed)return reject(transportError());
      try {
        writable.write(encoded,error=>error?reject(transportError()):resolve());
      } catch {
        reject(transportError());
      }
    }));
    writeTail=writing.catch(()=>{fail();});
    return writing.finally(()=>{writeCount--;maybeDrained();});
  }

  function request(method,params,prompt=false) {
    if(closing||closed)return Promise.reject(closedError());
    if(failed||ended||!record(params)||pending.size>=MAX_PENDING||requestCount>=MAX_REQUESTS)
      return Promise.reject(transportError());
    const id=++requestCount;
    const result=new Promise((resolve,reject)=>pending.set(id,{resolve,reject,prompt}));
    send({jsonrpc:'2.0',id,method,params}).catch(()=>{fail();});
    return result;
  }

  function cancel(params) {
    if(closing||closed)return Promise.reject(closedError());
    if(failed||ended||!record(params))return Promise.reject(transportError());
    return send({jsonrpc:'2.0',method:'session/cancel',params}).catch(()=>{
      fail();
      throw transportError();
    });
  }

  async function message(value) {
    if(!record(value)||value.jsonrpc!=='2.0')throw transportError();
    const hasId=own(value,'id'),hasMethod=own(value,'method');
    const hasResult=own(value,'result'),hasError=own(value,'error');
    if(hasMethod){
      if(typeof value.method!=='string'||hasResult||hasError||!record(value.params))throw transportError();
      if(value.method==='session/update'){
        if(hasId||!identity(value.params.sessionId)||!record(value.params.update)||
            !identity(value.params.update.sessionUpdate))throw transportError();
        await invoke(handlers.sessionUpdate,value.params);
        return;
      }
      if(!hasId||!peerId(value.id)||peerRequests.has(value.id)||peerRequests.size>=MAX_PEER_REQUESTS)
        throw transportError();
      peerRequests.add(value.id);
      if(value.method==='session/request_permission'){
        if(!identity(value.params.sessionId)||!record(value.params.toolCall)||!Array.isArray(value.params.options))
          throw transportError();
        let callbackFailed=false;
        try {await invoke(handlers.requestPermission,value.params);} catch {callbackFailed=true;}
        if(closed||failed)return;
        await send({jsonrpc:'2.0',id:value.id,result:{outcome:{outcome:'cancelled'}}});
        if(callbackFailed)throw transportError();
        return;
      }
      await send({jsonrpc:'2.0',id:value.id,error:{code:-32601,message:'Method not found.'}});
      return;
    }
    if(!hasId||!Number.isSafeInteger(value.id)||hasResult===hasError||own(value,'params'))throw transportError();
    const entry=pending.get(value.id);
    if(!entry)throw transportError();
    if(hasResult&&!record(value.result))throw transportError();
    if(hasError&&(!record(value.error)||!Number.isSafeInteger(value.error.code)||typeof value.error.message!=='string'))
      throw transportError();
    if(entry.prompt)await invoke(handlers.promptResponse);
    if(closed||failed)return;
    pending.delete(value.id);
    if(hasError)entry.reject(Error('ACP peer returned an error.'));
    else entry.resolve(value.result);
  }

  async function consume(chunk) {
    if(!(chunk instanceof Uint8Array)||chunk.byteLength>maxFrameBytes*4)throw transportError();
    const bytes=Buffer.from(chunk);
    let start=0;
    while(start<bytes.length){
      const newline=bytes.indexOf(10,start);
      const stop=newline<0?bytes.length:newline;
      const length=stop-start;
      if(frameBytes+length>maxFrameBytes)throw transportError();
      bytes.copy(frame,frameBytes,start,stop);
      frameBytes+=length;
      if(newline<0)break;
      if(frameBytes===0||++frameCount>MAX_FRAMES)throw transportError();
      let parsed;
      try {parsed=JSON.parse(decoder.decode(frame.subarray(0,frameBytes)));}
      catch {throw transportError();}
      frameBytes=0;
      await message(parsed);
      if(failed||closed)return;
      start=newline+1;
    }
  }

  function onData(chunk) {
    if(failed||closed)return;
    if(processing)return fail();
    try {readable.pause();} catch {return fail();}
    processing=true;
    consume(chunk).then(()=>{
      processing=false;
      if(ended)maybeDrained();
      else if(!failed&&!closed){try {readable.resume();} catch {fail();}}
    },()=>{processing=false;fail();});
  }
  function onEnd() {ended=true;maybeDrained();}
  function onReadableError() {fail();}
  function onWritableError() {fail();}
  function onReadableClose() {if(!ended&&!closed)fail();}
  function onWritableClose() {if((!closing||writeCount!==0)&&!closed)fail();}

  readable.on('error',onReadableError);
  readable.on('end',onEnd);
  readable.on('close',onReadableClose);
  writable.on('error',onWritableError);
  writable.on('close',onWritableClose);
  readable.on('data',onData);

  function close() {
    if(closePromise)return closePromise;
    closing=true;
    closePromise=(async()=>{
      let engineExited=false,timer;
      const hostDone=Promise.resolve().then(()=>hostCleanup()).then(evidence=>{
        if(!closed&&evidence?.engineExited===true)engineExited=true;
      }).catch(()=>{});
      try {
        await Promise.race([
          Promise.all([hostDone,drained.promise]),
          new Promise(resolve=>{timer=setTimeout(resolve,cleanupTimeoutMs);}),
        ]);
      } finally {
        clearTimeout(timer);
      }
      closed=true;
      rejectPending(closedError);
      try {readable.pause();} catch {}
      readable.removeListener('data',onData);
      readable.removeListener('end',onEnd);
      readable.removeListener('close',onReadableClose);
      writable.removeListener('close',onWritableClose);
      // A late error on a host-owned pipe must not become an uncaught exception.
      readable.on('error',ignoreLateError);
      writable.on('error',ignoreLateError);
      readable.removeListener('error',onReadableError);
      writable.removeListener('error',onWritableError);
      return {engineExited,channelDrained:drainedValue===true&&!failed};
    })();
    return closePromise;
  }

  return {connection:{
    initialize:params=>request('initialize',params),
    newSession:params=>request('session/new',params),
    prompt:params=>request('session/prompt',params,true),
    cancel,
  },close};
}
