import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openSubscriptionPolicy} from './subscription-policy.mjs';

const changed = error => error.status === 409 && error.code === 'SUBSCRIPTION_POLICY_CHANGED';
const invalid = error => error.status === 400 && error.code === 'INVALID_SUBSCRIPTION_POLICY';

test('routing is disabled by default and saved choices survive reopening the workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-subscription-policy-'));
  const path = join(dir, 'state.sqlite');
  let db;
  try {
    db = new DatabaseSync(path);
    const policy = openSubscriptionPolicy(db);
    assert.deepEqual(policy.get(), {version: 0, enabled: false, mode: 'switch-provider', allowedRoutes: []});
    assert.deepEqual(policy.save({version: 0, enabled: true, mode: 'wait-for-reset',
      allowedRoutes: ['local', 'codex-subscription']}),
    {version: 1, enabled: true, mode: 'wait-for-reset', allowedRoutes: ['codex-subscription', 'local']});
    db.close();
    db = new DatabaseSync(path);
    assert.deepEqual(openSubscriptionPolicy(db).get(), {version: 1, enabled: true,
      mode: 'wait-for-reset', allowedRoutes: ['codex-subscription', 'local']});
    assert.deepEqual(openSubscriptionPolicy(db).save({version: 1, enabled: false,
      mode: 'switch-provider', allowedRoutes: []}),
    {version: 2, enabled: false, mode: 'switch-provider', allowedRoutes: []});
  } finally {
    if (db) db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('stale saves cannot overwrite newer choices from another connection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-subscription-conflict-'));
  const path = join(dir, 'state.sqlite');
  const one = new DatabaseSync(path);
  const two = new DatabaseSync(path);
  try {
    const first = openSubscriptionPolicy(one);
    const second = openSubscriptionPolicy(two);
    const original = first.get();
    second.save({...original, enabled: true, allowedRoutes: ['local']});
    assert.throws(() => first.save({...original, enabled: true, allowedRoutes: ['codex-subscription']}), changed);
    assert.deepEqual(first.get(), {version: 1, enabled: true, mode: 'switch-provider', allowedRoutes: ['local']});
  } finally {
    one.close(); two.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('invalid, accessor-backed and unsupported route choices cannot change the saved policy', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const policy = openSubscriptionPolicy(db);
    const base = policy.get();
    let reads = 0;
    const accessor = {...base};
    Object.defineProperty(accessor, 'enabled', {enumerable: true, get() { reads++; return true; }});
    const badRoutes = ['local'];
    Object.defineProperty(badRoutes, '0', {get() { reads++; return 'local'; }});
    for (const value of [
      {...base, enabled: true}, {...base, allowedRoutes: ['metered-api']},
      {...base, allowedRoutes: ['local', 'local']}, {...base, mode: 'automatic'},
      {...base, version: -1}, {...base, enabled: 'true'}, {...base, extra: 'secret-canary'},
      {...base, allowedRoutes: new Array(1)}, {...base, allowedRoutes: badRoutes}, accessor,
    ]) assert.throws(() => policy.save(value), invalid);
    assert.equal(reads, 0);
    assert.deepEqual(policy.get(), base);
  } finally { db.close(); }
});

test('corrupt stored choices fail closed instead of silently enabling routing', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const policy = openSubscriptionPolicy(db);
    db.prepare('UPDATE workstation_subscription_policy SET enabled=1, allowed_routes=?').run('["metered-api"]');
    assert.throws(() => policy.get(), /Saved subscription routing policy is invalid/);
  } finally { db.close(); }
});
