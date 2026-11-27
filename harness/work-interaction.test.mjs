import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readSourceFile} from './web-experience/logic/parity.js';

const application = await readFile(new URL('./web-experience/app.js', import.meta.url), 'utf8');
const controller = application.replace(/^import .+;\r?$/gm, '');
const turn = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const value = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {value, resolve, reject};
}

async function browser(adapter) {
  const noop = () => {};
  const element = {remove: noop, focus: noop, querySelector: () => null};
  const location = {hash: '#/work'};
  const events = new Map();
  const lockChannels=[];
  const imports = {};
  for (const [, list] of application.matchAll(/^import \{([^}]+)\}/gm))
    for (const name of list.split(',').map(item => item.trim())) imports[name] = noop;
  Object.assign(imports, {
    readSourceFile, classifyError: error => ({kind: error.status === 401 ? 'locked' : 'unknown', message: error.message}),
    mode: {synthetic: false}, readAdapterMode: () => 'http',
    createHttpAdapter: () => ({session: async () => ({unlocked: true}), listTasks: async () => ({tasks: []}),
      listRoutes: async id => ({routes: [], taskId: id}), audit:async()=>({}), ...adapter}),
  });
  const api = await runInNewContext('(async()=>{' + controller + '\nreturn {state, actions, loop};})()', {
    ...imports, crypto:webcrypto,TextEncoder,
    BroadcastChannel:class {constructor(){lockChannels.push(this);} postMessage(){}},location, history: {replaceState: noop}, setTimeout: noop,
    document: {getElementById: () => element, querySelector: () => element},
    window: {addEventListener: (name, listener) => events.set(name, listener)},
  });
  return {...api, sharedLock(){lockChannels[0].onmessage({data:'locked'});},
    go(hash) { location.hash = hash; events.get('hashchange')(); }};
}
const draft = id => ({id, status: 'draft', version: 1});

test('the newest task can open while the previous task read is stalled', async () => {
  const first = deferred();
  const other = await browser({getTask: id => id === 'a' ? first.value : Promise.resolve(draft(id))});
  other.go('#/task/a');
  other.go('#/task/b');
  await turn();
  const openedWhileAWasPending = other.state.task?.id;
  first.resolve(draft('a'));
  await turn();
  assert.equal(openedWhileAWasPending, 'b');
  assert.equal(other.state.task.id, 'b');
  assert.equal(other.state.routes.taskId, 'b');
});

test('Lock signaled by a superseded task read conceals the active session', async () => {
  const first = deferred();
  const other = await browser({getTask: id => id === 'a' ? first.value : Promise.resolve(draft(id))});
  other.go('#/task/a');
  other.go('#/task/b');
  await turn();
  first.reject(Object.assign(Error('Locked'), {status: 401}));
  await turn();
  assert.equal(other.state.session.unlocked, false);
  assert.equal(other.state.task, null);
});

test('the latest file selection wins even when an older read finishes last', async () => {
  const first = deferred();
  const view = await browser();
  view.go('#/new');
  view.actions.compose({kind: 'change'});
  const slow = view.actions.loadSourceFile({size: 5, name: 'first.txt', text: () => first.value});
  await view.actions.loadSourceFile({size: 6, name: 'second.txt', text: async () => 'SECOND'});
  first.resolve('FIRST');
  await slow;
  assert.equal(view.state.compose.source, 'SECOND');
  assert.equal(view.state.compose.filename, 'second.txt');
});

test('a draft cannot regain a pending file after Discard or a manual edit', async () => {
  const view = await browser();
  view.go('#/new');
  const first = deferred();
  const slow = view.actions.loadSourceFile({size: 4, name: 'discard.txt', text: () => first.value});
  view.actions.discardCompose();
  first.resolve('TEXT');
  await slow;
  assert.equal(view.state.compose.source, '');

  const second = deferred();
  const next = view.actions.loadSourceFile({size: 4, name: 'other.txt', text: () => second.value});
  view.actions.compose({source: 'Owner entry'});
  second.reject(Error('Delayed read failed'));
  await next;
  assert.equal(view.state.compose.source, 'Owner entry');
  assert.equal(view.state.compose.error, null);
});

test('a pending source read must settle before a draft can be saved', async () => {
  const first = deferred();
  const created = [];
  const view = await browser({createTask: fields => { created.push(fields); return draft('new'); }});
  view.go('#/new');
  view.actions.compose({source: 'Old selection'});
  const loading = view.actions.loadSourceFile({size: 4, name: 'new.txt', text: () => first.value});
  await view.actions.submitScope();
  first.resolve('TEXT');
  await loading;
  assert.equal(created.length, 0);
  await view.actions.submitScope();
  assert.equal(created.length, 1);
  assert.equal(created[0].source, 'TEXT');
});

