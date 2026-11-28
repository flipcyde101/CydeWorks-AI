import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {validateReceiptExport} from './receipt-contract.mjs';

const KEY='a'.repeat(64);
const FAKE_HOST=`
import {appendFileSync,readFileSync,readdirSync} from 'node:fs';
const control=new URL('./native-test-control.json',import.meta.url);
const events=new URL('./native-test-events.txt',import.meta.url);
const binding='b'.repeat(64);
export function createNativeSubscriptionHost({cwd}) {
  if(!cwd.startsWith(process.env.BFE_TEST_SUBSCRIPTION_RUNTIME_DIR) || readdirSync(cwd).length!==0)
    throw Error('Synthetic native working directory is not empty or is outside the runtime.');
  appendFileSync(events,'empty-cwd\\n');
  return {
    async probe() {
      appendFileSync(events,'probe\\n');
      const c=JSON.parse(readFileSync(control,'utf8'));
      const now=Date.now();
      return {status:c.remaining===0?'held':'ready',reason:c.remaining===0?'quota-exhausted':null,
        accountBinding:c.changed?'c'.repeat(64):binding,teardown:'process-exit-verified',
        modelInventory:c.noInventory?null:{models:['synthetic-model'],defaultModel:c.noDefault?null:'synthetic-model'},
        quota:{observedAtMs:now,windows:[{window:'weekly',remainingPercent:c.remaining,resetAtMs:c.reset}]}};
    },
    async run(task,{attemptId}) {
      appendFileSync(events,'run '+attemptId+'\\n');
      const c=JSON.parse(readFileSync(control,'utf8'));
      if(c.unknown) return {status:'unknown',reason:'timeout',dispatchAttempted:true,settled:false,
        teardown:'process-exit-verified'};
      if(c.rateLimit) return {status:'held',reason:'rate-limit',dispatchAttempted:true,settled:true,
        teardown:'process-exit-verified',accountBinding:binding,rateLimit:{observed:true,resetAtMs:null}};
      return {status:'settled',reason:null,dispatchAttempted:true,settled:true,teardown:'process-exit-verified',
        accountBinding:binding,artifact:{summary:'Synthetic result',content:'after'},usage:null};
    }
  };
}
`;
const FAKE_PROVIDERS=`
import {appendFileSync,readFileSync} from 'node:fs';
const control=new URL('./native-test-control.json',import.meta.url),events=new URL('./native-test-events.txt',import.meta.url);
export const ollamaEndpoint='http://127.0.0.1:11434';
let reads=0;
export const ollama={
  async inspect() {
    const c=JSON.parse(readFileSync(control,'utf8'));reads++;
    const available=c.local===true && !(c.localExpires && reads>1) &&
      !(Number.isInteger(c.localExpiresAfter) && reads>c.localExpiresAfter);
    return {models:available?[{id:'qwen3:1.7b',digest:'d'.repeat(64),bytes:1,remote:false,
      cloudDisabled:c.cloudDisabled!==false,quantization:null}]:[]};
  },
  async models() {return (await this.inspect()).models;},
  async run(task) {appendFileSync(events,'local-run\\n');return {settled:true,usage:null,
    artifact:{summary:'Synthetic local result',content:'after'}};}
};
export const fixture={async models(){return [{id:'fixture'}]},async run(){throw Error('Unexpected fixture dispatch');}};
`;

