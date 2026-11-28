// Linux lab fixture. The personal Work server, not the in-page demo, owns sessions.
// The surrounding lab verifies OS isolation and provides one pinned Chromium build.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {readdirSync} from 'node:fs';
import {mkdtemp,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const accessKey=randomBytes(32).toString('hex');
const access=join(await mkdtemp('/tmp/cw-profile-'),'access.key');
await writeFile(access,accessKey,{mode:0o600,flag:'wx'});
let origin,workspace,logOverflow=false;
const diagnosticStreams=[];
let logLength=0;
function watchDiagnostics(stream) {
  const chunks=[];
  diagnosticStreams.push(chunks);
  stream.on('data',chunk=>{
    logLength+=chunk.length;
    if(logLength>128*1024)logOverflow=true;
    else chunks.push(chunk);
  });
}
function bounded(promise,milliseconds,message) {
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(message)),milliseconds);})])
    .finally(()=>clearTimeout(timer));
}
async function startWorkspace(port) {
  const child=spawn(process.execPath,['start.mjs'],{cwd:'/source/harness',
    env:{...process.env,BFE_UI:'experience',BFE_PORT:String(port),BFE_TEST_MEMORY:'1',
      BFE_TEST_KEY:accessKey,BFE_DESKTOP_BOOTSTRAP:'1',BFE_OLLAMA_PORT:'1'},stdio:['ignore','pipe','pipe','ipc']});
  for(const stream of [child.stdout,child.stderr])watchDiagnostics(stream);
  const exit=once(child,'exit');
  const close=once(child,'close');
  void close.catch(()=>{});
  workspace={child,close};
  const [message]=await bounded(Promise.race([once(child,'message'),
    exit.then(()=>{throw Error('Workspace exited before readiness');})]),6000,'Workspace readiness timed out');
  assert.equal(message.type,'bfe-desktop-ready');
  assert.ok(Number.isInteger(message.port)&&message.port>0);
  return message.port;
}
async function stopWorkspace() {
  if(!workspace)return;
  const {child,close}=workspace;
  if(child.connected)child.disconnect();
  let outcome;
  try {outcome=await bounded(close,3000,'Workspace shutdown timed out');}
  catch {
    child.kill('SIGKILL');
    await bounded(close,3000,'Workspace pipe close was not observed');
    workspace=null;
    throw Error('Workspace required forced termination');
  }
  workspace=null;
  assert.deepEqual(outcome,[0,null]);
}

const paths=readdirSync('/ms-playwright',{recursive:true}).filter(name=>name.endsWith('/chrome-headless-shell'));
assert.equal(paths.length,1);
const browser=spawn('/ms-playwright/'+paths[0],[
  '--no-sandbox','--headless','--remote-debugging-pipe','--no-first-run','--no-default-browser-check',
  '--disable-background-networking','--disable-gpu','--disable-dev-shm-usage','--disable-crash-reporter',
  '--user-data-dir=/tmp/cw-profile-trust','about:blank',
],{stdio:['ignore','ignore','pipe','pipe','pipe'],env:process.env});
let stderrSize=0, externalRequests=0, exceptions=0, fatal=null, nextId=0, buffer='';
const requestUrls=[];
let urlOverflow=false;
watchDiagnostics(browser.stderr);
browser.stderr.on('data',chunk=>{stderrSize+=chunk.length;});
const pending=new Map();
function fail(error){
  fatal??=error;
  for(const answer of pending.values())answer.reject(fatal);
  pending.clear();
}
const exited=new Promise(resolve=>browser.once('close',resolve));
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
      const {url} = entry.params.request;
      if(new URL(url).origin!==origin && url!=='about:blank') externalRequests++;
      if(requestUrls.length>=300||url.length>2048)urlOverflow=true;
      else requestUrls.push(url);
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

const fid=name=>`[data-fid="${name}"]`;
const element=selector=>`document.querySelector(${JSON.stringify(selector)})`;
const loggedIn=element(fid('lock'));
const locked=element(fid('access-file'));
const credentials=new Set([accessKey]);
async function readSessionCookie(view) {
  const {cookies}=await cdp('Storage.getCookies',{browserContextId:view.browserContextId});
  const cookie=cookies.find(item=>item.name==='bfe_session');
  assert.ok(cookie?.httpOnly&&cookie.path==='/api'&&cookie.sameSite==='Strict','Session cookie is restricted');
  assert.ok(/^[a-f0-9]{64}$/.test(cookie.value),'Session cookie format is valid');
  credentials.add(cookie.value);
  return cookie.value;
}
async function openProfile() {
  const {browserContextId}=await cdp('Target.createBrowserContext');
  const {targetId}=await cdp('Target.createTarget',{url:'about:blank',browserContextId});
  const {sessionId}=await cdp('Target.attachToTarget',{targetId,flatten:true});
  const call=(method,params={})=>cdp(method,params,sessionId);
  for(const domain of ['Runtime','Network','DOM'])await call(domain+'.enable');
  const evaluate=async expression=>{
    const response=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(response.exceptionDetails)throw Error('Browser expression failed');
    return response.result.value;
  };
  const until=async(expression,label)=>{
    for(let poll=0;poll<70;poll++) {
      if(await evaluate(`Boolean(${expression})`))return;
      await sleep(80);
    }
    throw Error('Profile did not reach '+label);
  };
  const click=async selector=>{
    await until(`${element(selector)} && !${element(selector)}.disabled`,selector);
    await evaluate(`${element(selector)}.click()`);
  };
  const unlock=async()=>{
    await until(locked,'locked view');
    const {root:{nodeId}}=await call('DOM.getDocument');
    const input=await call('DOM.querySelector',{nodeId,selector:fid('access-file')});
    assert.ok(input.nodeId>0);
    await call('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[access]});
    await click(fid('unlock'));
    await until(loggedIn,'authenticated view');
    assert.equal(await evaluate(`Boolean(${locked})`),false);
  };
  const api=(path,body)=>{
    const options=body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)};
    return evaluate(`(async()=>{const response=await fetch(${JSON.stringify(path)},${JSON.stringify(options)});
      return {status:response.status,body:await response.json()};})()`);
  };
  await call('Page.navigate',{url:origin+'/#/work'});
  await until(locked,'initial locked view');
  return {browserContextId,call,evaluate,api,unlock,click,until};
}

