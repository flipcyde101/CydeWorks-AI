const maxInput=120_000;
const maxChunks=4096;
const tokenFields={
  input:'promptTokenCount',output:'candidatesTokenCount',cached:'cachedContentTokenCount',
  reasoning:'thoughtsTokenCount',total:'totalTokenCount',
};
const supportedPartFields=new Set(['text','thought','thoughtSignature']);
const nonnegative=value=>Number.isSafeInteger(value)&&value>=0;
const result=(status,reason,dispatchAttempted)=>({status,reason,dispatchAttempted,text:null,usage:null,cost:null});
const validSignal=value=>value instanceof AbortSignal;

function withAbort(call,signal) {
  signal.throwIfAborted();
  let abort;
  return new Promise((resolve,reject)=>{
    abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>{signal.throwIfAborted();return call();}).then(resolve,reject);
  }).finally(()=>signal.removeEventListener('abort',abort));
}

function release(iterator) {
  void Promise.resolve().then(()=>iterator?.return?.()).catch(()=>{});
}

function recordUsage(counts,invalid,reported) {
  for(const [name,field] of Object.entries(tokenFields)) {
    const value=reported?.[field];
    if(value===undefined || invalid.has(name))continue;
    if(!nonnegative(value) || counts[name]!==null && value<counts[name]) {
      invalid.add(name);
      counts[name]=null;
    } else counts[name]=value;
  }
}

// The host supplies the approved, pinned SDK client and an attempt-specific revocation signal.
// This adapter is exercised offline. The workspace does not expose a Gemini route.
export function createGeminiStream({models,model,deadlineMs=60_000}={}) {
  if(typeof models?.generateContentStream!=='function' ||
      typeof model!=='string'||!/^(models\/)?gemini-[a-z0-9][a-z0-9.-]{0,90}$/.test(model) ||
      !nonnegative(deadlineMs) || deadlineMs<1 || deadlineMs>180_000)
    throw TypeError('Configure one Gemini model and a bounded SDK client.');

  const generate=models.generateContentStream.bind(models);
  return async function run(input) {
    const {contents,signal,connectionSignal}=input??{};
    if(typeof contents!=='string'||!contents.trim()||contents.length>maxInput||!contents.isWellFormed()||
        !validSignal(signal)||!validSignal(connectionSignal))
      return result('held','scope-unavailable',false);
    if(connectionSignal.aborted)return result('held','connection-revoked',false);
    if(signal.aborted)return result('held','stopped',false);

    const deadline=AbortSignal.timeout(deadlineMs);
    const abortSignal=AbortSignal.any([connectionSignal,signal,deadline]);
    const counts=Object.fromEntries(Object.keys(tokenFields).map(name=>[name,null]));
    const invalid=new Set();
    let dispatchAttempted=false,iterator,closed=false,text='',finish=null;
    try {
      iterator=await withAbort(async()=>{
        dispatchAttempted=true;
        const stream=await generate({model,contents,config:{abortSignal,candidateCount:1,maxOutputTokens:4096,
          automaticContinuation:false,automaticFunctionCalling:{disable:true},httpOptions:{retryOptions:{attempts:1}}}});
        const source=stream[Symbol.asyncIterator]();
        if(abortSignal.aborted){release(source);abortSignal.throwIfAborted();}
        return source;
      },abortSignal);
      for(let chunks=0;chunks<=maxChunks;chunks++) {
        const next=await withAbort(()=>iterator.next(),abortSignal);
        abortSignal.throwIfAborted();
        if(next.done){closed=true;break;}
        const chunk=next.value;
        if(chunks===maxChunks || !chunk || typeof chunk!=='object' ||
            chunk.candidates!==undefined&&(!Array.isArray(chunk.candidates)||chunk.candidates.length>1))
          return result('unknown','stream-unverified',dispatchAttempted);
        if(chunk.promptFeedback?.blockReason)return result('held','provider-blocked',dispatchAttempted);
        recordUsage(counts,invalid,chunk.usageMetadata);
        if(!chunk.candidates?.length)continue;
        const candidate=chunk.candidates[0];
        if(!candidate || finish || candidate.index!==undefined&&candidate.index!==0)
          return result('unknown','stream-unverified',dispatchAttempted);
        const parts=candidate.content?.parts??[];
        if(!Array.isArray(parts)||parts.length>maxChunks)return result('unknown','stream-unverified',dispatchAttempted);
        for(const part of parts) {
          if(!part || typeof part!=='object' || Array.isArray(part) ||
              Object.keys(part).some(key=>!supportedPartFields.has(key)) ||
              typeof part.text!=='string'||!part.text.isWellFormed())
            return result('unknown','stream-unverified',dispatchAttempted);
          if(part.thought===true)continue;
          if(text.length+part.text.length>maxInput)
            return result('unknown','stream-unverified',dispatchAttempted);
          text+=part.text;
        }
        if(candidate.finishReason && candidate.finishReason!=='FINISH_REASON_UNSPECIFIED')finish=candidate.finishReason;
      }
      if(finish==='MAX_TOKENS')return result('held','output-limit',dispatchAttempted);
      if(finish!=='STOP'||!text.trim())return result('unknown','stream-unverified',dispatchAttempted);
      const usage=Object.values(counts).some(value=>value!==null)?{evidence:'provider reported',...counts}:null;
      return {...result('settled',null,dispatchAttempted),text,usage};
    } catch(error) {
      if(abortSignal.aborted) {
        const reason=connectionSignal.aborted?'connection-revoked':signal.aborted?'stopped':'timeout';
        return result(dispatchAttempted?'unknown':'held',reason,dispatchAttempted);
      }
      if(error?.status===401||error?.status===403)return result('held','authentication',dispatchAttempted);
      if(error?.status===429)return result('held','quota',dispatchAttempted);
      return result('unknown','stream-unverified',dispatchAttempted);
    } finally {
      if(!closed)release(iterator);
    }
  };
}
