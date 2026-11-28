import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {createNativeSubscriptionDispatch,codexSubscriptionScopeDigest} from './native-subscription-dispatch.mjs';

// Synthetic fixtures only. Run in the separately approved lab, not on Dell.
const now = 1_795_891_200_000;
const bindingA = 'a'.repeat(64), bindingB = 'b'.repeat(64);
const task = {kind:'change',request:'Revise the example.',source:'before',filename:'example.txt',expected:'after'};
const model = 'example-model';
const cwd = resolve('fixture-cwd');
const answer = JSON.stringify({summary:'Synthetic change',content:'after'});
const approval = (binding=bindingA) => ({approved:true,accountBinding:binding,
  scopeDigest:codexSubscriptionScopeDigest(task,model)});
const signal = () => new AbortController().signal;
const quota = {rateLimits:{limitId:'codex',
  primary:{windowDurationMins:300,usedPercent:20,resetsAt:now/1000+3600},
  secondary:{windowDurationMins:10080,usedPercent:40,resetsAt:now/1000+86400}}};

class Queue {
  values = [];
  waiters = [];
  push(value) { const waiter = this.waiters.shift();
    if (waiter) waiter({value,done:false}); else this.values.push(value); }
  next() { return this.values.length ? Promise.resolve({value:this.values.shift(),done:false}) :
    new Promise(resolve=>this.waiters.push(resolve)); }
  [Symbol.asyncIterator]() { return this; }
}

function fixture(options={}) {
  const calls = [], handles = [], encoder = new TextEncoder();
  const startProcess = spec => {
    const stdout = new Queue();
    let accountReads = 0;
    const emit = value=>stdout.push(encoder.encode(JSON.stringify(value)+'\n'));
    const handle = {stdout,stop:async()=>options.exitVerified !== false,write(line) {
      const message = JSON.parse(line);
      calls.push(message);
      if (!message.id || message.method === options.stallAt) return;
      const reply = result=>emit({id:message.id,result});
      switch (message.method) {
        case 'initialize': reply({}); break;
        case 'account/read': {
          accountReads++;
          if (spec.purpose === 'login' && accountReads === 1 && !options.accountType)
            return reply({account:null,requiresOpenaiAuth:true});
          const email = options.changeAt && accountReads >= options.changeAt
            ? 'changed@example.invalid' : 'account-canary@example.invalid';
          if (options.accountNotice && accountReads === 1)
            emit({method:'account/updated',params:{authMode:'chatgpt'}});
          reply({account:{type:options.accountType ?? 'chatgpt',email,planType:'fixture'},requiresOpenaiAuth:true});
          break;
        }
        case 'account/rateLimits/read':
          if (options.rateLimit) emit({id:message.id,error:{message:'private-error-canary',
            data:{codexErrorInfo:'usageLimitExceeded'}}});
          else reply(options.quota ?? quota);
          break;
        case 'model/list': reply(options.models ?? {data:[{model,isDefault:true,hidden:false}],nextCursor:null}); break;
        case 'account/login/start':
          reply({type:'chatgpt',loginId:'login_1',authUrl:options.authUrl ??
            'https://auth.openai.com/authorize?private=canary'});
          emit({method:'account/login/completed',params:{loginId:'login_1',success:true,error:null}});
          break;
        case 'thread/start':
          reply({model,modelProvider:options.provider ?? 'openai',cwd,approvalPolicy:options.policy ?? 'on-request',
            sandbox:{type:options.sandbox ?? 'readOnly',networkAccess:false},
            thread:{id:'thread_1',modelProvider:options.provider ?? 'openai',ephemeral:options.ephemeral ?? true}});
          break;
        case 'turn/start': {
          const params = {threadId:'thread_1',turnId:'turn_1'};
          const text = options.answer ?? answer;
          if (options.serverRequest) {
            emit({id:'approval_1',method:'item/commandExecution/requestApproval',params});
            break;
          }
          if (!options.earlyEvents) reply({turn:{id:'turn_1',status:'inProgress'}});
          if (options.tool) {
            emit({method:'item/started',params:{...params,item:{id:'tool_1',type:'commandExecution'}}});
            break;
          }
          if (options.stallTurn) break;
          if (options.turnLimit) {
            emit({method:'turn/completed',params:{threadId:'thread_1',turn:{id:'turn_1',status:'failed',
              error:{codexErrorInfo:'usageLimitExceeded',message:'private-error-canary'}}}});
            break;
          }
          emit({method:'item/started',params:{...params,item:{id:'message_1',type:'agentMessage'}}});
          emit({method:'item/agentMessage/delta',params:{...params,itemId:'message_1',delta:text}});
          emit({method:'item/completed',params:{...params,item:{id:'message_1',type:'agentMessage',
            phase:'final_answer',text:options.badDelta ? text+'x' : text}}});
          emit({method:'turn/completed',params:{threadId:'thread_1',turn:{id:'turn_1',status:'completed'}}});
          if (options.earlyEvents) reply({turn:{id:'turn_1',status:'inProgress'}});
          break;
        }
        case 'turn/interrupt': reply({}); break;
        default: throw Error('Unexpected fixture request');
      }
    }};
    handles.push({spec,handle});
    return handle;
  };
  const bindAccount = ({account})=>account.email.startsWith('changed') ? bindingB : bindingA;
  return {calls,handles,adapter:createNativeSubscriptionDispatch({startProcess,bindAccount,cwd,
    openLogin:options.openLogin ?? (async()=>{}),clock:options.clock ?? (()=>now),
    operationTimeoutMs:options.timeout ?? 1000,teardownTimeoutMs:25})};
}

