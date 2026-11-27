import assert from 'node:assert/strict';
import {cp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {terminalWorkspace} from './test-support/terminal-workspace.mjs';
import {createHttpAdapter} from './web-experience/adapters/http.js';

const path='/api/staging/pair';
const bodyOf=({id,version,planHash,scopeHash})=>({id,version,planHash,scopeHash});

test('the ordinary workspace does not publish staged pair controls',async t=>{
  const {request}=await terminalWorkspace(t,{startImmediately:false});
  assert.equal((await request(path)).status,404);
  assert.equal((await request(path+'/run',{})).status,404);
});

test('the qualified HTTP route authenticates pair actions and submits each stage once',async t=>{
  const previous=process.env.BFE_STAGING_RUNNER;
  process.env.BFE_STAGING_RUNNER='qualified-qwen-two-file';
  let workspace;
  try {
    workspace=await terminalWorkspace(t,{startImmediately:false,configure:async folder=>{
      await cp(new URL('./staging-web/',import.meta.url),join(folder,'staging-web'),{recursive:true});
      await writeFile(join(folder,'two-file-staging.mjs'),`
        import {createHash} from 'node:crypto';
        import {DatabaseSync} from 'node:sqlite';
        import {createQualifiedPairStaging} from './qualified-pair-staging.mjs';
        export function createTwoFileStaging(_env,{workspaceBusy}){
          const database=new DatabaseSync(':memory:');
          const patch='synthetic checked artifact for the private handoff';
          const patchSha256=createHash('sha256').update(patch).digest('hex');
          let built=false;
          const pair=createQualifiedPairStaging({database,taskId:'b8116f34-d51e-4ff2-a164-42957eb1e500',scopeHash:'a'.repeat(64),
            sourcePaths:['limits.py','measurement.py'],builderRequest:'Change the two scoped files',workspaceBusy,
            startBuilder(job){job.authorize();if(built)throw Error('Duplicate builder');built=true;},
            readBuilder(){return built?{outcome:'completed',terminal:{cleanup:'verified',modelOutcome:'settled'},
              result:{patch,checked:{claimId:'verified-builder',patchSha256}}}:null;},
            startReviewer(job,artifact){job.authorize();if(artifact.patch!==patch)throw Error('Wrong reviewed bytes');
              return {role:'reviewer',requestId:job.requestId,scopeHash:job.scopeHash,receiptId:'verified-reviewer',
                cleanup:'verified',outcome:'passed',artifactHash:'b'.repeat(64),reviewedArtifactHash:patchSha256};},
            readReviewer(){return null;}
          });
          return {pair,status:()=>({}),close:()=>pair.close(),isActive:pair.holdsWorker};
        }`);
    }});
  } finally {
    if(previous===undefined)delete process.env.BFE_STAGING_RUNNER;
    else process.env.BFE_STAGING_RUNNER=previous;
  }
  const {request,unlock}=workspace;
  const adapter=createHttpAdapter({fetchImpl:(url,options)=>request(url,options.body?JSON.parse(options.body):undefined)});
  assert.equal((await request(path,undefined,{authenticated:false})).status,401);
  const draft=await adapter.stagedPair();
  assert.equal(draft.status,'draft');
  assert.ok(Number.isSafeInteger(draft.activity.observedAt));
  const approval={...bodyOf(draft),confirm:true};
  assert.equal((await request(path+'/approve',approval,{originHeader:'https://example.invalid'})).status,403);
  assert.equal((await request(path+'/approve',approval,{authenticated:false})).status,401);
  assert.equal((await request('/api/staging/two-file/start',{})).status,409);
  assert.equal((await request(path+'/run',bodyOf(draft))).status,409);
  const approved=await adapter.stagedPairAction('approve',approval);
  assert.equal((await request('/api/session/lock',{})).status,200);
  await unlock();
  assert.equal((await request(path+'/run',bodyOf(approved))).status,409);
  const fresh=await adapter.stagedPair();
  assert.equal(fresh.status,'needs-approval');
  const reapproved=await adapter.stagedPairAction('approve',{...bodyOf(fresh),confirm:true});
  const original=bodyOf(reapproved);
  const duplicates=await Promise.all([request(path+'/run',original),request(path+'/run',original)]);
  assert.deepEqual(duplicates.map(response=>response.status).sort(),[200,409]);
  const built=await (await request(path)).json();
  assert.equal(built.nodes[0].status,'succeeded');
  assert.equal(built.nodes[1].status,'pending');
  const reviewResponse=await request(path+'/run',bodyOf(built));
  assert.equal(reviewResponse.status,200);
  const reviewed=await reviewResponse.json();
  assert.equal(reviewed.status,'completed');
  assert.equal(reviewed.nodes[1].receipt.reviewedArtifactHash,built.nodes[0].artifactHash);
  assert.doesNotMatch(JSON.stringify(reviewed),/synthetic checked artifact/);
  assert.equal((await request('/api/session/lock',{})).status,200);
  assert.equal((await request(path)).status,401);
});
