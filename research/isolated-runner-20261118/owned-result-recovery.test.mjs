import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {approvedTwoFileScope} from './owned-qwen.mjs';
import {openClaimRegistry} from './durable-request-claims.mjs';
import {reserveOwnedFixture} from './owned-fixture-claim.mjs';
import {checkOwnedProposal} from './owned-proposal-check.mjs';
import {createFixtureBase} from './verified-patch.mjs';

const python=process.env.CYDEWORKS_VERIFIER_PYTHON;
const files={
  'limits.py':'def clamp(value):\n    return min(max(value, 0), 100)\n',
  'measurement.py':'from limits import clamp\n\ndef normalize(raw):\n    try:\n        return clamp(int(raw))\n    except (TypeError, ValueError):\n        return 0\n',
};
const model={pid:321,port:12345,birthTicks:'638000000000000000',
  modelSha256:'7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5',
  serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)};

test('the actual two-file checker rejects invalid, over-budget, expired and fabricated results before publication',
  {skip:!python},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'owned-negative-'));
    let claim;
    t.after(()=>{try{claim?.close();}finally{rmSync(dir,{recursive:true,force:true});}});
    const snapshot=approvedTwoFileScope(),baseRepoDir=join(dir,'base');
    const baseRevision=createFixtureBase(baseRepoDir,snapshot.original);
    const registryPath=join(dir,'claims.sqlite'),journalPath=join(dir,'events.jsonl');
    openClaimRegistry(registryPath,{initialize:true}).close();
    const input={registryPath,journalPath,requestId:'negative-check',snapshot,baseRevision,route:{identity:model}};
    claim=reserveOwnedFixture(input);
    claim.recordWorker({nonce:claim.nonce,bootId:'same-boot',init:{pid:123,start:42}});
    claim.journal.beginModelIntent(snapshot.promptDigest);
    const check=(candidateFiles,signal)=>checkOwnedProposal({python,scope:claim.verification,claimId:claim.journal.id,
      nonce:claim.nonce,candidateFiles,original:snapshot.original,baseRepoDir,scratchRoot:dir,signal});
    const signal=new AbortController().signal;
    await assert.rejects(check({...files,'limits.py':'def clamp(:\n'},signal),/verifier|attestation|passed/i);
    const oversized='def clamp(value):\n'+('    value = value + 1\n').repeat(2500)+'    return value\n';
    await assert.rejects(check({...files,'limits.py':oversized},signal),/verifier|limit|scope|attestation|passed/i);
    await assert.rejects(check(files,AbortSignal.timeout(1)),error=>['AbortError','TimeoutError'].includes(error.name));
    assert.throws(()=>claim.publish({verification:{passedCases:12}},signal,'fabricated'),/does not belong/);
    const replay=reserveOwnedFixture(input);
    assert.equal(replay.dispatchAuthorized,false);assert.equal(replay.result,null);assert.equal(replay.outcome,'held');
  });

for(const fault of ['artifact write','after artifact flush','after journal flush','successful commit']) {
  test('replay returns a held attempt or the exact attested result ('+fault+')',{skip:!python},async t=>{
    const dir=mkdtempSync(join(tmpdir(),'owned-result-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const snapshot=approvedTwoFileScope(),baseRepoDir=join(dir,'base');
    const registryPath=join(dir,'claims.sqlite'),journalPath=join(dir,'events.jsonl');
    openClaimRegistry(registryPath,{initialize:true}).close();
    const baseRevision=createFixtureBase(baseRepoDir,snapshot.original);
    const input={registryPath,journalPath,requestId:'stable-request',snapshot,baseRevision,route:{identity:model}};
    const active=reserveOwnedFixture(input);
    t.after(()=>active.close());
    active.recordWorker({nonce:active.nonce,bootId:'same-boot',init:{pid:123,start:42}});
    active.journal.beginModelIntent(snapshot.promptDigest);
    const {checked,patch}=await checkOwnedProposal({python,scope:active.verification,claimId:active.journal.id,
      nonce:active.nonce,candidateFiles:files,original:snapshot.original,baseRepoDir,scratchRoot:dir,
      signal:new AbortController().signal});
    const controller=new AbortController();
    let calls=0;
    const signal={throwIfAborted(){
      calls++;
      if((fault==='after artifact flush' && calls===2) || (fault==='after journal flush' && calls===3))
        controller.abort(Error('Stop requested'));
      controller.signal.throwIfAborted();
    }};
    if(fault==='artifact write') writeFileSync(journalPath+'.result','incomplete',{flag:'wx'});
    if(fault==='successful commit') active.publish(checked,signal,patch);
    else assert.throws(()=>active.publish(checked,signal,patch),fault==='artifact write'?/EEXIST/:/Stop requested/);
    active.close();
    const replay=()=>reserveOwnedFixture({...input,route:{identity:{...model,pid:322,port:23456,birthTicks:'638000000000000001'}}});
    const after=replay();
    assert.equal(after.dispatchAuthorized,false);
    assert.equal(after.checkpointBound,true);
    assert.equal(after.outcome,fault==='successful commit'?'completed':'held');
    if(fault!=='successful commit'){
      assert.equal(after.result,null);
      assert.equal(after.claim.resultHash,null);
      return;
    }
    assert.deepEqual(after.result,{checked,patch});
    const durable=JSON.parse(readFileSync(journalPath+'.result','utf8'));
    const journalBytes=readFileSync(journalPath,'utf8');
    const changedJournal=journalBytes.replace('"state":"result-prepared"','"state":"unresolved"');
    assert.notEqual(changedJournal,journalBytes);
    writeFileSync(journalPath,changedJournal);
    assert.equal(replay().outcome,'held');
    writeFileSync(journalPath,journalBytes);
    writeFileSync(journalPath+'.result',JSON.stringify({...durable,checked:{...durable.checked,treeSha256:'0'.repeat(64)}}));
    assert.equal(replay().outcome,'held');
    writeFileSync(journalPath+'.result',JSON.stringify({...durable,patch:patch+' '}));
    assert.equal(replay().outcome,'held');
    assert.equal(replay().recovery.resolution,'unresolved');
    assert.equal(replay().result,null);
  });
}