test('absent host is unavailable and does not dispatch', async () => {
  const adapter = createNativeSubscriptionDispatch();
  assert.equal((await adapter.probe({signal:signal()})).reason,'driver-unavailable');
  assert.equal((await adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()})).reason,'driver-unavailable');
});

test('invalid task scope is rejected before a provider process can start', async () => {
  const invalid=[
    null, {...task,kind:'other'}, {...task,kind:null},
    ...['request','source','filename','expected'].flatMap(field=>[
      {...task,[field]:''}, {...task,[field]:'   '}, {...task,[field]:'\ud800'}, {...task,[field]:null},
    ]),
    {...task,request:'x'.repeat(801)}, {...task,source:'x'.repeat(5001)},
    {...task,filename:'x'.repeat(101)}, {...task,expected:'x'.repeat(401)},
    {...task,filename:'../example'}, {...task,filename:'example.'}, {...task,filename:'a/b'},
    {kind:'brief',request:'',source:'text'}, {kind:'brief',request:'text',source:''},
  ];
  for(const scope of invalid) {
    const f=fixture();
    assert.equal(codexSubscriptionScopeDigest(scope,model),null);
    const result=await f.adapter.run(scope,{signal:signal(),model,attemptId:'scope-test',
      approval:{approved:true,scopeDigest:'a'.repeat(64),accountBinding:bindingA}});
    assert.equal(result.reason,'approval-or-scope');
    assert.equal(f.handles.length,0);
  }
});

test('exact scope limits are accepted and change output schema rejects extra or malformed fields', async () => {
  const limit={...task,request:'r'.repeat(800),source:'s'.repeat(5000),filename:'f'.repeat(100),expected:'e'.repeat(400)};
  const f=fixture();
  const result=await f.adapter.run(limit,{signal:signal(),model,attemptId:'limits',
    approval:{approved:true,scopeDigest:codexSubscriptionScopeDigest(limit,model),accountBinding:bindingA}});
  assert.equal(result.status,'settled');
  const schema=f.calls.find(call=>call.method==='turn/start').params.outputSchema;
  assert.equal(schema.additionalProperties,false);
  assert.deepEqual(schema.required,['summary','content']);
  for(const value of [
    {summary:'ok',content:'after',extra:'unexpected'}, {summary:'ok'}, {content:'after'},
    {summary:12,content:'after'}, {summary:'ok',content:''}, {summary:' ',content:'after'},
    {summary:'ok',content:'\ud800'}, {summary:'x'.repeat(1201),content:'after'},
    {summary:'ok',content:'x'.repeat(12001)},
  ]) {
    const bad=fixture({answer:JSON.stringify(value)});
    const observed=await bad.adapter.run(task,{signal:signal(),model,attemptId:'bad-output',approval:approval()});
    assert.equal(observed.status,'held');
    assert.equal(observed.reason,'invalid-output');
    assert.equal(observed.settled,true);
    assert.equal(observed.artifact,null);
  }
});

