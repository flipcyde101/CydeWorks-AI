import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createSubscriptionAdvice, readCodexQuota} from './native-subscription-quota.mjs';
import {quotaRecheckText} from './web-experience/views/auto-route.js';

const now = Date.parse('2026-11-27T20:00:00.000Z');
const reset = 1796354171;
const quotaResult = {rateLimitsByLimitId: {codex: {
  limitId: 'codex',
  primary: {windowDurationMins: 10080, usedPercent: 29, resetsAt: reset},
}}};

function fakeCodex({type = 'chatgpt', quota = quotaResult, stall = false, neverExits = false} = {}) {
  const calls = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => {
    child.killed = true;
    if (!neverExits) queueMicrotask(() => child.emit('close', null, 'SIGKILL'));
  };
  child.stdin.on('data', data => {
    const request = JSON.parse(data.toString());
    calls.push(request);
    if (stall || !request.id) return;
    const result = request.id === 1 ? {} : request.id === 2
      ? {account: {type, email: 'private-account-canary@example.invalid'}} : quota;
    queueMicrotask(() => child.stdout.write(JSON.stringify({id: request.id, result}) + '\n'));
  });
  return {calls, child, launch(executable, args, options) {
    assert.equal(executable, 'codex');
    assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
    assert.equal(options.windowsHide, true);
    assert.equal('OPENAI_API_KEY' in options.env, false);
    return child;
  }};
}

