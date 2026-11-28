import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {resolve} from 'node:path';
import {createNativeSubscriptionHost} from './native-subscription-host.mjs';
import {codexSubscriptionScopeDigest} from './native-subscription-dispatch.mjs';

// This fake child never starts a process or contacts an account.
const now = 1_795_891_200_000;
const quota = {rateLimits:{limitId:'codex',
  primary:{windowDurationMins:300,usedPercent:10,resetsAt:now/1000+3600},
  secondary:{windowDurationMins:10080,usedPercent:20,resetsAt:now/1000+86400}}};
const signal = ()=>new AbortController().signal;
const task = {kind:'change',request:'Revise.',source:'before',filename:'example.txt',expected:'after'};
const model = 'example-model';
const answer = JSON.stringify({summary:'Synthetic change',content:'after'});
const paths = {cwd:resolve('fixture-cwd'),tempDir:resolve('fixture-temp'),codexPath:resolve('fixture-codex')};

function fakeProcessFactory(options={}) {
  const launches = [], calls = [], children = [];
  let address = 'account-canary@example.invalid';
  function spawnImpl(executable,args,config) {
    launches.push({executable,args,config});
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.killCount = 0;
    let reads = 0;
    const emit = msg=>child.stdout.write(JSON.stringify(msg)+'\n');
    child.stdin.on('data',chunk=>{
      const request = JSON.parse(chunk.toString());
      calls.push(request);
      if (!request.id) return;
      if (request.method === options.stallAt) return;
      if (request.method === 'initialize' && options.oversized) {
        queueMicrotask(()=>child.stdout.write('x'.repeat(270_000)+'\n'));
        return;
      }
      let result;
      if (request.method === 'initialize') result = {};
      else if (request.method === 'account/read') {
        reads++;
        result = options.login && reads === 1 ? {account:null,requiresOpenaiAuth:true} :
          {account:{type:options.type ?? 'chatgpt',email:address,planType:'fixture'},requiresOpenaiAuth:true};
      } else if (request.method === 'account/rateLimits/read') result = quota;
      else if (request.method === 'model/list') result = {data:[{model,isDefault:true,hidden:false}],nextCursor:null};
      else if (request.method === 'thread/start') result = {model,modelProvider:'openai',cwd:paths.cwd,
        sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'on-request',
        thread:{id:'thread_1',modelProvider:'openai',ephemeral:true}};
      else if (request.method === 'turn/start') result = {turn:{id:'turn_1',status:'inProgress'}};
      else if (request.method === 'turn/interrupt') result = {};
      else if (request.method === 'account/login/start') {
        result = {type:'chatgpt',loginId:'login_1',authUrl:'https://auth.openai.com/authorize?secret=canary'};
      } else throw Error('Unexpected fixture request');
      queueMicrotask(()=>{
        emit({id:request.id,result});
        if (request.method === 'account/login/start')
          emit({method:'account/login/completed',params:{loginId:'login_1',success:true,error:null}});
        if (request.method === 'turn/start') {
          const params = {threadId:'thread_1',turnId:'turn_1'};
          emit({method:'item/agentMessage/delta',params:{...params,itemId:'item_1',delta:answer}});
          emit({method:'item/completed',params:{...params,item:{id:'item_1',type:'agentMessage',phase:'final_answer',text:answer}}});
          emit({method:'turn/completed',params:{threadId:'thread_1',turn:{id:'turn_1',status:'completed'}}});
        }
      });
    });
    child.kill = ()=>{
      child.killCount++;
      queueMicrotask(()=>{
        if (options.noClose) return;
        if (!options.noExit) child.emit('exit',null,'SIGKILL');
        child.emit('close',null,'SIGKILL');
      });
      return true;
    };
    children.push(child);
    return child;
  }
  return {launches,calls,children,spawnImpl,setAddress:value=>{address=value;}};
}

