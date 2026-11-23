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
  modelSha256:'a'.repeat(64),serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)};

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