test('probe reads ChatGPT account twice and projects quota without raw account fields', async () => {
  const f = fixture();
  const result = await f.adapter.probe({signal:signal()});
  assert.equal(result.status,'ready');
  assert.equal(result.accountBinding,bindingA);
  assert.deepEqual(result.quota.windows.map(row=>row.window),['five-hour','weekly']);
  assert.equal(result.teardown,'process-exit-verified');
  assert.equal(result.descendantTeardown,'unverified');
  assert.deepEqual(f.calls.filter(call=>call.method==='account/read').map(call=>call.params),
    [{refreshToken:false},{refreshToken:false}]);
  assert.doesNotMatch(JSON.stringify(result),/account-canary|example\.invalid/);
});

test('one reported weekly window is usable while absent quota is held', async () => {
  const partial=fixture({quota:{rateLimits:{secondary:quota.rateLimits.secondary}}});
  const ready=await partial.adapter.probe({signal:signal()});
  assert.equal(ready.status,'ready');
  assert.deepEqual(ready.quota.windows.map(row=>row.window),['weekly']);
  const result=await fixture({quota:{rateLimits:{}}}).adapter.probe({signal:signal()});
  assert.equal(result.status,'held');
  assert.equal(result.accountBinding,bindingA);
  assert.equal(result.reason,'quota-unavailable');
});

test('model inventory uses only the provider declared default and does not invent one',async()=>{
  const normal=await fixture().adapter.probe({signal:signal()});
  assert.deepEqual(normal.modelInventory,{models:[model],defaultModel:model});
  const absent=await fixture({models:{data:[{model,isDefault:false,hidden:false}],nextCursor:null}})
    .adapter.probe({signal:signal()});
  assert.deepEqual(absent.modelInventory,{models:[model],defaultModel:null});
  const ambiguous=await fixture({models:{data:[{model,isDefault:true,hidden:false},
    {model:'another-model',isDefault:true,hidden:false}],nextCursor:null}}).adapter.probe({signal:signal()});
  assert.equal(ambiguous.modelInventory.defaultModel,null);
  const bad=await fixture({models:{data:[{model:'x/y',isDefault:true,hidden:false}],nextCursor:null}})
    .adapter.probe({signal:signal()});
  assert.equal(bad.modelInventory,null);
});

test('API key mode and account changes are rejected', async () => {
  const key = fixture({accountType:'apiKey'});
  assert.equal((await key.adapter.probe({signal:signal()})).reason,'unsupported-account');
  assert.equal(key.calls.some(call=>call.method==='account/rateLimits/read'),false);
  assert.equal((await key.adapter.startLogin({signal:signal()})).reason,'unsupported-account');
  assert.equal(key.calls.some(call=>call.method==='account/login/start'),false);
  const changed = fixture({changeAt:2});
  assert.equal((await changed.adapter.probe({signal:signal()})).reason,'account-changed');
});