function host(fake,extra={}) {
  return createNativeSubscriptionHost({...paths,spawnImpl:fake.spawnImpl,clock:()=>now,
    operationTimeoutMs:1000,teardownTimeoutMs:25,...extra});
}

test('construction does not launch a process and validates explicit paths', () => {
  const fake = fakeProcessFactory();
  host(fake);
  assert.equal(fake.launches.length,0);
  assert.throws(()=>createNativeSubscriptionHost({cwd:'relative',tempDir:'relative',codexPath:'relative'}),TypeError);
});

test('persistent binding survives a new empty session directory and detects a different account', async () => {
  const key=Buffer.alloc(32,7), context=resolve('fixture-runtime');
  const firstFake=fakeProcessFactory(),secondFake=fakeProcessFactory();
  const first=host(firstFake,{cwd:resolve(context,'session-1'),accountBindingContext:context,accountBindingKey:key});
  const second=host(secondFake,{cwd:resolve(context,'session-2'),accountBindingContext:context,accountBindingKey:key});
  const firstRead=await first.probe({signal:signal()}),secondRead=await second.probe({signal:signal()});
  assert.equal(firstRead.accountBinding,secondRead.accountBinding);
  assert.notEqual(firstFake.launches[0].config.cwd,secondFake.launches[0].config.cwd);
  secondFake.setAddress('other@example.invalid');
  assert.notEqual((await second.probe({signal:signal()})).accountBinding,firstRead.accountBinding);
});