async function workspace(t,initial={remaining:70,reset:null}) {
  const source=fileURLToPath(new URL('.',import.meta.url)),work=fileURLToPath(new URL('../work/',import.meta.url));
  await mkdir(work,{recursive:true});
  const folder=await mkdtemp(join(work,'native-auto-api-'));
  const runtime=await mkdtemp(join(work,'native-auto-runtime-'));
  let child;
  t.after(async()=>{
    if(child && child.exitCode===null && child.signalCode===null) {const exited=once(child,'exit');child.kill();await exited;}
    await rm(folder,{recursive:true,force:true});
    await rm(runtime,{recursive:true,force:true});
  });
  await cp(source,folder,{recursive:true,filter:path=>!['.state','node_modules'].includes(path.split(/[\\/]/).at(-1))});
  await writeFile(join(folder,'native-subscription-host.mjs'),FAKE_HOST);
  await writeFile(join(folder,'providers.mjs'),FAKE_PROVIDERS);
  const control=async value=>writeFile(join(folder,'native-test-control.json'),JSON.stringify(value));
  await control(initial);
  const server=join(folder,'server.mjs'),text=await readFile(server,'utf8');
  const marker="const nativeSubscriptionHostSupported=process.platform==='win32' && database!==':memory:' && !scopedTerminal && !twoFile && !demo;";
  assert.equal(text.split(marker).length,2);
  await writeFile(server,text.replace(marker,'const nativeSubscriptionHostSupported=true;'));
  const env={...process.env,BFE_PORT:'0',BFE_UI:'legacy',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:KEY,
    BFE_TEST_SUBSCRIPTION_RUNTIME_DIR:runtime};
  for(const name of Object.keys(env))if(/^BFE_/.test(name)&&!['BFE_PORT','BFE_UI','BFE_TEST_MEMORY','BFE_TEST_KEY','BFE_TEST_SUBSCRIPTION_RUNTIME_DIR'].includes(name))delete env[name];
  child=spawn(process.execPath,['server.mjs'],{cwd:folder,env,stdio:['ignore','pipe','pipe'],windowsHide:true});
  let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
  const origin=await new Promise((resolve,reject)=>{
    let out='';const timer=setTimeout(()=>reject(Error('Synthetic server did not start. '+errors)),8000);
    child.once('error',reject);child.once('exit',code=>reject(Error('Synthetic server exited '+code+'. '+errors)));
    child.stdout.on('data',chunk=>{out+=chunk;const match=/http:\/\/127\.0\.0\.1:\d+/.exec(out);
      if(match){clearTimeout(timer);resolve(match[0]);}});
  });
  let cookie='';
  const request=(path,body,authenticated=true)=>fetch(origin+path,{method:body===undefined?'GET':'POST',
    signal:AbortSignal.timeout(8000),headers:{Origin:origin,'Content-Type':'application/json',...(authenticated?{Cookie:cookie}:{})},
    body:body===undefined?undefined:JSON.stringify(body)});
  const login=await request('/api/session',{key:KEY},false);assert.equal(login.status,200);
  cookie=login.headers.get('set-cookie').split(';')[0];
  const events=async()=>{try{return (await readFile(join(folder,'native-test-events.txt'),'utf8')).trim().split('\n');}
    catch(error){if(error.code==='ENOENT')return [];throw error;}};
  async function setup({mode='wait-for-reset',allowedRoutes=['codex-subscription']}={}) {
    assert.equal((await request('/api/subscriptions/refresh',{})).status,200);
    const inventory=await (await request('/api/subscriptions')).json();
    const response=await request('/api/subscriptions/policy',{...inventory.policy,enabled:true,
      mode,allowedRoutes});
    assert.equal(response.status,200);
    const created=await request('/api/tasks',{kind:'change',title:'Synthetic',filename:'sample.txt',source:'before',
      request:'Return the changed content',expected:'after'});
    assert.equal(created.status,201);
    const task=await created.json();
    return {task,path:'/api/tasks/'+task.id,body:{requestId:randomUUID(),version:task.version,sourceHash:task.sourceHash,
      policyVersion:1,model:'synthetic-model'}};
  }
  return {request,control,events,setup,runtime};
}

async function until(read,predicate) {
  const deadline=Date.now()+7000;
  while(Date.now()<deadline) {const value=await read();if(predicate(value))return value;await new Promise(resolve=>setTimeout(resolve,20));}
  throw Error('Timed out waiting for synthetic server state.');
}

