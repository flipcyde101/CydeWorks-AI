import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {access,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {approvedPrompt,createOpenCode,matchesApprovedContextMessages} from './opencode.mjs';
import {prepareWorkCitedBrief} from './brief-prompt.mjs';
import {terminalWorkspace} from './test-support/terminal-workspace.mjs';

test('HTTP task context is reviewed for one scope and denied if revoked before dispatch',{timeout:20000},async t=>{
  const digest='a'.repeat(64),model='qwen3:1.7b',key='b'.repeat(64);
  const contextText='SYNTHETIC_CONTEXT_CANARY: Preserve the existing newline.';
  const providerBodies=[];
  let nextProposal;
  let holdTags;
  const tags=JSON.stringify({models:[{name:model,size:1,digest}]});
  const provider=createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/api/tags') {
      if(holdTags){holdTags(res);holdTags=null;return;}
      return res.end(tags);
    }
    if(req.url==='/api/status')return res.end('{"cloud":{"disabled":true}}');
    if(req.url==='/api/chat') {
      const bytes=[];
      for await(const chunk of req)bytes.push(chunk);
      providerBodies.push(JSON.parse(Buffer.concat(bytes)));
      const proposal=nextProposal??{summary:'Synthetic proposal',content:'Revised example'};
      nextProposal=undefined;
      return res.end(JSON.stringify({done:true,done_reason:'stop',prompt_eval_count:12,eval_count:6,
        message:{content:JSON.stringify(proposal)}}));
    }
    res.writeHead(404);res.end('{}');
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('.',import.meta.url),windowsHide:true,
    env:{...process.env,BFE_UI:'experience',BFE_PORT:'0',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:key,BFE_OLLAMA_PORT:String(provider.address().port)},
    stdio:['ignore','pipe','pipe']});
  t.after(async()=>{
    if(child.exitCode===null&&child.signalCode===null){const stopped=once(child,'exit');child.kill();await stopped;}
    provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));
  });
  const [banner]=await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error('Workspace exited');})]);
  const origin=/http:\/\/127\.0\.0\.1:\d+/.exec(banner.toString())[0];
  let cookie;
  const request=(path,body)=>fetch(origin+path,{method:body===undefined?'GET':'POST',
    headers:{Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{} )},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const json=async(path,body,status=200)=>{
    const response=await request(path,body),data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));return data;
  };
  const library='/api/project-context';
  const uiModule=await request('/views/project-context.js');
  assert.equal(uiModule.status,200);
  assert.match(await uiModule.text(),/export function projectContextPanel/);
  await json(library,undefined,401);
  const session=await request('/api/session',{key});assert.equal(session.status,200);
  cookie=session.headers.get('set-cookie').split(';')[0];
  await json(library+'/register',{entryId:'format',kind:'skill',purposeLabel:'Synthetic formatting',
    content:contextText,provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'format',version:'1.0.0'},
    projectId:'other-project'},400);
  const entry=await json(library+'/register',{entryId:'format',kind:'skill',purposeLabel:'Synthetic formatting',
    content:contextText,provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'format',version:'1.0.0'}},201);
  assert.equal((await json(library+'/entries/format')).content,contextText);
  assert.equal(Object.hasOwn((await json(library)).entries[0],'content'),false);
  await json(library+'/entries/missing',undefined,404);
  const editing=await json(library+'/register',{entryId:'revision-probe',kind:'memory',purposeLabel:'Revision probe',
    content:'Synthetic first revision',provenance:{selectionMode:'explicit',sourceKind:'owner-authored',
      sourceRef:'revision-probe',version:'1.0.0'}},201);
  await json(library+'/revise',{entryId:editing.entryId,expectedRevisionId:editing.revisionId,content:'Synthetic second revision',
    provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'revision-probe',version:'2.0.0'}});
  await json(library+'/revise',{entryId:editing.entryId,expectedRevisionId:editing.revisionId,content:'Synthetic stale attempt',
    provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'revision-probe',version:'3.0.0'}},409);
  assert.equal((await json(library+'/entries/revision-probe')).content,'Synthetic second revision');
  const draft=()=>json('/api/tasks',{title:'Context workflow',kind:'change',filename:'example.txt',
    request:'Revise example',source:'Original example',expected:'Revised example'},201);
  const approval=task=>({version:task.version,sourceHash:task.sourceHash,approve:true,engine:'ollama',model,modelDigest:digest});
  const selected={contextEntryIds:['format']};
  const path=task=>'/api/tasks/'+task.id;
  const preview=(task,status=200)=>json(path(task)+'/context-preview',{...approval(task),...selected},status);
  const first=await draft();
  await preview(first,409);
  const approveEntry={entryId:entry.entryId,version:entry.provenance.version,
    expectedDigest:entry.approvalDigest,expectedApprovalId:null};
  await json(library+'/approve',approveEntry);
  await json(library+'/approve',approveEntry,409);
  const review=await preview(first);
  assert.ok(review.promptText.includes(contextText));
  assert.match(review.bindingDigest,/^[a-f0-9]{64}$/);
  const second=await draft();
  const approved={...selected,contextBindingDigest:review.bindingDigest};
  await json(path(second)+'/run',{...approval(second),...approved},409);
  await json(path(first)+'/run',{...approval(first),...approved,promptText:'Unreviewed injection'},400);
  await json(path(first)+'/run',{...approval(first),...selected},400);
  const id=randomUUID(),submission={...approval(first),...approved,requestId:id};
  const started=await json(path(first)+'/run',submission,202);
  const replay=await json(path(first)+'/run',submission);
  assert.equal(replay.runSubmission.replayed,true);
  assert.equal(replay.runSubmission.attemptId,started.runSubmission.attemptId);
  await json(path(first)+'/run',{...submission,contextBindingDigest:'c'.repeat(64)},409);

  const settled=async task=>{
    for(let i=0;i<100;i++){
      const value=await json(path(task));
      if(value.status!=='running')return value;
      await delay(20);
    }
    assert.fail('Task did not settle');
  };
  const firstResult=await settled(first);
  assert.equal(firstResult.status,'review',firstResult.attempts[0].problem);
  assert.equal(providerBodies.length,1);
  assert.equal(JSON.parse(providerBodies[0].messages[1].content).reviewedProjectContext,review.promptText);
  assert.match(providerBodies[0].messages[0].content,/reviewedProjectContext/);
  assert.doesNotMatch(JSON.stringify(firstResult),/SYNTHETIC_CONTEXT_CANARY/);
  assert.equal((await json(path(first)+'/receipt')).available,true);
  const reviewedBeforeLock=await preview(second);
  await json('/api/session/lock',{});
  const unlocked=await request('/api/session',{key});assert.equal(unlocked.status,200);
  cookie=unlocked.headers.get('set-cookie').split(';')[0];
  const replayAfterLock=await json(path(first)+'/run',submission);
  assert.equal(replayAfterLock.runSubmission.replayed,true);
  await json(path(second)+'/run',{...approval(second),...selected,requestId:randomUUID(),
    contextBindingDigest:reviewedBeforeLock.bindingDigest},409);

  for(const field of ['summary','content','rawContent']) {
    const echo=await draft(),echoReview=await preview(echo);
    nextProposal={summary:'Synthetic proposal',content:'Revised example',[field]:'Echo: '+contextText};
    await json(path(echo)+'/run',{...approval(echo),...selected,contextBindingDigest:echoReview.bindingDigest},202);
    const rejected=await settled(echo);
    assert.equal(rejected.status,'failed');
    assert.equal(rejected.attempts[0].execution.phase,'settled');
    assert.equal(rejected.attempts[0].artifact,null);
    assert.match(rejected.attempts[0].problem,/repeated the selected project context/i);
    assert.doesNotMatch(JSON.stringify(rejected),/SYNTHETIC_CONTEXT_CANARY/);
  }
  const emitted=providerBodies.length;
  const otherReview=await preview(second);
  const tagged=new Promise(resolve=>{holdTags=resolve;});
  await json(path(second)+'/run',{...approval(second),...selected,contextBindingDigest:otherReview.bindingDigest},202);
  const tagsResponse=await tagged;
  await json(library+'/revoke',{entryId:'format'});
  tagsResponse.end(tags);
  const held=await settled(second);
  assert.equal(held.status,'failed');assert.equal(held.attempts[0].execution.phase,'claimed');
  assert.match(held.attempts[0].problem,/Review the selected context again/);
  assert.equal(providerBodies.length,emitted);
  await preview(second,409);
  const plain=await draft();
  await json(path(plain)+'/run',approval(plain),202);
  assert.equal((await settled(plain)).status,'review');assert.equal(providerBodies.length,emitted+1);
  assert.equal(Object.hasOwn(JSON.parse(providerBodies.at(-1).messages[1].content),'reviewedProjectContext'),false);
  assert.doesNotMatch(providerBodies.at(-1).messages[0].content,/reviewedProjectContext/);
  const contextual=await json(path(first)+'/receipt'),without=await json(path(plain)+'/receipt');
  assert.notEqual(contextual.run.inputRevision,without.run.inputRevision);
  assert.doesNotMatch(JSON.stringify(contextual),/SYNTHETIC_CONTEXT_CANARY/);
});

