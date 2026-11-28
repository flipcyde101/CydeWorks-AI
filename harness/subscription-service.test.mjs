import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {openSubscriptionPolicy} from './subscription-policy.mjs';
import {createSubscriptionService} from './subscription-service.mjs';

const binding = 'a'.repeat(64);
const now = 1_795_891_200_000;
const available = {status: 'ready', reason: null, accountBinding: binding,
  teardown: 'process-exit-verified', secret: 'private-canary',
  quota: {observedAtMs: now, windows: [
    {window: 'five-hour', remainingPercent: 70, resetAtMs: now + 3_600_000},
    {window: 'weekly', remainingPercent: 30, resetAtMs: now + 86_400_000},
  ]}};

test('inventory reports only verified connection facts and expires cached status', async () => {
  const db = new DatabaseSync(':memory:');
  let time = now, calls = 0;
  try {
    const service = createSubscriptionService({policy: openSubscriptionPolicy(db), clock: () => time,
      driver: {async probe() { calls++; return available; }}});
    assert.equal(service.inventory().providers[0].status, 'unavailable');
    const result = await service.refresh();
    assert.equal(calls, 1);
    assert.equal(result.providers[0].status, 'signed-in');
    assert.equal(result.providers[0].windows.length, 2);
    assert.doesNotMatch(JSON.stringify(result), /private-canary|aaaaaaaaaaaa/);
    time += 300_000;
    assert.equal(service.inventory().providers[0].status, 'unavailable');
    await service.close();
  } finally { db.close(); }
});

test('provider sign-in is reflected only after a confirmed result', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let signIns = 0;
    const service = createSubscriptionService({policy: openSubscriptionPolicy(db), clock: () => now,
      driver: {
        async probe() { return {reason: 'sign-in-required', teardown: 'process-exit-verified'}; },
        async startLogin() { signIns++; return {...available, quota: null}; },
      }});
    assert.equal((await service.refresh()).providers[0].status, 'sign-in-required');
    assert.deepEqual(await service.login(), {status: 'signed-in'});
    assert.equal(service.inventory().providers[0].status, 'signed-in');
    assert.deepEqual(await service.login(), {status: 'signed-in'});
    assert.equal(signIns, 1);
    await service.close();
  } finally { db.close(); }
});

test('failed checks never disclose provider errors or claim a successful sign-in', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const service = createSubscriptionService({policy: openSubscriptionPolicy(db), clock: () => now,
      driver: {async probe() { throw Error('secret-canary'); }, async startLogin() { throw Error('secret-canary'); }}});
    assert.equal((await service.refresh()).providers[0].status, 'unavailable');
    assert.deepEqual(await service.login(), {status: 'unavailable'});
    assert.doesNotMatch(JSON.stringify(service.inventory()), /secret-canary/);
    await service.close();
  } finally { db.close(); }
});

test('closing the service aborts a pending check and ignores its late result', async () => {
  const db = new DatabaseSync(':memory:');
  let release, seenSignal;
  try {
    const service = createSubscriptionService({policy: openSubscriptionPolicy(db), clock: () => now,
      driver: {probe({signal}) { seenSignal = signal; return new Promise(resolve => { release = resolve; }); }}});
    const pending = service.refresh();
    assert.equal(seenSignal.aborted, false);
    const closing = service.close();
    assert.equal(seenSignal.aborted, true);
    release(available);
    assert.equal((await pending).providers[0].status, 'unavailable');
    await closing;
  } finally { db.close(); }
});

test('saved routing choices are returned without automatically starting provider work', async () => {
  const db = new DatabaseSync(':memory:');
  let calls = 0;
  try {
    const service = createSubscriptionService({policy: openSubscriptionPolicy(db),
      driver: {probe() { calls++; }, startLogin() { calls++; }}});
    const policy = service.inventory().policy;
    service.savePolicy({...policy, enabled: true, allowedRoutes: ['local']});
    assert.deepEqual(service.inventory().policy.allowedRoutes, ['local']);
    assert.equal(calls, 0);
    await service.close();
  } finally { db.close(); }
});

test('expired reset times and a busy refresh do not present old quota as current',async()=>{
  const db=new DatabaseSync(':memory:');let time=now,release;
  try {
    let held=false;
    const service=createSubscriptionService({policy:openSubscriptionPolicy(db),clock:()=>time,
      driver:{probe(){return held?new Promise(resolve=>{release=resolve;}):Promise.resolve(available);}}});
    await service.refresh();
    time=now+3_600_000;
    assert.deepEqual(service.inventory().providers[0].windows,[]);
    time=now;held=true;
    const pending=service.refresh();
    const busy=await service.refresh();
    assert.equal(busy.refreshStatus,'busy');assert.deepEqual(busy.providers[0].windows,[]);
    release(available);await pending;await service.close();
  } finally {db.close();}
});

test('aborting an admitted sign-in prevents a late handoff and allows an authoritative check',async()=>{
  const db=new DatabaseSync(':memory:');let release,signal,opened=false;
  try {
    const service=createSubscriptionService({policy:openSubscriptionPolicy(db),driver:{startLogin(options){
      signal=options.signal;
      return new Promise(resolve=>{release=()=>{if(!signal.aborted&&options.authorizeHandoff())opened=true;
        resolve({status:'ready',accountBinding:binding,teardown:'process-exit-verified'});};});
    }}});
    assert.deepEqual(service.startLogin({authorizeHandoff:()=>true}),{status:'started'});
    assert.equal(service.loginStatus().status,'pending');
    service.abortLogin();assert.equal(signal.aborted,true);release();
    for(let i=0;i<5&&service.loginStatus().status==='pending';i++)await Promise.resolve();
    assert.equal(service.loginStatus().status,'cancelled');assert.equal(opened,false);
    await service.close();
  } finally {db.close();}
});