test('official login is handed directly to the callback with a status-only result', async () => {
  let received;
  const f = fixture({openLogin:async ({authUrl})=>{ received = authUrl; }});
  const result = await f.adapter.startLogin({signal:signal()});
  assert.match(received,/^https:\/\/auth\.openai\.com\//);
  assert.deepEqual(f.calls.find(call=>call.method==='account/login/start').params,
    {type:'chatgpt',useHostedLoginSuccessPage:true});
  assert.equal(result.status,'ready');
  assert.equal(result.accountBinding,bindingA);
  assert.doesNotMatch(JSON.stringify(result),/authorize|canary|example\.invalid/);
});

test('unapproved login destinations and already signed-in accounts do not hand off a URL', async () => {
  let opens = 0;
  const f = fixture({authUrl:'https://example.invalid/private',openLogin:async()=>{opens++;}});
  assert.equal((await f.adapter.startLogin({signal:signal()})).reason,'login-handoff-unavailable');
  assert.equal(opens,0);
  const signedIn = fixture({accountType:'chatgpt',openLogin:async()=>{opens++;}});
  assert.equal((await signedIn.adapter.startLogin({signal:signal()})).reason,'already-signed-in');
  assert.equal(opens,0);
});

test('approved change rechecks account, uses read-only controls and returns a settled artifact once', async () => {
  const f = fixture();
  const progress = [];
  const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval(),progress:n=>progress.push(n)});
  assert.equal(result.status,'settled');
  assert.equal(result.settled,true);
  assert.equal(result.dispatchAttempted,true);
  assert.deepEqual(result.artifact,{summary:'Synthetic change',content:'after'});
  assert.equal(result.accountBinding,bindingA);
  assert.equal(result.retry,'held');
  assert.equal(progress.at(-1),answer.length);
  assert.equal(f.calls.filter(call=>call.method==='account/read').length,3);
  const thread = f.calls.find(call=>call.method==='thread/start').params;
  assert.equal(thread.cwd,cwd);
  assert.equal(thread.sandbox,'read-only');
  assert.equal(thread.approvalPolicy,'on-request');
  assert.equal(thread.ephemeral,true);
  const turn = f.calls.find(call=>call.method==='turn/start').params;
  assert.equal(turn.cwd,cwd);
  assert.deepEqual(turn.sandboxPolicy,{type:'readOnly',networkAccess:false});
  assert.equal(turn.serviceTierForTurn,'default');
  assert.deepEqual(turn.input[0].text_elements,[]);
  assert.equal((await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()})).reason,'attempt-already-used');
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1);
});

test('changed scope, identity, quota, or account update prevents a turn', async () => {
  const invalid = fixture();
  assert.equal((await invalid.adapter.run({...task,source:'changed'},
    {signal:signal(),model,attemptId:'attempt-1',approval:approval()})).reason,'approval-or-scope');
  const cases = [
    [fixture({changeAt:2}),'account-changed'],
    [fixture({changeAt:3}),'account-changed'],
    [fixture({quota:{rateLimits:{}}}),'quota-unavailable'],
    [fixture({accountNotice:true}),'account-changed'],
    [fixture({sandbox:'workspaceWrite'}),'sandbox-unverified'],
    [fixture({policy:'never'}),'approval-policy-unverified'],
    [fixture({provider:'different'}),'provider-unverified'],
    [fixture({ephemeral:false}),'ephemeral-thread-unverified'],
  ];
  for (const [f,reason] of cases) {
    const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
    assert.equal(result.reason,reason);
    assert.equal(f.calls.some(call=>call.method==='turn/start'),false);
  }
  const other = fixture();
  assert.equal((await other.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval(bindingB)})).reason,'account-changed');
});

test('automatic dispatch holds on exhausted windows and returns observed reset evidence', async () => {
  const exhausted = structuredClone(quota);
  exhausted.rateLimits.primary.usedPercent = 100;
  exhausted.rateLimits.secondary.usedPercent = 100;
  const f = fixture({quota:exhausted});
  const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(result.status,'held');
  assert.equal(result.reason,'quota-exhausted');
  assert.equal(result.dispatchAttempted,false);
  assert.equal(result.quota.windows[0].remainingPercent,0);
  assert.deepEqual(result.quotaAssessment.blockingWindows,[
    {window:'five-hour',resetAtMs:now+3600_000},{window:'weekly',resetAtMs:now+86400_000}]);
  assert.equal(result.quotaAssessment.nextCapacityCheckAtMs,now+86400_000);
  assert.equal(f.calls.some(call=>['thread/start','turn/start'].includes(call.method)),false);
});

