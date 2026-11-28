import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const KEY = 'a'.repeat(64);
const FAKE_HOST = `
import {existsSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const hold=fileURLToPath(new URL('./subscription-hold.flag',import.meta.url));
const started=fileURLToPath(new URL('./subscription-started.flag',import.meta.url));
const loginHold=fileURLToPath(new URL('./subscription-login-hold.flag',import.meta.url));
const loginStarted=fileURLToPath(new URL('./subscription-login-started.flag',import.meta.url));
const loginOpened=fileURLToPath(new URL('./subscription-login-opened.flag',import.meta.url));
const binding='b'.repeat(64);
export function createNativeSubscriptionHost() {
  let signedIn=false;
  return {
    async probe({signal}) {
      if(existsSync(hold)) {
        writeFileSync(started,'');
        while(existsSync(hold)) { signal.throwIfAborted(); await new Promise(resolve=>setTimeout(resolve,10)); }
      }
      if(!signedIn) return {reason:'sign-in-required',teardown:'process-exit-verified'};
      const now=Date.now();
      return {status:'ready',accountBinding:binding,teardown:'process-exit-verified',
        quota:{observedAtMs:now,windows:[{window:'five-hour',remainingPercent:60,resetAtMs:now+3600000},
          {window:'weekly',remainingPercent:40,resetAtMs:now+86400000}]},secret:'PRIVATE_CANARY'};
    },
    async startLogin({signal,authorizeHandoff}) {
      if(existsSync(loginHold)) {
        writeFileSync(loginStarted,'');
        while(existsSync(loginHold)) { signal.throwIfAborted(); await new Promise(resolve=>setTimeout(resolve,10)); }
      }
      signal.throwIfAborted();
      if(typeof authorizeHandoff!=='function'||!authorizeHandoff())throw Error('Session ended');
      writeFileSync(loginOpened,'');
      signedIn=true; return {status:'ready',accountBinding:binding,teardown:'process-exit-verified'};
    },
  };
}
`;

