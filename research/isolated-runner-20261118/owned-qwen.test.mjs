import assert from 'node:assert/strict';
import test from 'node:test';
import * as ownership from './opencode-stop-wsl.mjs';

test('the two-file local Qwen route requires a durable identity before opening a worker', async () => {
  assert.equal(ownership.LOCAL_QWEN_PROFILE, 'opencode-qwen-two-file');
  let spawned = 0;
  const adapter = ownership.createOpenCodeStopWslAdapter({
    profile: ownership.LOCAL_QWEN_PROFILE, spawnGuest() { spawned++; },
  });
  await assert.rejects(adapter.start(), /Durable identity/);
  assert.equal(spawned, 0);
  assert.equal(adapter.actualOpenCodeEnabled, false);
  assert.equal(adapter.qualificationScope, 'local-qwen-two-file');
  assert.throws(() => adapter.sendModelMessage({}, {}), /matching active/i);
});
