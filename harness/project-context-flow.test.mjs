import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {approvedPrompt,createOpenCode} from './opencode.mjs';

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
  const task={kind:'brief',request:'Synthetic brief request'};
  const text='Approved synthetic content\nQuoted "value"';
  const cited={instructions:'Required structured brief format'};
  const basic=approvedPrompt(task,cited),reviewed=approvedPrompt(task,cited,text);
  assert.ok(reviewed.startsWith(cited.instructions));
  assert.doesNotMatch(basic,/reviewedProjectContext/);
  assert.ok(reviewed.startsWith(basic));
  assert.deepEqual(JSON.parse(reviewed.split('\n').at(-1)),{reviewedProjectContext:text});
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