test('the host launches only its exact hidden child with an allowlisted environment', async () => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'synthetic-key-canary';
  try {
    const fake = fakeProcessFactory();
    const adapter = host(fake);
    const result = await adapter.probe({signal:signal()});
    assert.equal(result.status,'ready');
    assert.equal(result.teardown,'process-exit-verified');
    assert.equal(result.descendantTeardown,'unverified');
    assert.equal(fake.children[0].killCount,1);
    const launch = fake.launches[0];
    assert.equal(launch.executable,paths.codexPath);
    assert.deepEqual(launch.args,['-c','features.shell_tool=false','app-server','--listen','stdio://']);
    assert.equal(launch.config.cwd,paths.cwd);
    assert.equal(launch.config.windowsHide,true);
    assert.equal(launch.config.shell,false);
    assert.deepEqual(launch.config.stdio,['pipe','pipe','ignore']);
    assert.equal(launch.config.env.TEMP,paths.tempDir);
    assert.equal(launch.config.env.OPENAI_API_KEY,undefined);
    assert.doesNotMatch(JSON.stringify(result),/account-canary|synthetic-key-canary/);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test('binding is opaque, stable for the host, and changes with the returned identity', async () => {
  const fake = fakeProcessFactory();
  const adapter = host(fake);
  const one = await adapter.probe({signal:signal()});
  const two = await adapter.probe({signal:signal()});
  assert.match(one.accountBinding,/^[a-f0-9]{64}$/);
  assert.equal(one.accountBinding,two.accountBinding);
  fake.setAddress('other@example.invalid');
  const other = await adapter.probe({signal:signal()});
  assert.notEqual(other.accountBinding,one.accountBinding);
  const separate = await host(fake).probe({signal:signal()});
  assert.notEqual(separate.accountBinding,other.accountBinding);
  assert.doesNotMatch(JSON.stringify(other),/other@example/);
});

test('login keeps the process alive through the user handoff and does not return the URL', async () => {
  const fake = fakeProcessFactory({login:true});
  let handedOff = false;
  const adapter = host(fake,{openLogin:async ({authUrl})=>{
    assert.match(authUrl,/^https:\/\/auth\.openai\.com\//);
    assert.equal(fake.children[0].killCount,0);
    handedOff = true;
  }});
  const result = await adapter.startLogin({signal:signal()});
  assert.equal(handedOff,true);
  assert.equal(result.status,'ready');
  assert.equal(fake.children[0].killCount,1);
  assert.doesNotMatch(JSON.stringify(result),/authorize|secret|canary|example\.invalid/);
});

test('API-key authentication is refused without quota or login calls', async () => {
  const fake = fakeProcessFactory({type:'apiKey'});
  let opened=false;
  const adapter = host(fake,{openLogin:async()=>{opened=true; throw Error('Unexpected login handoff');}});
  assert.equal((await adapter.probe({signal:signal()})).reason,'unsupported-account');
  assert.equal((await adapter.startLogin({signal:signal()})).reason,'unsupported-account');
  assert.equal(fake.calls.some(call=>['account/rateLimits/read','account/login/start'].includes(call.method)),false);
  assert.equal(opened,false);
});

test('a matching approval dispatches through the owned process and account changes are held', async () => {
  const fake = fakeProcessFactory();
  const adapter = host(fake);
  const account = await adapter.probe({signal:signal()});
  const approval = {approved:true,scopeDigest:codexSubscriptionScopeDigest(task,model),
    accountBinding:account.accountBinding};
  const result = await adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval});
  assert.equal(result.status,'settled');
  assert.deepEqual(result.artifact,{summary:'Synthetic change',content:'after'});
  assert.equal(result.accountBinding,account.accountBinding);
  assert.equal(result.dispatchAttempted,true);
  const another = await adapter.run(task,{signal:signal(),model,attemptId:'attempt-2',approval});
  assert.equal(another.status,'settled');
  assert.equal((await adapter.run(task,{signal:signal(),model,attemptId:'attempt-1',approval})).reason,'attempt-already-used');
  assert.equal(fake.calls.filter(call=>call.method==='turn/start').length,2);
  const changedFake = fakeProcessFactory();
  const changedAdapter = host(changedFake);
  const before = await changedAdapter.probe({signal:signal()});
  changedFake.setAddress('changed@example.invalid');
  const changed = await changedAdapter.run(task,{signal:signal(),model,attemptId:'attempt-1',
    approval:{...approval,accountBinding:before.accountBinding}});
  assert.equal(changed.reason,'account-changed');
  assert.equal(changedFake.calls.some(call=>call.method==='turn/start'),false);
});

test('oversized native messages and a stalled child fail closed', async () => {
  const oversized = fakeProcessFactory({oversized:true});
  const result = await host(oversized).probe({signal:signal()});
  assert.equal(result.reason,'protocol');
  assert.equal(result.teardown,'process-exit-verified');
  const stalled = fakeProcessFactory({stallAt:'initialize'});
  const adapter = host(stalled,{operationTimeoutMs:20});
  const keepAlive = setTimeout(()=>{},100);
  try {
    const timeout = await adapter.probe({signal:signal()});
    assert.equal(timeout.reason,'timeout');
    assert.equal(timeout.teardown,'process-exit-verified');
    assert.equal(stalled.children[0].killCount,1);
  } finally { clearTimeout(keepAlive); }
});

test('close without observed exit is not claimed as verified and blocks another launch', async () => {
  const fake = fakeProcessFactory({noExit:true});
  const adapter = host(fake);
  const result = await adapter.probe({signal:signal()});
  assert.equal(result.reason,'teardown-unverified');
  assert.equal(result.teardown,'unverified');
  assert.equal((await adapter.probe({signal:signal()})).reason,'teardown-unverified');
  assert.equal(fake.launches.length,1);
});

test('a child that never reports close times out and blocks another launch', async () => {
  const fake = fakeProcessFactory({noClose:true});
  const adapter = host(fake);
  const keepAlive = setTimeout(()=>{},100);
  try {
    const result = await adapter.probe({signal:signal()});
    assert.equal(result.reason,'teardown-unverified');
    assert.equal((await adapter.probe({signal:signal()})).reason,'teardown-unverified');
    assert.equal(fake.launches.length,1);
  } finally { clearTimeout(keepAlive); }
});
