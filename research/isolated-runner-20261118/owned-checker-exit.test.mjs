import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {checkOwnedProposal} from './owned-proposal-check.mjs';
import {approvedTwoFileScope} from './owned-qwen.mjs';
import {buildScope,FIXED_CASES} from './verified-patch.mjs';

test('verifier cancellation waits for the launched process pipes to close',
  {skip:process.platform!=='linux',timeout:5000},async t=>{
    const folder=await mkdtemp(join(tmpdir(),'cydeworks-verifier-close-'));
    t.after(()=>rm(folder,{recursive:true,force:true}));
    const shim=join(folder,'verifier');
    await writeFile(shim,[
      '#!/bin/sh',
      'dir=$(dirname "$0")',
      '(i=0; while [ ! -e "$dir/release" ] && [ "$i" -lt 120 ]; do i=$((i+1)); sleep 0.02; done; echo done > "$dir/drained") &',
      'echo ready > "$dir/ready"',
      'wait',
    ].join('\n')+'\n',{mode:0o700});
    const control=new AbortController();
    const {original,fileDigests}=approvedTwoFileScope();
    const scope=buildScope({baseRevision:'1'.repeat(40),baseFileDigests:fileDigests,cases:FIXED_CASES});
    const checking=checkOwnedProposal({python:shim,scope,
      claimId:'checker-exit',nonce:'e'.repeat(36),candidateFiles:original,original,signal:control.signal});
    let earlyError;
    checking.catch(error=>{earlyError=error;});
    for(let attempts=0;;attempts++){
      if(earlyError)throw earlyError;
      try{assert.equal((await readFile(join(folder,'ready'),'utf8')).trim(),'ready');break;}
      catch(error){if(error.code!=='ENOENT'||attempts===100)throw error;await delay(10);}
    }
    control.abort();
    const early=await Promise.race([checking.then(()=>true,()=>true),delay(120,false)]);
    await writeFile(join(folder,'release'),'');
    await assert.rejects(checking,{name:'AbortError'});
    assert.equal(early,false,'Cancellation resolved while the verifier pipes were still open');
    assert.equal((await readFile(join(folder,'drained'),'utf8')).trim(),'done');
  });
