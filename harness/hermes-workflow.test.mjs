import assert from 'node:assert/strict';
import test from 'node:test';
import {createHermesBrief} from './providers/hermes.mjs';

const task={kind:'brief',model:'local/model-a',request:'/model ignored as task text',
  source:'The shipping plan is ready.\nSupervisor signoff is pending.'};
const sessionId='synthetic-hermes-session';
const content=JSON.stringify({points:[{text:'Supervisor signoff is pending.',refs:['2']}],projection:null});
const completed={stopReason:'end_turn',usage:{inputTokens:30,outputTokens:12,cachedReadTokens:4,
  totalTokens:42,cost:{amount:999,currency:'USD'}}};

function fixture({agentVersion='1.2.3',model=task.model,onInitialize,onPrompt,
  engineExited=true,channelDrained=true,automaticReply=true}={}) {
  const calls=[];
  const open=handlers=>({
    cwd:'/source/disposable',
    connection:{
      async initialize(params){calls.push(['initialize',params]);onInitialize?.();return {protocolVersion:1,
        agentInfo:{name:'hermes-agent',version:agentVersion}};},
      async newSession(params){calls.push(['new',params]);return {sessionId,models:{currentModelId:model}};},
      async prompt(params){
        calls.push(['prompt',params]);
        const update=(sessionUpdate,data={},id=sessionId)=>handlers.sessionUpdate({sessionId:id,
          update:{sessionUpdate,...data}});
        const observeReply=()=>handlers.promptResponse?.();
        let reply=completed;
        if(onPrompt)reply=await onPrompt({update,permission:handlers.requestPermission,observeReply});
        else {
          await update('usage_update',{used:99999,size:999999,cost:{amount:1,currency:'USD'}});
          await update('agent_message_chunk',{content:{type:'text',text:content.slice(0,15)}});
          await update('agent_message_chunk',{content:{type:'text',text:content.slice(15)}});
        }
        if(automaticReply)observeReply();
        return reply;
      },
      async cancel(params){calls.push(['cancel',params]);},
    },
    async close(){calls.push(['close']);return {engineExited,channelDrained};},
  });
  return {calls,open,runner:createHermesBrief({open,agentVersion:'1.2.3'})};
}

test('Hermes ACP submits one approved brief and maps only turn evidence into the Work result',async()=>{
  const {calls,runner}=fixture();
  const progress=[];
  const result=await runner.run(task,{progress:length=>progress.push(length)});
  assert.deepEqual(calls.map(([name])=>name),['initialize','new','prompt','close']);
  assert.equal(calls[0][1].protocolVersion,1);
  assert.deepEqual(calls[0][1].clientCapabilities,{});
  assert.deepEqual(calls[1][1],{cwd:'/source/disposable',mcpServers:[]});
  const prompt=calls[2][1];
  assert.equal(prompt.sessionId,sessionId);
  assert.equal(prompt.prompt.length,1);
  assert.equal(prompt.prompt[0].type,'text');
  assert.doesNotMatch(prompt.prompt[0].text,/^\//);
  assert.match(prompt.prompt[0].text,/\/model ignored as task text/);
  assert.match(prompt.prompt[0].text,/Supervisor signoff is pending/);
  assert.deepEqual(progress,[15,content.length]);
  assert.equal(result.settled,true);
  assert.equal(result.artifact.content,'- Supervisor signoff is pending [2].');
  assert.deepEqual(result.usage,{evidence:'provider reported',input:30,output:12,cached:4,providerCharge:null});
});

test('Hermes ACP holds on engine or approved model drift before sending the source',async()=>{
  for(const variant of [{agentVersion:'9.9.9'},{model:'unexpected/other'}]){
    const {calls,runner}=fixture(variant);
    const result=await runner.run(task,{});
    assert.equal(result.settled,false);
    assert.equal(result.artifact,null);
    assert.ok(calls.every(([method])=>method!=='prompt'));
    assert.equal(calls.at(-1)[0],'close');
  }
  const {calls,runner}=fixture();
  await assert.rejects(runner.run({...task,kind:'change'},{}),/brief/i);
  assert.equal(calls.length,0);
});

test('Hermes ACP declines permissions and suppresses an otherwise valid proposal after tool activity',async()=>{
  for(const event of ['permission','tool_call','foreign']){
    let disposition;
    const {calls,runner}=fixture({async onPrompt({update,permission}){
      await update('agent_message_chunk',{content:{type:'text',text:content}});
      if(event==='permission')disposition=await permission({sessionId});
      else if(event==='tool_call')await update('tool_call',{title:'PRIVATE_CANARY'});
      else await update('agent_message_chunk',{content:{type:'text',text:'PRIVATE_CANARY'}},'other-session');
      return completed;
    }});
    const result=await runner.run(task,{});
    if(event==='permission')assert.deepEqual(disposition,{outcome:{outcome:'cancelled'}});
    assert.equal(result.artifact,null);
    assert.equal(result.settled,false);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_CANARY/);
    assert.deepEqual(calls.slice(-2),[['cancel',{sessionId}],['close']]);
  }
});

