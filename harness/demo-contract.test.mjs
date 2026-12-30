import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createDemoBackend} from './web-experience/demo/backend.js';
import {assertAdapter} from './web-experience/adapters/contract.js';

test('the demo opens with sample tasks but cannot inspect live subscriptions', async () => {
  const demo = assertAdapter(await createDemoBackend({
    sha256: async text => createHash('sha256').update(text).digest('hex'),
  }));
  assert.equal((await demo.session()).unlocked, false);
  await demo.unlock();
  assert.equal((await demo.session()).unlocked, true);
  assert.ok((await demo.listTasks()).tasks.some(task => task.title === 'Intake handoff brief'));
  const routes = await demo.listRoutes();
  assert.equal(routes.executionAuthorized, false);
  assert.ok(!routes.autoRouteAvailable);
  await assert.rejects(demo.autoRoute(), {status: 404});
  await assert.rejects(demo.autoRoute(undefined, true), {status: 404});
  await demo.lock();
  await assert.rejects(demo.autoRoute(), {status: 401});
});
