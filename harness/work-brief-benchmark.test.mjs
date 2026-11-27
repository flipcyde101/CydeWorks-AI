import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,writeFile,rm,symlink,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {briefQualificationInputs} from './brief-qualification.mjs';
import {createLlamaCpp} from './llamacpp.mjs';
import {disposableOpenCodeMounts,isPort,requireDisposableOpenCodeState,runWorkBriefBenchmark}
  from './test-support/work-brief-benchmark.mjs';

const digest='b'.repeat(64);
const model='qwen3:1.7b';
const rentalRequest='Compare the rental options for one demo day.';
const rentalCalculation=[{operation:'sum',left:'M1',right:'M2'}];

test('local port and OpenCode scratch bounds reject invalid dispatch prerequisites',()=>{
  for(const value of [1,65535])assert.equal(isPort(value),true);
  for(const value of [0,-1,1.1,65536,'1',null,NaN])assert.equal(isPort(value),false);
  const mount=(path,flags='ro',type='ext4')=>'1 0 0:1 / '+path+' '+flags+' - '+type+' fixture '+flags;
  const root='/source/harness';
  const state=root+'/.state';
  const scratch=mount(state,'rw','tmpfs');
  const options={platform:'linux',uid:65534,root,statePath:state,stateEntries:[]};
  const admits=(lines,overrides={})=>disposableOpenCodeMounts({...options,...overrides,mountinfo:lines.join('\n')});
  for(const source of ['/', '/source', root])assert.equal(admits([mount(source),scratch]),true);
  const valid=[mount('/source'),scratch];
  for(const patch of [{platform:'win32'},{uid:0},{uid:null},{statePath:'/tmp'},{stateEntries:['opencode']}])
    assert.equal(admits(valid,patch),false);
  for(const invalid of [
    [mount('/','rw'),scratch],
    [mount('/source-other'),scratch],
    [mount('/source'),mount(root,'rw'),scratch],
    [mount('/source')],
    [...valid,scratch],
    [mount('/source'),mount(state,'ro','tmpfs')],
    [mount('/source'),mount(state,'rw','ext4')],
    [...valid,mount(root+'/web','rw','tmpfs')],
    [...valid,mount(state+'/opencode','rw','tmpfs')],
  ]) assert.equal(admits(invalid),false);
});

async function loopbackModel(t,{unknown=false,hold=false}={}) {
  const received=[];
  const provider=createServer(async (req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/api/tags')return res.end(JSON.stringify({models:[{name:model,size:1,digest}]}));
    if(req.url==='/api/status')return res.end('{"cloud":{"disabled":true}}');
    if(req.method!=='POST'||req.url!=='/api/chat'){res.writeHead(404);return res.end('{}');}
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const wire=JSON.parse(Buffer.concat(chunks).toString());
    const input=JSON.parse(wire.messages[1].content);
    const rental=input.request===rentalRequest;
    received.push(rental?{...input,calculationSchema:wire.format.properties.calculations}:input);
    if(unknown)return res.end('{"done":false,"message":{"content":"Unsettled output"}}');
    if(hold){res.write('{"done":false,"message":{"content":"Pending"}}\n');return;}
    const explainVendor=input.request==='Brief the owner on which vendor can be booked.';
    const points=explainVendor ? [{text:'Vendor North confirmed June 6.',refs:['1']}] :
      [{text:input.source[0].text,refs:['1']}];
    res.end(JSON.stringify({done:true,done_reason:'stop',prompt_eval_count:12,eval_count:6,
      message:{content:JSON.stringify({points,projection:null,...(rental?{calculations:rentalCalculation}:{})})}}));
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(async()=>{provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));});
  return {received,port:provider.address().port};
}