test('a delayed task poll cannot replace the newer Stop response', async () => {
  const delayed=deferred();
  const candidate = phase => ({id:'fixed',status:'running',version:2,qualified:{phase}});
  let phase='inference',reads=0;
  const view=await browser({
    getTask:async()=>++reads===2?delayed.value:candidate(phase),
    qualifiedAction:async()=>{phase='stopping';},
  });
  view.go('#/task/fixed');
  await turn();
  const oldPoll=view.loop();
  assert.equal(reads,2,'The poll must start its task read before the Stop action.');
  await view.actions.qualifiedAction('fixed','stop',{generation:'current'});
  assert.equal(view.state.task.qualified.phase,'stopping');
  delayed.resolve(candidate('inference'));
  await oldPoll;
  assert.equal(view.state.task.qualified.phase,'stopping');
});

test('running tasks without terminal details use the ordinary task poll', async () => {
  let reads=0, terminalReads=0;
  const task={id:'fixed',status:'running',version:2,qualified:{phase:'inference'}};
  const view=await browser({
    getTask:async()=>{reads++;return task;},
    terminalLive:async()=>{terminalReads++;throw Error('Unexpected terminal request');},
  });
  view.go('#/task/fixed');
  await turn();
  await view.loop();
  assert.equal(reads,2);
  assert.equal(terminalReads,0);
  assert.equal(view.state.connection,'connected');
});

for (const [label, provider, inputMode, connection, needsReconcile, useDelta] of [
  ['OpenCode with ordinary controls', 'opencode', 'readonly', 'connected', false, true],
  ['a fixture with scoped controls', 'fixture', 'scoped', 'connected', false, true],
  ['a fixture with ordinary controls', 'fixture', 'readonly', 'connected', false, false],
  ['OpenCode during reconnect', 'opencode', 'scoped', 'reconnecting', false, false],
  ['OpenCode awaiting saved-state reconciliation', 'opencode', 'scoped', 'connected', true, false],
  ['scoped controls with no attempts array', undefined, 'scoped', 'connected', false, true],
  ['ordinary controls with a non-array attempts value', null, 'readonly', 'connected', false, false],
]) {
  test('running-task polling chooses the correct read for ' + label, async () => {
    const requestLog = [];
    const control = {attemptId: 'attempt-2', inputMode};
    const previous = {
      id: 'fixed', status: 'running', version: 2,
      ...(provider === undefined ? {} : {attempts: provider === null ? {provider: 'opencode'}
        : [{provider: 'fixture'}, {provider}]}),
      live: {control, terminal: [{seq: 8, text: 'previous'}]},
    };
    const saved = {...previous, version: 3};
    const view = await browser({
      getTask: async id => {
        requestLog.push(['task', id]);
        return requestLog.length === 1 ? previous : saved;
      },
      terminalLive: async (...args) => {
        requestLog.push(['delta', ...args]);
        return {
          live: {control}, version: 2, history: 'continuous',
          entries: [{seq: 9, text: 'next'}],
        };
      },
    });
    view.go('#/task/fixed');
    await turn();
    assert.equal(view.state.task.version, 2);
    view.state.connection = connection;
    view.state.needsReconcile = needsReconcile;

    await view.loop();
    if (useDelta) {
      assert.deepEqual(requestLog, [['task', 'fixed'], ['delta', 'fixed', 'attempt-2', 8]]);
      assert.equal(view.state.task.version, 2);
      assert.deepEqual(Array.from(view.state.task.live.terminal, item => item.seq), [8, 9]);
    } else {
      assert.deepEqual(requestLog, [['task', 'fixed'], ['task', 'fixed']]);
      assert.equal(view.state.task.version, 3);
    }
    assert.equal(view.state.connection, 'connected');
    assert.equal(view.state.needsReconcile, false);
  });
}

test('a shared Lock fences Restore while the list is loading', async () => {
  const delayed=deferred(),reading=deferred();
  const view=await browser({
    restoreTask:async()=>draft('restored'),
    listTasks:()=>{reading.resolve();return delayed.value;},
  });
  view.go('#/data');
  await turn();
  const restoring=view.actions.restoreTask('restored',1);
  await reading.value;
  view.sharedLock();
  delayed.resolve({tasks:[]});
  await restoring;
  assert.equal(view.state.session.unlocked,false);
  assert.equal(view.state.task,null);
  assert.equal(view.state.notice,null);
  assert.equal(view.state.path[0],'data');
});
