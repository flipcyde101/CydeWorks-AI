import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createOpenCodeStopWslAdapter, LIFECYCLE_PROBE_PROFILE} from './opencode-stop-wsl.mjs';
import {claimRun, reconcileClaim} from './runner-lifecycle.mjs';

const scope = {verification: 'actual-opencode-lifecycle', inference: 'namespace-fixture'};
const trustedScratch = process.platform === 'win32' &&
  process.env.CYDEWORKS_RUN_DELL_LIFECYCLE === '1' &&
  /^D:\\Codex\\Projects\\_scratch\\cydeworks-opencode-proof-[0-9a-f]+$/i.test(tmpdir());
const modulePath = fileURLToPath(import.meta.url);

function adapter() {
  return createOpenCodeStopWslAdapter({profile: LIFECYCLE_PROBE_PROFILE, holdTimeoutMs: 10000, stopTimeoutMs: 7000});
}

async function observeAttempt(host, claim) {
  const nonce = randomUUID();
  claim.beginDispatch(nonce);
  const identity = await host.start({nonce,
    record: observed => claim.append({state: 'owned', identity: observed})});
  const proof = await host.waitForLifecycleProbe(identity);
  claim.append({state: 'fixture-request', ...proof});
  return identity;
}

function recordedIdentity(path) {
  return reconcileClaim(path).rows?.find(row => row.state === 'owned')?.identity;
}

async function restartReadback(path) {
  const recovered = reconcileClaim(path);
  assert.equal(recovered.replayAllowed, false);
  const rows = recovered.rows ?? [];
  const ownership = rows.find(row => row.state === 'owned')?.identity;
  const result = {
    attempt: rows[0]?.id,
    dispatchCount: rows.filter(row => row.state === 'launching').length,
    fixtureRequestCount: rows.filter(row => row.state === 'fixture-request').length,
    replayAllowed: recovered.replayAllowed,
    cleanup: 'unknown',
  };
  if (!ownership) return result;
  const host = adapter();
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    if ((await host.confirmAbsent(ownership)).absent) return {...result, cleanup: 'verified'};
    await delay(200);
  }
  return result;
}

function launchController(mode, path) {
  return fork(modulePath, [mode, path], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
}

async function childReply(child, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const ended = once(child, 'exit', {signal: deadline}).then(([code]) => {
    throw Error(`Probe controller exited before its result (${code}).`);
  });
  const [reply] = await Promise.race([once(child, 'message', {signal: deadline}), ended]);
  if (reply.error) throw Error(reply.error);
  return reply;
}

if (process.argv[2] === '--start-proof' || process.argv[2] === '--read-proof') {
  assert.ok(trustedScratch, 'Run the Dell proof from its dedicated D: scratch.');
  const path = process.argv[3];
  try {
    if (process.argv[2] === '--start-proof') {
      const host = adapter();
      const claim = claimRun(path, scope);
      try {
        const identity = await observeAttempt(host, claim);
        assert.equal((await host.confirmAbsent(identity)).absent, false);
        process.send({attempt: claim.id, ready: true});
        await once(process, 'disconnect', {signal: AbortSignal.timeout(26000)});
      } finally {
        const ownership = recordedIdentity(path);
        if (ownership) await host.stopAndVerify(ownership);
        claim.close();
      }
    } else {
      process.send(await restartReadback(path), () => process.disconnect());
    }
  } catch (error) {
    process.send?.({error: error.message}, () => process.disconnect());
  }
} else {
  test('Windows Stop drains the live OpenCode worker namespace and confirms absence', {skip: !trustedScratch, timeout: 50000}, async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'normal-stop-')), 'claim.jsonl');
    const claim = claimRun(path, scope);
    const host = adapter();
    let identity;
    try {
      identity = await observeAttempt(host, claim);
      assert.equal((await host.confirmAbsent(identity)).absent, false);
      assert.equal((await host.stopAndVerify(identity, randomUUID())).cleanup, 'unknown');
      assert.equal((await host.confirmAbsent(identity)).absent, false);
      const stopped = await host.stopAndVerify(identity);
      assert.equal(stopped.cleanup, 'verified', JSON.stringify(stopped));
      assert.equal(stopped.evidence.confirmedAbsent, true);
      assert.equal((await host.stopAndVerify(identity)).cleanup, 'verified');
      claim.append({state: 'complete', cleanup: 'verified', inference: 'settled'});
      assert.equal(reconcileClaim(path).state, 'complete');
      assert.throws(() => claimRun(path, scope), {code: 'EEXIST'});
      console.log(JSON.stringify({proof: 'windows-stop', engine: 'pinned-opencode', inference: 'namespace-fixture',
        fixtureRequests: 1, cleanup: 'verified', independentlyAbsent: true, staleStopRejected: true, repeatedStop: 'verified'}));
    } finally {
      claim.close();
      const ownership = identity ?? recordedIdentity(path);
      if (ownership && reconcileClaim(path).state !== 'complete') await host.stopAndVerify(ownership);
    }
  });

  test('a fresh Windows controller verifies the stopped OpenCode worker without dispatch replay', {skip: !trustedScratch, timeout: 55000}, async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'restart-')), 'claim.jsonl');
    const first = launchController('--start-proof', path);
    const exited = once(first, 'exit', {signal: AbortSignal.timeout(50000)});
    let ready;
    try {
      ready = await childReply(first, 23000);
      assert.equal(ready.ready, true);
    } finally {
      if (first.exitCode === null && first.signalCode === null) first.kill();
      await exited;
    }
    const before = readFileSync(path);
    const replacement = launchController('--read-proof', path);
    try {
      const recovered = await childReply(replacement, 19000);
      assert.deepEqual(recovered, {attempt: ready.attempt, dispatchCount: 1, fixtureRequestCount: 1,
        replayAllowed: false, cleanup: 'verified'});
      assert.deepEqual(readFileSync(path), before);
      assert.throws(() => claimRun(path, scope), {code: 'EEXIST'});
      console.log(JSON.stringify({proof: 'windows-restart', engine: 'pinned-opencode', inference: 'namespace-fixture',
        dispatches: recovered.dispatchCount, fixtureRequests: recovered.fixtureRequestCount,
        cleanup: recovered.cleanup, replayAllowed: recovered.replayAllowed, ownershipJournalUnchanged: true}));
    } finally {
      if (replacement.exitCode === null && replacement.signalCode === null) {
        const replacementExited = once(replacement, 'exit', {signal: AbortSignal.timeout(9000)});
        replacement.kill();
        await replacementExited;
      }
    }
  });
}
