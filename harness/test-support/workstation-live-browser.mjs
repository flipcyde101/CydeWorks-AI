// Isolated Linux Chromium check for the Workstation queue, run only inside the disposable container.
//
// Runtime contract (nothing here is meant to run on the owner's workstation):
//   - Node on PATH, pinned Chromium under /ms-playwright, loopback networking only.
//   - Source at harness/ next to this file's parent directory.
//   - Starts the real harness/start.mjs in memory with a static disposable access key and the
//     BFE_TEST_WORKSTATION_GITHUB response map. No credential file, no T3 runtime, no network.
//
// Flow verified through the browser UI:
//   unlock -> create task -> link public test GitHub PR -> initial Workstation status
//   -> select the fixture route and approve -> Queue approved attempt -> fixture runs
//   -> Workstation shows completed, the Work queue API shows completed, the receipt is real.
//
// Selectors for the Workstation UI (owned by another job) live in the SELECTORS table below.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readdirSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// ---- Fixed inputs ----------------------------------------------------------------------------

const HARNESS_DIR = fileURLToPath(new URL('../', import.meta.url));
const BROWSER_ROOT = '/ms-playwright';
const ACCESS_KEY = '1badc0de'.repeat(8); // 64 hex characters, disposable, never printed

const PULL_URL = 'https://github.com/owner/repo/pull/1'; // typed as text only, never fetched
const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const GITHUB_RESPONSES = {
  '/repos/owner/repo': {id: 123, full_name: 'owner/repo', private: false},
  '/repositories/123': {id: 123, full_name: 'owner/repo', private: false},
  '/repos/owner/repo/pulls/1': {
    number: 1, state: 'open', merged: false, merged_at: null,
    head: {sha: HEAD_SHA}, base: {repo: {id: 123, full_name: 'owner/repo'}},
  },
};

const TASK_TITLE = 'Workstation browser fixture';
const TASK_REQUEST = 'Summarize the synthetic note.';
const TASK_SOURCE = 'Alpha release note.\nBeta review is complete.';
const FIXTURE_ROUTE_KEY = 'fixture:fixture:fixture';

// Time budget. Work stops at WORK_BUDGET_MS; teardown is bounded separately (about 7s worst case).
const WORK_BUDGET_MS = 37_000;
const STEP_MS = 8_000;
const COMPLETION_MS = 15_000;
const CDP_CALL_MS = 6_000;
const SERVICE_READY_MS = 10_000;
const SERVICE_EXIT_MS = 3_000;
const BROWSER_EXIT_MS = 2_000;
const KILL_EXIT_MS = 1_000;

// ---- Selectors and labels --------------------------------------------------------------------
// css: tried in order. role+name: accessible-name fallback when no css matches.
// Entries marked "requested hook" do not exist yet; the Workstation UI job should add them,
// and the name fallbacks cover the expected visible labels until it does.

const name = (source, flags = 'i') => ({source: source.source, flags});
const SELECTORS = {
  // Existing UI (harness/web-experience).
  accessFile: {css: ['[data-fid="access-file"]']},
  unlock: {css: ['[data-fid="unlock"]']},
  composeKindBrief: {css: ['[data-fid="kind-brief"]']},
  composeRequest: {css: ['[data-fid="compose-request"]']},
  composeSource: {css: ['[data-fid="compose-source"]']},
  composeTitle: {css: ['[data-fid="compose-title"]']},
  composeSubmit: {css: ['[data-fid="compose-submit"]']},
  routeFixture: {css: ['[data-fid="route-' + FIXTURE_ROUTE_KEY + '"]']},
  approve: {css: ['[data-fid="approve"]']},
  policyEnabled: {css: ['[data-fid="policy-enabled"]']},
  policyLocal: {css: ['[data-fid="policy-route-local"]']},
  policyWait: {css: ['[data-fid="policy-wait"]']},
  policySave: {css: ['[data-fid="policy-save"]']},
  // Workstation UI (other T3 job). Requested hooks first, expected labels second.
  linkUrl: {css: ['[data-fid="link-url"]'], role: 'field', name: name(/pull request/)},
  linkSubmit: {css: ['[data-fid="link-save"]'], role: 'button', name: name(/^Link pull request$/)},
  queueAttempt: {css: ['[data-fid="queue-run"]'], role: 'button', name: name(/^Queue approved attempt\b/)},
  workstationHeading: {css: ['[data-fid="queue-status"]'], role: 'heading', name: name(/^Workstation\b/)},
};
// What the Workstation panel text must contain at each stage. Loose on purpose.
const PANEL_EXPECT = {
  initial: /owner\/repo/i,
  completed: /completed/i,
};

