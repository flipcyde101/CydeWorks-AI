import test from 'node:test';
import assert from 'node:assert/strict';
import {createLlamaCpp} from './llamacpp.mjs';

const model={id:'synthetic-model',owned_by:'llamacpp',meta:{size:2500000000,n_ctx:4096,n_params:4000000000}};
const transportFor=value=>async url=>url.endsWith('/health')
  ?Response.json({status:'ok'}):Response.json({data:[value]});

test('llama.cpp discovery is opt-in and fingerprints reported metadata',async()=>{
  assert.deepEqual(await createLlamaCpp({port:undefined}).models(),[]);
  const adapter=createLlamaCpp({port:'12345',transport:transportFor(model)});
  const [route]=await adapter.models();
  assert.equal(route.id,'synthetic-model');
  assert.equal(route.backend,'llamacpp');
  assert.equal(route.endpoint,'http://127.0.0.1:12345');
  assert.match(route.fingerprint,/^[a-f0-9]{64}$/);
  assert.notEqual(route.fingerprint,(await createLlamaCpp({port:'12345',transport:transportFor({...model,
    meta:{...model.meta,size:model.meta.size+1}})}).models())[0].fingerprint);
  assert.equal(route.digest,undefined);
});

test('invalid ports, private path identifiers, and non-llama services are held',async()=>{
  await assert.rejects(()=>createLlamaCpp({port:'example.com'}).models(),/port/i);
  for(const value of [{...model,id:'C:\\Users\\PRIVATE\\model.gguf'},{...model,id:'fixture'},{...model,owned_by:'other'}]) {
    const adapter=createLlamaCpp({port:'12345',transport:transportFor(value)});
    await assert.rejects(()=>adapter.models(),error=>!/PRIVATE|Users/.test(error.message));
  }
  const unavailable=createLlamaCpp({port:'12345',transport:async()=>{throw Error('PRIVATE_PATH');}});
  await assert.rejects(()=>unavailable.models(),error=>!/PRIVATE_PATH/.test(error.message));
});
