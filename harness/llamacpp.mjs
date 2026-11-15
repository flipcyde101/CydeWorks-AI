import {createHash} from 'node:crypto';
import {directLocalFetch} from './direct-local-fetch.mjs';

const safeInteger=value=>Number.isSafeInteger(value)&&value>=0?value:null;

async function readJson(url,transport) {
  const response=await transport(url,{redirect:'error',signal:AbortSignal.timeout(3000)});
  if(!response.ok) {
    try {await response.body?.cancel();} catch {}
    throw Error('The local model service did not respond successfully.');
  }
  if(!response.body)throw Error('The local model service returned an empty response.');
  const chunks=[];
  let bytes=0;
  for await(const chunk of response.body) {
    bytes+=chunk.byteLength;
    if(bytes>100000)throw Error('The local model response exceeded its limit.');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,bytes)));
}

export function createLlamaCpp({port,transport=directLocalFetch}={}) {
  const configured=port!==undefined;
  const valid=typeof port==='string'&&/^\d{1,5}$/.test(port)&&Number(port)>0&&Number(port)<=65535;
  const endpoint=valid?'http://127.0.0.1:'+Number(port):null;
  return {
    configured,endpoint,
    async inspect() {
      if(!configured)return {models:[]};
      if(!endpoint)throw Error('The llama.cpp port is invalid.');
      try {
        const [health,inventory]=await Promise.all([
          readJson(endpoint+'/health',transport),readJson(endpoint+'/v1/models',transport),
        ]);
        if(health?.status!=='ok'||!Array.isArray(inventory?.data)||inventory.data.length!==1)
          throw Error('The local model is unavailable.');
        const model=inventory.data[0];
        if(model?.owned_by!=='llamacpp'||typeof model.id!=='string'||model.id==='fixture'||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model.id)||
            !Number.isSafeInteger(model.meta?.size)||model.meta.size<=0||
            !Number.isSafeInteger(model.meta?.n_ctx)||model.meta.n_ctx<=0)
          throw Error('The local model metadata is unavailable.');
        const metadata=[model.id,model.owned_by,model.meta.size,
          ...['n_ctx','n_ctx_train','n_params','n_embd','ftype'].map(key=>safeInteger(model.meta[key]))];
        const fingerprint=createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
        return {models:[{id:model.id,label:model.id,bytes:model.meta.size,backend:'llamacpp',
          identityKind:'server-metadata',fingerprint,endpoint,quantization:null}]};
      } catch {
        throw Error('Could not verify the local llama.cpp model metadata.');
      }
    },
    async models() {return (await this.inspect()).models;},
  };
}

export const llamaCpp=createLlamaCpp({port:process.env.BFE_LLAMACPP_PORT});