test('OpenCode adds the exact reviewed context to stdin prompt only when supplied',()=>{
  const task={kind:'brief',request:'Synthetic brief request',source:'Synthetic task source'};
  const text='Approved synthetic content\nQuoted "value"';
  const cited={instructions:'Required structured brief format',numberedLines:[{id:1,text:task.source}]};
  const basic=approvedPrompt(task,cited),reviewed=approvedPrompt(task,cited,text);
  assert.ok(reviewed.startsWith(cited.instructions));
  assert.doesNotMatch(basic,/reviewedProjectContext/);
  assert.match(basic,/attached file/);
  assert.deepEqual(JSON.parse(reviewed.split('\n').at(-3)),{approvedTaskSource:'[1] Synthetic task source'});
  assert.deepEqual(JSON.parse(reviewed.split('\n').at(-1)),{reviewedProjectContext:text});
});

test('OpenCode context validation binds the actual user task message to the approved prompt',()=>{
  const task={kind:'change',request:'Revise the synthetic source',source:'Original synthetic source'};
  const context='[context:memory:format@1.0.0 sha256='+('a'.repeat(64))+']\nSynthetic guidance\n[/context:memory:format]';
  const prompt=approvedPrompt(task,null,context);
  const messages=content=>[{role:'system',content:'Synthetic system instructions'},{role:'user',content}];
  assert.equal(matchesApprovedContextMessages(messages(prompt),task,context),true);
  assert.equal(matchesApprovedContextMessages(messages([{type:'text',text:prompt}]),task,context),true);
  for(const invalid of [
    undefined,[],messages(''),messages(approvedPrompt(task)),
    messages(approvedPrompt(task,null,context+' changed')),
    messages(prompt+'\nAdditional task text'),
    messages(prompt.replace('Original synthetic source','Changed synthetic source')),
    messages(prompt.replace(/^.*"approvedTaskSource".*\n/m,'')),
    [{role:'user',content:prompt},{role:'user',content:task.source}],
    [{role:'system',content:prompt},{role:'user',content:'Different task'}],
    [{role:'user',content:prompt},{role:'user',content:prompt}],
    [{role:'user',content:prompt},{role:'user',content:[]}],
    messages([{type:'text',text:prompt},{type:'text',text:prompt}]),
    messages([{type:'text',text:prompt},{type:'text',text:'Another task'}]),
    messages([{type:'image_url',image_url:{url:'synthetic'}}]),
  ]) assert.equal(matchesApprovedContextMessages(invalid,task,context),false);
  assert.equal(matchesApprovedContextMessages(messages(prompt),{...task,request:'A changed task'},context),false);
  assert.equal(matchesApprovedContextMessages(messages(prompt),task,context+' changed'),false);
  const brief={kind:'brief',request:'Summarize the source',source:'A synthetic source sentence.'};
  const cited=prepareWorkCitedBrief(brief.source,brief.request);
  const briefPrompt=approvedPrompt(brief,cited,context);
  assert.equal(matchesApprovedContextMessages(messages(briefPrompt),brief,context),true);
  assert.equal(matchesApprovedContextMessages(messages(briefPrompt.replace(brief.source,'Changed synthetic source')),brief,context),false);
  assert.equal(matchesApprovedContextMessages([{role:'user',content:briefPrompt},{role:'user',content:brief.source}],brief,context),false);
});