// ---- Run state -------------------------------------------------------------------------------

const cancelled = new AbortController();
const startedAt = Date.now();
let phase = 'startup';
let origin = null;
let closing = false;
const counters = {externalRequests: 0, exceptions: 0, browserStderrBytes: 0, serviceStderrBytes: 0};
const posts = []; // same-origin POST paths only, never bodies

function step(label) {
  phase = label;
  console.log('CYDE_WORKSTATION_PHASE ' + label);
}
function cancel(reason) {
  if (!cancelled.signal.aborted) cancelled.abort(reason instanceof Error ? reason : Error(String(reason)));
}
const throwIfCancelled = () => cancelled.signal.throwIfAborted();
for (const signalName of ['SIGINT', 'SIGTERM']) process.once(signalName, () => cancel('Cancelled by ' + signalName));
const budgetTimer = setTimeout(() => cancel('Work budget of ' + WORK_BUDGET_MS + 'ms exceeded'), WORK_BUDGET_MS);

// ---- Service ---------------------------------------------------------------------------------

function serviceEnvironment() {
  // Allowlist only: no T3, Codex, Claude or cloud credentials can reach the service.
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    BFE_UI: 'experience',
    BFE_PORT: '0',
    BFE_TEST_MEMORY: '1',
    BFE_TEST_KEY: ACCESS_KEY,
    BFE_TEST_WORKSTATION_GITHUB: JSON.stringify(GITHUB_RESPONSES),
    BFE_DESKTOP_BOOTSTRAP: '1', // node IPC: ready message with the port, disconnect closes cleanly
    BFE_OLLAMA_PORT: '1',
  };
  assert.ok(Object.keys(env).every(key => key === 'PATH' || key.startsWith('BFE_')), 'Service env is an allowlist');
  return env;
}