async function workspace(t) {
  const source=fileURLToPath(new URL('.',import.meta.url));
  const work=fileURLToPath(new URL('../work/',import.meta.url));
  await mkdir(work,{recursive:true});
  const folder=await mkdtemp(join(work,'subscription-http-'));
  const runtime=await mkdtemp(join(work,'subscription-http-runtime-'));
  let child;
  t.after(async()=>{
    if(child && child.exitCode===null && child.signalCode===null) {
      const exited=once(child,'exit'); child.kill(); await exited;
    }
    await rm(folder,{recursive:true,force:true});
    await rm(runtime,{recursive:true,force:true});
  });
  await cp(source,folder,{recursive:true,filter:path=>!['.state','node_modules'].includes(path.split(/[\\/]/).at(-1))});
  await writeFile(join(folder,'native-subscription-host.mjs'),FAKE_HOST);
  const server=join(folder,'server.mjs');
  const text=await readFile(server,'utf8');
  const marker="const nativeSubscriptionHostSupported=process.platform==='win32' && database!==':memory:' && !scopedTerminal && !twoFile && !demo;";
  assert.equal(text.split(marker).length,2);
  await writeFile(server,text.replace(marker,'const nativeSubscriptionHostSupported=true;'));
  const env={...process.env,BFE_PORT:'0',BFE_UI:'legacy',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:KEY,
    BFE_TEST_SUBSCRIPTION_RUNTIME_DIR:runtime};
  for(const name of Object.keys(env)) if(/^BFE_/.test(name) && !['BFE_PORT','BFE_UI','BFE_TEST_MEMORY','BFE_TEST_KEY','BFE_TEST_SUBSCRIPTION_RUNTIME_DIR'].includes(name)) delete env[name];
  child=spawn(process.execPath,['server.mjs'],{cwd:folder,env,stdio:['ignore','pipe','pipe'],windowsHide:true});
  let errors='';
  child.stderr.on('data',chunk=>{errors+=chunk;});
  const origin=await new Promise((accept,reject)=>{
    let output='';
    const timer=setTimeout(()=>reject(Error('Synthetic server did not start. '+errors)),8000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',code=>{clearTimeout(timer);reject(Error('Synthetic server exited '+code+'. '+errors));});
    child.stdout.on('data',chunk=>{
      output+=chunk;
      const match=/http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if(match) {clearTimeout(timer);accept(match[0]);}
    });
  });
  let cookie='';
  const request=(path,body,authenticated=true)=>fetch(origin+path,{method:body===undefined?'GET':'POST',
    signal:AbortSignal.timeout(8000),headers:{Origin:origin,'Content-Type':'application/json',...(authenticated?{Cookie:cookie}:{})},
    body:body===undefined?undefined:JSON.stringify(body)});
  const login=await request('/api/session',{key:KEY},false);
  assert.equal(login.status,200);
  cookie=login.headers.get('set-cookie').split(';')[0];
  return {request,folder};
}

test('subscription sign-in, usage readback and saved policy use authenticated host endpoints',async t=>{
  const {request}=await workspace(t);
  assert.equal((await request('/api/subscriptions',undefined,false)).status,401);
  let response=await request('/api/subscriptions');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  let body=await response.json();
  assert.equal(body.providers[0].status,'unavailable');
  assert.equal(body.policy.enabled,false);
  response=await request('/api/subscriptions/refresh',{});
  assert.equal((await response.json()).providers[0].status,'sign-in-required');
  response=await request('/api/subscriptions/codex/login',{});
  assert.deepEqual(await response.json(),{status:'started'});
  let loginState;
  for(let i=0;i<100;i++) {
    loginState=await (await request('/api/subscriptions/codex/login')).json();
    if(loginState.status!=='pending')break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(loginState.status,'signed-in');
  response=await request('/api/subscriptions/refresh',{});
  body=await response.json();
  assert.equal(body.providers[0].status,'signed-in');
  assert.deepEqual(body.providers[0].windows.map(row=>row.remainingPercent),[60,40]);
  assert.doesNotMatch(JSON.stringify(body),/PRIVATE_CANARY|bbbbbbbb/);
  const desired={...body.policy,enabled:true,allowedRoutes:['codex-subscription','local']};
  response=await request('/api/subscriptions/policy',desired);
  assert.equal(response.status,200);
  assert.equal((await response.json()).version,1);
  assert.equal((await request('/api/subscriptions/policy',desired)).status,409);
  assert.equal((await request('/api/subscriptions/policy',{...desired,version:1,allowedRoutes:['metered']})).status,400);
  body=await (await request('/api/subscriptions')).json();
  assert.equal(body.policy.version,1);
  assert.equal(body.policy.enabled,true);
  assert.equal((await request('/api/subscriptions/refresh',{source:'private'})).status,400);
});

test('a pending sign-in has an authoritative status and Lock prevents a late handoff',async t=>{
  const {request,folder}=await workspace(t);
  const hold=join(folder,'subscription-login-hold.flag'),started=join(folder,'subscription-login-started.flag');
  await writeFile(hold,'');
  assert.equal((await request('/api/subscriptions/refresh',{})).status,200);
  assert.deepEqual(await (await request('/api/subscriptions/codex/login',{})).json(),{status:'started'});
  const deadline=Date.now()+6000;
  for(;;) {
    try {await readFile(started);break;} catch(error) {if(error.code!=='ENOENT')throw error;}
    if(Date.now()>deadline)throw Error('Synthetic login did not start');
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal((await (await request('/api/subscriptions/codex/login')).json()).status,'pending');
  const busy=await (await request('/api/subscriptions/refresh',{})).json();
  assert.equal(busy.refreshStatus,'busy');assert.equal(busy.providers[0].windows.length,0);
  assert.equal((await request('/api/session/lock',{})).status,200);
  await rm(hold);
  await new Promise(resolve=>setTimeout(resolve,30));
  await assert.rejects(readFile(join(folder,'subscription-login-opened.flag')),{code:'ENOENT'});
});

test('locking a workspace while a subscription read is pending prevents a stale disclosure',async t=>{
  const {request,folder}=await workspace(t);
  const hold=join(folder,'subscription-hold.flag');
  await writeFile(hold,'');
  const pending=request('/api/subscriptions/refresh',{});
  const started=join(folder,'subscription-started.flag');
  const deadline=Date.now()+6000;
  for(;;) {
    try {await readFile(started);break;} catch(error) {if(error.code!=='ENOENT')throw error;}
    if(Date.now()>=deadline)throw Error('Synthetic subscription check did not start.');
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal((await request('/api/session/lock',{})).status,200);
  await rm(hold);
  assert.equal((await pending).status,401);
});
