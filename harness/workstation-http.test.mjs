// HTTP contract tests for the Workstation live queue routes. They start the
// real server.mjs from a scratch copy of this folder with an in-memory
// workspace and drive it over loopback only. The actual fixture adapter
// (providers.mjs fixture.run) does the work. No model, T3 session, terminal
// worker or public network is involved.
//
// Routes under test (all behind the same session, origin and JSON gates as the
// existing task routes):
//   POST /api/tasks/:id/queue          body of /run, requestId required, 202 new, 200 replay, {job}
//   POST /api/tasks/:id/queue-stop     {jobId}, queued jobs only, active work uses Stop
//   GET  /api/workstation/queue        {jobs:[...]}, no claim ids and no task text
//   GET  /api/tasks/:id                optional workstation:{queue:{id,state,reason,updatedAtMs},github:{url,head,state,reason}}
//   POST /api/tasks/:id/workstation-link  {version,url}, GitHub pull request binding
//
// Test-only scaffolding, confined to the scratch copy:
//   - providers.mjs is wrapped. fixture.run records the task id, waits while a
//     hold flag file exists, then delegates to the real fixture adapter.
//   - ollama, OpenCode and llama.cpp are inert so nothing probes the machine.
//   - BFE_TEST_WORKSTATION_GITHUB carries a JSON map of GitHub API path to
//     response body. The host must serve it from memory instead of the network
//     and must refuse it unless the workspace is the in-memory test workspace.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomUUID} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,sep} from 'node:path';
import {validateReceiptExport} from './receipt-contract.mjs';

const KEY='a'.repeat(64);
const LINK_URL='https://github.com/owner/repo/pull/1';
const LINK_HEAD='a'.repeat(40);
const JOB_STATES=new Set(['queued','dispatching','completed','held','failed','cancelled']);
const T3_PATTERN=/\bt3(?:code|-code)?\b/i;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function waitFor(read,{timeoutMs=8000,intervalMs=15,label='the condition'}={}) {
  const deadline=Date.now()+timeoutMs;
  for(;;) {
    const value=await read();
    if(value)return value;
    if(Date.now()>=deadline)throw Error('Timed out waiting for '+label+'.');
    await sleep(intervalMs);
  }
}

// Synthetic GitHub API bodies for owner/repo (id 123) and its pull request 1.
function githubMap() {
  const repository={id:123,node_id:'R_synthetic',name:'repo',full_name:'owner/repo',private:false,fork:false,
    archived:false,html_url:'https://github.com/owner/repo',owner:{login:'owner',id:7,type:'User'},
    default_branch:'main',visibility:'public'};
  return {
    '/repos/owner/repo':{...repository},
    '/repositories/123':{...repository},
    '/repos/owner/repo/pulls/1':{id:555,number:1,state:'open',locked:false,draft:false,merged:false,merged_at:null,
      title:'Synthetic pull request',html_url:LINK_URL,
      head:{ref:'feature',sha:LINK_HEAD,repo:{id:123,full_name:'owner/repo'}},
      base:{ref:'main',sha:'b'.repeat(40),repo:{id:123,full_name:'owner/repo'}}},
  };
}

const PROVIDERS_WRAPPER=`
import {appendFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {fixture as realFixture} from './providers-real.mjs';
export * from './providers-real.mjs';
const holdFlag=fileURLToPath(new URL('./hold.flag',import.meta.url));
const dispatchLog=fileURLToPath(new URL('./dispatches.log',import.meta.url));
export const ollamaEndpoint='http://127.0.0.1:1';
export const ollama={inspect:async()=>({models:[],cloudDisabled:true}),models:async()=>[],
  run:async()=>{throw Error('Direct inference is disabled in this synthetic test.');}};
export const fixture={
  models:()=>realFixture.models(),
  async run(task,context) {
    appendFileSync(dispatchLog,task.id+'\\n');
    while(existsSync(holdFlag)) {
      context.signal.throwIfAborted();
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    return realFixture.run(task,context);
  },
};
`;

const GITHUB_HOST_WRAPPER=`
import {appendFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createGitHubWorkTransport as realCreateGitHubWorkTransport} from './workstation-github-host-real.mjs';
export {parseWorkstationPullUrl} from './workstation-github-host-real.mjs';
const holdFlag=fileURLToPath(new URL('./github-hold.flag',import.meta.url));
const readLog=fileURLToPath(new URL('./github-reads.log',import.meta.url));
export function createGitHubWorkTransport(synthetic) {
  if(synthetic===undefined)
    return async()=>{throw Error('Live GitHub network is disabled in this synthetic test.');};
  const read=realCreateGitHubWorkTransport(synthetic);
  return async (path,options={})=>{
    const result=await read(path,options);
    if(existsSync(holdFlag)) {
      appendFileSync(readLog,path+'\\n');
      const deadline=Date.now()+10000;
      while(existsSync(holdFlag)&&Date.now()<deadline)
        await new Promise(resolve=>setTimeout(resolve,10));
    }
    return result;
  };
}
`;

// Copies source only. Never reads the real workspace state.
async function stageFolder(t) {
  const source=fileURLToPath(new URL('.',import.meta.url)).replace(/[\\/]+$/,'');
  const work=fileURLToPath(new URL('../work/',import.meta.url));
  await mkdir(work,{recursive:true});
  if((await lstat(work)).isSymbolicLink())throw Error('The synthetic scratch parent must not be a link.');
  const realWork=await realpath(work);
  const folder=await mkdtemp(join(work,'workstation-http-'));
  const stage={folder,child:null};
  t.after(async()=>{
    const child=stage.child;
    if(child&&child.exitCode===null&&child.signalCode===null) {
      const exited=once(child,'exit');child.kill();await exited;
    }
    if((await lstat(folder)).isSymbolicLink()||!(await realpath(folder)).startsWith(realWork+sep))
      throw Error('The synthetic scratch destination changed.');
    await rm(folder,{recursive:true,force:true});
  });
  await cp(source,folder,{recursive:true,filter:from=>{
    const name=from.split(/[\\/]/).at(-1);
    return name!=='.state'&&name!=='node_modules'&&name!=='test-support'&&!name.endsWith('.test.mjs');
  }});
  const server=join(folder,'server.mjs');
  const text=await readFile(server,'utf8');
  const memoryImport="import {freemem} from 'node:os';";
  // Fixed free memory so the readiness gate never depends on this machine.
  if(text.includes(memoryImport))await writeFile(server,text.replace(memoryImport,'const freemem = () => 8_000_000_000;'));
  await rename(join(folder,'providers.mjs'),join(folder,'providers-real.mjs'));
  await writeFile(join(folder,'providers.mjs'),PROVIDERS_WRAPPER);
  await rename(join(folder,'workstation-github-host.mjs'),join(folder,'workstation-github-host-real.mjs'));
  await writeFile(join(folder,'workstation-github-host.mjs'),GITHUB_HOST_WRAPPER);
  await writeFile(join(folder,'opencode.mjs'),`
export const opencode={availability:async()=>'missing',models:async()=>[],
  run:async()=>{throw Error('OpenCode is disabled in this synthetic test.');}};
`);
  await writeFile(join(folder,'llamacpp.mjs'),
    "export const llamaCpp={configured:false,endpoint:'http://127.0.0.1:2',inspect:async()=>({models:[]})};\n");
  return stage;
}