try {
  const port=await startWorkspace(0);
  origin='http://127.0.0.1:'+port;
  const {product}=await cdp('Browser.getVersion');
  assert.match(product,/Chrom(e|ium)/);
  const first=await openProfile(),second=await openProfile();
  assert.notEqual(first.browserContextId,second.browserContextId);
  const health=await first.api('/api/health');
  assert.equal(health.status,200);
  assert.equal(health.body.status,'ready');
  assert.match(health.body.serverRevision,/^[a-f0-9]{64}$/);
  assert.equal((await first.api('/api/build')).body.profile,'workspace');
  assert.equal((await first.api('/api/tasks')).status,401);
  await first.unlock();
  assert.equal((await first.api('/api/tasks')).status,200);
  assert.equal((await second.api('/api/tasks')).status,401);
  assert.equal(await second.evaluate(`Boolean(${locked})`),true);
  await second.unlock();
  assert.equal((await second.api('/api/tasks')).status,200);
  await readSessionCookie(first);
  await readSessionCookie(second);
  const created=await first.api('/api/tasks',{kind:'brief',title:'Synthetic profile-trust task',
    request:'Summarize the example.',source:'CYDEWORKS_PROFILE_TRUST_SYNTHETIC'});
  assert.equal(created.status,201);
  const id=created.body.id;
  assert.match(id,/^[a-f0-9-]{36}$/);
  await second.evaluate('location.hash='+JSON.stringify('#/task/'+id));
  await second.until(`document.body.textContent.includes('Synthetic profile-trust task')`,'visible task');
  await first.click(fid('lock'));
  await first.until(`Array.from(document.querySelectorAll('dialog button')).some(button=>button.textContent.trim()==='Lock every view')`,'lock confirmation');
  await first.evaluate(`Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent.trim()==='Lock every view').click()`);
  await first.until(locked,'first profile locked');
  assert.equal((await second.api('/api/tasks/'+id)).status,401);
  await second.until(locked,'second profile concealed after server revocation');
  assert.equal(await second.evaluate(`['Synthetic profile-trust task','Summarize the example.',
    'CYDEWORKS_PROFILE_TRUST_SYNTHETIC'].some(text=>document.body.textContent.includes(text))`),false);
  await second.unlock();
  assert.equal((await second.api('/api/tasks/'+id)).status,200);
  assert.equal((await first.api('/api/tasks')).status,401);
  const staleCookie=await readSessionCookie(second);
  const withOldCookie=async()=>{
    const response=await fetch(origin+'/api/tasks',{headers:{Cookie:'bfe_session='+staleCookie},
      redirect:'error',signal:AbortSignal.timeout(2000)});
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await withOldCookie(),200);
  await stopWorkspace();
  assert.equal(await startWorkspace(port),port);
  assert.equal((await second.api('/api/health')).status,200);
  assert.equal((await second.api('/api/tasks')).status,401);
  assert.equal(await withOldCookie(),401);
  await second.call('Page.reload');
  await second.until(locked,'explicit unlock after restart');
  await second.unlock();
  assert.equal((await second.api('/api/tasks')).status,200);
  await readSessionCookie(second);
  for(const view of [first,second]) {
    const retained=await view.evaluate(`(keys=>[location.href,document.cookie,JSON.stringify(localStorage),JSON.stringify(sessionStorage)]
      .some(value=>keys.some(key=>value.includes(key))))(${JSON.stringify([...credentials])})`);
    assert.equal(retained,false,'Credential retained in profile');
  }
  assert.equal(externalRequests,0);
  assert.equal(exceptions,0);
  assert.equal(urlOverflow,false);
  assert.ok(requestUrls.every(url=>[...credentials].every(key=>!url.includes(key))),'Credential in browser traffic URL');
  await stopWorkspace();
  await cdp('Target.disposeBrowserContext',{browserContextId:first.browserContextId});
  await cdp('Target.disposeBrowserContext',{browserContextId:second.browserContextId});
  console.log('CYDE_BROWSER_PROFILE_TRUST '+JSON.stringify({profiles:2,isolatedUnlock:true,crossProfileLock:true,
    concealed:true,restartHeld:true,freshUnlock:true,externalRequests,exceptions}));
} finally {
  browser.kill('SIGTERM');
  const cleaned=await Promise.race([exited.then(()=>true),sleep(3000).then(()=>false)]);
  if(!cleaned)browser.kill('SIGKILL');
  try {await stopWorkspace();}
  finally {await unlink(access);}
  assert.ok(cleaned,'Browser exit must be observed');
  assert.equal(logOverflow,false);
  for(const stream of diagnosticStreams) {
    const logs=Buffer.concat(stream).toString('utf8');
    assert.ok([...credentials].every(key=>!logs.includes(key)),'Credential in a diagnostic stream');
  }
  console.log('CYDE_BROWSER_PROFILE_CLOSEOUT '+JSON.stringify({browserExited:cleaned,serviceExited:!workspace,stderrBytes:stderrSize}));
}
