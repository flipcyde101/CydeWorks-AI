import {isAbsolute} from 'node:path';
import {prepareWorkCitedBrief,renderWorkCitedArtifact} from '../brief-prompt.mjs';

const metadataUpdates=new Set(['available_commands_update','session_info_update','usage_update','user_message_chunk','agent_thought_chunk']);
const settledReasons=new Set(['end_turn','max_tokens','max_turn_requests','refusal']);
const boundedIdentity=value=>typeof value==='string'&&/^[^\s\p{Cc}]{1,200}$/u.test(value);
const counter=value=>Number.isSafeInteger(value)&&value>=0?value:null;

async function within(operation,signal) {
  signal.throwIfAborted();
  let abort;
  const interrupted=new Promise((_,reject)=>{
    abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort);
  });
  try {
    return await Promise.race([interrupted,Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return operation();
    })]);
  } finally {
    signal.removeEventListener('abort',abort);
  }
}

function turnUsage(value) {
  const input=counter(value?.inputTokens),output=counter(value?.outputTokens),cached=counter(value?.cachedReadTokens);
  if([input,output,cached].every(value=>value===null))return null;
  return {evidence:'provider reported',input,output,cached,providerCharge:null};
}

// open returns a synchronous host-owned ACP connection. Its transport calls
// promptResponse at the ordered ingress boundary,
// before resolving prompt. Close observes both process exit and channel drain.
export function createHermesBrief({open,agentVersion,timeoutMs=120000,cleanupMs=3000}={}) {
  if(typeof open!=='function'||!boundedIdentity(agentVersion)||!Number.isSafeInteger(timeoutMs)||
      timeoutMs<1000||timeoutMs>180000||!Number.isSafeInteger(cleanupMs)||cleanupMs<250||cleanupMs>5000)
    throw Error('Hermes needs a bounded host-owned ACP configuration.');
  return {async run(task,{signal,progress=()=>{},terminal=()=>{}}={}) {
    const {kind,model,request,source}=task??{};
    if(kind!=='brief'||!boundedIdentity(model)||typeof request!=='string'||
        !request.trim()||request.length>3000)throw Error('Hermes requires an approved, source-linked brief.');
    const cited=prepareWorkCitedBrief(source,request);
    const payload=cited.instructions+'\nApproved brief input follows.\n'+JSON.stringify({
      request,source:cited.numberedLines,responseFormat:cited.draft.responseFormat,
    });
    const boundary=new AbortController();
    const deadline=AbortSignal.timeout(timeoutMs);
    const runSignal=AbortSignal.any([boundary.signal,deadline,...(signal?[signal]:[])]);
    let owner,sessionId,events=0,output='',reply;
    let promptActive=false,responseObserved=false,processExited=false,channelDrained=false;
    const rejectBoundary=()=>boundary.abort();
    const handlers={
      async requestPermission(){
        rejectBoundary();
        return {outcome:{outcome:'cancelled'}};
      },
      promptResponse(){
        if(runSignal.aborted)return;
        if(!promptActive||responseObserved)return rejectBoundary();
        responseObserved=true;
      },
      async sessionUpdate(message){
        if(runSignal.aborted)return;
        const update=message?.update;
        if(responseObserved||++events>2048||!boundedIdentity(message?.sessionId)||
           (sessionId!==undefined&&message.sessionId!==sessionId))return rejectBoundary();
        if(metadataUpdates.has(update?.sessionUpdate))return;
        if(!promptActive||update?.sessionUpdate!=='agent_message_chunk'||update.content?.type!=='text'||
            typeof update.content.text!=='string'||output.length+update.content.text.length>8192)
          return rejectBoundary();
        output+=update.content.text;
        progress(output.length);
      },
    };
    try {
      runSignal.throwIfAborted();
      owner=open(handlers);
      const {cwd,connection}=owner;
      if(typeof cwd!=='string'||!isAbsolute(cwd)||typeof owner.close!=='function'||
          ['initialize','newSession','prompt','cancel'].some(method=>typeof connection?.[method]!=='function'))
        throw Error('Hermes host connection is invalid.');
      const hello=await within(()=>connection.initialize({protocolVersion:1,clientCapabilities:{},
        clientInfo:{name:'cydeworks-ai',version:'1.0.0'}}),runSignal);
      if(hello?.protocolVersion!==1||hello.agentInfo?.name!=='hermes-agent'||hello.agentInfo.version!==agentVersion)
        throw Error('The Hermes engine identity changed.');
      const session=await within(()=>connection.newSession({cwd,mcpServers:[]}),runSignal);
      if(!boundedIdentity(session?.sessionId)||session.models?.currentModelId!==model)
        throw Error('The Hermes session model changed.');
      sessionId=session.sessionId;
      terminal('Hermes opened a bounded brief session.');
      reply=await within(()=>{
        promptActive=true;
        return connection.prompt({sessionId,prompt:[{type:'text',text:payload}]});
      },runSignal);
      runSignal.throwIfAborted();
      if(!responseObserved)throw Error('Hermes prompt reply order was not verified.');
      promptActive=false;
    } catch {
      // Engine or provider details can contain source text or local paths.
    } finally {
      if(promptActive&&!responseObserved){
        try {await within(()=>owner.connection.cancel({sessionId}),AbortSignal.timeout(cleanupMs));} catch {}
      }
      if(owner){
        try {
          const cleanup=await within(()=>owner.close(),AbortSignal.timeout(cleanupMs));
          processExited=cleanup?.engineExited===true;
          channelDrained=cleanup?.channelDrained===true;
        } catch {}
      }
    }
    const usage=turnUsage(reply?.usage);
    if(!processExited||!channelDrained||runSignal.aborted||promptActive||!settledReasons.has(reply?.stopReason))
      return {artifact:null,usage,settled:false,processExited,problem:'Hermes did not verify the brief outcome.'};
    if(reply.stopReason==='end_turn'){
      try {
        const fenced=/^```[^\n]*\n([\s\S]*?)\n```$/.exec(output.trim());
        return {artifact:renderWorkCitedArtifact(fenced?.[1]??output,cited.draft),usage,settled:true,processExited};
      } catch {}
    }
    return {artifact:null,usage,settled:true,processExited,problem:'Hermes did not produce a complete cited brief.'};
  }};
}