function serverEnv({memory=true,github,checkScope,evidenceFile}={}) {
  const env={...process.env};
  for(const name of Object.keys(env))if(/^T3/i.test(name)||/^BFE_/.test(name))delete env[name];
  env.BFE_PORT='0';
  env.BFE_UI='legacy';
  if(memory) {
    env.BFE_TEST_MEMORY='1';
    env.BFE_TEST_KEY=KEY;
  }
  if(github!==undefined)env.BFE_TEST_WORKSTATION_GITHUB=typeof github==='string'?github:JSON.stringify(github);
  if(checkScope!==undefined)
    env.BFE_WORKSTATION_CHECK_SCOPE=typeof checkScope==='string'?checkScope:JSON.stringify(checkScope);
  if(evidenceFile!==undefined)env.BFE_WORKSTATION_EVIDENCE_FILE=evidenceFile;
  return env;
}

function launch(folder,env) {
  const child=spawn(process.execPath,['server.mjs'],{cwd:folder,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let errors='',output='';
  child.stderr.on('data',chunk=>{errors+=chunk;});
  const outcome=new Promise(resolve=>{
    const timer=setTimeout(()=>resolve({timedOut:true,errors}),8000);
    child.once('error',error=>{clearTimeout(timer);resolve({spawnError:error.message,errors});});
    child.once('exit',code=>{clearTimeout(timer);resolve({exitCode:code,errors});});
    child.stdout.on('data',chunk=>{
      output+=chunk;
      const match=/http:\/\/127\.0\.0\.1:\d+/.exec(output);
      if(match){clearTimeout(timer);resolve({origin:match[0],errors});}
    });
  });
  return {child,outcome};
}

async function workspace(t,options={}) {
  const stage=await stageFolder(t);
  const {folder}=stage;
  let evidencePath=null;
  if(options.evidence) {
    evidencePath=join(await realpath(folder),'workstation-evidence.json');
    await writeFile(evidencePath,JSON.stringify({format:'cydeworks-workstation-evidence/v1',records:[]}),'utf8');
  }
  const {child,outcome}=launch(folder,serverEnv({...options,evidenceFile:evidencePath??options.evidenceFile}));
  stage.child=child;
  const started=await outcome;
  if(!started.origin)throw Error('The synthetic workspace did not start: '+JSON.stringify(started));
  const {origin}=started;
  let cookie;
  const request=(path,body,{authenticated=true,originHeader=origin,cookieValue}={})=>{
    const headers={'Content-Type':'application/json'};
    if(originHeader!==null)headers.Origin=originHeader;
    const sent=cookieValue??(authenticated?cookie:undefined);
    if(sent)headers.Cookie=sent;
    return fetch(origin+path,{method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(8000),headers,
      body:body===undefined?undefined:JSON.stringify(body)});
  };
  const login=await request('/api/session',{key:KEY});
  if(login.status!==200)throw Error('Synthetic sign-in failed.');
  cookie=login.headers.get('set-cookie').split(';')[0];

  const taskPath=task=>'/api/tasks/'+(task.id??task);
  const readTask=async id=>{
    const response=await request('/api/tasks/'+id);
    assert.equal(response.status,200);
    return response.json();
  };
  const holdFlag=join(folder,'hold.flag');
  const githubHoldFlag=join(folder,'github-hold.flag');
  const ws={
    origin,request,taskPath,readTask,folder,evidencePath,
    hold:()=>writeFile(holdFlag,''),
    release:()=>rm(holdFlag,{force:true}),
    holdGitHub:()=>writeFile(githubHoldFlag,''),
    releaseGitHub:()=>rm(githubHoldFlag,{force:true}),
    async writeEvidence(records) {
      if(!evidencePath)throw Error('Workspace was not started with an evidence file.');
      const tmp=evidencePath+'.tmp-'+randomUUID();
      await writeFile(tmp,JSON.stringify({format:'cydeworks-workstation-evidence/v1',records}),'utf8');
      await rename(tmp,evidencePath);
    },
    async dispatches() {
      try {return (await readFile(join(folder,'dispatches.log'),'utf8')).split('\n').filter(Boolean);}
      catch(error) {if(error.code==='ENOENT')return [];throw error;}
    },
    async githubReads() {
      try {return (await readFile(join(folder,'github-reads.log'),'utf8')).split('\n').filter(Boolean);}
      catch(error) {if(error.code==='ENOENT')return [];throw error;}
    },
    async createTask(label) {
      const expected='Revised '+label;
      const response=await request('/api/tasks',{title:'Synthetic queue '+label,kind:'change',filename:'example.txt',
        request:'Replace the entire file with the exact text '+expected,source:'PRIVATE_SOURCE_'+label,expected});
      assert.equal(response.status,201);
      return response.json();
    },
    async fixtureRoute() {
      const inventory=await (await request('/api/models')).json();
      const route=inventory.models.find(model=>model.engine==='fixture');
      assert.ok(route?.revision,'The fixture route must be listed with a revision.');
      assert.equal(route.readiness.eligible,true);
      return route;
    },
    approval:(task,route)=>({requestId:randomUUID(),version:task.version,sourceHash:task.sourceHash,approve:true,
      model:route.id,engine:route.engine,backend:route.backend??'fixture',routeRevision:route.revision}),
    async enqueue(task,route,body=ws.approval(task,route)) {
      const response=await request(taskPath(task)+'/queue',body);
      const payload=await response.json();
      assert.equal(response.status,202,JSON.stringify(payload));
      assert.equal(payload.job.taskId,task.id);
      ws.assertPublicJob(payload.job);
      return {job:payload.job,body};
    },
    assertPublicJob(row) {
      assert.equal(typeof row.id,'string');
      assert.equal(typeof row.taskId,'string');
      assert.ok(JOB_STATES.has(row.state),'Unexpected job state '+row.state);
      for(const key of Object.keys(row))
        assert.doesNotMatch(key,/claim|source|prompt|secret|token/i,'Job field '+key+' must not be exposed.');
    },
    async jobs() {
      const response=await request('/api/workstation/queue');
      assert.equal(response.status,200);
      assert.equal(response.headers.get('cache-control'),'no-store');
      const {jobs}=await response.json();
      assert.ok(Array.isArray(jobs));
      jobs.forEach(ws.assertPublicJob);
      return jobs;
    },
    untilJob:(id,accept,label='the job to change state')=>waitFor(async()=>{
      const row=(await ws.jobs()).find(job=>job.id===id);
      return row&&accept(row)?row:null;
    },{label}),
    untilTask:(id,accept,label='the task to change state')=>waitFor(async()=>{
      const view=await readTask(id);
      return accept(view)?view:null;
    },{label}),
  };
  return ws;
}

const settledStates=new Set(['review','failed','cancelled','accepted','rejected']);
const receiptShape=receipt=>({
  attempts:receipt.run.attempts.map(({provider,model,status,outcomeKnown,cost})=>({provider,model,status,outcomeKnown,cost})),
  evidence:receipt.evidence.attempts.map(({checks,usage})=>({checks,usage})),
  identity:receipt.evidence.inputIdentity,
});
function savedTaskState(task) {
  const github=task.workstation?.github??null;
  return {
    id:task.id,
    version:task.version,
    status:task.status,
    title:task.title,
    kind:task.kind,
    filename:task.filename,
    request:task.request,
    source:task.source,
    sourceHash:task.sourceHash,
    expected:task.expected,
    model:task.model,
    attempts:task.attempts,
    events:task.events,
    github:github?{url:github.url,head:github.head,state:github.state,reason:github.reason}:null,
    queue:task.workstation?.queue??null,
  };
}
function assertPinnedGithub(github,{url=LINK_URL,head=LINK_HEAD,state='current'}={}) {
  assert.ok(github&&typeof github==='object','The task must report its GitHub binding.');
  assert.equal(github.url,url);
  assert.equal(github.head,head);
  assert.equal(github.state,state);
  assert.ok(Object.hasOwn(github,'reason')&&(github.reason===null||typeof github.reason==='string'),
    'The GitHub binding must include a reason field.');
  assert.equal(Object.hasOwn(github,'repoId'),false,'The GitHub binding must not expose raw repoId.');
  assert.equal(Object.hasOwn(github,'repositoryId'),false,'The GitHub binding must not expose raw repositoryId.');
}

test('queue routes reject wrong authorization and out-of-scope submissions without creating a job',
  {timeout:60000},async t=>{
  const ws=await workspace(t);
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('gates');
  const path=ws.taskPath(task);
  const body=ws.approval(task,route);
  const initial=savedTaskState(await ws.readTask(task.id));
  assert.deepEqual(await ws.jobs(),[]);

  const untrusted='https://untrusted.invalid';
  const wrongCookie='bfe_session='+'b'.repeat(64);
  for(const [target,payload] of [
    [path+'/queue',body],
    [path+'/queue-stop',{jobId:'job-1'}],
    [path+'/workstation-link',{version:task.version,url:LINK_URL}],
  ]) {
    assert.equal((await ws.request(target,payload,{authenticated:false})).status,401,target+' without a session');
    assert.equal((await ws.request(target,payload,{cookieValue:wrongCookie})).status,401,target+' with a wrong session');
    assert.equal((await ws.request(target,payload,{originHeader:untrusted})).status,403,target+' from another origin');
    assert.equal((await ws.request(target,payload,{originHeader:null})).status,403,target+' without an origin');
  }
  assert.equal((await ws.request('/api/workstation/queue',undefined,{authenticated:false})).status,401);
  assert.equal((await ws.request('/api/workstation/queue',undefined,{cookieValue:wrongCookie})).status,401);
  assert.equal((await ws.request('/api/workstation/queue',undefined,{originHeader:untrusted})).status,403);
  assert.ok([404,405].includes((await ws.request(path+'/queue')).status),'GET is not a queue action');

  const missing=randomUUID();
  assert.equal((await ws.request('/api/tasks/'+missing+'/queue',body)).status,404);
  assert.equal((await ws.request('/api/tasks/not-a-task/queue',body)).status,404);
  assert.equal((await ws.request('/api/tasks/'+missing+'/queue-stop',{jobId:randomUUID()})).status,404);
  assert.equal((await ws.request('/api/tasks/'+missing+'/workstation-link',{version:0,url:LINK_URL})).status,404);

  const without=key=>Object.fromEntries(Object.entries(body).filter(([name])=>name!==key));
  const rejections=[
    ['request identity missing',without('requestId'),[400]],
    ['request identity malformed',{...body,requestId:'not-a-uuid'},[400]],
    ['approval withheld',{...body,approve:false},[400]],
    ['approval absent',without('approve'),[400]],
    ['version as text',{...body,version:String(task.version)},[400]],
    ['negative version',{...body,version:-1},[400]],
    ['unknown field',{...body,prompt:'Run something else'},[400]],
    ['source smuggled in',{...body,source:'OTHER_SOURCE'},[400]],
    ['source hash malformed',{...body,sourceHash:'wrong'},[400,409]],
    ['route revision malformed',{...body,routeRevision:'bad'},[400]],
    ['model and engine disagree',{...body,model:'qwen3:1.7b'},[400]],
    ['unsupported engine',{...body,engine:'t3'},[400]],
    ['stale version',{...body,version:task.version+1},[409]],
    ['different source snapshot',{...body,sourceHash:'b'.repeat(64)},[409]],
  ];
  for(const [label,payload,allowed] of rejections) {
    const response=await ws.request(path+'/queue',payload);
    assert.ok(allowed.includes(response.status),label+': got '+response.status);
  }
  assert.deepEqual(await ws.jobs(),[],'A rejected submission must not leave a job.');
  assert.deepEqual(await ws.dispatches(),[]);
  assert.deepEqual(savedTaskState(await ws.readTask(task.id)),initial,'A rejected submission must not change the task.');

  await t.test('a route revision that no longer matches never reaches the provider',async()=>{
    const stale=await ws.createTask('stale-route');
    const response=await ws.request(ws.taskPath(stale)+'/queue',{...ws.approval(stale,route),routeRevision:'c'.repeat(64)});
    assert.ok([202,409].includes(response.status),'got '+response.status);
    if(response.status===202) {
      const {job}=await response.json();
      const ended=await ws.untilJob(job.id,row=>!['queued','dispatching'].includes(row.state),'the job to end');
      assert.ok(['held','failed'].includes(ended.state),'got '+ended.state);
    }
    assert.deepEqual(await ws.dispatches(),[]);
    assert.ok(!(await ws.readTask(stale.id)).attempts.some(attempt=>attempt.artifact));
  });
});

test('a queued fixture job reaches review through the real fixture adapter with a native receipt and no T3',
  {timeout:60000},async t=>{
  const ws=await workspace(t);
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('main');
  const path=ws.taskPath(task);
  assert.equal(task.workstation?.queue??null,null,'A task with no job has no queue summary.');

  const queued=await ws.request(path+'/queue',ws.approval(task,route));
  const payload=await queued.json();
  assert.equal(queued.status,202,JSON.stringify(payload));
  const {job}=payload;
  assert.equal(job.taskId,task.id);
  assert.match(job.id,/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  assert.ok(['queued','dispatching'].includes(job.state),'got '+job.state);
  ws.assertPublicJob(job);

  const reviewed=await ws.untilTask(task.id,view=>settledStates.has(view.status),'the queued run to settle');
  assert.equal(reviewed.status,'review',reviewed.attempts[0]?.problem);
  assert.equal(reviewed.attempts.length,1);
  const [attempt]=reviewed.attempts;
  assert.equal(attempt.provider,'fixture');
  assert.equal(attempt.status,'review');
  assert.equal(attempt.execution.phase,'settled');
  assert.equal(attempt.approvedRouteRevision,route.revision);
  assert.equal(attempt.observedRouteRevision,route.revision);
  assert.equal(attempt.artifact.content,'Revised main');
  assert.ok(attempt.checks.length>0&&attempt.checks.every(check=>check.pass));
  assert.deepEqual(await ws.dispatches(),[task.id]);

  const finished=await ws.untilJob(job.id,row=>row.state==='completed','the job to complete');
  assert.equal(finished.taskId,task.id);
  const view=await ws.readTask(task.id);
  const summary=view.workstation.queue;
  assert.equal(summary.id,job.id);
  assert.equal(summary.state,'completed');
  assert.ok(summary.reason===null||typeof summary.reason==='string');
  assert.ok(Number.isSafeInteger(summary.updatedAtMs)&&summary.updatedAtMs>0);
  assert.doesNotMatch(JSON.stringify(view.workstation),/claim/i);
  assert.doesNotMatch(JSON.stringify(view),T3_PATTERN);

  const listing=JSON.stringify({jobs:await ws.jobs()});
  assert.doesNotMatch(listing,/PRIVATE_SOURCE|Revised main|Synthetic queue main|example\.txt|claimId|"source"|"prompt"/);
  assert.equal(JSON.parse(listing).jobs.filter(row=>row.taskId===task.id).length,1);

  const text=await (await ws.request(path+'/receipt')).text();
  const receipt=JSON.parse(text);
  assert.equal(receipt.available,true,JSON.stringify(receipt.reasons));
  assert.equal(validateReceiptExport(receipt).ok,true);
  assert.deepEqual(receipt.run.attempts.map(({provider,model,status,outcomeKnown,cost})=>({provider,model,status,outcomeKnown,cost})),
    [{provider:'fixture',model:'withheld',status:'succeeded',outcomeKnown:true,cost:null}]);
  assert.deepEqual(receipt.evidence.attempts[0].checks,{passed:2,failed:0});
  assert.equal(receipt.evidence.inputIdentity.attemptsVerified,1,
    'The queued attempt must carry the same scope hash a direct run records.');
  assert.doesNotMatch(text,/PRIVATE_SOURCE|Revised main|Synthetic queue main|example\.txt|[a-f0-9]{64}/);
  assert.doesNotMatch(text,T3_PATTERN);

  // The queue path and the existing /run path produce the same native evidence.
  const direct=await ws.createTask('direct');
  assert.equal((await ws.request(ws.taskPath(direct)+'/run',ws.approval(direct,route))).status,202);
  const directReviewed=await ws.untilTask(direct.id,current=>settledStates.has(current.status),'the direct run to settle');
  assert.equal(directReviewed.status,'review');
  const baseline=await (await ws.request(ws.taskPath(direct)+'/receipt')).json();
  assert.deepEqual(receiptShape(receipt),receiptShape(baseline));

  // Ordinary review still applies after a queued run.
  const review={version:reviewed.version,decision:'accepted',artifactHash:attempt.artifact.sha256};
  assert.equal((await ws.request(path+'/review',{...review,artifactHash:'wrong'})).status,409);
  assert.equal((await ws.request(path+'/review',review)).status,200);
  assert.equal((await ws.readTask(task.id)).workstation.queue.state,'completed');
  assert.equal((await (await ws.request(path+'/receipt')).json()).run.accepted,true);
});

test('queue submissions are idempotent by request identity and never create a second job or attempt',
  {timeout:60000},async t=>{
  const ws=await workspace(t);
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('replay');
  const path=ws.taskPath(task);
  const body=ws.approval(task,route);

  const responses=await Promise.all([ws.request(path+'/queue',body),ws.request(path+'/queue',body)]);
  assert.deepEqual(responses.map(response=>response.status).sort(),[200,202]);
  const [first,second]=await Promise.all(responses.map(response=>response.json()));
  assert.equal(first.job.id,second.job.id);
  const jobId=first.job.id;
  await ws.untilJob(jobId,row=>row.state==='completed','the job to complete');
  let current=await ws.untilTask(task.id,view=>settledStates.has(view.status),'the run to settle');
  assert.equal(current.status,'review');
  assert.equal(current.attempts.length,1);
  assert.deepEqual(await ws.dispatches(),[task.id]);

  // Lost response recovery: the same body after completion returns the same job.
  const replay=await ws.request(path+'/queue',body);
  assert.equal(replay.status,200);
  const replayed=(await replay.json()).job;
  assert.equal(replayed.id,jobId);
  assert.equal(replayed.state,'completed');
  assert.equal((await ws.readTask(task.id)).attempts.length,1);
  assert.deepEqual(await ws.dispatches(),[task.id]);

  // The same identity cannot be reused for different approved inputs.
  assert.notEqual(current.version,body.version);
  assert.equal((await ws.request(path+'/queue',{...body,version:current.version})).status,409);
  assert.equal((await ws.request(path+'/queue',{...body,sourceHash:'b'.repeat(64)})).status,409);
  assert.equal((await ws.request(path+'/queue',{...body,approve:false})).status,400);

  // A new identity cannot start another attempt while the proposal awaits review.
  const fresh={...ws.approval(current,route),requestId:randomUUID()};
  assert.equal((await ws.request(path+'/queue',fresh)).status,409);
  assert.equal((await ws.jobs()).filter(row=>row.taskId===task.id).length,1);
  assert.deepEqual(await ws.dispatches(),[task.id]);

  // After review, a deliberate new attempt needs a new identity and the current version.
  const attempt=current.attempts[0];
  assert.equal((await ws.request(path+'/review',{version:current.version,decision:'accepted',
    artifactHash:attempt.artifact.sha256})).status,200);
  current=await ws.readTask(task.id);
  const next=await ws.enqueue(current,route);
  assert.notEqual(next.job.id,jobId);
  await ws.untilJob(next.job.id,row=>row.state==='completed','the second job to complete');
  const after=await ws.untilTask(task.id,view=>view.attempts.length===2&&settledStates.has(view.status),'the second attempt');
  assert.equal(after.attempts.length,2);
  assert.deepEqual(await ws.dispatches(),[task.id,task.id]);
  const original=await ws.request(path+'/queue',body);
  assert.equal(original.status,200);
  assert.equal((await original.json()).job.id,jobId);
  assert.equal(after.workstation.queue.id,next.job.id,'The task summary follows its newest job.');

  // A request identity must not alias another task's job.
  const other=await ws.createTask('other');
  const crossed=await ws.request(ws.taskPath(other)+'/queue',{...ws.approval(other,route),requestId:body.requestId});
  assert.ok([202,409].includes(crossed.status),'got '+crossed.status);
  if(crossed.status===202) {
    const {job}=await crossed.json();
    assert.notEqual(job.id,jobId);
    assert.equal(job.taskId,other.id);
  }
  const original1=(await ws.jobs()).find(row=>row.id===jobId);
  assert.equal(original1.taskId,task.id);
});

test('one job runs at a time, a waiting job can be stopped, and an active job cannot',
  {timeout:90000},async t=>{
  const ws=await workspace(t);
  const route=await ws.fixtureRoute();
  const a=await ws.createTask('a'),b=await ws.createTask('b'),c=await ws.createTask('c'),d=await ws.createTask('d');
  await ws.hold();

  const first=await ws.enqueue(a,route);
  await waitFor(async()=>(await ws.dispatches()).length===1,{label:'the first job to reach the provider'});
  await ws.untilJob(first.job.id,row=>row.state==='dispatching','the first job to dispatch');
  const second=await ws.enqueue(b,route);
  const third=await ws.enqueue(c,route);
  for(const entry of [second,third]) {
    assert.equal(entry.job.state,'queued');
    const view=await ws.readTask(entry.job.taskId);
    assert.equal(view.status,'draft');
    assert.equal(view.attempts.length,0);
    assert.equal(view.workstation.queue.state,'queued');
  }
  const listing=await ws.jobs();
  const positions=[first,second,third].map(entry=>listing.findIndex(row=>row.id===entry.job.id));
  assert.ok(positions.every(index=>index>=0));
  assert.deepEqual([...positions].sort((x,y)=>x-y),positions,'Jobs are listed in submission order.');
  assert.deepEqual(await ws.dispatches(),[a.id]);

  // The queue shares the single attempt slot with the existing run route.
  const direct=await ws.request(ws.taskPath(d)+'/run',ws.approval(d,route));
  assert.equal(direct.status,409);
  assert.equal((await ws.readTask(d.id)).attempts.length,0);

  // An active job cannot be stopped as a queue entry. It uses Stop.
  const refused=await ws.request(ws.taskPath(a)+'/queue-stop',{jobId:first.job.id});
  assert.equal(refused.status,409);
  assert.equal((await ws.jobs()).find(row=>row.id===first.job.id).state,'dispatching');
  assert.equal((await ws.readTask(a.id)).status,'running');

  // Stop is scoped to the task and job it names.
  const stopPath=ws.taskPath(b)+'/queue-stop';
  const crossed=await ws.request(ws.taskPath(d)+'/queue-stop',{jobId:second.job.id});
  assert.ok([404,409].includes(crossed.status),'got '+crossed.status);
  assert.equal((await ws.jobs()).find(row=>row.id===second.job.id).state,'queued');
  assert.equal((await ws.request(stopPath,{jobId:randomUUID()})).status,404);
  assert.equal((await ws.request(stopPath,{jobId:'missing-job'})).status,400);
  assert.equal((await ws.request(stopPath,{})).status,400);
  assert.equal((await ws.request(stopPath,{jobId:7})).status,400);
  assert.equal((await ws.request(stopPath,{jobId:'../escape'})).status,400);
  assert.equal((await ws.jobs()).find(row=>row.id===second.job.id).state,'queued');

  const stopped=await ws.request(stopPath,{jobId:second.job.id});
  const stoppedBody=await stopped.json();
  assert.equal(stopped.status,200,JSON.stringify(stoppedBody));
  assert.equal(stoppedBody.job.id,second.job.id);
  assert.equal(stoppedBody.job.state,'cancelled');
  ws.assertPublicJob(stoppedBody.job);
  const stoppedTask=await ws.readTask(b.id);
  assert.equal(stoppedTask.status,'draft');
  assert.equal(stoppedTask.attempts.length,0);
  assert.equal(stoppedTask.workstation.queue.state,'cancelled');
  const again=await ws.request(stopPath,{jobId:second.job.id});
  assert.ok([200,409].includes(again.status),'got '+again.status);
  assert.equal((await ws.jobs()).find(row=>row.id===second.job.id).state,'cancelled');
  const replayStopped=await ws.request(ws.taskPath(b)+'/queue',second.body);
  assert.equal(replayStopped.status,200);
  assert.equal((await replayStopped.json()).job.state,'cancelled');

  // When the slot frees, the next waiting job runs. The stopped one never does.
  await ws.release();
  await ws.untilTask(a.id,view=>view.status==='review','the first task to reach review');
  await ws.untilTask(c.id,view=>view.status==='review','the waiting task to reach review');
  assert.deepEqual(await ws.dispatches(),[a.id,c.id]);
  await ws.untilJob(first.job.id,row=>row.state==='completed','the first job to complete');
  await ws.untilJob(third.job.id,row=>row.state==='completed','the waiting job to complete');
  const finalStates=Object.fromEntries((await ws.jobs()).map(row=>[row.id,row.state]));
  assert.equal(finalStates[second.job.id],'cancelled');
  const never=await ws.readTask(b.id);
  assert.equal(never.status,'draft');
  assert.equal(never.attempts.length,0);
  assert.deepEqual(await ws.dispatches(),[a.id,c.id]);
});

test('Stop ends an active queued job through the existing cancel route and frees the slot',
  {timeout:60000},async t=>{
  const ws=await workspace(t);
  const route=await ws.fixtureRoute();
  const a=await ws.createTask('active'),b=await ws.createTask('behind');
  await ws.hold();
  const running=await ws.enqueue(a,route);
  await waitFor(async()=>(await ws.dispatches()).length===1,{label:'the job to reach the provider'});
  const waiting=await ws.enqueue(b,route);
  assert.equal(waiting.job.state,'queued');

  const current=await ws.readTask(a.id);
  assert.equal(current.status,'running');
  assert.equal((await ws.request(ws.taskPath(a)+'/queue-stop',{jobId:running.job.id})).status,409);
  const cancel=await ws.request(ws.taskPath(a)+'/cancel',{version:current.version});
  assert.equal(cancel.status,202);
  const cancelled=await ws.untilTask(a.id,view=>view.status==='cancelled','the active task to stop');
  assert.equal(cancelled.attempts.length,1);
  assert.equal(cancelled.attempts[0].status,'cancelled');
  assert.equal(cancelled.attempts[0].artifact,undefined);
  const ended=await ws.untilJob(running.job.id,row=>row.state==='cancelled','the stopped job to settle');
  assert.equal(ended.taskId,a.id);

  // The slot is free again, so the waiting job is the next one dispatched.
  await waitFor(async()=>(await ws.dispatches()).length===2,{label:'the waiting job to reach the provider'});
  assert.deepEqual(await ws.dispatches(),[a.id,b.id]);
  await ws.release();
  const reviewed=await ws.untilTask(b.id,view=>settledStates.has(view.status),'the waiting task to settle');
  assert.equal(reviewed.status,'review');
  await ws.untilJob(waiting.job.id,row=>row.state==='completed','the waiting job to complete');
  assert.equal((await ws.jobs()).find(row=>row.id===running.job.id).state,'cancelled');
});

test('a synthetic GitHub readback binds a task and the bound task still queues to review',
  {timeout:60000},async t=>{
  const ws=await workspace(t,{github:githubMap()});
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('linked');
  const path=ws.taskPath(task);
  assert.equal(task.workstation?.github??null,null);

  const linked=await ws.request(path+'/workstation-link',{version:task.version,url:LINK_URL});
  const linkedBody=await linked.text();
  assert.ok([200,201].includes(linked.status),linked.status+' '+linkedBody);
  const bound=await ws.readTask(task.id);
  assertPinnedGithub(bound.workstation?.github);
  assert.doesNotMatch(JSON.stringify(bound),/authorization|bearer|token/i);
  assert.doesNotMatch(JSON.stringify(bound.workstation.github),/"repoId"|"repositoryId"/i);

  const queued=await ws.enqueue(bound,route);
  assert.equal(queued.job.taskId,task.id);
  const reviewed=await ws.untilTask(task.id,view=>settledStates.has(view.status),'the bound run to settle');
  assert.equal(reviewed.status,'review',reviewed.attempts[0]?.problem);
  assert.equal(reviewed.attempts.length,1);
  assertPinnedGithub(reviewed.workstation?.github);
  await ws.untilJob(queued.job.id,row=>row.state==='completed','the bound job to complete');
  const receipt=await (await ws.request(path+'/receipt')).json();
  assert.equal(receipt.available,true,JSON.stringify(receipt.reasons));
  assert.equal(receipt.evidence.inputIdentity.attemptsVerified,1);
  assert.deepEqual(await ws.dispatches(),[task.id]);
});

test('direct /run refuses a GitHub-linked task without dispatching or changing saved state',
  {timeout:60000},async t=>{
  const ws=await workspace(t,{github:githubMap()});
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('linked-direct-refuse');
  const path=ws.taskPath(task);

  const linked=await ws.request(path+'/workstation-link',{version:task.version,url:LINK_URL});
  assert.ok([200,201].includes(linked.status),'got '+linked.status);
  const bound=await ws.readTask(task.id);
  assertPinnedGithub(bound.workstation?.github);
  const beforeDirect=savedTaskState(bound);

  const direct=await ws.request(path+'/run',ws.approval(bound,route));
  assert.equal(direct.status,409,'Direct /run must refuse a GitHub-linked task.');
  assert.deepEqual(savedTaskState(await ws.readTask(task.id)),beforeDirect,
    'A refused direct /run must not change the linked task.');
  assert.deepEqual(await ws.jobs(),[]);
  assert.deepEqual(await ws.dispatches(),[]);
});

test('direct /run refuses a request identity already stopped in the queue',
  {timeout:60000},async t=>{
  const ws=await workspace(t);
  const route=await ws.fixtureRoute();
  const blocker=await ws.createTask('blocker');
  const stopped=await ws.createTask('stopped-direct');
  await ws.hold();

  const first=await ws.enqueue(blocker,route);
  await waitFor(async()=>(await ws.dispatches()).length===1,{label:'the blocker job to reach the provider'});
  const waiting=await ws.enqueue(stopped,route);
  assert.equal(waiting.job.state,'queued');

  const stop=await ws.request(ws.taskPath(stopped)+'/queue-stop',{jobId:waiting.job.id});
  assert.equal(stop.status,200);
  assert.equal((await stop.json()).job.state,'cancelled');

  await ws.release();
  await ws.untilTask(blocker.id,view=>view.status==='review','the blocker task to reach review');
  await ws.untilJob(first.job.id,row=>row.state==='completed','the blocker job to complete');

  const beforeDirect=savedTaskState(await ws.readTask(stopped.id));
  const direct=await ws.request(ws.taskPath(stopped)+'/run',waiting.body);
  assert.equal(direct.status,409,'Direct /run must refuse a stopped queue requestId.');
  assert.deepEqual(savedTaskState(await ws.readTask(stopped.id)),beforeDirect,
    'A refused direct /run must not change the stopped task.');
  assert.equal((await ws.readTask(stopped.id)).attempts.length,0);
  assert.deepEqual(await ws.dispatches(),[blocker.id]);
});

test('preflight queue-stop cancels a delayed GitHub readback without dispatching after release',
  {timeout:60000},async t=>{
  const ws=await workspace(t,{github:githubMap()});
  const route=await ws.fixtureRoute();
  const linkedTask=await ws.createTask('preflight-stop');
  const afterTask=await ws.createTask('after-preflight-stop');
  const path=ws.taskPath(linkedTask);

  const linked=await ws.request(path+'/workstation-link',{version:linkedTask.version,url:LINK_URL});
  assert.ok([200,201].includes(linked.status),'got '+linked.status);
  const bound=await ws.readTask(linkedTask.id);
  assertPinnedGithub(bound.workstation?.github);

  await ws.holdGitHub();
  const queued=await ws.enqueue(bound,route);
  await waitFor(async()=>(await ws.githubReads()).length>=1,{label:'the delayed GitHub preflight readback to start'});
  await ws.untilJob(queued.job.id,row=>row.state==='dispatching','the job to enter preflight dispatching');
  assert.deepEqual(await ws.dispatches(),[]);
  assert.equal((await ws.readTask(linkedTask.id)).attempts.length,0);

  const stop=await ws.request(path+'/queue-stop',{jobId:queued.job.id});
  const stopBody=await stop.json();
  assert.equal(stop.status,200,JSON.stringify(stopBody));
  assert.equal(stopBody.job.state,'cancelled');

  await ws.releaseGitHub();
  const afterQueued=await ws.enqueue(afterTask,route);
  const afterReviewed=await ws.untilTask(afterTask.id,view=>settledStates.has(view.status),
    'the subsequent task to settle after releasing preflight readback');
  assert.equal(afterReviewed.status,'review');
  await ws.untilJob(afterQueued.job.id,row=>row.state==='completed','the subsequent job to complete');

  const finalStopped=await ws.readTask(linkedTask.id);
  assert.equal(finalStopped.status,'draft');
  assert.equal(finalStopped.attempts.length,0);
  assert.equal(finalStopped.workstation.queue.state,'cancelled');
  assert.deepEqual(await ws.dispatches(),[afterTask.id]);
});

test('linked task with required check scope is held without dispatch when trusted host evidence is absent',
  {timeout:60000},async t=>{
  const checkScope={repoId:123,number:1,head:LINK_HEAD,checkSetDigest:'c'.repeat(64),environmentDigest:'d'.repeat(64)};
  const ws=await workspace(t,{github:githubMap(),checkScope});
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('required-readiness-missing');
  const path=ws.taskPath(task);

  const linked=await ws.request(path+'/workstation-link',{version:task.version,url:LINK_URL});
  assert.ok([200,201].includes(linked.status),'got '+linked.status);
  const bound=await ws.readTask(task.id);
  assertPinnedGithub(bound.workstation?.github);

  const queued=await ws.enqueue(bound,route);
  const held=await ws.untilJob(queued.job.id,row=>row.state==='held','the job to be held for missing readiness');
  assert.equal(held.state,'held');
  assert.equal(held.reason,'test_readiness_unverified');

  const after=await ws.readTask(task.id);
  assert.equal(after.status,'draft');
  assert.equal(after.attempts.length,0);
  assert.equal(after.workstation.queue.state,'held');
  assert.equal(after.workstation.queue.reason,'test_readiness_unverified');
  assert.deepEqual(await ws.dispatches(),[]);
});

test('linked task with trusted host evidence dispatches to review with verified readiness, receipt and separate follow-up counts',
  {timeout:60000},async t=>{
  const checkSetDigest='c'.repeat(64);
  const environmentDigest='d'.repeat(64);
  const commentRev='e'.repeat(64);
  const evidenceDigest='f'.repeat(64);
  const checkScope={repoId:123,number:1,head:LINK_HEAD,checkSetDigest,environmentDigest};
  const ws=await workspace(t,{github:githubMap(),checkScope,evidence:true});
  const route=await ws.fixtureRoute();
  const task=await ws.createTask('trusted-evidence-ready');
  const path=ws.taskPath(task);

  const linked=await ws.request(path+'/workstation-link',{version:task.version,url:LINK_URL});
  assert.ok([200,201].includes(linked.status),'got '+linked.status);
  const bound=await ws.readTask(task.id);
  assertPinnedGithub(bound.workstation?.github);

  const scopeDigest=createHash('sha256').update(JSON.stringify([
    bound.sourceHash,bound.request,bound.expected,bound.kind,
    route.id,route.engine,route.backend??'fixture',null,['routeRevision',route.revision],
  ])).digest('hex');

  await ws.writeEvidence([{
    taskId:bound.id,
    sourceHash:bound.sourceHash,
    scopeDigest,
    revision:LINK_HEAD,
    link:{repoId:123,number:1},
    checkScope:{checkSetDigest,environmentDigest},
    verification:{revision:LINK_HEAD,checkSetDigest,environmentDigest,stage:'tests',nativeExit:0},
    testPlan:{
      runnerId:'runner-marker-9',
      repoRevision:LINK_HEAD,
      checkSetDigest,
      checks:[{commandId:'unit-suite',requires:{git:true,network:false,fixtures:['fixture-alpha'],diskBytes:4096}}],
    },
    observation:{
      observedAt:Date.now()-1000,
      runnerId:'runner-marker-9',
      repoRevision:LINK_HEAD,
      checkSetDigest,
      capabilities:{git:true,network:false,fixtures:['fixture-alpha'],diskHeadroomBytes:8192},
    },
    followups:{
      obligations:[
        {repoId:123,number:1,commentId:77,kind:'reply',revision:commentRev},
        {repoId:123,number:1,commentId:78,kind:'code-change',revision:commentRev},
      ],
      evidence:[
        {repoId:123,number:1,commentId:77,kind:'reply',evidenceId:'ev-marker-reply',
          outcome:'posted',digest:evidenceDigest,revision:commentRev},
      ],
    },
    artifacts:[{
      path:'scratch/secret-marker-file.tmp',
      jobId:bound.id,
      kind:'scratch',
      activity:'inactive',
      bytes:128,
      safeDisposable:true,
      verification:{
        containment:{status:'verified',jobId:bound.id,path:'scratch/secret-marker-file.tmp'},
        dependency:{status:'verified',jobId:bound.id,path:'scratch/secret-marker-file.tmp'},
      },
    }],
  }]);

  const queued=await ws.enqueue(bound,route);
  const reviewed=await ws.untilTask(task.id,view=>settledStates.has(view.status),'the verified task to settle');
  assert.equal(reviewed.status,'review',reviewed.attempts[0]?.problem);
  assert.equal(reviewed.attempts.length,1);
  await ws.untilJob(queued.job.id,row=>row.state==='completed','the verified job to complete');
  assert.deepEqual(await ws.dispatches(),[task.id]);

  const view=await ws.readTask(task.id);
  const ev=view.workstation.evidence;
  assert.equal(ev.ok,true);
  assert.equal(ev.invalidSections,0);
  assert.equal(ev.githubState,'current');
  assert.equal(ev.receiptState,'passed');
  assert.equal(ev.receiptLabel,'Receipt: native tests passed for this commit');
  assert.equal(ev.readinessState,'ready');
  assert.equal(ev.readinessRevision,'match');
  assert.equal(ev.readinessObservation,'fresh');
  assert.equal(ev.readinessChecks,1);
  assert.equal(ev.readinessReady,1);
  assert.equal(ev.followupsState,'open');
  assert.equal(ev.followupsTotal,2);
  assert.equal(ev.followupsClosed,1);
  assert.equal(ev.followupsOpen,1);
  assert.equal(ev.followupsReplyPending,0);
  assert.equal(ev.followupsCodeChangePending,1);
  assert.equal(ev.closeoutState,'candidates');
  assert.equal(ev.closeoutCleanupCandidates,1);

  const evidenceText=JSON.stringify(ev);
  assert.doesNotMatch(evidenceText,
    /PRIVATE_SOURCE|secret-marker-file|workstation-evidence\.json|runner-marker-9|unit-suite|ev-marker-reply/);
  assert.equal(evidenceText.includes(bound.id),false);
  assert.equal(evidenceText.includes(LINK_HEAD),false);
  assert.equal(evidenceText.includes(checkSetDigest),false);

  const receipt=await (await ws.request(path+'/receipt')).json();
  assert.equal(receipt.available,true,JSON.stringify(receipt.reasons));
  assert.equal(validateReceiptExport(receipt).ok,true);
  assert.equal(receipt.evidence.inputIdentity.attemptsVerified,1);
});

test('workstation-link rejects malformed, stale and unreadable requests without changing the task',
  {timeout:60000},async t=>{
  const ws=await workspace(t,{github:githubMap()});
  const task=await ws.createTask('link-input');
  const path=ws.taskPath(task);
  const initial=savedTaskState(await ws.readTask(task.id));
  const send=payload=>ws.request(path+'/workstation-link',payload);

  for(const url of [
    'http://github.com/owner/repo/pull/1',
    'https://github.com.evil.test/owner/repo/pull/1',
    'https://user:secret@github.com/owner/repo/pull/1',
    'https://github.com/owner/repo/pull/1?x=1',
    'https://github.com/owner/repo/pull/1#fragment',
    'https://github.com/owner/repo/issues/1',
    'https://github.com/owner/repo/pull/0',
    'https://github.com/owner/repo',
    'https://example.invalid/owner/repo/pull/1',
    '',
  ])assert.equal((await send({version:task.version,url})).status,400,url);
  assert.equal((await send({version:task.version,url:123})).status,400);
  assert.equal((await send({version:task.version})).status,400);
  assert.equal((await send({version:task.version,url:LINK_URL,token:'x'})).status,400);
  assert.ok([400,409].includes((await send({url:LINK_URL})).status));
  assert.ok([400,409].includes((await send({version:String(task.version),url:LINK_URL})).status));
  assert.equal((await send({version:task.version+1,url:LINK_URL})).status,409);

  // Well formed, but the synthetic host has no such repository or pull request.
  for(const url of ['https://github.com/owner/missing/pull/1','https://github.com/owner/repo/pull/2'])
    assert.ok((await send({version:task.version,url})).status>=400,url);
  assert.deepEqual(savedTaskState(await ws.readTask(task.id)),initial);
  assert.deepEqual(await ws.jobs(),[]);
});

test('workstation-link holds on any immutable identity or state mismatch in the GitHub readback',
  {timeout:120000},async t=>{
  const cases={
    'closed pull request':map=>{map['/repos/owner/repo/pulls/1'].state='closed';},
    'merged pull request':map=>{
      Object.assign(map['/repos/owner/repo/pulls/1'],{state:'closed',merged:true,merged_at:'2026-11-27T00:00:00Z'});
    },
    'repository id differs between the two metadata readbacks':map=>{map['/repositories/123'].id=124;},
    'repository metadata has no id':map=>{delete map['/repos/owner/repo'].id;},
    'pull request base belongs to another repository':map=>{map['/repos/owner/repo/pulls/1'].base.repo.id=999;},
    'pull request number differs from its address':map=>{map['/repos/owner/repo/pulls/1'].number=2;},
    'pull request head is not a full commit':map=>{map['/repos/owner/repo/pulls/1'].head.sha='abc';},
    'repository id lookup is unavailable':map=>{delete map['/repositories/123'];},
    'pull request readback is unavailable':map=>{delete map['/repos/owner/repo/pulls/1'];},
    'repository readback is unavailable':map=>{delete map['/repos/owner/repo'];},
  };
  for(const [name,mutate] of Object.entries(cases)) {
    await t.test(name,async st=>{
      const map=githubMap();
      mutate(map);
      const ws=await workspace(st,{github:map});
      const task=await ws.createTask('link-hold');
      const initial=savedTaskState(await ws.readTask(task.id));
      const response=await ws.request(ws.taskPath(task)+'/workstation-link',{version:task.version,url:LINK_URL});
      assert.ok(response.status>=400&&response.status<600,'got '+response.status);
      assert.deepEqual(savedTaskState(await ws.readTask(task.id)),initial,'The task must stay unbound.');
      assert.deepEqual(await ws.jobs(),[]);
      assert.deepEqual(await ws.dispatches(),[]);
    });
  }
});

test('the synthetic GitHub map is accepted only by an in-memory test workspace',
  {timeout:30000},async t=>{
  for(const [name,options] of [
    ['persistent workspace',{memory:false,github:githubMap()}],
    ['map that is not JSON',{memory:true,github:'not json'}],
  ]) {
    await t.test(name,async st=>{
      const stage=await stageFolder(st);
      const {child,outcome}=launch(stage.folder,serverEnv(options));
      stage.child=child;
      const result=await outcome;
      assert.equal(result.origin,undefined,'The host must refuse to serve this configuration.');
      assert.ok(Number.isInteger(result.exitCode)&&result.exitCode!==0,JSON.stringify(result));
      assert.doesNotMatch(result.errors,/owner\/repo|Synthetic pull request/);
    });
  }
});
