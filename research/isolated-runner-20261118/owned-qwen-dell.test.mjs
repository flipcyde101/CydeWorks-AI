import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {Agent, get} from 'node:http';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {claimRun, digest, reconcileClaim} from './runner-lifecycle.mjs';
import {approvedTwoFileScope, requestLocalProposal} from './owned-qwen.mjs';
import {createOpenCodeStopWslAdapter, LOCAL_QWEN_PROFILE} from './opencode-stop-wsl.mjs';
import {ownedModelRoute} from './owned-model-connection.mjs';
import {checkOwnedProposal} from './owned-proposal-check.mjs';
import {createFixtureBase} from './verified-patch.mjs';
import {openClaimRegistry} from './durable-request-claims.mjs';
import {readFixtureCheckpoint,reserveOwnedFixture} from './owned-fixture-claim.mjs';

const enabled = process.platform === 'win32' && process.env.CYDEWORKS_OWNED_QWEN === '1';
const scratch = process.env.TEMP;
const port = Number(process.env.CYDEWORKS_MODEL_PORT);
const modulePath = fileURLToPath(import.meta.url);
const agent = new Agent({keepAlive:false, proxyEnv:{}});
const runKey = process.env.CYDEWORKS_PROOF_RUN;
const journal = name => join(scratch, runKey + '-' + name + '.jsonl');
const baseDir = () => join(scratch,runKey+'-base');
const registryPath = () => join(scratch,runKey+'-requests.sqlite');
const readWorker = () => createOpenCodeStopWslAdapter({profile:LOCAL_QWEN_PROFILE,
  guestPath:join(scratch,'opencode-stop-guest.py'), holdTimeoutMs:35000, stopTimeoutMs:9000});
