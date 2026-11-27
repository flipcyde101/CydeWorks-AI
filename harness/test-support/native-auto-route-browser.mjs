import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {readdirSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';

execFileSync(process.execPath, [
  '--test', 'harness/native-subscription-quota.test.mjs', 'harness/subscription-route-recommendation.test.mjs',
  'harness/subscription-quota-evidence.test.mjs', 'harness/subscription-auto-route.test.mjs',
], {cwd: '/source', timeout: 15000, stdio: 'inherit'});
const access='/source/harness/.state/access.key';

let origin,service,serviceExit;
async function startWorkspace(port){
  service=spawn(process.execPath,['server.mjs'],{cwd:'/source/harness',
    env:{...process.env,BFE_UI:'experience',BFE_PORT:String(port),BFE_DESKTOP_BOOTSTRAP:'1',
      BFE_OLLAMA_PORT:'1',PATH:'/source/harness/test-support/native-quota-bin:'+process.env.PATH},stdio:['ignore','pipe','pipe','ipc']});
  service.stderr.resume();
  service.stdout.resume();
  serviceExit=once(service,'exit');
  const [message]=await Promise.race([once(service,'message'),serviceExit.then(()=>{throw Error('Workspace exited before ready');})]);
  assert.equal(message.type,'bfe-desktop-ready');
  assert.ok(Number.isInteger(message.port)&&message.port>0);
  return message.port;
}
async function stopWorkspace(){
  if(!service)return;
  if(service.connected)service.disconnect();
  const [code]=await serviceExit;
  assert.equal(code,0,'Workspace exited cleanly');
  service=null;
}

const paths=readdirSync('/ms-playwright',{recursive:true}).filter(name=>name.endsWith('/chrome-headless-shell'));
assert.equal(paths.length,1);
const browser=spawn('/ms-playwright/'+paths[0],[
  '--no-sandbox','--headless','--remote-debugging-pipe','--no-first-run','--no-default-browser-check',
  '--disable-background-networking','--disable-gpu','--disable-dev-shm-usage','--disable-crash-reporter',
  '--user-data-dir=/tmp/cw-browser','about:blank',
],{stdio:['ignore','ignore','pipe','pipe','pipe'],env:process.env});
let stderrSize=0, externalRequests=0, exceptions=0, fatal=null, nextId=0, buffer='';
const quotaBodies = [];
browser.stderr.on('data',chunk=>{stderrSize+=chunk.length;});
const pending=new Map();
function fail(error){
  fatal??=error;
  for(const answer of pending.values())answer.reject(fatal);
  pending.clear();
}
const exited=new Promise(resolve=>browser.once('exit',resolve));
browser.on('error',fail);
browser.on('exit',()=>fail(Error('Chromium closed the DevTools pipe')));
browser.stdio[3].on('error',fail);
browser.stdio[4].on('error',fail);
browser.stdio[4].setEncoding('utf8');
browser.stdio[4].on('data',chunk=>{
  buffer+=chunk;
  if(buffer.length>12_000_000){fail(Error('DevTools response limit exceeded'));return;}
  for(let split=buffer.indexOf('\0');split>=0;split=buffer.indexOf('\0')){
    let entry;
    try{entry=JSON.parse(buffer.slice(0,split));}catch{fail(Error('Invalid DevTools response'));return;}
    buffer=buffer.slice(split+1);
    if(entry.id!==undefined) {
      const answer=pending.get(entry.id);
      if(answer){pending.delete(entry.id);entry.error?answer.reject(Error('DevTools rejected '+answer.name)):answer.resolve(entry.result);}
    } else if(entry.method==='Runtime.exceptionThrown') exceptions++;
    else if(entry.method==='Network.requestWillBeSent') {
      const {url, method, postData} = entry.params.request;
      if(!url.startsWith(origin+'/')) externalRequests++;
      if(url.endsWith('/auto-route') && method==='POST') quotaBodies.push(postData);
    }
  }
});
function cdp(method,params={},sessionId){
  if(fatal)return Promise.reject(fatal);
  const id=++nextId;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('DevTools timeout at '+method));},6000);
    pending.set(id,{name:method,resolve:value=>{clearTimeout(timer);resolve(value);},
      reject:error=>{clearTimeout(timer);reject(error);}});
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
}
const fid=name=>'[data-fid="'+name+'"]';
const expression=selector=>'document.querySelector('+JSON.stringify(selector)+')';
const ready=selector=>'!!('+expression(selector)+' && !'+expression(selector)+'.disabled)';
let phase='startup';
function step(name){
  phase=name;
  console.log('CYDE_QUOTA_PHASE '+name);
}