// The lab fixture runs only synthetic adapters. Marker files let the test
// observe each boundary without making an authenticated request during idle.
async function contextGuardFixture(t,{idleMs=0,expiresAt,openCodeMode}={}) {
  let folder;
  const priorIdle=process.env.BFE_TEST_SESSION_IDLE_MS;
  const priorConfiguredIdle=process.env.BFE_SESSION_IDLE_SECONDS;
  process.env.BFE_TEST_SESSION_IDLE_MS=String(idleMs);
  process.env.BFE_SESSION_IDLE_SECONDS='0';
  let rig;
  try {
    rig=await terminalWorkspace(t,{startImmediately:false,configure:async dir=>{
      folder=dir;
      await writeFile(join(dir,'providers.mjs'),`
import {access,writeFile} from 'node:fs/promises';
const model={id:'qwen3:1.7b',bytes:1,digest:'a'.repeat(64),remote:false,cloudDisabled:true};
const gate=async name=>{for(let i=0;i<1000;i++){try{await access(name);return;}catch{}await new Promise(r=>setTimeout(r,10));}throw Error('Synthetic gate timed out.');};
export const ollamaEndpoint='http://127.0.0.1:1';
export const ollama={inspect:async()=>({models:[model],cloudDisabled:true}),models:async()=>[model],
  async run(task,{readReviewedContext,beforeContextDispatch}){
    try {
      await writeFile('ready-read','ready');await gate('release-read');
      readReviewedContext();
      await writeFile('ready-dispatch','ready');await gate('release-dispatch');
      beforeContextDispatch();
      await writeFile('dispatched','ready');await gate('release-settle');
      return {settled:true,artifact:{summary:'Synthetic result',content:'After'},usage:null};
    } finally {await writeFile('adapter-done','ready');}
  }};
export const fixture={models:async()=>[]};
`);
      if(openCodeMode) {
        await writeFile(join(dir,'original-opencode.mjs'),await readFile(new URL('./opencode.mjs',import.meta.url),'utf8'));
        await writeFile(join(dir,'opencode.mjs'),`
import {access,writeFile} from 'node:fs/promises';
import {approvedPrompt,matchesApprovedContextMessages} from './original-opencode.mjs';
const model={id:'qwen3:1.7b',bytes:1,digest:'a'.repeat(64),remote:false,cloudDisabled:true,backend:'ollama'};
const gate=async name=>{for(let i=0;i<1000;i++){try{await access(name);return;}catch{}await new Promise(r=>setTimeout(r,10));}throw Error('Synthetic gate timed out.');};
export const opencode={availability:async()=>'present',models:async()=>[model],matchesReviewedContext:matchesApprovedContextMessages,
  async run(task,{readReviewedContext,beforeContextDispatch}){
    try {
      await writeFile('ready-read','ready');await gate('release-read');
      const context=readReviewedContext();
      await writeFile('ready-dispatch','ready');await gate('release-dispatch');
      const mode=${JSON.stringify(openCodeMode)};
      const prompt=approvedPrompt(task,null,mode==='changed'?context+' changed':context);
      const messages=mode==='missing'?[]:mode==='ambiguous'?
        [{role:'user',content:prompt},{role:'user',content:prompt}]:
        [{role:'user',content:prompt}];
      beforeContextDispatch(messages);
      await writeFile('dispatched','ready');await gate('release-settle');
      return {settled:true,artifact:{summary:'Synthetic result',content:'After'},usage:null};
    } finally {await writeFile('adapter-done','ready');}
  }};
`);
      }
    }});
  } finally {
    if(priorIdle===undefined)delete process.env.BFE_TEST_SESSION_IDLE_MS;
    else process.env.BFE_TEST_SESSION_IDLE_MS=priorIdle;
    if(priorConfiguredIdle===undefined)delete process.env.BFE_SESSION_IDLE_SECONDS;
    else process.env.BFE_SESSION_IDLE_SECONDS=priorConfiguredIdle;
  }
  let cookie;
  const request=(path,body)=>fetch(rig.origin+path,{method:body===undefined?'GET':'POST',signal:AbortSignal.timeout(5000),
    headers:{Origin:rig.origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const json=async(path,body,status=200)=>{
    const response=await request(path,body),data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));
    return data;
  };
  const unlock=async()=>{
    const response=await request('/api/session',{key:'a'.repeat(64)});
    assert.equal(response.status,200);
    cookie=response.headers.get('set-cookie').split(';')[0];
  };
  const exists=async name=>{try{await access(join(folder,name));return true;}catch{return false;}};
  const waitFor=async name=>{
    for(let i=0;i<500;i++){if(await exists(name))return;await delay(10);}
    assert.fail('Synthetic boundary was not reached: '+name);
  };
  const release=name=>writeFile(join(folder,name),'ready');
  await unlock();
  const entry=await json('/api/project-context/register',{entryId:'format',kind:'memory',purposeLabel:'Synthetic context',
    content:'SYNTHETIC_GUARD_CANARY',provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'format',version:'1.0.0'}},201);
  await json('/api/project-context/approve',{entryId:entry.entryId,version:entry.provenance.version,
    expectedDigest:entry.approvalDigest,...(expiresAt?{expiresAt}:{})});
  const path='/api/tasks/'+rig.task.id;
  const selection={contextEntryIds:['format']};
  const approved={version:rig.task.version,sourceHash:rig.task.sourceHash,approve:true,
    engine:openCodeMode?'opencode':'ollama',model:'qwen3:1.7b',modelDigest:'a'.repeat(64)};
  const review=await json(path+'/context-preview',{...approved,...selection});
  await json('/api/session/activity',{});
  const started=await json(path+'/run',{...approved,...selection,contextBindingDigest:review.bindingDigest},202);
  const settled=async()=>{
    for(let i=0;i<200;i++){
      const current=await json(path);
      if(current.status!=='running')return current;
      await delay(10);
    }
    assert.fail('Synthetic attempt did not settle.');
  };
  return {json,unlock,path,review,entry,started,waitFor,release,exists,settled};
}