async function startService() {
  const service = spawn(process.execPath, ['start.mjs'], {
    cwd: HARNESS_DIR, env: serviceEnvironment(), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  service.stdout.resume();
  service.stderr.on('data', chunk => { counters.serviceStderrBytes += chunk.length; });
  const exited = once(service, 'exit');
  exited.catch(() => {});
  const spawnFailed = once(service, 'error').then(([error]) => { throw error; });
  spawnFailed.catch(() => {});
  const ready = once(service, 'message').then(([message]) => message);
  const message = await Promise.race([
    ready,
    spawnFailed,
    exited.then(([code]) => { throw Error('Workspace exited before ready (code ' + code + ')'); }),
    sleep(SERVICE_READY_MS).then(() => { throw Error('Workspace was not ready in time'); }),
    new Promise((_, reject) => cancelled.signal.addEventListener('abort', () => reject(cancelled.signal.reason), {once: true})),
  ]);
  assert.equal(message?.type, 'bfe-desktop-ready');
  assert.ok(Number.isInteger(message.port) && message.port > 0, 'Workspace reported a port');
  return {service, exited, port: message.port};
}

async function stopService(handle) {
  if (!handle) return {exited: true, code: null};
  const {service, exited} = handle;
  if (service.exitCode !== null) return {exited: true, code: service.exitCode};
  if (service.connected) service.disconnect(); // service closes itself and exits 0
  let done = await Promise.race([exited.then(([code]) => ({code})), sleep(SERVICE_EXIT_MS).then(() => null)]);
  if (!done) {
    service.kill('SIGKILL');
    done = await Promise.race([exited.then(([code]) => ({code})), sleep(KILL_EXIT_MS).then(() => null)]);
    return {exited: !!done, code: done?.code ?? null, forced: true};
  }
  return {exited: true, code: done.code};
}

// ---- Browser and DevTools --------------------------------------------------------------------

function pinnedBrowserPath() {
  const matches = readdirSync(BROWSER_ROOT, {recursive: true}).filter(file => String(file).endsWith('/chrome-headless-shell'));
  assert.equal(matches.length, 1, 'Exactly one pinned chrome-headless-shell');
  return BROWSER_ROOT + '/' + matches[0];
}

function launchBrowser() {
  return spawn(pinnedBrowserPath(), [
    '--no-sandbox', '--headless', '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-gpu', '--disable-dev-shm-usage', '--disable-crash-reporter',
    '--disable-extensions',
    // Defense in depth: any host other than loopback fails to resolve even if a network existed.
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--user-data-dir=/tmp/cw-workstation-browser', 'about:blank',
  ], {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: {PATH: process.env.PATH ?? ''}});
}

function connectDevTools(browser) {
  let nextId = 0;
  let buffer = '';
  let fatal = null;
  const pending = new Map();
  const failAll = error => {
    fatal ??= error;
    for (const answer of pending.values()) answer.reject(fatal);
    pending.clear();
  };
  cancelled.signal.addEventListener('abort', () => failAll(cancelled.signal.reason), {once: true});
  browser.stderr.on('data', chunk => { counters.browserStderrBytes += chunk.length; });
  browser.on('error', failAll);
  browser.on('exit', () => { if (!closing) failAll(Error('Chromium closed the DevTools pipe')); });
  browser.stdio[3].on('error', failAll);
  browser.stdio[4].on('error', failAll);
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 12_000_000) { failAll(Error('DevTools response limit exceeded')); return; }
    for (let split = buffer.indexOf('\0'); split >= 0; split = buffer.indexOf('\0')) {
      let entry;
      try { entry = JSON.parse(buffer.slice(0, split)); } catch { failAll(Error('Invalid DevTools response')); return; }
      buffer = buffer.slice(split + 1);
      if (entry.id !== undefined) {
        const answer = pending.get(entry.id);
        if (!answer) continue;
        pending.delete(entry.id);
        if (entry.error) answer.reject(Error('DevTools rejected ' + answer.method));
        else answer.resolve(entry.result);
      } else observe(entry);
    }
  });
  return function cdp(method, params = {}, sessionId) {
    if (fatal) return Promise.reject(fatal);
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Error('DevTools timeout at ' + method)); }, CDP_CALL_MS);
      pending.set(id, {
        method,
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
    });
  };
}

// Events: count off-origin requests and page exceptions, remember same-origin POST paths (no bodies).
function observe(entry) {
  if (entry.method === 'Runtime.exceptionThrown') counters.exceptions++;
  else if (entry.method === 'Network.requestWillBeSent') {
    const {url, method} = entry.params.request;
    if (/^(?:about|data|blob):/.test(url)) return;
    if (origin && (url === origin || url.startsWith(origin + '/'))) {
      if (method === 'POST') posts.push(new URL(url).pathname);
    } else counters.externalRequests++;
  } else if (entry.method === 'Network.webSocketCreated') {
    if (!origin || !entry.params.url.startsWith('ws://' + origin.slice('http://'.length) + '/')) counters.externalRequests++;
  }
}

async function stopBrowser(browser, exited) {
  closing = true;
  browser.kill('SIGTERM');
  let done = await Promise.race([exited.then(() => true), sleep(BROWSER_EXIT_MS).then(() => false)]);
  if (!done) {
    browser.kill('SIGKILL');
    done = await Promise.race([exited.then(() => true), sleep(KILL_EXIT_MS).then(() => false)]);
  }
  return done;
}