test('direct Codex quota accepts ChatGPT auth and sends quota-only RPCs', async () => {
  const {launch, calls, child} = fakeCodex();
  const result = await readCodexQuota({launch, clock: () => now});
  assert.deepEqual(calls.map(call => call.method),
    ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  assert.deepEqual(calls[2].params, {refreshToken: false});
  assert.deepEqual(calls[3].params, {excludeResetCreditDetails: true});
  assert.equal(result.observedAt, new Date(now).toISOString());
  assert.equal(result.windows[0].window, 'weekly');
  assert.equal(result.windows[0].remainingPercent, 71);
  assert.equal(JSON.stringify(result).includes('private-account-canary'), false);
  assert.equal(child.killed, true);
});

test('metered auth, malformed usage and a silent native process fail closed', async () => {
  const key = fakeCodex({type: 'apiKey'});
  assert.equal(await readCodexQuota({launch: key.launch, clock: () => now}), null);
  assert.equal(key.calls.some(call => call.method === 'account/rateLimits/read'), false);
  for (const primary of [
    {limitId: 'a-different-pool', primary: quotaResult.rateLimitsByLimitId.codex.primary},
    {limitId: 'codex', primary: {windowDurationMins: 300, usedPercent: -2, resetsAt: reset}},
    {limitId: 'codex', primary: {windowDurationMins: 300, usedPercent: 20, resetsAt: 'unknown'}},
  ]) {
    const fake = fakeCodex({quota: {rateLimits: primary}});
    assert.equal(await readCodexQuota({launch: fake.launch, clock: () => now}), null);
  }
  const slow = fakeCodex({stall: true});
  assert.equal(await readCodexQuota({launch: slow.launch, timeoutMs: 20}), null);
  assert.equal(slow.child.killed, true);
});

test('quota is shared across views, reuses in-flight reads and never grants approval', async () => {
  const fake = fakeCodex();
  const source = await readCodexQuota({launch: fake.launch, clock: () => now});
  let clock = now;
  let calls = 0;
  const advice = createSubscriptionAdvice({read: async () => { calls++; return source; }, clock: () => clock});
  const task = {id: 'native-quota-fixture', version: 3, source: 'private-task-canary'};
  assert.equal(advice.describe().quota.checked, false);
  await Promise.all([advice.refresh(), advice.refresh()]);
  await advice.refresh();
  assert.equal(calls, 1);
  const global = advice.describe();
  const scoped = advice.describe(task);
  assert.equal(scoped.taskVersion, 3);
  assert.equal(scoped.taskId, task.id);
  assert.deepEqual(global.quota, scoped.quota);
  assert.equal(scoped.executionAuthorized, false);
  assert.equal(scoped.advice.decision, 'ask');
  assert.equal(scoped.quota.source, 'codex-app-server');
  assert.equal(scoped.quota.windows.find(row => row.window === 'five-hour').state, 'missing');
  assert.equal(scoped.quota.windows.find(row => row.window === 'weekly').remainingBasisPoints, 7100);
  assert.deepEqual(scoped.quota.blockingWindows, [{window: 'five-hour', reason: 'missing', resetAtMs: null}]);
  assert.equal(scoped.quota.nextCapacityCheckAtMs, null);
  assert.equal(JSON.stringify(scoped).includes(task.source), false);
  clock += 300000;
  const stale = advice.describe();
  assert.equal(stale.quota.windows.find(row => row.window === 'weekly').state, 'stale');
  assert.equal(stale.quota.windows.find(row => row.window === 'weekly').remainingBasisPoints, null);
  assert.equal(stale.quota.blockingWindows.find(row => row.window === 'weekly').resetAtMs, null);
  assert.equal(stale.quota.nextCapacityCheckAtMs, null);
  await advice.refresh();
  assert.equal(calls, 2);
});

test('positive telemetry remains advice, and zero is kept distinct from missing', async () => {
  const result = {rateLimits: {primary: {windowDurationMins: 300, usedPercent: 100, resetsAt: reset},
    secondary: quotaResult.rateLimitsByLimitId.codex.primary}};
  for (const usedPercent of [100, 25]) {
    result.rateLimits.primary.usedPercent = usedPercent;
    const {launch} = fakeCodex({quota: result});
    const fixture = await readCodexQuota({launch, clock: () => now});
    const advice = createSubscriptionAdvice({read: async () => fixture, clock: () => now});
    await advice.refresh();
    const view = advice.describe({id: 'native-quota-fixture', version: 1});
    assert.equal(view.quota.windows.find(row => row.window === 'five-hour').remainingBasisPoints, (100 - usedPercent) * 100);
    assert.equal(view.executionAuthorized, false);
    assert.equal(view.advice.decision, 'ask');
    assert.match(view.advice.message, usedPercent === 100 ? /exhausted/ : /qualified connection/);
    assert.deepEqual(view.quota.blockingWindows, usedPercent === 100
      ? [{window: 'five-hour', reason: 'exhausted', resetAtMs: reset * 1000}] : []);
    assert.equal(view.quota.nextCapacityCheckAtMs, usedPercent === 100 ? reset * 1000 : null);
  }
});

test('both exhausted windows constrain the next capacity check without granting authority', async () => {
  const fixture = {observedAt: new Date(now).toISOString(), windows: [
    ['five-hour', reset - 60], ['weekly', reset],
  ].map(([window, at]) => ({pool: 'codex', window, usedPercent: 100, remainingPercent: 0,
    remainingTokens: null, limitTokens: null, resetsAt: new Date(at * 1000).toISOString(), state: 'fresh'}))};
  const controller = createSubscriptionAdvice({read: async () => fixture, clock: () => now});
  await controller.refresh();
  const {quota, executionAuthorized} = controller.describe();
  assert.deepEqual(quota.blockingWindows.map(row => row.window), ['five-hour', 'weekly']);
  assert.equal(quota.nextCapacityCheckAtMs, reset * 1000);
  assert.equal(executionAuthorized, false);
  assert.match(quotaRecheckText(quota, now), /Check capacity after .+ fresh reading is required/);
  assert.equal(quotaRecheckText(quota, now + 300000), null);
  assert.equal(quotaRecheckText(null, now), null);
});

test('a native child without verified exit prevents later checks from overlapping', async () => {
  let ms = now;
  let launches = 0;
  const fake = fakeCodex({neverExits: true});
  const advice = createSubscriptionAdvice({clock: () => ms, read: options => {
    launches++;
    return readCodexQuota({...options, launch: fake.launch, exitTimeoutMs: 20});
  }});
  await advice.refresh();
  assert.equal(advice.describe().quota.exitVerified, false);
  assert.equal(advice.describe().quota.available, false);
  ms += 60000;
  await advice.refresh();
  assert.equal(launches, 1);
});

test('workspace shutdown waits for the active quota child to close', async () => {
  const fake = fakeCodex({stall: true});
  let started;
  const launched = new Promise(resolve => { started = resolve; });
  const advice = createSubscriptionAdvice({clock: () => now, read: options =>
    readCodexQuota({...options, launch: (...args) => {
      const child = fake.launch(...args);
      started();
      return child;
    }})});
  const pending = advice.refresh();
  await launched;
  await advice.close();
  await pending;
  assert.equal(fake.child.killed, true);
  assert.equal(advice.describe().quota.available, false);
});