test('one weekly window permits a native Work attempt and exact replay never dispatches twice', {timeout:20000},async t=>{
  const w=await workspace(t),{task,path,body}=await w.setup();
  assert.ok((await w.events()).includes('empty-cwd'));
  assert.equal((await w.request(path+'/auto-queue',body,false)).status,401);
  const first=await w.request(path+'/auto-queue',body);assert.equal(first.status,202);
  const result=await until(async()=>await (await w.request(path)).json(),value=>value.status==='review');
  assert.equal(result.attempts.length,1);assert.equal(result.attempts[0].provider,'codex-subscription');
  const receipt=await (await w.request(path+'/receipt')).json();
  assert.equal(validateReceiptExport(receipt).ok,true);
  assert.equal(receipt.available,true);
  assert.equal(receipt.run.attempts[0].provider,'codex-subscription');
  assert.equal(receipt.run.attempts[0].status,'succeeded');
  assert.equal(receipt.run.attempts[0].outcomeKnown,true);
  assert.equal(receipt.run.attempts[0].cost,null);
  assert.equal(receipt.evidence.attempts[0].backend,'subscription');
  assert.equal(receipt.evidence.attempts[0].outcomeBasis,'provider-settled');
  assert.equal(receipt.evidence.attempts[0].usage.evidence,'unavailable');
  assert.equal(receipt.evidence.attempts[0].usage.input,null);
  assert.equal(receipt.evidence.inputIdentity.attemptsVerified,1);
  assert.doesNotMatch(JSON.stringify(receipt),/bbbbbbbb|accountBinding/);
  assert.equal((await w.request(path+'/auto-queue',body)).status,200);
  assert.equal((await w.request(path+'/auto-queue',{...body,model:'another-model'})).status,409);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,1);
  assert.doesNotMatch(JSON.stringify(result),/bbbbbbbb|native-test-control|Return the changed content.*Approved input/);
  assert.equal(task.sourceHash,body.sourceHash);
});

test('provider default is selected without a model override and absent default is explicit', {timeout:20000},async t=>{
  const w=await workspace(t),{path,body}=await w.setup();
  delete body.model;
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const completed=await until(async()=>await (await w.request(path)).json(),x=>x.status==='review');
  assert.equal(completed.attempts[0].model,'synthetic-model');
  assert.equal((await w.request(path+'/auto-queue',body)).status,200);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,1);
  const second=await w.request('/api/tasks',{kind:'change',title:'No default',filename:'sample.txt',source:'before',
    request:'Return changed content',expected:'after'});
  const task=await second.json();
  await w.control({remaining:40,reset:null,noDefault:true});
  const refused=await w.request('/api/tasks/'+task.id+'/auto-queue',{
    requestId:randomUUID(),version:task.version,sourceHash:task.sourceHash,policyVersion:1});
  assert.equal(refused.status,409);
  assert.match((await refused.json()).error,/did not report one usable default model/);
});

test('switch policy selects one verified local successor and wait policy does not', {timeout:20000},async t=>{
  const w=await workspace(t),{path,body}=await w.setup({mode:'switch-provider',allowedRoutes:['codex-subscription','local']});
  await w.control({remaining:0,reset:Date.now()+60_000,local:true});
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const result=await until(async()=>await (await w.request(path)).json(),x=>x.status==='review');
  assert.equal(result.attempts.length,1);
  assert.equal(result.attempts[0].provider,'ollama');
  assert.equal(result.workstation.queue.destination,'Local Ollama service');
  assert.equal((await w.events()).filter(line=>line==='local-run').length,1);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,0);
  assert.equal((await w.request(path+'/auto-queue',body)).status,200);
  assert.equal((await w.events()).filter(line=>line==='local-run').length,1);
});

test('wait policy and unavailable or changed local evidence never dispatch a local model', {timeout:30000},async t=>{
  for(const [mode,local,cloudDisabled,localExpires] of [
    ['wait-for-reset',true,true,false],['switch-provider',false,true,false],
    ['switch-provider',true,false,false],['switch-provider',true,true,true],
  ]) {
    const w=await workspace(t),{path,body}=await w.setup({mode,allowedRoutes:['codex-subscription','local']});
    await w.control({remaining:0,reset:Date.now()+60_000,local,cloudDisabled,localExpires});
    assert.equal((await w.request(path+'/auto-queue',body)).status,202);
    const waiting=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='quota_wait');
    assert.equal(waiting.attempts.length,0);
    assert.equal((await w.events()).filter(line=>line==='local-run').length,0);
  }
});