test('context authority is refreshed at handoff and dispatch, while dispatched work may finish',{timeout:30000},async t=>{
  for(const scenario of ['lock-before-handoff','lock-before-dispatch','revocation-before-dispatch','idle-before-dispatch',
    'approval-expiry-before-dispatch','revision-before-dispatch','lock-after-dispatch']) {
    await t.test(scenario,{timeout:20000},async t=>{
      const expiresAt=scenario==='approval-expiry-before-dispatch'?Date.now()+5000:undefined;
      const f=await contextGuardFixture(t,{idleMs:scenario==='idle-before-dispatch'?3000:0,expiresAt});
      await f.waitFor('ready-read');
      if(scenario==='lock-before-handoff')await f.json('/api/session/lock',{});
      await f.release('release-read');
      if(scenario!=='lock-before-handoff') {
        await f.waitFor('ready-dispatch');
        if(scenario==='lock-before-dispatch') {
          await f.json('/api/session/lock',{});
          await f.unlock();
        }
        if(scenario==='revocation-before-dispatch')await f.json('/api/project-context/revoke',{entryId:'format'});
        if(scenario==='revision-before-dispatch') {
          const revision=await f.json('/api/project-context/revise',{
            entryId:f.entry.entryId,expectedRevisionId:f.entry.revisionId,content:'SYNTHETIC_GUARD_CANARY',
            provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'format',version:'2.0.0'},
          });
          await f.json('/api/project-context/approve',{entryId:revision.entryId,version:revision.provenance.version,
            expectedDigest:revision.approvalDigest});
        }
        if(scenario==='idle-before-dispatch')await delay(3200);
        if(expiresAt)await delay(Math.max(0,expiresAt-Date.now()+100));
        await f.release('release-dispatch');
      }
      if(scenario==='lock-after-dispatch') {
        await f.waitFor('dispatched');
        await f.json('/api/session/lock',{});
        await f.release('release-settle');
      }
      await f.waitFor('adapter-done');
      await f.unlock();
      const result=await f.settled(),attempt=result.attempts[0];
      assert.equal(attempt.id,f.started.attempts[0].id);
      assert.equal(attempt.contextBindingDigest,f.review.bindingDigest);
      assert.equal(attempt.contextPromptSha256,f.review.promptSha256);
      if(scenario==='lock-after-dispatch') {
        assert.equal(result.status,'review');
        assert.equal(attempt.execution.phase,'settled');
        assert.equal(await f.exists('dispatched'),true);
        assert.equal(result.events.filter(event=>event.event==='attempt.dispatching').length,1);
      } else {
        assert.equal(result.status,'failed');
        assert.equal(attempt.execution.phase,'claimed');
        assert.equal(await f.exists('dispatched'),false);
        assert.equal(result.events.some(event=>event.event==='attempt.dispatching'),false);
      }
      assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC_GUARD_CANARY/);
      assert.doesNotMatch(JSON.stringify(await f.json(f.path+'/receipt')),/SYNTHETIC_GUARD_CANARY/);
    });
  }
});

