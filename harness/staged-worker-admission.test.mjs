import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openStagedWorkerAdmission} from './staged-worker-admission.mjs';

test('an unresolved worker survives controller and model replacement and fences another fixed run',t=>{
  const folder=mkdtempSync(join(tmpdir(),'cydeworks-stage-admission-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const ledger=join(folder,'worker.sqlite'),old='a'.repeat(64),different='b'.repeat(64);
  const first=openStagedWorkerAdmission(ledger,old);
  try {
    first.begin('old-builder');
    assert.throws(()=>openStagedWorkerAdmission(ledger,different),/already open/);
  } finally {first.close();}
  assert.throws(()=>openStagedWorkerAdmission(ledger,different),/needs recovery/);
  const replacement=openStagedWorkerAdmission(ledger,old);
  try {
    assert.equal(replacement.pending(),'old-builder');
    assert.throws(()=>replacement.begin('old-builder'),/needs recovery/);
    assert.equal(replacement.settle('other-builder'),false);
    assert.equal(replacement.pending(),'old-builder');
    assert.equal(replacement.settle('old-builder'),true);
  } finally {replacement.close();}
  const next=openStagedWorkerAdmission(ledger,different);
  try {
    assert.equal(next.pending(),null);
    next.begin('new-stop-specimen');
    assert.equal(next.pending(),'new-stop-specimen');
  } finally {next.close();}
});