function checkEnvironment() {
  assert.ok(enabled && port > 1023 && port < 65536);
  assert.match(runKey,/^[a-f0-9]{12}$/);
  assert.match(scratch, /^D:\\Codex\\Projects\\_scratch\\cydeworks-combined-[0-9a-f]{12}$/i);
  assert.equal(realpathSync.native(scratch).toLowerCase(), scratch.toLowerCase());
}
async function slot() {
  return new Promise((resolve,reject) => {
    const request = get({hostname:'127.0.0.1',port,path:'/slots',agent,
      signal:AbortSignal.timeout(2000)}, response => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk; if (raw.length > 65536) response.destroy(Error('Slot response too large')); });
      response.on('error',reject);
      response.on('end', () => {
        try {
          assert.equal(response.statusCode,200);
          const rows = JSON.parse(raw);
          assert.equal(rows.length,1);
          assert.equal(typeof rows[0].is_processing,'boolean');
          assert.ok(Number.isInteger(rows[0].id));
          resolve({id:rows[0].id, busy:rows[0].is_processing, task:rows[0].id_task});
        } catch (error) { reject(error); }
      });
    });
    request.on('error',reject);
  });
}
async function observedSlot(busy, ms) {
  const until = performance.now()+ms;
  do {
    const current = await slot();
    if (current.busy === busy) return current;
    await delay(60);
  } while (performance.now() < until);
  throw Error('Model slot did not reach ' + (busy ? 'busy' : 'idle'));
}
async function verifyRecovered(name) {
  const path = journal(name);
  const fingerprint = digest(readFileSync(path,'utf8'));
  const registry = openClaimRegistry(registryPath());
  let expected;
  try {
    const scope=reconcileClaim(path).rows?.[0]?.scope;
    const prior=registry.inspect({requestId:runKey+'-'+name,scope});
    assert.equal(prior.found,true);
    assert.equal(prior.recovery.redispatchAllowed,false);
    expected=readFixtureCheckpoint(path,prior.claim.nonce);
    assert.ok(expected);
  } finally { registry.close(); }
  const state = reconcileClaim(path, expected);
  assert.equal(state.bound,true);
  assert.equal(state.replayAllowed,false);
  assert.equal(state.state,'unresolved');
  const count = code => state.rows.filter(row => row.state === code).length;
  assert.equal(count('launching'),1);
  assert.equal(count('owned'),1);
  assert.equal(count('model-intent'),1);
  assert.equal(count('proposal'),0);
  const identity = state.rows.find(row => row.state === 'owned').identity;
  assert.equal(identity.profile, LOCAL_QWEN_PROFILE);
  const host = readWorker();
  let absent = false;
  for (let check=0;check<8;check++) {
    const proof = await host.confirmAbsent(identity);
    if (proof.reason === 'boot-changed') throw Error('WSL boot changed');
    if (proof.absent) { absent = true; break; }
    await delay(250);
  }
  assert.ok(absent);
  assert.throws(() => claimRun(path,{}), {code:'EEXIST'});
  assert.equal(digest(readFileSync(path,'utf8')),fingerprint);
  return {dispatches:1,modelIntents:1,sameBootAbsent:true,replayAllowed:false,journalSha256:fingerprint};
}
async function runWorker(name) {
  const scope = approvedTwoFileScope();
  const host = readWorker();
  const controller = new AbortController();
  const route = ownedModelRoute({pid:Number(process.env.CYDEWORKS_MODEL_PID),port,
    birthTicks:process.env.CYDEWORKS_MODEL_BIRTH, modelSha256:process.env.CYDEWORKS_MODEL_SHA,
    serverSha256:process.env.CYDEWORKS_SERVER_SHA, workerSha256:process.env.CYDEWORKS_WORKER_SHA},{signal:controller.signal});
  const reserved=reserveOwnedFixture({registryPath:registryPath(),journalPath:journal(name),requestId:runKey+'-'+name,
    snapshot:scope,route,baseRevision:process.env.CYDEWORKS_FIXTURE_REVISION});
  if(reserved.existing) return {existing:true,dispatchAuthorized:false};
  const {journal:claim,nonce,verification:verifiedScope}=reserved;
  let identity;
  const messages = new AbortController();
  try {
    identity = await host.start({nonce,record:owned => {
      identity=owned;
      reserved.recordWorker(owned);
    }});
    const intent=Promise.withResolvers();
    const observedClaim={...claim,beginModelIntent(promptDigest) {
      claim.beginModelIntent(promptDigest);
      intent.resolve();
    }};
    const execution = requestLocalProposal({host,identity,route,scope,signal:controller.signal,claim:observedClaim});
    const result = execution.then(value => ({value}),error => ({error}));
    if (name === 'fresh') {
      const {value,error} = await result;
      if (error) throw error;
      const stopped = await host.stopAndVerify(identity);
      assert.equal(stopped.cleanup,'verified');
      const {checked,patch} = await checkOwnedProposal({python:process.env.CYDEWORKS_VERIFIER_PYTHON,
        scope:verifiedScope,claimId:claim.id,nonce,candidateFiles:value.candidate,original:scope.original,
        baseRepoDir:baseDir(),scratchRoot:scratch,signal:controller.signal});
      const usage=value.usage;
      assert.equal(checked.verification.passedCases,12);
      assert.equal(checked.verification.provenanceAuthenticated,true);
      assert.deepEqual(checked.fileDigests,value.fileDigests);
      reserved.publish(checked,controller.signal,patch);
      const replay=reserveOwnedFixture({registryPath:registryPath(),journalPath:journal(name),requestId:runKey+'-'+name,
        snapshot:scope,route,baseRevision:process.env.CYDEWORKS_FIXTURE_REVISION});
      assert.equal(replay.outcome,'completed');
      assert.equal(replay.dispatchAuthorized,false);
      assert.equal(replay.result.patch,patch);
      writeFileSync(join(scratch,runKey+'-checked.patch'),replay.result.patch,{flag:'wx'});
      writeFileSync(join(scratch,runKey+'-checked.json'),JSON.stringify(replay.result.checked),{flag:'wx'});
      return {files:value.fileDigests,usage,dispatched:value.receipt.dispatched,patchSha256:checked.patchSha256,
        passedCases:checked.verification.passedCases,baseUnchanged:checked.baseUnchanged};
    }
    // Avoid polling the model while Windows and the guest are still starting OpenCode.
    const observed = await Promise.race([intent.promise.then(()=>observedSlot(true,45000)),
      result.then(r=>{throw r.error ?? Error('Model completed before interruption');})]);
    let live = false;
    const heartbeatDeadline = performance.now() + 1800;
    do {
      live = await host.verifyLiveLifecycleProbe(identity);
      if (!live) await delay(40);
    } while (!live && performance.now() < heartbeatDeadline);
    assert.ok(live,'The private engine must still have the local model request open.');
    const current = await slot();
    assert.equal(current.busy,true,'The owned model must be active immediately before intervention.');
    assert.equal(current.id,observed.id);
    assert.ok(Number.isSafeInteger(current.task) && current.task >= 0);
    const command = once(process,'message',{signal:AbortSignal.any([messages.signal,AbortSignal.timeout(12000)])});
    process.send({stage:'live',slot:current,at:Date.now()});
    const [action] = await command;
    assert.equal(action,'stop');
    const stale=await host.stopAndVerify(identity,randomUUID());
    assert.equal(stale.cleanup,'unknown');
    assert.equal(stale.reason,'stale-or-invalid-identity');
    // Signal the private namespace and close this attempt's upstream request.
    const stopping = host.stopAndVerify(identity);
    const concurrent=host.stopAndVerify(identity);
    controller.abort();
    const [stopped,alsoStopped]=await Promise.all([stopping,concurrent]);
    assert.equal(stopped.cleanup,'verified');
    assert.equal(alsoStopped.cleanup,'verified');
    assert.equal(stopped.evidence.liveStop?.pendingModelRequest,true);
    assert.deepEqual((await observedSlot(false,10000)).id,current.id);
    assert.ok((await result).error);
    claim.append({state:'interrupted',cleanup:'verified',modelSlot:'idle',modelOutcome:'unknown'});
    assert.equal((await host.stopAndVerify(identity)).cleanup,'verified');
    return {workerStopped:true,modelSlotIdle:true,staleStopRejected:true,concurrentStopVerified:true};
  } finally {
    messages.abort();
    controller.abort();
    if (identity && host.getSession(identity.nonce)) await host.stopAndVerify(identity);
    reserved.close();
  }
}
function controller(mode,name) {
  const child = fork(modulePath,[mode,name],{execArgv:[],windowsHide:true,stdio:['ignore','ignore','inherit','ipc']});
  const exit = once(child,'exit');
  return {child,exit};
}
async function finishChild(child, exit) {
  if (child.exitCode!==null || child.signalCode) return;
  const wait = async ms => {
    const timer = new AbortController();
    try { return await Promise.race([exit.then(()=>true),delay(ms,false,{signal:timer.signal})]); }
    finally { timer.abort(); }
  };
  if (await wait(1200)) return;
  child.kill();
  if (!await wait(3000)) throw Error('Child cleanup is unresolved.');
}
async function reply(child,exit,ms) {
  const cb = new AbortController();
  try {
    const signal = AbortSignal.any([cb.signal,AbortSignal.timeout(ms)]);
    const msg = await Promise.race([once(child,'message',{signal}).then(([v])=>v),
      exit.then(()=>{throw Error('Owned controller exited before its report');})]);
    if (msg.failure) throw Error(msg.failure);
    return msg;
  } finally { cb.abort(); }
}
const mode = process.argv[2];
if (mode==='--crash-host') {
  checkEnvironment();
  const worker=controller('--worker','restart');
  try {
    const live=await reply(worker.child,worker.exit,180000);
    assert.equal(live.stage,'live');
    const intervene=once(process,'message',{signal:AbortSignal.timeout(12000)});
    process.send(live);
    assert.equal((await intervene)[0],'interrupt');
    assert.equal(worker.child.kill(),true);
    await finishChild(worker.child,worker.exit);
    assert.equal(worker.child.signalCode,'SIGTERM');
    // The outer observer terminates this host before it launches a new controller.
    const disconnected=once(process,'disconnect',{signal:AbortSignal.timeout(10000)});
    process.send({stage:'controller-gone'});
    await disconnected;
  } catch(error) {
    process.exitCode=1;
    if(process.connected) process.send({failure:error.message});
  } finally {
    if(worker.child.exitCode===null && !worker.child.signalCode) worker.child.kill();
    await finishChild(worker.child,worker.exit);
    if(process.connected) process.disconnect();
  }
} else if (['--worker','--recover'].includes(mode)) {
  checkEnvironment();
  const name = process.argv[3];
  assert.ok(['stop','restart','fresh'].includes(name));
  try {
    let report;
    if (mode === '--recover') {
      report = await verifyRecovered(name);
    } else report = await runWorker(name);
    process.send({stage:'done',report},()=>process.disconnect());
  } catch (error) {
    process.exitCode=1;
    process.send({failure:error.message},()=>process.disconnect());
  }
} else {
  if(enabled) {
    checkEnvironment();
    process.env.CYDEWORKS_FIXTURE_REVISION=createFixtureBase(baseDir(),approvedTwoFileScope().original);
    openClaimRegistry(registryPath(),{initialize:true}).close();
  }
  for (const name of ['stop','restart','fresh']) {
    test('OpenCode with local Qwen on the Dell: '+name,{skip:!enabled ||
      (name === 'fresh' && process.env.CYDEWORKS_FRESH_PROPOSAL !== '1'), timeout:240000},async t=>{
      checkEnvironment();
      const deadline=performance.now()+215000;
      const remaining=cap=>{
        const ms=Math.floor(deadline-performance.now());
        if(ms<1) throw Error('Case deadline reached. Time reserved for owned child cleanup.');
        return Math.min(cap,ms);
      };
      const initial = await observedSlot(false,remaining(12000));
      assert.equal(initial.busy,false);
      const {child,exit} = controller(name==='restart'?'--crash-host':'--worker',name);
      try {
        const first = await reply(child,exit,remaining(190000));
        if (name === 'fresh') { assert.equal(first.report.dispatched,1); t.diagnostic(JSON.stringify(first.report)); return; }
        assert.equal(first.stage,'live');
        const current = await slot();
        assert.deepEqual(current,first.slot);
        assert.equal(current.id,initial.id);
        assert.ok(Date.now()-first.at<1500);
        const start = performance.now();
        if (name === 'stop') {
          const done = reply(child,exit,remaining(45000));
          child.send('stop');
          assert.equal((await done).report.workerStopped,true);
          await finishChild(child,exit);
        } else {
          const interrupted=reply(child,exit,remaining(10000));
          child.send('interrupt');
          assert.equal((await interrupted).stage,'controller-gone');
          assert.equal(child.kill(),true);
          await finishChild(child,exit);
          assert.equal(child.signalCode,'SIGTERM');
        }
        const idle = await observedSlot(false,remaining(12000));
        assert.equal(idle.id,current.id);
        const observedIdleAfterMs = Math.round(performance.now()-start);
        const recovery = controller('--recover',name);
        try {
          const found = await reply(recovery.child,recovery.exit,remaining(65000));
          assert.equal(found.report.replayAllowed,false);
          t.diagnostic(JSON.stringify({...found.report,slot:idle.id,modelTask:current.task,
            observedIdleAfterMs}));
        } finally { await finishChild(recovery.child,recovery.exit); }
      } finally {
        if (child.exitCode===null && !child.signalCode && child.connected) child.kill();
        await finishChild(child,exit);
      }
    });
  }
}