test('the Work benchmark runs all sourced cases and leaves proposals for review',{timeout:20000},async t=>{
  const {port,received}=await loopbackModel(t);
  const recorded=[];
  const results=await runWorkBriefBenchmark({
    route:{model,engine:'ollama',backend:'ollama',modelDigest:digest},
    providerPort:port,onCase:row=>recorded.push(row),
  });
  assert.equal(results.length,25);
  assert.deepEqual(results,recorded);
  assert.equal(received.length,24);
  assert.deepEqual(results.find(row=>row.caseId==='B20'),{caseId:'B20',state:'missing-source',dispatched:false});
  const vendor=results.find(row=>row.caseId==='B06');
  assert.equal(vendor.state,'failed');
  assert.equal(vendor.proposal,null);
  assert.equal(vendor.outcomeKnown,true);
  assert.doesNotMatch(JSON.stringify(vendor),/Vendor North confirmed/);
  const holdout=results.find(row=>row.caseId==='H02');
  assert.equal(holdout.state,'review');
  assert.match(holdout.proposal.content,/Trial ends June 15 \[1\]\./);
  assert.equal(holdout.accepted,false);
  assert.equal(holdout.usage.input,12);
  assert.equal(holdout.usage.output,6);
  assert.equal(holdout.modelIdentity,digest);
  assert.equal(new Set(results.filter(row=>row.attemptId).map(row=>row.attemptId)).size,24);
  const forwarded=received.find(row=>row.request==='Brief the owner on which vendor can be booked.');
  assert.deepEqual(forwarded.source.map(row=>row.id),[1,2,3]);
  assert.match(forwarded.source[0].text,/Alex wrote that/);
  assert.match(forwarded.source[1].text,/pending a deposit/);
  const rental=results.find(row=>row.caseId==='B04');
  assert.equal(rental.state,'review');
  assert.match(rental.proposal.content,/\$120 plus \$35 = \$155 \[1\]/);
  assert.deepEqual(received.find(row=>row.request===rentalRequest).calculationSchema.items.properties.left.enum,['M1','M2','M3']);
});

test('the Work benchmark refuses a changed model identity before dispatch',{timeout:15000},async t=>{
  const {port,received}=await loopbackModel(t);
  await assert.rejects(runWorkBriefBenchmark({
    route:{model,engine:'ollama',backend:'ollama',modelDigest:'f'.repeat(64)},
    providerPort:port,
  }),/model identity/i);
  assert.equal(received.length,0);
});

test('targeted replay runs only registered IDs in registry order and retains the no-source control',{timeout:15000},async t=>{
  const {port,received}=await loopbackModel(t);
  const options={route:{model,engine:'ollama',backend:'ollama',modelDigest:digest},providerPort:port};
  for(const caseIds of [[],['B04','B04'],['B99'],['B04',null],Array(1),'B04']){
    await assert.rejects(runWorkBriefBenchmark({...options,caseIds}),/registered brief case IDs/i);
  }
  assert.equal(received.length,0);
  const recorded=[];
  const rows=await runWorkBriefBenchmark({...options,caseIds:['H05','B20','B04'],onCase:row=>recorded.push(row.caseId)});
  assert.deepEqual(recorded,['B04','B20','H05']);
  assert.deepEqual(rows.map(row=>row.caseId),recorded);
  assert.deepEqual(rows[1],{caseId:'B20',state:'missing-source',dispatched:false});
  assert.deepEqual(received.map(row=>row.request),[rentalRequest,'Explain the variance for the owner.']);
});

test('the Work benchmark records an unknown outcome and holds the rest of the batch',{timeout:15000},async t=>{
  const {port,received}=await loopbackModel(t,{unknown:true});
  const checkpoints=[];
  const {tracked,holdout}=briefQualificationInputs();
  const result=await runWorkBriefBenchmark({
    route:{model,engine:'ollama',backend:'ollama',modelDigest:digest},
    caseIds:[...tracked,...holdout].map(input=>input.caseId),
    providerPort:port,onCase:row=>{checkpoints.push({...row});row.outcomeKnown=true;},
  });
  assert.equal(received.length,1);
  assert.deepEqual(result,checkpoints);
  assert.equal(result.length,1);
  assert.equal(result[0].caseId,'B01');
  assert.equal(result[0].dispatched,true);
  assert.equal(result[0].outcomeKnown,false);
  assert.equal(result[0].proposal,null);
});

test('the Work benchmark cancels its own timed-out attempt and retains the result',{timeout:18000},async t=>{
  const {port,received}=await loopbackModel(t,{hold:true});
  const result=await runWorkBriefBenchmark({
    route:{model,engine:'ollama',backend:'ollama',modelDigest:digest},
    providerPort:port,timeoutMs:1000,
  });
  assert.equal(received.length,1);
  assert.equal(result.length,1);
  assert.equal(result[0].deadlineReached,true);
  assert.equal(result[0].state,'cancelled');
  assert.equal(result[0].outcomeKnown,false);
});