test('Hermes ACP Stop sends one cancel and keeps the model outcome unknown',async()=>{
  const stop=new AbortController();
  const {calls,runner}=fixture({onPrompt(){stop.abort();return new Promise(()=>{});}});
  const result=await runner.run(task,{signal:stop.signal});
  assert.deepEqual(calls.slice(-2),[['cancel',{sessionId}],['close']]);
  assert.equal(result.artifact,null);
  assert.equal(result.settled,false);
  assert.equal(result.processExited,true);
});

test('Hermes ACP withholds output when engine exit proof is missing',async()=>{
  const {runner}=fixture({engineExited:false});
  const result=await runner.run(task,{});
  assert.equal(result.artifact,null);
  assert.equal(result.settled,false);
  assert.equal(result.processExited,false);
});

test('Hermes ACP snapshots the approved model before opening the engine',async()=>{
  const mutable={...task};
  const {calls,runner}=fixture({model:'unexpected/other',onInitialize(){mutable.model='unexpected/other';}});
  const result=await runner.run(mutable,{});
  assert.equal(result.artifact,null);
  assert.equal(result.settled,false);
  assert.ok(calls.every(([method])=>method!=='prompt'));
});

test('Hermes ACP requires a drained channel and an ordered prompt response before releasing output',async()=>{
  for(const options of [{channelDrained:false},{automaticReply:false},
    {automaticReply:false,async onPrompt({update,observeReply}){
      observeReply();
      await update('agent_message_chunk',{content:{type:'text',text:content}});
      return completed;
    }}]){
    const {runner}=fixture(options);
    const result=await runner.run(task,{});
    assert.equal(result.artifact,null);
    assert.equal(result.settled,false);
  }
});

test('Hermes ACP keeps model identity and runtime limits bounded before launch',async()=>{
  const {runner,open,calls}=fixture();
  for(const model of [1,'','a'.repeat(201),'foreign model','model\u0000'])
    await assert.rejects(runner.run({...task,model}),/approved.*brief/i);
  assert.equal(calls.length,0);
  const pinnedModel='a'.repeat(200);
  assert.equal((await fixture({model:pinnedModel}).runner.run({...task,model:pinnedModel})).settled,true);
  for(const params of [{timeoutMs:999},{timeoutMs:180001},{cleanupMs:249},{cleanupMs:5001},{timeoutMs:1000.1}])
    assert.throws(()=>createHermesBrief({open,agentVersion:'1.2.3',...params}),/bounded/i);
  assert.throws(()=>createHermesBrief({open:null,agentVersion:'1.2.3'}),/bounded/i);
  assert.throws(()=>createHermesBrief({open,agentVersion:''}),/bounded/i);
  for(const params of [{timeoutMs:1000,cleanupMs:250},{timeoutMs:180000,cleanupMs:5000}])
    assert.doesNotThrow(()=>createHermesBrief({open,agentVersion:'1.2.3',...params}));
});

test('Hermes ACP preserves zero and unknown usage without promoting context estimates',async()=>{
  for(const [usage,expected] of [[undefined,null],
    [{inputTokens:-1,outputTokens:'4',cachedReadTokens:0},
      {evidence:'provider reported',input:null,output:null,cached:0,providerCharge:null}]]){
    const {runner}=fixture({async onPrompt({update}){
      await update('usage_update',{used:1000,size:4000});
      return {stopReason:'refusal',usage};
    }});
    const result=await runner.run(task);
    assert.equal(result.settled,true);
    assert.equal(result.artifact,null);
    assert.deepEqual(result.usage,expected);
  }
});