// ---- Page helpers ----------------------------------------------------------------------------
// Functions below with the "page" prefix are serialized and run inside the browser. They must not
// reference anything outside their own body.

// Finds one element by css list, then by role plus accessible name, and performs one action on it.
// Actions: probe, click, focus, panel. Closed <details> ancestors are opened so the element is usable.
function pageAct({spec, action}) {
  const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const nameTest = spec.name ? new RegExp(spec.name.source, spec.name.flags) : null;
  const ROLES = {
    button: {
      css: 'button,[role="button"],a.btn,input[type="button"],input[type="submit"]',
      names: el => [el.getAttribute('aria-label'), el.tagName === 'INPUT' ? el.value : null, el.textContent],
    },
    field: {
      css: 'input:not([type="radio"]):not([type="checkbox"]):not([type="file"]):not([type="hidden"]):not([type="submit"]):not([type="button"]),textarea',
      names: el => [el.getAttribute('aria-label'), ...Array.from(el.labels ?? [], label => label.textContent),
        el.getAttribute('placeholder'), el.getAttribute('name'), el.id],
    },
    heading: {css: 'h1,h2,h3,h4,h5,h6,[role="heading"],summary,legend', names: el => [el.textContent]},
  };
  let el = null;
  for (const css of spec.css ?? []) { el = document.querySelector(css); if (el) break; }
  if (!el && spec.role) {
    const role = ROLES[spec.role];
    el = Array.from(document.querySelectorAll(role.css))
      .find(candidate => !nameTest || role.names(candidate).some(text => nameTest.test(norm(text)))) ?? null;
  }
  if (!el) return {found: false};
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (node.tagName === 'DETAILS' && !node.open) node.open = true;
  }
  const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.closest('fieldset:disabled') !== null;
  const base = {found: true, disabled, checked: el.checked === true, value: typeof el.value === 'string' ? el.value : null};
  if (action === 'click') {
    if (disabled) return base;
    el.scrollIntoView?.({block: 'center'});
    el.click();
    return {...base, clicked: true};
  }
  if (action === 'focus') {
    if (disabled) return base;
    el.focus({preventScroll: true});
    if (typeof el.select === 'function') el.select();
    return {...base, focused: document.activeElement === el};
  }
  if (action === 'panel') {
    const box = el.closest('section,article,fieldset,details,form,[role="region"],[role="group"]') ?? el.parentElement;
    return {...base, text: norm(box?.textContent).slice(0, 4000)};
  }
  return base;
}

// Puts the disposable key in the file input without any file on disk.
function pageChooseAccessFile({selector, text}) {
  const input = document.querySelector(selector);
  if (!input || input.disabled) return false;
  const transfer = new DataTransfer();
  transfer.items.add(new File([text], 'access.key', {type: 'text/plain'}));
  input.files = transfer.files;
  return input.files.length === 1;
}

// Same-origin read with the session cookie. Never writes.
async function pageApi(path) {
  const response = await fetch(path, {credentials: 'same-origin', cache: 'no-store'});
  let body = null;
  try { body = await response.json(); } catch { /* not JSON */ }
  return {status: response.status, body};
}

// ---- Run -------------------------------------------------------------------------------------

