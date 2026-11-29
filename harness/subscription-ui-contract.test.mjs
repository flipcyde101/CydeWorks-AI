// Synthetic contract coverage. Run only in the approved isolated test environment.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHttpAdapter} from './web-experience/adapters/http.js';
import {subscriptionPanel} from './web-experience/views/auto-route.js';

const snapshot = () => ({providers: [{id: 'codex', label: 'Codex subscription', status: 'sign-in-required',
  windows: [], reason: null}], policy: {enabled: false, mode: 'switch-provider', allowedRoutes: ['codex-subscription', 'local'], version: 4}});
const json = value => new Response(JSON.stringify(value), {status: 200, headers: {'Content-Type': 'application/json'}});

test('subscription adapter sends only the specified routes and bodies', async () => {
  const calls = [];
  const adapter = createHttpAdapter({fetchImpl: async (url, options) => {
    calls.push({url, options});
    if (url.endsWith('/codex/login')) return json({status: 'started', token: 'ignored'});
    if (url.endsWith('/policy')) return new Response(null, {status: 204});
    return json(snapshot());
  }});
  assert.deepEqual(await adapter.subscriptions(), snapshot());
  assert.deepEqual(await adapter.subscriptionLogin(), {status: 'started'});
  assert.deepEqual(await adapter.refreshSubscriptions(), snapshot());
  const policy = {...snapshot().policy, enabled: true, mode: 'wait-for-reset'};
  await adapter.saveSubscriptionPolicy({...policy, ignored: 'not sent'});
  assert.deepEqual(calls.map(call => [call.options.method, call.url]), [
    ['GET', '/api/subscriptions'], ['POST', '/api/subscriptions/codex/login'],
    ['POST', '/api/subscriptions/refresh'], ['POST', '/api/subscriptions/policy']]);
  assert.equal(calls[0].options.body, undefined);
  assert.deepEqual(JSON.parse(calls[1].options.body), {});
  assert.deepEqual(JSON.parse(calls[2].options.body), {});
  assert.deepEqual(JSON.parse(calls[3].options.body), policy);
  await assert.rejects(adapter.saveSubscriptionPolicy({...policy, allowedRoutes: ['paid-api']}));
  assert.equal(calls.length, 4);
});

test('malformed inventories and unknown login responses fail closed', async () => {
  const responses = [json({...snapshot(), policy: {...snapshot().policy, mode: 'paid'}}),
    json({...snapshot(), providers: [{...snapshot().providers[0], status: 'ready'}]}), json({status: 'ready'})];
  const adapter = createHttpAdapter({fetchImpl: async () => responses.shift()});
  await assert.rejects(adapter.subscriptions());
  await assert.rejects(adapter.refreshSubscriptions());
  await assert.rejects(adapter.subscriptionLogin());
});

test('subscription windows retain only the validated usage contract fields', async () => {
  const host = snapshot();
  host.providers[0].accountBinding = 'private-binding-canary';
  host.providers[0].windows = [
    {window: 'five-hour', remainingPercent: 0, resetAtMs: 1_800_000_000_000, accountBinding: 'private-binding-canary'},
    {window: 'weekly', remainingPercent: 100, resetAtMs: 1_801_000_000_000},
  ];
  const adapter = createHttpAdapter({fetchImpl: async () => json(host)});
  const result = await adapter.subscriptions();
  assert.deepEqual(result.providers[0].windows, [
    {window: 'five-hour', remainingPercent: 0, resetAtMs: 1_800_000_000_000},
    {window: 'weekly', remainingPercent: 100, resetAtMs: 1_801_000_000_000},
  ]);
  assert.equal(JSON.stringify(result).includes('private-binding-canary'), false);
});

test('subscription windows reject invalid percentages, reset times and names', async () => {
  const valid = {window: 'five-hour', remainingPercent: 27.125, resetAtMs: 1_800_000_000_000};
  const invalid = [
    {...valid, remainingPercent: -1}, {...valid, remainingPercent: 100.01},
    {...valid, remainingPercent: '50'}, {...valid, remainingPercent: null},
    {...valid, resetAtMs: -8_640_000_000_000_001}, {...valid, resetAtMs: 1.5}, {...valid, resetAtMs: 8_640_000_000_000_001},
    {...valid, resetAtMs: -1}, {...valid, resetAtMs: '1800000000000'}, {...valid, window: 'monthly'}, null,
  ];
  for (const window of invalid) {
    const host = snapshot();
    host.providers[0].windows = [window];
    const adapter = createHttpAdapter({fetchImpl: async () => json(host)});
    await assert.rejects(adapter.subscriptions());
    await assert.rejects(adapter.refreshSubscriptions());
  }
  const unknown=snapshot();
  unknown.providers[0].windows=[{...valid,resetAtMs:null}];
  const adapter=createHttpAdapter({fetchImpl:async()=>json(unknown)});
  assert.equal((await adapter.subscriptions()).providers[0].windows[0].resetAtMs,null);
  assert.equal((await adapter.refreshSubscriptions()).providers[0].windows[0].resetAtMs,null);
});

