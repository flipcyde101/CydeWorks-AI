import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openClaimRegistry} from '../research/isolated-runner-20261118/durable-request-claims.mjs';
import {inspectOwnedFixture, reserveOwnedFixture} from '../research/isolated-runner-20261118/owned-fixture-claim.mjs';
import {approvedTwoFileScope} from '../research/isolated-runner-20261118/owned-qwen.mjs';

async function stage(t,{modelIntent=true}={}) {
  const scratch = await mkdtemp(join(tmpdir(), 'cydeworks-synthetic-'));
  t.after(() => rm(scratch, {recursive: true}));
  const input = {
    registryPath: join(scratch, 'claims.sqlite'), journalPath: join(scratch, 'claim.jsonl'),
    requestId: 'browser-synthetic-1', snapshot: approvedTwoFileScope(), baseRevision: '1'.repeat(40),
    route: {identity: {modelSha256: '2'.repeat(64), serverSha256: '3'.repeat(64), workerSha256: '4'.repeat(64),
      pid: 123, port: 16999, birthTicks: '1'}},
  };
  openClaimRegistry(input.registryPath, {initialize: true}).close();
  const reservation = reserveOwnedFixture(input);
  try {
    reservation.recordWorker({nonce: reservation.nonce, bootId: 'test-boot', init: {pid: 57, start: '138'}});
    if(modelIntent)reservation.journal.beginModelIntent(input.snapshot.promptDigest);
  } catch (error) {
    reservation.close();
    throw error;
  }
  return {input, reservation};
}

test('an explicit worker Stop before model intent supplies a bound undispatched receipt',async t=>{
  const {input,reservation}=await stage(t,{modelIntent:false});
  const receiptId=reservation.journal.id;
  try {reservation.recordInterruption({operatorStop:true,cleanup:'verified'});}
  finally {reservation.close();}
  const result=inspectOwnedFixture(input);
  assert.equal(result.outcome,'stopped');
  assert.equal(result.terminal.modelOutcome,'not-dispatched');
  assert.equal(result.terminal.receiptId,receiptId);
  assert.equal(reserveOwnedFixture(input).dispatchAuthorized,false);
});

test('Stop during checking keeps settled inference only with the recorded proposal',async t=>{
  for(const hasProposal of [false,true]){
    const {input,reservation}=await stage(t);
    const receiptId=reservation.journal.id;
    try {
      if(hasProposal)reservation.journal.append({state:'proposal',fileDigests:input.snapshot.fileDigests,usage:{}});
      reservation.recordInterruption({operatorStop:true,cleanup:'verified',modelSettled:true});
    } finally {reservation.close();}
    const saved=inspectOwnedFixture(input);
    assert.equal(saved.outcome,hasProposal?'stopped':'held');
    if(hasProposal){
      assert.equal(saved.terminal.modelOutcome,'settled');
      assert.equal(saved.terminal.receiptId,receiptId);
    }
  }
});

test('a settled verifier rejection replays a failed receipt without publishing a patch',async t=>{
  const {input,reservation}=await stage(t);
  const receiptId=reservation.journal.id;
  try {
    reservation.journal.append({state:'proposal',fileDigests:input.snapshot.fileDigests,usage:{}});
    reservation.recordInterruption({operatorStop:false,cleanup:'verified',modelSettled:true});
  } finally {reservation.close();}
  const saved=inspectOwnedFixture(input);
  assert.equal(saved.outcome,'failed');
  assert.equal(saved.terminal.receiptId,receiptId);
  assert.equal(saved.result,null);
});

test('an unflushed Stop checkpoint is invisible and retains the builder hold',async t=>{
  const {input,reservation}=await stage(t,{modelIntent:false});
  const flush=fs.fsyncSync;
  let checked=false;
  fs.fsyncSync=fd=>{
    const directory=join(input.journalPath,'..');
    const anchor=fs.readdirSync(directory).find(name=>name.endsWith('.pending')||name.endsWith('.stopped'));
    if(anchor&&fs.statSync(join(directory,anchor)).ino===fs.fstatSync(fd).ino){
      checked=true;
      assert.equal(inspectOwnedFixture(input).outcome,'held');
      throw Error('synthetic builder checkpoint flush failure');
    }
    return flush(fd);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(()=>reservation.recordInterruption({operatorStop:true,cleanup:'verified'}),/synthetic builder checkpoint flush failure/);
    assert.equal(checked,true);
  } finally {fs.fsyncSync=flush;syncBuiltinESMExports();reservation.close();}
  assert.equal(inspectOwnedFixture(input).outcome,'held');
});

test('explicit Stop with confirmed cleanup replays with an unknown model outcome', async t => {
  const {input, reservation} = await stage(t);
  try { reservation.recordInterruption({operatorStop: true, cleanup: 'verified'}); }
  finally { reservation.close(); }
  const saved = inspectOwnedFixture(input);
  assert.equal(saved.outcome, 'stopped');
  assert.equal(saved.terminal.cleanup, 'verified');
  assert.equal(saved.terminal.modelOutcome, 'unknown');
  assert.ok(Number.isFinite(saved.startedAt));
  assert.ok(saved.terminal.finishedAt >= saved.startedAt);
  assert.equal(reserveOwnedFixture(input).dispatchAuthorized, false);
  const log = await readFile(input.journalPath, 'utf8');
  await writeFile(input.journalPath, log.replace('"cleanup":"verified"', '"cleanup":"unknown"'));
  assert.equal(inspectOwnedFixture(input).outcome, 'held');
});

test('workspace shutdown is not replayed as operator Stop even when cleanup is confirmed', async t => {
  const {input,reservation}=await stage(t);
  try { reservation.recordInterruption({operatorStop:false,cleanup:'verified'}); }
  finally { reservation.close(); }
  assert.equal(inspectOwnedFixture(input).outcome,'held');
  assert.equal(reserveOwnedFixture(input).dispatchAuthorized,false);
});

test('an interrupted attempt without confirmed cleanup stays held on replay', async t => {
  const {input, reservation} = await stage(t);
  try { reservation.recordInterruption({operatorStop: true, cleanup: 'unknown'}); }
  finally { reservation.close(); }
  assert.equal(inspectOwnedFixture(input).outcome, 'held');
  assert.equal(reserveOwnedFixture(input).dispatchAuthorized, false);
});
