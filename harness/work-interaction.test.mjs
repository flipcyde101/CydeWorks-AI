import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readSourceFile} from './web-experience/logic/parity.js';
import * as approval from './web-experience/logic/approval.js';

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
    ...approval,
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

test('context previews clear on route changes and delayed results cannot return after Lock',async()=>{
  const delayed=deferred();
  const route={key:'local-a',id:'qwen3:1.7b',type:'local',engine:'ollama',backend:'ollama',
    identity:{value:'a'.repeat(64)},readiness:{eligible:true}};
  const alternative={...route,key:'local-b',id:'other-local-model'};
  const preview={projectId:'default-workspace',taskId:'a',bindingDigest:'b'.repeat(64),
    included:[{entryId:'format',revisionId:'a'.repeat(64),approvalId:'appr-1'}],promptText:'SYNTHETIC_CONTEXT_PREVIEW'};
  let request=0;
  const view=await browser({getTask:id=>Promise.resolve({...draft(id),sourceHash:'c'.repeat(64),attempts:[]}),
    listRoutes:async()=>({routes:[route,alternative],suggestion:{routeKey:route.key}}),
    listProjectContext:async()=>({entries:[{entryId:'format',status:'approved'}]}),
    previewProjectContext:async()=>++request===1?preview:await delayed.value});
  view.go('#/task/a');
  await turn();
  await view.actions.loadProjectContext();
  view.actions.toggleProjectContext('format',true);
  view.actions.setApprove(true);
  assert.equal(view.state.approve,false);
  await view.actions.previewProjectContext();
  assert.equal(view.state.projectContext.review.promptText,preview.promptText);
  view.actions.setApprove(true);
  assert.equal(view.state.approve,true);
  view.actions.selectRoute(alternative.key);
  assert.equal(view.state.projectContext.review,null);
  assert.equal(view.state.approve,false);
  const pending=view.actions.previewProjectContext();
  view.sharedLock();
  delayed.resolve(preview);
  await pending;
  assert.equal(view.state.projectContext,null);
  assert.equal(view.state.approval,null);
});

test('the context approval sends one exact reviewed digest without prompt text',async()=>{
  const requests=[];
  const route={key:'local-a',id:'qwen3:1.7b',type:'local',engine:'ollama',backend:'ollama',
    identity:{value:'a'.repeat(64)},readiness:{eligible:true}};
  const subject={...draft('a'),sourceHash:'c'.repeat(64),attempts:[]};
  const digest='d'.repeat(64);
  const view=await browser({getTask:async()=>subject,
    listRoutes:async()=>({routes:[route],suggestion:{routeKey:route.key}}),
    listProjectContext:async()=>({entries:[{entryId:'approved-note',status:'approved'}]}),
    previewProjectContext:async()=>({projectId:'default-workspace',taskId:'a',bindingDigest:digest,
      included:[{entryId:'approved-note',revisionId:'e'.repeat(64),approvalId:'appr-1'}],promptText:'CONTEXT_SHOULD_NOT_BE_IN_RUN_BODY'}),
    async run(taskId,body){
      requests.push({taskId,body});
      return {...subject,status:'running',attempts:[{id:'attempt'}]};
    }});
  view.go('#/task/a');
  await turn();
  await view.actions.loadProjectContext();
  view.actions.toggleProjectContext('approved-note',true);
  await view.actions.previewProjectContext();
  view.actions.setApprove(true);
  await view.actions.run();
  assert.equal(requests.length,1);
  assert.equal(requests[0].taskId,'a');
  assert.equal(requests[0].body.contextBindingDigest,digest);
  assert.equal(JSON.stringify(requests[0].body.contextEntryIds),'["approved-note"]');
  assert.doesNotMatch(JSON.stringify(requests),/CONTEXT_SHOULD_NOT_BE_IN_RUN_BODY/);
  assert.equal(view.state.projectContext,null);
});

test('a newer selected entry clears an old review and a refused refresh cannot expose a duplicate approval',async()=>{
  const route={key:'local-a',id:'qwen3:1.7b',type:'local',engine:'ollama',backend:'ollama',
    identity:{value:'a'.repeat(64)},readiness:{eligible:true}};
  const subject={...draft('a'),sourceHash:'c'.repeat(64),attempts:[]};
  const older='e'.repeat(64),newer='f'.repeat(64);
  let writes=0;
  const view=await browser({getTask:async()=>subject,listRoutes:async()=>({routes:[route],suggestion:{routeKey:route.key}}),
    async listProjectContext(){
      if(writes)throw Error('Synthetic library refresh failure');
      return {entries:[{entryId:'approved-note',status:'approved'}]};
    },
    inspectProjectContext:async()=>({entryId:'approved-note',revisionId:newer,status:'pending-approval',approval:null}),
    previewProjectContext:async()=>({projectId:'default-workspace',taskId:'a',bindingDigest:'d'.repeat(64),
      included:[{entryId:'approved-note',revisionId:older,approvalId:'appr-1'}],promptText:'SYNTHETIC_PREVIOUS_TEXT'}),
    async saveProjectContext(){writes++;}});
  view.go('#/task/a');
  await turn();
  await view.actions.loadProjectContext();
  view.actions.toggleProjectContext('approved-note',true);
  await view.actions.previewProjectContext();
  view.actions.setApprove(true);
  await view.actions.inspectProjectContext('approved-note');
  assert.equal(view.state.projectContext.review,null);
  assert.equal(view.state.approve,false);
  assert.equal(JSON.stringify(view.state.projectContext.entryIds),'["approved-note"]');
  await view.actions.saveProjectContext('approve',{entryId:'approved-note'});
  assert.equal(writes,1);
  assert.equal(view.state.projectContext.detail,null);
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

test('terminal polling uses the active supported stream and falls back when its view is stale', async () => {
  const scenarios = [
    {provider: 'opencode', inputMode: 'read-only', terminal: true, task: false},
    {provider: 'fixture', inputMode: 'scoped', terminal: true, task: false},
    {provider: 'fixture', inputMode: 'read-only', terminal: false, task: true},
    {provider: 'opencode', inputMode: 'read-only', connection: 'reconnecting', terminal: false, task: true},
    {provider: 'opencode', inputMode: 'read-only', reconcile: true, terminal: false, task: true},
    {provider: 'opencode', inputMode: 'read-only', staleVersion: true, terminal: true, task: true},
  ];
  for (const scenario of scenarios) {
    const calls = [];
    const control = {attemptId: 'attempt-one', inputMode: scenario.inputMode};
    const task = {id: 'fixed', status: 'running', version: 2,
      attempts: [{provider: scenario.provider}], live: {control, terminal: [{seq: 2}]}};
    const view = await browser({
      getTask: async id => { calls.push(['task', id]); return task; },
      terminalLive: async (...args) => {
        calls.push(['terminal', ...args]);
        return {live: {control}, version: scenario.staleVersion ? 1 : 2, entries: [{seq: 3}]};
      },
    });
    view.go('#/task/fixed');
    await turn();
    calls.length = 0;
    if (scenario.connection) view.state.connection = scenario.connection;
    if (scenario.reconcile) view.state.needsReconcile = true;
    await view.loop();
    const expected = [];
    if (scenario.terminal) expected.push(['terminal', 'fixed', 'attempt-one', 2]);
    if (scenario.task) expected.push(['task', 'fixed']);
    assert.deepEqual(calls, expected, JSON.stringify(scenario));
    assert.equal(view.state.task.live.terminal.at(-1).seq, scenario.task ? 2 : 3);
  }
});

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