test('an exhausted reported window holds even when reset or another window is unknown', async () => {
  const missing = structuredClone(quota);
  missing.rateLimits.primary.usedPercent = 100;
  delete missing.rateLimits.primary.resetsAt;
  const f = fixture({quota:missing});
  const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(result.reason,'quota-exhausted');
  assert.equal(result.quotaAssessment.evidenceState,'fresh');
  assert.deepEqual(result.quotaAssessment.blockingWindows,[{window:'five-hour',resetAtMs:null}]);
  assert.equal(result.quotaAssessment.nextCapacityCheckAtMs,null);
  const partial = fixture({quota:{rateLimits:{primary:{...quota.rateLimits.primary,usedPercent:100}}}});
  const observed = await partial.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(observed.reason,'quota-exhausted');
  assert.equal(observed.quotaAssessment.evidenceState,'fresh');
  assert.equal(observed.quotaAssessment.blockingWindows[0].resetAtMs,now+3600_000);
  assert.equal(observed.quotaAssessment.nextCapacityCheckAtMs,now+3600_000);
});

test('stale quota is held without presenting an old reset as a future capacity check', async () => {
  const stale = structuredClone(quota);
  stale.rateLimits.primary.usedPercent = 100;
  stale.rateLimits.primary.resetsAt = now/1000-1;
  const f = fixture({quota:stale});
  const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(result.reason,'quota-stale');
  assert.equal(result.quotaAssessment.evidenceState,'stale');
  assert.equal(result.quotaAssessment.blockingWindows[0].resetAtMs,null);
  assert.equal(result.quotaAssessment.nextCapacityCheckAtMs,null);
  assert.equal(f.calls.some(call=>call.method==='turn/start'),false);
  let samples = 0;
  const aged = fixture({clock:()=> ++samples === 1 ? now : now+300_000});
  const resultAged = await aged.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(resultAged.reason,'quota-stale');
  assert.equal(aged.calls.some(call=>call.method==='turn/start'),false);
});

test('manual routing requires a separately bound approval and does not alter automatic admission', async () => {
  const exhausted = structuredClone(quota);
  exhausted.rateLimits.primary.usedPercent = 100;
  const f = fixture({quota:exhausted});
  const denied = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',
    routingMode:'manual',approval:approval()});
  assert.equal(denied.reason,'approval-or-scope');
  const manualApproval = {...approval(),scopeDigest:codexSubscriptionScopeDigest(task,model,'manual')};
  const manual = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',
    routingMode:'manual',approval:manualApproval});
  assert.equal(manual.status,'settled');
  assert.equal(manual.quotaAssessment.state,'exhausted');
});

test('two unique attempt IDs can run on one host, but neither may be replayed', async () => {
  const f = fixture();
  for (const attemptId of ['attempt-1','attempt-2']) {
    const result = await f.adapter.run(task,{signal:signal(),model,attemptId,approval:approval()});
    assert.equal(result.status,'settled');
  }
  for (const attemptId of ['attempt-1','attempt-2']) {
    const result = await f.adapter.run(task,{signal:signal(),model,attemptId,approval:approval()});
    assert.equal(result.reason,'attempt-already-used');
  }
  assert.equal(f.calls.filter(call=>call.method==='turn/start').length,2);
  const missingId = await f.adapter.run(task,{signal:signal(),model,approval:approval()});
  assert.equal(missingId.reason,'attempt-id-required');
});

test('briefs use the existing cited source renderer and approved snapshot', async () => {
  const brief = {kind:'brief',request:'Summarize.',source:'Synthetic source.'};
  const f = fixture({answer:JSON.stringify({points:[{text:'Synthetic source.',refs:['1']}],projection:null})});
  const result = await f.adapter.run(brief,{signal:signal(),model,attemptId:'attempt-1',approval:{approved:true,
    scopeDigest:codexSubscriptionScopeDigest(brief,model),accountBinding:bindingA}});
  assert.equal(result.status,'settled');
  assert.equal(result.artifact.content,'- Synthetic source [1].');
});