async function run() {
  let serviceHandle = null;
  let browser = null;
  let browserExited = null;
  const result = {browserExited: true, service: {exited: true, code: null}};
  let outcome = null;

  try {
    step('start-service');
    serviceHandle = await startService();
    origin = 'http://127.0.0.1:' + serviceHandle.port;

    step('start-browser');
    browser = launchBrowser();
    browserExited = new Promise(resolve => browser.once('exit', resolve));
    const cdp = connectDevTools(browser);
    const {product} = await cdp('Browser.getVersion');
    assert.match(product, /Chrom(e|ium)/);
    const {browserContextId} = await cdp('Target.createBrowserContext');
    const {targetId} = await cdp('Target.createTarget', {url: 'about:blank', browserContextId});
    const {sessionId} = await cdp('Target.attachToTarget', {targetId, flatten: true});
    const call = (method, params = {}) => cdp(method, params, sessionId);
    await cdp('Target.activateTarget', {targetId});
    for (const domain of ['Runtime', 'Network', 'Page']) await call(domain + '.enable');
    try { await call('Emulation.setFocusEmulationEnabled', {enabled: true}); } catch { /* best effort */ }

    // -- generic page tools --
    const evaluate = async expression => {
      const response = await call('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
      if (response.exceptionDetails) {
        throw Error(phase + ': browser expression failed: ' +
          String(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text).slice(0, 300));
      }
      return response.result.value;
    };
    const inPage = (fn, arg) => evaluate('(' + fn + ')(' + JSON.stringify(arg ?? null) + ')');
    const until = async (check, label, timeoutMs = STEP_MS) => {
      const limit = Date.now() + timeoutMs;
      for (;;) {
        throwIfCancelled();
        const value = await check();
        if (value) return value;
        if (Date.now() >= limit) throw Error(phase + ': did not reach ' + label);
        await sleep(80);
      }
    };
    const act = (spec, action) => inPage(pageAct, {spec, action});
    const api = path => inPage(pageApi, path);

    // -- readable interaction helpers --
    const clickWhenReady = (spec, label) =>
      until(async () => (await act(spec, 'click')).clicked === true, label + ' ready to click');
    const typeInto = async (spec, text, label) => {
      await until(async () => (await act(spec, 'focus')).focused === true, label + ' focusable');
      await call('Input.insertText', {text});
      await until(async () => (await act(spec, 'probe')).value === text, label + ' holds typed text');
    };
    const ensureChecked = (spec, label) => until(async () => {
      const state = await act(spec, 'probe');
      if (state.found && state.checked) return true;
      if (state.found && !state.disabled) await act(spec, 'click');
      return false;
    }, label + ' checked');
    const panelText = async (spec, label) => (await until(async () => {
      const panel = await act(spec, 'panel');
      return panel.found && panel.text ? panel : false;
    }, label)).text;
    const taskView = id => api('/api/tasks/' + id).then(response => {
      assert.equal(response.status, 200, 'Task read');
      return response.body;
    });

    // -- 1. locked, then unlock the real workspace --
    step('locked-workspace');
    await call('Page.navigate', {url: origin + '/#/work'});
    await until(async () => (await act(SELECTORS.accessFile, 'probe')).found, 'locked access file input');
    assert.equal((await api('/api/health')).status, 200);
    assert.equal((await api('/api/tasks')).status, 401);
    assert.equal((await api('/api/workstation/queue')).status, 401);
    const build = await api('/api/build');
    assert.equal(build.status, 200);
    assert.equal(build.body.profile, 'workspace', 'Real workspace profile, not the fixture demo');
    assert.equal(build.body.uiMode, 'experience');

    step('unlock');
    await until(() => inPage(pageChooseAccessFile, {selector: SELECTORS.accessFile.css[0], text: ACCESS_KEY}), 'access file chosen');
    await clickWhenReady(SELECTORS.unlock, 'Unlock workspace');
    const tasks = await until(async () => {
      const response = await api('/api/tasks');
      return response.status === 200 ? response.body : false;
    }, 'unlocked task list');
    assert.deepEqual(tasks.tasks, [], 'Fresh in-memory workspace');
    assert.equal((await api('/api/workstation/queue')).body.jobs.length, 0);

    // Save a real local-only routing policy through Connections. The Linux
    // fixture has no live subscription provider and makes no account calls.
    step('save-subscription-policy');
    await evaluate('location.hash="#/connections"');
    await ensureChecked(SELECTORS.policyEnabled, 'automatic policy enabled');
    await ensureChecked(SELECTORS.policyLocal, 'local route allowed');
    await ensureChecked(SELECTORS.policyWait, 'wait-for-reset selected');
    await clickWhenReady(SELECTORS.policySave, 'Save routing policy');
    const savedPolicy = await until(async () => {
      const response = await api('/api/subscriptions');
      return response.status === 200 && response.body?.policy?.version === 1 ? response.body.policy : false;
    }, 'saved routing policy');
    assert.equal(savedPolicy.enabled, true);
    assert.equal(savedPolicy.mode, 'wait-for-reset');
    assert.deepEqual(savedPolicy.allowedRoutes, ['local']);

    // -- 2. make a task through the compose form --
    step('create-task');
    await evaluate('location.hash="#/new"');
    await clickWhenReady(SELECTORS.composeKindBrief, 'brief kind');
    await typeInto(SELECTORS.composeRequest, TASK_REQUEST, 'request');
    await typeInto(SELECTORS.composeSource, TASK_SOURCE, 'source');
    await typeInto(SELECTORS.composeTitle, TASK_TITLE, 'task name');
    await clickWhenReady(SELECTORS.composeSubmit, 'Continue to scope and route');
    const taskId = await until(async () => {
      const response = await api('/api/tasks');
      return response.body?.tasks?.find(task => task.title === TASK_TITLE)?.id ?? false;
    }, 'saved draft in the task list');
    assert.match(taskId, /^[a-f0-9-]{36}$/);
    await evaluate('location.hash=' + JSON.stringify('#/task/' + taskId));

    // -- 3. link the public test pull request --
    step('link-public-pull-request');
    await typeInto(SELECTORS.linkUrl, PULL_URL, 'GitHub pull request URL');
    await clickWhenReady(SELECTORS.linkSubmit, 'link pull request');
    const linked = await until(async () => {
      const view = await taskView(taskId);
      return view.workstation?.github ? view : false;
    }, 'verified GitHub link on the task');

    // -- 4. initial Workstation status --
    step('initial-workstation-status');
    assert.equal(linked.workstation.queue, null, 'Nothing queued yet');
    assert.equal(linked.workstation.github.url, PULL_URL);
    assert.equal(linked.workstation.github.head, HEAD_SHA);
    assert.equal(linked.workstation.github.state, 'current');
    assert.equal(linked.workstation.github.reason, 'github-head-matches');
    assert.equal(linked.attempts.length, 0);
    const initialPanel = await panelText(SELECTORS.workstationHeading, 'Workstation panel');
    assert.match(initialPanel, PANEL_EXPECT.initial, 'Workstation panel names the linked repository');
    assert.equal(JSON.stringify(linked).includes(ACCESS_KEY), false);

    // -- 5. select the fixture route and approve --
    step('select-route-and-approve');
    await until(async () => (await act(SELECTORS.routeFixture, 'probe')).found && !(await act(SELECTORS.routeFixture, 'probe')).disabled,
      'fixture route available');
    await ensureChecked(SELECTORS.routeFixture, 'fixture route');
    await ensureChecked(SELECTORS.approve, 'approval');

    // -- 6. queue the approved attempt --
    step('queue-approved-attempt');
    await clickWhenReady(SELECTORS.queueAttempt, 'Queue approved attempt');
    const queuedJob = await until(async () => {
      const jobs = (await api('/api/workstation/queue')).body?.jobs ?? [];
      return jobs.find(job => job.taskId === taskId) ?? false;
    }, 'queued job for the task');
    assert.match(queuedJob.state, /^(queued|dispatching|completed)$/);

    // -- 7. fixture completes through the Work queue --
    step('completed-work-queue');
    const done = await until(async () => {
      const jobs = (await api('/api/workstation/queue')).body?.jobs ?? [];
      const job = jobs.find(candidate => candidate.taskId === taskId);
      if (job && ['held', 'failed', 'cancelled'].includes(job.state)) {
        throw Error(phase + ': queue job ended as ' + job.state + ' (' + job.reason + ')');
      }
      return job?.state === 'completed' ? job : false;
    }, 'completed queue job', COMPLETION_MS);
    assert.equal(done.reason, null);
    const finished = await taskView(taskId);
    assert.equal(finished.status, 'review', 'Fixture proposal awaits review');
    assert.equal(finished.attempts.length, 1);
    assert.equal(finished.attempts[0].provider, 'fixture');
    assert.equal(finished.attempts[0].model, 'fixture');
    assert.equal(finished.attempts[0].execution.phase, 'settled');
    assert.equal(finished.workstation.queue.state, 'completed');
    const completedPanel = await until(async () => {
      const text = (await act(SELECTORS.workstationHeading, 'panel')).text;
      return PANEL_EXPECT.completed.test(text ?? '') ? text : false;
    }, 'Workstation panel showing completed');
    assert.ok(completedPanel.length > 0);

    // -- 8. real fixture receipt --
    step('fixture-receipt');
    const receiptResponse = await api('/api/tasks/' + taskId + '/receipt');
    assert.equal(receiptResponse.status, 200);
    const receipt = receiptResponse.body;
    assert.equal(receipt.available, true, 'Receipt export is available');
    assert.equal(receipt.run.attempts.length, 1);
    assert.equal(receipt.run.attemptsComplete, true);
    assert.equal(receipt.run.attempts[0].provider, 'fixture');
    assert.equal(receipt.run.attempts[0].outcomeKnown, true);
    assert.equal(receipt.evidence.task.status, 'review');
    assert.equal(receipt.evidence.attemptList.complete, true);
    assert.equal(receipt.evidence.attempts[0].backend, 'fixture');
    assert.equal(receipt.evidence.attempts[0].executionPhase, 'settled');
    assert.equal(receipt.evidence.attempts[0].outcomeBasis, 'in-process-fixture');
    assert.equal(receipt.evidence.attempts[0].cost, 'not-recorded');

    // -- 9. isolation and request-shape checks --
    step('isolation-checks');
    const forTask = suffix => posts.filter(path => path === '/api/tasks/' + taskId + suffix).length;
    assert.equal(forTask('/queue'), 1, 'Exactly one queue submission');
    assert.equal(forTask('/run'), 0, 'No direct run');
    assert.equal(posts.filter(path => path === '/api/subscriptions/policy').length, 1, 'Exactly one policy save');
    assert.ok(forTask('/workstation-link') >= 1, 'Link went through the workstation-link route');
    assert.equal((await api('/api/workstation/queue')).body.jobs.length, 1);
    assert.equal(counters.externalRequests, 0, 'No off-origin browser request');
    assert.equal(counters.exceptions, 0, 'No page exceptions');
    try { await cdp('Target.disposeBrowserContext', {browserContextId}); } catch { /* browser closes next */ }

    outcome = {
      ok: true, product, policySaved: true, taskCreated: 1, queueSubmissions: forTask('/queue'), directRuns: forTask('/run'),
      externalRequests: counters.externalRequests, exceptions: counters.exceptions, t3Runtime: false,
    };
  } catch (error) {
    outcome = {ok: false, phase, message: String(error?.message ?? error).slice(0, 400)};
  } finally {
    clearTimeout(budgetTimer);
    if (browser) result.browserExited = await stopBrowser(browser, browserExited);
    result.service = await stopService(serviceHandle);
  }

  const elapsedMs = Date.now() - startedAt;
  const clean = result.browserExited && result.service.exited && (result.service.code === 0 || result.service.code === null);
  console.log('CYDE_WORKSTATION_CLOSEOUT ' + JSON.stringify({
    browserExited: result.browserExited, serviceExited: result.service.exited, serviceExitCode: result.service.code,
    serviceForced: result.service.forced === true, browserStderrBytes: counters.browserStderrBytes,
    serviceStderrBytes: counters.serviceStderrBytes, elapsedMs,
  }));
  if (outcome?.ok && clean) {
    console.log('CYDE_WORKSTATION_BROWSER_PASS ' + JSON.stringify({...outcome, elapsedMs}));
    return 0;
  }
  console.log('CYDE_WORKSTATION_BROWSER_FAIL ' + JSON.stringify(outcome?.ok ? {phase: 'teardown', message: 'Teardown was not clean'} : outcome));
  return 1;
}

process.exit(await run());