test('manual routes remain available and an automatic route is never invented from a capability flag', async () => {
  for (const flag of [undefined, false, true]) {
    const models = [{id: 'manual', engine: 'fixture', readiness: {eligible: true, reason: 'Ready'}},
      {id: 'auto-route', engine: 'auto-route', readiness: {eligible: true, reason: 'Ready'}}];
    const adapter = createHttpAdapter({fetchImpl: async () => json({models, autoRouteExecutionAvailable: flag})});
    const inventory = await adapter.listRoutes();
    assert.equal(inventory.autoRouteExecutionAvailable, flag === true);
    assert.equal(inventory.routes[0].readiness.eligible, true);
    assert.equal(inventory.routes[1].readiness.eligible, false);
    assert.equal(inventory.suggestion.routeKey, inventory.routes[0].key);
  }
});

class FakeNode {
  constructor(tag = '') { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.events = {}; this.checked = false; this.disabled = false; }
  append(...children) { this.children.push(...children); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(type, fn) { this.events[type] = fn; }
  get textContent() { return this.text ?? this.children.map(child => child.textContent).join(''); }
}
function fakeDom() {
  globalThis.Node = FakeNode;
  globalThis.document = {createElement: tag => new FakeNode(tag), createTextNode: text => Object.assign(new FakeNode('#text'), {text})};
}
const descendants = node => [node, ...node.children.flatMap(descendants)];

test('subscription panel exposes both modes, only allowed routes, and accessible current state', () => {
  fakeDom();
  const data = snapshot();
  data.providers[0].label = '<img src=x> private account binding';
  data.providers[0].reason = 'private account binding';
  data.providers[0].windows = [
    {window: 'five-hour', remainingPercent: 27.125, resetAtMs: 1_800_000_000_000},
    {window: 'weekly', remainingPercent: 80, resetAtMs: 1_801_000_000_000},
  ];
  const draft = {...data.policy, enabled: true, allowedRoutes: [...data.policy.allowedRoutes]};
  const edits = [];
  const actions = {subscriptionLogin() {}, refreshSubscriptions() {}, saveSubscriptionPolicy() {},
    editSubscriptionPolicy: (...args) => edits.push(args)};
  const subscription = {data, draft, loading: null, error: null, message: null, loginPending: false,
    loginUnknown: false, saveUnknown: false, mustRefresh: false};
  const panel = subscriptionPanel({subscription, actions, busy: false, executionAvailable: false});
  const nodes = descendants(panel), byFid = fid => nodes.find(node => node.dataset.fid === fid);
  assert.match(panel.textContent, /Saved: Disabled/);
  assert.match(panel.textContent, /Automatic execution is unavailable in this workspace/);
  assert.match(panel.textContent, /Five-hour window27\.125% remaining/);
  assert.match(panel.textContent, /Weekly window80% remaining/);
  assert.ok(panel.textContent.includes(new Date(1_800_000_000_000).toLocaleString([], {year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})));
  assert.ok(panel.textContent.includes(new Date(1_801_000_000_000).toLocaleString([], {year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})));
  assert.doesNotMatch(panel.textContent, /private account binding/);
  assert.equal(nodes.some(node => node.tag === 'img'), false);
  assert.equal(byFid('policy-switch').checked, true);
  assert.equal(byFid('policy-wait').checked, false);
  assert.ok(byFid('policy-route-codex-subscription'));
  assert.ok(byFid('policy-route-local'));
  assert.equal(nodes.filter(node => node.tag === 'input' && node.attributes.type === 'checkbox').length, 3);
  byFid('policy-wait').events.change();
  assert.deepEqual(edits, [['mode', 'wait-for-reset']]);
  assert.ok(nodes.some(node => node.attributes['aria-live'] === 'polite'));
  const held = subscriptionPanel({subscription: {...subscription, saveUnknown: true, error: 'Outcome unknown.'},
    actions, busy: false, executionAvailable: true});
  assert.equal(descendants(held).find(node => node.dataset.fid === 'policy-save').disabled, true);
  assert.match(held.textContent, /Outcome unknown/);
  assert.match(held.textContent, /fresh eligible Ollama route/);
  assert.doesNotMatch(held.textContent, /per-task.*approval|required.*approval/i);
});