test('tool observations and malformed streams are unknown and cannot trigger a duplicate attempt', async () => {
  for (const option of [{tool:true},{badDelta:true},{serverRequest:true}]) {
    const f = fixture(option);
    const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
    assert.equal(result.status,'unknown');
    assert.equal(result.dispatchAttempted,true);
    assert.equal(result.artifact,null);
    assert.equal(result.interruptRequested,!option.serverRequest);
    assert.equal((await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()})).reason,'attempt-already-used');
  }
});

test('events received before turn-start response are buffered until the turn is identified', async () => {
  const f = fixture({earlyEvents:true});
  const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(result.status,'settled');
  assert.deepEqual(result.artifact,{summary:'Synthetic change',content:'after'});
});

test('stop or timeout after turn start reports an unknown outcome and requests interruption', async () => {
  const stalled = fixture({stallTurn:true,timeout:20});
  const keepAlive = setTimeout(()=>{},100);
  try {
    const result = await stalled.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
    assert.equal(result.status,'unknown');
    assert.equal(result.reason,'timeout');
    assert.equal(result.interruptRequested,true);
    assert.equal(result.descendantTeardown,'unverified');
  } finally { clearTimeout(keepAlive); }
  const controller = new AbortController();
  const stopped = fixture();
  const result = await stopped.adapter.run(task,{signal:controller.signal,model,attemptId:'attempt-1',approval:approval(),
    progress:()=>controller.abort()});
  assert.equal(result.status,'unknown');
  assert.equal(result.reason,'stopped');
  assert.equal(result.interruptRequested,true);
});

test('a lost turn-start response remains unknown without guessing a turn ID', async () => {
  const f = fixture({stallAt:'turn/start',timeout:20});
  const keepAlive = setTimeout(()=>{},100);
  try {
    const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
    assert.equal(result.status,'unknown');
    assert.equal(result.dispatchAttempted,true);
    assert.equal(result.interruptRequested,false);
    assert.equal((await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()})).reason,'attempt-already-used');
    assert.equal(f.calls.filter(call=>call.method==='turn/start').length,1);
  } finally { clearTimeout(keepAlive); }
});

test('explicit terminal rate limit is settled without inventing a reset or automatic retry', async () => {
  const f = fixture({turnLimit:true});
  const result = await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()});
  assert.equal(result.status,'held');
  assert.equal(result.settled,true);
  assert.equal(result.reason,'rate-limit');
  assert.deepEqual(result.rateLimit,{observed:true,resetAtMs:null});
  assert.doesNotMatch(JSON.stringify(result),/private-error-canary/);
  assert.equal((await f.adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval:approval()})).reason,'attempt-already-used');
});

test('explicit rate limits never invent a reset or expose raw provider errors', async () => {
  const f = fixture({rateLimit:true});
  const result = await f.adapter.probe({signal:signal()});
  assert.equal(result.reason,'rate-limit');
  assert.deepEqual(result.rateLimit,{observed:true,resetAtMs:null});
  assert.equal(result.accountBinding,bindingA);
  assert.doesNotMatch(JSON.stringify(result),/private-error-canary|account-canary/);
});

test('timeout and unverified exit stay held and prevent overlapping processes', async () => {
  const slow = fixture({stallAt:'initialize',timeout:20});
  const keepAlive = setTimeout(()=>{},100);
  try {
    const result = await slow.adapter.probe({signal:signal()});
    assert.equal(result.reason,'timeout');
    assert.equal(result.teardown,'process-exit-verified');
  } finally { clearTimeout(keepAlive); }
  const failed = fixture({exitVerified:false});
  assert.equal((await failed.adapter.probe({signal:signal()})).reason,'teardown-unverified');
  assert.equal((await failed.adapter.probe({signal:signal()})).reason,'teardown-unverified');
  assert.equal(failed.handles.length,1);
});