test('the host guard holds missing, changed and ambiguous OpenCode task bindings',{timeout:30000},async t=>{
  for(const mode of ['valid','missing','changed','ambiguous']) {
    await t.test(mode,{timeout:10000},async t=>{
      const f=await contextGuardFixture(t,{openCodeMode:mode});
      await f.waitFor('ready-read');await f.release('release-read');
      await f.waitFor('ready-dispatch');await f.release('release-dispatch');
      if(mode==='valid') {await f.waitFor('dispatched');await f.release('release-settle');}
      await f.waitFor('adapter-done');
      const result=await f.settled();
      assert.equal(result.status,mode==='valid'?'review':'failed');
      assert.equal(result.attempts[0].execution.phase,mode==='valid'?'settled':'claimed');
      assert.equal(await f.exists('dispatched'),mode==='valid');
      assert.equal(result.events.filter(event=>event.event==='attempt.dispatching').length,mode==='valid'?1:0);
      assert.doesNotMatch(JSON.stringify(result),/SYNTHETIC_GUARD_CANARY/);
      assert.doesNotMatch(JSON.stringify(await f.json(f.path+'/receipt')),/SYNTHETIC_GUARD_CANARY/);
    });
  }
});

test('OpenCode rechecks context after asynchronous preparation and before starting the child',async()=>{
  let lastHomePrepared=false,spawned=false,closed=false;
  const adapter=createOpenCode({executablePath:process.execPath,io:{writeFile:async()=>{},
    async mkdir(path){if(path.endsWith('XDG_STATE_HOME'))lastHomePrepared=true;}},
    spawnProcess(){spawned=true;throw Error('Should not spawn');},
    brokerFactory:async()=>({endpoint:'http://127.0.0.1:1',token:'synthetic',close(){closed=true;}})});
  await assert.rejects(adapter.run({kind:'change',source:'synthetic',model:'fixture'},{
    attemptId:'synthetic',signal:AbortSignal.timeout(1000),readReviewedContext(){
      assert.equal(lastHomePrepared,true);throw Error('Review the selected context again.');
    },
  }),/Review the selected context again/);
  assert.equal(spawned,false);assert.equal(closed,true);
});