try {
  const port=await startWorkspace(0);
  origin='http://127.0.0.1:'+port;
  const {product}=await cdp('Browser.getVersion');
  assert.match(product,/Chrom(e|ium)/);
  const {browserContextId}=await cdp('Target.createBrowserContext');
  const {targetId}=await cdp('Target.createTarget',{url:'about:blank',browserContextId});
  const {sessionId}=await cdp('Target.attachToTarget',{targetId,flatten:true});
  const call=(method,params={})=>cdp(method,params,sessionId);
  await cdp('Target.activateTarget',{targetId});
  for(const domain of ['Runtime','Network','DOM','Accessibility'])await call(domain+'.enable');
  const evaluate=async source=>{
    const response=await call('Runtime.evaluate',{expression:source,returnByValue:true,awaitPromise:true});
    if(response.exceptionDetails)throw Error('Browser expression failed');
    return response.result.value;
  };
  const until=async(source,label)=>{
    const limit=Date.now()+6000;
    do {
      const result=await evaluate(source);
      if(result)return result;
      await sleep(80);
    } while(Date.now()<limit);
    throw Error(phase+' did not reach '+label);
  };
  const click=async key=>{
    const selector=fid(key);
    await until(ready(selector),key);
    await evaluate(expression(selector)+'.click()');
  };

  const setFile=async(selector,path)=>{
    await until(ready(selector),'file input');
    const {root:{nodeId}}=await call('DOM.getDocument');
    const input=await call('DOM.querySelector',{nodeId,selector});
    assert.ok(input.nodeId>0);
    await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[path]});
  };
  const api=async(path, body)=>{
    return evaluate('(async()=>{const response=await fetch('+JSON.stringify(path)+','+
      JSON.stringify(body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})+
      ');return {status:response.status, body:await response.json()};})()');
  };
  const inPage=text=>'document.body.textContent.includes('+JSON.stringify(text)+')';
  await call('Page.navigate',{url:origin+'/#/connections'});
  await until(ready(fid('access-file')),'locked connection view');
  assert.equal((await api('/api/auto-route')).status,401);
  assert.equal((await api('/api/auto-route',{})).status,401);
  await setFile(fid('access-file'),access);
  await click('unlock');
  await evaluate('location.hash="#/connections"');
  await until(inPage('Subscription-aware Auto Route'),'Connections quota panel');
  const initial=await api('/api/auto-route');
  assert.equal(initial.status,200);
  assert.equal(initial.body.quota.checked,false);
  assert.equal((await api('/api/auto-route',{source:'SYNTHETIC_CANARY'})).status,400);
  step('lock-during-quota-read');
  const interrupted=await evaluate(`(async()=>{
    const post = path => fetch(path, {method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    const check = post('/api/auto-route');
    let pending = false;
    for (let i=0; i<25 && !pending; i++) {
      const status = await (await fetch('/api/auto-route')).json();
      pending = status.quota?.checked === true && status.quota.available === false;
      if(!pending) await new Promise(resolve=>setTimeout(resolve,20));
    }
    if(!pending) throw Error('Quota read did not start before Lock');
    const lock = await post('/api/session/lock');
    return {lock:lock.status,check:(await check).status};
  })()`);
  assert.deepEqual(interrupted,{lock:200,check:401});
  await call('Page.reload');
  await setFile(fid('access-file'),access);
  await click('unlock');
  await evaluate('location.hash="#/connections"');
  await until(inPage('Subscription-aware Auto Route'),'reopened Connections quota panel');
  quotaBodies.length=0;
  step('quota-from-connections');
  await click('check-subscription-quota');
  await until(inPage('71% remaining'),'weekly quota');
  assert.equal(await evaluate(inPage('Five-hour window')),true);
  const after=await api('/api/auto-route');
  assert.equal(after.body.executionAuthorized,false);
  assert.equal(after.body.quota.source,'codex-app-server');
  assert.equal(after.body.quota.windows.find(row=>row.window==='five-hour').state,'missing');
  assert.equal(JSON.stringify(after.body).includes('private-fixture'),false);
  const draft=await api('/api/tasks',{
    kind:'brief',title:'Synthetic quota test',request:'Summarize the example.',source:'SYNTHETIC_PRIVATE_EXAMPLE',
  });
  assert.equal(draft.status,201);
  const id=draft.body.id;
  assert.match(id,/^[a-f0-9-]{36}$/);
  const taskPath='/api/tasks/'+id;
  await evaluate('location.hash='+JSON.stringify('#/task/'+id));
  await until(inPage('Subscription-aware Auto Route'),'task quota panel');
  assert.equal(await evaluate(inPage('71% remaining')),true);
  step('quota-from-task');
  await click('check-subscription-quota');
  await until(inPage('Auto Route is held until all required quota windows are verified.'),'task-level hold');
  const advice=await api(taskPath+'/auto-route');
  assert.equal(advice.body.advice.decision,'ask');
  assert.equal(advice.body.taskVersion,draft.body.version);
  assert.equal(advice.body.executionAuthorized,false);
  assert.equal(await evaluate(expression(fid('approve'))+'?.checked'),false);
  const unchanged=await api(taskPath);
  assert.equal(unchanged.body.attempts.length,0);
  assert.equal(unchanged.body.version,draft.body.version);
  assert.equal(quotaBodies.filter(body=>body==='{}').length,2);
  assert.equal(quotaBodies.some(body=>body?.includes('SYNTHETIC_PRIVATE_EXAMPLE')),false);
  assert.equal(externalRequests,0);
  assert.equal(exceptions,0);
  await cdp('Target.disposeBrowserContext',{browserContextId});
  console.log('CYDE_AUTO_ROUTE_BROWSER_PASS '+JSON.stringify({product,views:2,quotaChecks:2,dispatches:0,externalRequests,exceptions}));
} finally {
  browser.kill('SIGTERM');
  const cleaned=await Promise.race([exited.then(()=>true),sleep(3000).then(()=>false)]);
  if(!cleaned)browser.kill('SIGKILL');
  await stopWorkspace();
  assert.ok(cleaned,'Browser exit must be observed');
  console.log('CYDE_AUTO_ROUTE_CLOSEOUT '+JSON.stringify({browserExited:cleaned,serviceExited:!service,stderrBytes:stderrSize}));
}