test('the Work benchmark requires disposable OpenCode state before a broker run',{timeout:30000},async t=>{
  const alias='qwen25-coder-1.5b';
  const disposable=await requireDisposableOpenCodeState().then(()=>true,()=>false);
  if(!disposable) {
    await assert.rejects(runWorkBriefBenchmark({
      route:{model:alias,engine:'opencode',backend:'llamacpp',modelFingerprint:digest},
      providerPort:1,opencodePath:process.execPath,
    }),/OpenCode benchmark state/);
    t.diagnostic('No disposable state mount. The OpenCode guard refused before launch.');
    return;
  }
  const redirected=new URL('./.state/opencode',import.meta.url);
  await symlink(tmpdir(),redirected,'dir');
  try {
    await assert.rejects(requireDisposableOpenCodeState(),/OpenCode benchmark state/);
  } finally {
    await unlink(redirected);
  }
  const calls=[];
  const provider=createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/health')return res.end('{"status":"ok"}');
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{
      id:alias,owned_by:'llamacpp',meta:{size:1,n_ctx:4096,ftype:'Q4_K - Medium'},
    }]}));
    if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404);return res.end('{}');}
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    calls.push({body,hasBrokerToken:Object.hasOwn(req.headers,'x-cydeworks-local')});
    const note=body.messages[1].content.split('\n')[0].slice(4);
    const proposed=body.messages[0].content.includes('which vendor can be booked')
      ?'Vendor North confirmed June 6.':note;
    const rental=body.messages[0].content.includes(rentalRequest);
    const content=JSON.stringify({points:[{text:proposed,refs:['1']}],projection:null,
      ...(rental?{calculations:rentalCalculation}:{})});
    res.end(JSON.stringify({choices:[{index:0,finish_reason:'stop',message:{content}}]}));
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(async()=>{provider.closeAllConnections();await new Promise(resolve=>provider.close(resolve));});
  const providerPort=provider.address().port;
  const [{fingerprint}]=await createLlamaCpp({port:String(providerPort)}).models();
  const folder=await mkdtemp(join(tmpdir(),'cw-brief-open-code-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const opencodePath=join(folder,'opencode');
  const cli=[
    '#!'+process.execPath,
    'const {readFileSync}=require("node:fs");',
    '(async()=>{',
    'const option=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider["harness-ollama"];',
    'const model=Object.keys(option.models)[0];',
    'const source=readFileSync(process.argv[process.argv.indexOf("--file")+1],"utf8");',
    'const prompt=readFileSync(0,"utf8");',
    'const reply=await fetch(option.options.baseURL+"/chat/completions",{method:"POST",redirect:"error",',
    'headers:option.options.headers,body:JSON.stringify({model,response_format:{type:"text"},messages:[{role:"user",content:prompt},{role:"user",content:source}]})});',
    'if(!reply.ok)throw Error("Synthetic broker request failed.");',
    'const result=(await reply.json()).choices[0].message.content;',
    'console.log(JSON.stringify({type:"text",part:{text:result}}));',
    'console.log(JSON.stringify({type:"step_finish",part:{reason:"stop"}}));',
    '})().catch(()=>{process.exitCode=1;});',
  ].join('\n');
  await writeFile(opencodePath,cli,{flag:'wx',mode:0o700});
  const result=await runWorkBriefBenchmark({
    route:{model:alias,engine:'opencode',backend:'llamacpp',modelFingerprint:fingerprint},
    providerPort,opencodePath,
  });
  assert.equal(result.length,25);
  assert.equal(calls.length,24);
  assert.ok(calls.every(({body,hasBrokerToken})=>body.model===alias&&hasBrokerToken===false));
  assert.equal(result.find(row=>row.caseId==='B06').state,'failed');
  const bill=result.find(row=>row.caseId==='H02');
  assert.equal(bill.state,'review');
  assert.equal(bill.modelIdentity,fingerprint);
  assert.equal(bill.accepted,false);
  assert.match(bill.proposal.content,/Trial ends June 15 \[1\]/);
  const vendor=calls.find(({body})=>body.messages[0].content.includes('which vendor can be booked'));
  assert.match(vendor.body.messages[1].content,/\[1\].*Alex wrote that/);
  assert.equal(vendor.body.response_format?.type,'json_object');
  assert.deepEqual(vendor.body.response_format.schema.properties.points.items.properties.refs.items.enum,['1','2','3']);
  assert.equal(vendor.body.response_format.schema.properties.projection.type,'null');
  const rental=result.find(row=>row.caseId==='B04');
  assert.equal(rental.state,'review');
  assert.match(rental.proposal.content,/\$120 plus \$35 = \$155 \[1\]/);
  const rentalCall=calls.find(({body})=>body.messages[0].content.includes(rentalRequest));
  assert.deepEqual(rentalCall.body.response_format.schema.properties.calculations.items.properties.left.enum,['M1','M2','M3']);
  t.diagnostic('The disposable state mount admitted 24 pinned synthetic broker requests.');
});
