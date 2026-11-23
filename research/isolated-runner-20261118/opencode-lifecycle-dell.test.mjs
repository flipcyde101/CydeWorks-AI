import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {lstatSync, mkdtempSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createOpenCodeStopWslAdapter, LIFECYCLE_PROBE_PROFILE} from './opencode-stop-wsl.mjs';
import {claimRun, reconcileClaim} from './runner-lifecycle.mjs';

const scope = {verification: 'actual-opencode-lifecycle', inference: 'namespace-fixture'};
const modulePath = fileURLToPath(import.meta.url);
const scratch = tmpdir();
const enabled = process.platform === 'win32' && process.env.CYDEWORKS_RUN_DELL_LIFECYCLE === '1';
const holdTimeoutMs = 35000;
const readinessTimeoutMs = 15000;
const stopTimeoutMs = 7000;
const initialControllerExitMs = 76000;
const replacementControllerExitMs = 26000;
const phaseMarginMs = 5000;
// Reserve time for startup, liveness, Stop, independent confirmation and
// cleanup of an owned worker if a check fails.
const stopCaseTimeoutMs = 2 * holdTimeoutMs + readinessTimeoutMs + 9 * stopTimeoutMs + phaseMarginMs;
const restartCaseTimeoutMs = initialControllerExitMs + replacementControllerExitMs + phaseMarginMs;

function assertPlainDirectories(dir) {
  assert.equal(realpathSync.native(dir).toLowerCase(), dir.toLowerCase(), 'The proof directory is redirected.');
  for (let current = dir; ; current = dirname(current)) {
    assert.ok(lstatSync(current).isDirectory(), 'The proof path must use ordinary directories.');
    if (dirname(current) === current) break;
  }
}

function assertScratch() {
  assert.match(scratch, /^D:\\Codex\\Projects\\_scratch\\cydeworks-opencode-proof-[0-9a-f]+$/i);
  assert.equal(dirname(modulePath).toLowerCase(), scratch.toLowerCase());
  assertPlainDirectories(scratch);
}

function assertJournalPath(path, kind) {
  const dir = dirname(path);
  assert.equal(dirname(dir).toLowerCase(), scratch.toLowerCase());
  assert.match(basename(dir), new RegExp('^' + kind + '-[a-zA-Z0-9]{6}$'));
  assert.equal(path, join(dir, 'claim.jsonl'));
  assertPlainDirectories(dir);
}

function journalHash(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 8192, 'The proof journal must be a bounded regular file.');
  assert.equal(realpathSync.native(path).toLowerCase(), path.toLowerCase());
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function adapter() {
  return createOpenCodeStopWslAdapter({profile: LIFECYCLE_PROBE_PROFILE, holdTimeoutMs, stopTimeoutMs});
}

async function observeAttempt(host, claim, captureIdentity) {
  const nonce = randomUUID();
  claim.beginDispatch(nonce);
  const identity = await host.start({nonce, record: observed => {
    captureIdentity(observed);
    claim.append({state: 'owned', identity: observed});
  }});
  const proof = await host.waitForLifecycleProbe(identity, readinessTimeoutMs);
  claim.append({state: 'fixture-request', ...proof});
  return identity;
}

async function restartReadback(path, expectedHash) {
  assert.match(expectedHash, /^[a-f0-9]{64}$/);
  assert.equal(journalHash(path), expectedHash);
  const recovered = reconcileClaim(path);
  assert.equal(journalHash(path), expectedHash);
  assert.equal(recovered.replayAllowed, false);
  assert.equal(recovered.state, 'unresolved');
  const rows = recovered.rows ?? [];
  assert.deepEqual(rows.map(row => row.state), ['claimed', 'launching', 'owned', 'fixture-request']);
  assert.deepEqual(rows[0].scope, scope);
  const ownership = rows[2].identity;
  assert.equal(ownership?.nonce, rows[1].nonce);
  assert.equal(ownership?.profile, LIFECYCLE_PROBE_PROFILE);
  const host = adapter();
  const deadline = performance.now() + 18000;
  while (performance.now() < deadline) {
    const remaining = Math.max(1, Math.floor(deadline - performance.now()));
    const result = await host.confirmAbsent(ownership, ownership.nonce, Math.min(remaining, stopTimeoutMs));
    assert.notEqual(result.reason, 'boot-changed');
    if (result.absent) return {
      attempt: rows[0].id, dispatchCount: 1, fixtureRequestCount: 1, replayAllowed: false,
      cleanup: 'verified', sameBoot: true, journalHash: expectedHash,
    };
    if (performance.now() < deadline) await delay(Math.min(200, deadline - performance.now()));
  }
  throw Error('The replacement controller could not confirm same-boot absence within its deadline.');
}

function launchController(mode, path, ...args) {
  return fork(modulePath, [mode, path, ...args], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
}

async function childReply(child, timeoutMs) {
  const done = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), done.signal]);
  try {
    const ended = once(child, 'exit', {signal}).then(([code]) => {
      throw Error(`Probe controller exited before its result (${code}).`);
    });
    const [reply] = await Promise.race([once(child, 'message', {signal}), ended]);
    if (reply.error) throw Error(reply.error);
    return reply;
  } finally {
    done.abort();
  }
}

async function closeController(child, exit) {
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await exit;
}