test('a confirmed rate limit may switch, while an unknown outcome never switches', {timeout:30000},async t=>{
  for(const unknown of [false,true]) {
    const w=await workspace(t),{path,body}=await w.setup({mode:'switch-provider',allowedRoutes:['codex-subscription','local']});
    await w.control({remaining:40,reset:null,local:true,rateLimit:!unknown,unknown});
    assert.equal((await w.request(path+'/auto-queue',body)).status,202);
    const result=await until(async()=>await (await w.request(path)).json(),x=>unknown?
      x.workstation.queue?.reason==='interrupted_unknown':x.status==='review');
    assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,1);
    assert.equal((await w.events()).filter(line=>line==='local-run').length,unknown?0:1);
    assert.equal(result.attempts.length,unknown?1:2);
    if(unknown)assert.equal(result.recovery.blocked,true);
  }
});

test('local identity lost immediately before execution returns to a safe wait', {timeout:20000},async t=>{
  const w=await workspace(t),{path,body}=await w.setup({mode:'switch-provider',allowedRoutes:['codex-subscription','local']});
  await w.control({remaining:0,reset:Date.now()+60_000,local:true,localExpiresAfter:2});
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const waiting=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='quota_wait');
  assert.equal(waiting.attempts.length,1);
  assert.equal(waiting.attempts[0].recovery.state,'retry-safe');
  assert.equal((await w.events()).filter(line=>line==='local-run').length,0);
});

test('an exhausted reported window waits, checks again after reset, and creates only one successor', {timeout:20000},async t=>{
  const w=await workspace(t);
  const {path,body}=await w.setup();
  const reset=Date.now()+2000;
  await w.control({remaining:0,reset});
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const waiting=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='quota_wait');
  assert.equal(waiting.attempts.length,0);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,0);
  await w.control({remaining:40,reset:reset+60_000});
  const complete=await until(async()=>await (await w.request(path)).json(),x=>x.status==='review');
  assert.notEqual(complete.workstation.queue.id,body.requestId);
  assert.equal(complete.attempts.length,1);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,1);
  assert.equal((await w.request(path+'/auto-queue',body)).status,200);
});

test('stopping a wait and an unknown provider outcome never produce a retry', {timeout:20000},async t=>{
  const w=await workspace(t),{path,body}=await w.setup(),reset=Date.now()+1500;
  await w.control({remaining:0,reset});
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='quota_wait');
  assert.equal((await w.request(path+'/queue-stop',{jobId:body.requestId})).status,200);
  await w.control({remaining:40,reset:reset+60_000,unknown:true});
  const stopped=await (await w.request(path)).json();assert.equal(stopped.workstation.queue.state,'cancelled');
  const next={...body,requestId:randomUUID()};
  assert.equal((await w.request(path+'/auto-queue',next)).status,202);
  const held=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='interrupted_unknown');
  assert.equal(held.recovery.blocked,true);
  assert.equal((await w.request(path+'/auto-queue',next)).status,200);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,1);
});

test('account changes hold before a turn and do not disclose the account binding', {timeout:20000},async t=>{
  const w=await workspace(t),{path,body}=await w.setup();
  await w.control({remaining:40,reset:null,changed:true});
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const held=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='account_changed');
  assert.equal(held.attempts.length,0);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,0);
  assert.doesNotMatch(JSON.stringify(held),/bbbbbbbb|cccccccc/);
});

test('a scratch workspace that is no longer empty is held before a turn', {timeout:20000},async t=>{
  const w=await workspace(t),{path,body}=await w.setup();
  const root=join(w.runtime,'native-subscription','work');
  const entries=await readdir(root);
  assert.equal(entries.length,1);
  await writeFile(join(root,entries[0],'unexpected.txt'),'synthetic');
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const held=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='subscription_workspace_not_empty');
  assert.equal(held.attempts.length,0);
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,0);
});

test('a settled provider rate limit with unknown reset waits and can be stopped', {timeout:20000},async t=>{
  const w=await workspace(t,{remaining:40,reset:null,rateLimit:true}),{path,body}=await w.setup();
  assert.equal((await w.request(path+'/auto-queue',body)).status,202);
  const waiting=await until(async()=>await (await w.request(path)).json(),x=>x.workstation.queue?.reason==='quota_wait');
  assert.equal(waiting.attempts.length,1);
  assert.equal(waiting.attempts[0].recovery.state,'retry-safe');
  assert.equal((await w.events()).filter(line=>line.startsWith('run ')).length,1);
  assert.equal((await w.request(path+'/queue-stop',{jobId:body.requestId})).status,200);
});