if (process.argv[2] === '--start-proof' || process.argv[2] === '--read-proof') {
  assert.ok(enabled && typeof process.send === 'function');
  assertScratch();
  const path = process.argv[3];
  assertJournalPath(path, 'restart');
  try {
    if (process.argv[2] === '--start-proof') {
      const host = adapter();
      const claim = claimRun(path, scope);
      let ownership;
      try {
        const identity = await observeAttempt(host, claim, observed => { ownership = observed; });
        const hash = journalHash(path);
        assert.equal(await host.verifyLiveLifecycleProbe(identity), true);
        process.send({attempt: claim.id, liveAt: Date.now(), journalHash: hash});
        try {
          await once(process, 'disconnect', {signal: AbortSignal.timeout(15000)});
        } catch (error) {
          if (error.name !== 'AbortError') throw error;
        }
      } finally {
        if (ownership) await host.stopAndVerify(ownership);
        claim.close();
      }
    } else {
      process.send(await restartReadback(path, process.argv[4]), () => process.disconnect());
    }
  } catch (error) {
    if (process.connected) process.send({error: error.message}, () => process.disconnect());
    else throw error;
  }
} else {
  test('Windows Stop drains the live OpenCode worker namespace and confirms absence', {skip: !enabled, timeout: stopCaseTimeoutMs}, async () => {
    assertScratch();
    const path = join(mkdtempSync(join(scratch, 'normal-stop-')), 'claim.jsonl');
    assertJournalPath(path, 'normal-stop');
    const claim = claimRun(path, scope);
    const host = adapter();
    let ownership;
    let cleanupVerified = false;
    try {
      const identity = await observeAttempt(host, claim, observed => { ownership = observed; });
      assert.equal((await host.stopAndVerify(identity, randomUUID())).cleanup, 'unknown');
      assert.equal(await host.verifyLiveLifecycleProbe(identity), true);
      const stopped = await host.stopAndVerify(identity);
      assert.equal(stopped.cleanup, 'verified', JSON.stringify(stopped));
      assert.equal(stopped.evidence.confirmedAbsent, true);
      assert.equal(stopped.evidence.liveStop?.pendingFixture, true, 'Stop must find the fixture request still pending.');
      assert.ok(stopped.evidence.liveStop.signalled.includes('init'));
      assert.equal(stopped.evidence.liveStop.sameBoot, true);
      cleanupVerified = true;
      const repeated = await host.stopAndVerify(identity);
      assert.equal(repeated.cleanup, 'verified');
      assert.equal(repeated.evidence.liveStop, undefined);
      claim.append({state: 'complete', cleanup: 'verified', inference: 'settled'});
      assert.equal(reconcileClaim(path).state, 'complete');
      assert.throws(() => claimRun(path, scope), {code: 'EEXIST'});
      console.log(JSON.stringify({proof: 'windows-stop', engine: 'pinned-opencode', inference: 'namespace-fixture',
        fixtureRequests: 1, inSessionSignal: 'init', cleanup: 'verified', sameBoot: true,
        independentlyAbsent: true, staleStopRejected: true, repeatedStop: 'verified'}));
    } finally {
      claim.close();
      if (ownership && !cleanupVerified) await host.stopAndVerify(ownership);
    }
  });

  test('a fresh Windows controller verifies the stopped OpenCode worker without dispatch replay', {skip: !enabled, timeout: restartCaseTimeoutMs}, async () => {
    assertScratch();
    const path = join(mkdtempSync(join(scratch, 'restart-')), 'claim.jsonl');
    assertJournalPath(path, 'restart');
    const first = launchController('--start-proof', path);
    const firstExit = once(first, 'exit', {signal: AbortSignal.timeout(initialControllerExitMs)});
    let ready;
    try {
      ready = await childReply(first, 65000);
      const age = Date.now() - ready.liveAt;
      assert.ok(Number.isSafeInteger(age) && age >= 0 && age <= 1000, 'Controller interruption must follow live evidence.');
      assert.equal(first.exitCode, null);
      assert.equal(first.signalCode, null);
      assert.equal(first.kill('SIGTERM'), true);
      assert.deepEqual(await firstExit, [null, 'SIGTERM']);
    } finally {
      await closeController(first, firstExit);
    }
    assert.equal(journalHash(path), ready.journalHash);
    const replacement = launchController('--read-proof', path, ready.journalHash);
    const replacementExit = once(replacement, 'exit', {signal: AbortSignal.timeout(replacementControllerExitMs)});
    try {
      const recovered = await childReply(replacement, 23000);
      assert.deepEqual(recovered, {attempt: ready.attempt, dispatchCount: 1, fixtureRequestCount: 1,
        replayAllowed: false, cleanup: 'verified', sameBoot: true, journalHash: ready.journalHash});
      assert.deepEqual(await replacementExit, [0, null]);
      assert.equal(journalHash(path), ready.journalHash);
      assert.throws(() => claimRun(path, scope), {code: 'EEXIST'});
      console.log(JSON.stringify({proof: 'windows-restart', engine: 'pinned-opencode', inference: 'namespace-fixture',
        dispatches: recovered.dispatchCount, fixtureRequests: recovered.fixtureRequestCount,
        controllerInterrupted: true, cleanup: recovered.cleanup, sameBoot: recovered.sameBoot,
        replayAllowed: recovered.replayAllowed, ownershipJournalUnchanged: true}));
    } finally {
      await closeController(replacement, replacementExit);
    }
  });
}
