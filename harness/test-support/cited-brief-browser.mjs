// Run only inside the isolated Linux Cloud Build sandbox described in the handoff.
// The three cases and their requests are copied from the pinned registered suites.
// This driver uses Node built-ins, the checked-out Work server and one local Chromium.
import {spawn, fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {lstat, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';

const ROOT = '/source/harness';
const STATE = ROOT + '/.state';
const ACCESS = STATE + '/access.key';
const MODEL = 'qwen3:1.7b';
const DIGEST = 'b'.repeat(64);
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const cases = [
  {id:'B01', request:'Choose a room for the May workshop.', source:[
    'Room Cedar holds 24 and costs $180. Room Maple holds 36 and costs $260.',
    '28 people have confirmed. The room budget is $250.',
    'Nia will ask Maple for a discount by Tuesday. No room is reserved.',
  ]},
  {id:'H01', request:'Recommend whether to confirm the lunch order.', source:[
    'RSVP count is 31. Vendor minimum is 35 plates with 48-hour notice.',
    'Two organizers can bring 3 guests each if registered by noon Friday.',
    'No deposit has been paid. Pat will call the vendor after final RSVPs.',
  ]},
  {id:'H05', request:'Explain the variance for the owner.', source:[
    'Q2 travel budget was $12,000. Reported spend is $11,450 through May 31.',
    'One June conference invoice for $900 is not yet in the report.',
    'Finance wants a revised forecast before reopening discretionary travel.',
  ]},
];

let stage = 'preflight';
let failure = null;
let temp = null, accessIdentity = null, service = null, browser = null, provider = null;
let serviceExited = null, browserClosed = null, browserContextId = null, controlledTargetId = null;
let browserExit = false, serviceExit = false, providerExit = false;
let browserCdp = null, browserChildClosed = false, browserGroupEnded = false;
let workOrigin = null, browserRequests = 0, blockedRequests = 0, browserExceptions = 0;
let unapprovedNetworkEvents = 0, unexpectedTargets = 0, providerViolations = 0, focusChecks = 0;
const deadline = Date.now() + 90000;
const chats = new Set();
const taskIds = [];
const ownedSockets = new Set();

class CheckFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}
function check(condition, code) {
  if (!condition) throw new CheckFailure(code);
}
function checkDeadline() { check(Date.now() < deadline, 'OVERALL_TIMEOUT'); }
function timeLimit(promise, ms, code) {
  let timer;
  const left = Math.max(0, deadline - Date.now());
  const expiryCode = left <= ms ? 'OVERALL_TIMEOUT' : code;
  const expiry = new Promise((_, reject) => { timer = setTimeout(() => reject(new CheckFailure(expiryCode)), Math.min(ms, left)); });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}
function cleanupWait(promise, ms) {
  let timer;
  const expiry = new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}
function closedChild(child) {
  return new Promise(resolve => {
    child.once('error', () => resolve({error:true}));
    child.once('close', (code, signal) => resolve({code, signal}));
  });
}
async function stopChild(child, closed, graceful, gracefulMs = 3000) {
  if (!child) return {absent:true};
  if (child.exitCode === null && child.signalCode === null) {
    try { graceful(); } catch {}
  }
  let result = await cleanupWait(closed, gracefulMs);
  if (!result && child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGTERM'); } catch {}
    result = await cleanupWait(closed, 2000);
  }
  if (!result && child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    result = await cleanupWait(closed, 2000);
  }
  return result;
}
async function browserGroupHasLiveProcesses(pid) {
  if (!pid) return false;
  try { process.kill(-pid, 0); }
  catch (error) { return error.code !== 'ESRCH'; }
  // A retired Chromium descendant may wait for the container init to reap it.
  const entries = await readdir('/proc');
  for (const entry of entries.filter(value => /^\d+$/.test(value))) {
    let stat;
    try { stat = await readFile('/proc/' + entry + '/stat', 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      return true;
    }
    const delimiter = stat.lastIndexOf(') ');
    if (delimiter < 0) return true;
    const [state,,group] = stat.slice(delimiter + 2).split(' ');
    if (!/^\d+$/.test(group ?? '')) return true;
    if (Number(group) === pid && state !== 'Z' && state !== 'X') return true;
  }
  return false;
}
async function stopBrowserGroup(pid) {
  if (!await browserGroupHasLiveProcesses(pid)) return true;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(-pid, signal); } catch {}
    for (let attempt = 0; attempt < 20; attempt++) {
      if (!await browserGroupHasLiveProcesses(pid)) return true;
      await delay(100);
    }
  }
  return !await browserGroupHasLiveProcesses(pid);
}

async function preflight() {
  check(process.platform === 'linux' && process.versions.node === '26.13.0', 'PLATFORM');
  check(await realpath(ROOT) === ROOT && await realpath(STATE) === STATE, 'STATE_PATH');
  const stateInfo = await lstat(STATE);
  check(stateInfo.isDirectory() && !stateInfo.isSymbolicLink(), 'STATE_PATH');
  check((await readdir(STATE)).length === 0, 'STATE_NOT_EMPTY');
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n').map(line => line.split(' '));
  const stateMounts = mounts.filter(parts => parts[4] === STATE);
  check(stateMounts.length === 1 && stateMounts[0][5].split(',').includes('rw'), 'STATE_MOUNT');
  const found = (await readdir('/ms-playwright', {recursive:true}))
    .filter(name => name.endsWith('/chrome-headless-shell'));
  check(found.length === 1, 'CHROMIUM_COUNT');
  const executable = await realpath('/ms-playwright/' + found[0]);
  check(executable.startsWith('/ms-playwright/'), 'CHROMIUM_PATH');
  check((await lstat(executable)).isFile(), 'CHROMIUM_PATH');
  return executable;
}

function startProvider() {
  provider = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const deny = () => { providerViolations++; res.writeHead(400); res.end('{}'); };
    try {
      if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + provider.address().port)
        return deny();
      if (req.method === 'GET' && req.url === '/api/tags')
        return res.end(JSON.stringify({models:[{name:MODEL, size:1, digest:DIGEST}]}));
      if (req.method === 'GET' && req.url === '/api/status')
        return res.end('{"cloud":{"disabled":true}}');
      if (req.method !== 'POST' || req.url !== '/api/chat') return deny();
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32768) { req.destroy(); providerViolations++; return; }
        chunks.push(chunk);
      }
      const wire = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const input = JSON.parse(wire.messages?.[1]?.content);
      const item = cases.find(row => row.request === input?.request);
      const expectedSource = item?.source.map((text, index) => ({id:index + 1, text}));
      if (!item || chats.has(item.id) || wire.model !== MODEL || wire.stream !== true ||
          Object.keys(input).sort().join(',') !== 'request,source' ||
          JSON.stringify(input.source) !== JSON.stringify(expectedSource)) return deny();
      chats.add(item.id);
      // Each response quotes only complete supplied notes, with exact source IDs.
      const points = item.source.map((text, index) => ({text, refs:[String(index + 1)]}));
      res.end(JSON.stringify({done:true, done_reason:'stop', message:{content:JSON.stringify({points, projection:null})}}));
    } catch { if (!res.headersSent) deny(); else res.destroy(); }
  });
  provider.on('connection', socket => {
    ownedSockets.add(socket);
    socket.once('close', () => ownedSockets.delete(socket));
  });
  provider.requestTimeout = 5000;
  provider.headersTimeout = 5000;
  provider.keepAliveTimeout = 1000;
  provider.on('error', () => { providerViolations++; });
  return timeLimit(new Promise((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', () => resolve(provider.address().port));
  }), 5000, 'PROVIDER_START');
}

async function startWorkspace(port) {
  const key = randomBytes(32).toString('hex');
  await writeFile(ACCESS, key, {flag:'wx', mode:0o600});
  accessIdentity = await lstat(ACCESS);
  checkDeadline();
  const env = {HOME:temp, TMPDIR:temp, PATH:'/nonexistent', LC_ALL:'C.UTF-8',
    BFE_UI:'experience', BFE_PORT:'0', BFE_DESKTOP_BOOTSTRAP:'1',
    BFE_OPENCODE_EXECUTABLE:'/nonexistent/cydeworks-opencode', BFE_OLLAMA_PORT:String(port)};
  service = fork(ROOT + '/server.mjs', [], {cwd:ROOT, env, execArgv:[], stdio:['ignore','ignore','ignore','ipc']});
  serviceExited = new Promise(resolve => {
    service.once('error', () => resolve({error:true}));
    service.once('exit', (code, signal) => resolve({code, signal}));
  });
  const ready = new Promise((resolve, reject) => {
    service.on('message', message => {
      if (message?.type === 'bfe-desktop-ready' && Number.isInteger(message.port) && message.port > 0)
        resolve(message.port);
    });
    void serviceExited.then(() => reject(new CheckFailure('WORKSPACE_EXIT')));
  });
  return timeLimit(ready, 10000, 'WORKSPACE_START');
}

function startBrowser(executable, assets) {
  const env = {HOME:temp, TMPDIR:temp, XDG_CONFIG_HOME:temp, XDG_CACHE_HOME:temp, PATH:'/nonexistent', LANG:'C.UTF-8'};
  browser = spawn(executable, ['--no-sandbox', '--headless', '--remote-debugging-pipe',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-domain-reliability',
    '--disable-crash-reporter', '--disable-breakpad', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + temp + '/profile', 'about:blank'],
    {env, detached:true, stdio:['ignore','ignore','ignore','pipe','pipe']});
  browserClosed = closedChild(browser);
  const pending = new Map();
  let serial = 0, buffer = '', fatal = false;
  function failPending() {
    fatal = true;
    for (const entry of pending.values()) entry.reject(new CheckFailure('CDP_CLOSED'));
    pending.clear();
  }
  browser.on('error', failPending);
  browser.on('close', failPending);
  browser.stdio[3].on('error', failPending);
  browser.stdio[4].on('error', failPending);
  function cdp(method, params = {}, sessionId) {
    if (fatal) return Promise.reject(new CheckFailure('CDP_CLOSED'));
    const id = ++serial;
    return timeLimit(new Promise((resolve, reject) => {
      pending.set(id, {resolve, reject});
      browser.stdio[3].write(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}) + '\0');
    }), 6000, 'CDP_TIMEOUT').finally(() => pending.delete(id));
  }
  function allowed(request) {
    let url;
    try { url = new URL(request.url); } catch { return false; }
    if (url.origin !== workOrigin || url.username || url.password || url.search) return false;
    if (request.method === 'GET' && assets.has(url.pathname)) return true;
    if (request.method === 'GET' && ['/api/tasks','/api/attention','/api/models','/api/project-context'].includes(url.pathname)) return true;
    const taskRead = /^\/api\/tasks\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (request.method === 'GET' && taskRead && taskIds.includes(taskRead[1])) return true;
    if (request.method === 'POST' && ['/api/session','/api/session/activity','/api/tasks'].includes(url.pathname)) return true;
    const taskRun = /^\/api\/tasks\/([a-f0-9-]{36})\/run$/.exec(url.pathname);
    return request.method === 'POST' && !!taskRun && taskIds.includes(taskRun[1]);
  }
  browser.stdio[4].setEncoding('utf8');
  browser.stdio[4].on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 12000000) { failPending(); return; }
    for (let end = buffer.indexOf('\0'); end >= 0; end = buffer.indexOf('\0')) {
      let event;
      try { event = JSON.parse(buffer.slice(0, end)); } catch { failPending(); return; }
      buffer = buffer.slice(end + 1);
      if (event.id !== undefined) {
        const entry = pending.get(event.id);
        if (entry) event.error ? entry.reject(new CheckFailure('CDP_RESPONSE')) : entry.resolve(event.result);
      } else if (event.method === 'Runtime.exceptionThrown') browserExceptions++;
      else if (event.method === 'Network.requestWillBeSent' && !allowed(event.params.request)) unapprovedNetworkEvents++;
      else if (event.method === 'Target.attachedToTarget' && event.params?.targetInfo?.targetId !== controlledTargetId) unexpectedTargets++;
      else if (event.method === 'Fetch.requestPaused') {
        const valid = allowed(event.params.request);
        browserRequests++;
        if (!valid) blockedRequests++;
        const method = valid ? 'Fetch.continueRequest' : 'Fetch.failRequest';
        const args = {requestId:event.params.requestId, ...(valid ? {} : {errorReason:'BlockedByClient'})};
        void cdp(method, args, event.sessionId).catch(() => { failPending(); });
      }
    }
  });
  return cdp;
}

async function run() {
  const executable = await preflight();
  checkDeadline();
  temp = await mkdtemp('/tmp/cyde-cited-brief-');
  checkDeadline();
  stage = 'provider';
  const providerPort = await startProvider();
  checkDeadline();
  stage = 'workspace';
  const workPort = await startWorkspace(providerPort);
  workOrigin = 'http://127.0.0.1:' + workPort;
  const manifest = JSON.parse(await readFile(ROOT + '/web-experience/asset-manifest.json', 'utf8'));
  check(Array.isArray(manifest) && manifest.length > 0 && manifest.length <= 64, 'ASSET_MANIFEST');
  const assets = new Set(['/']);
  for (const entry of manifest) {
    check(typeof entry.file === 'string' && /^(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:html|js|mjs|css|svg)$/.test(entry.file), 'ASSET_MANIFEST');
    assets.add(entry.file === 'index.html' ? '/' : '/' + entry.file);
  }
  checkDeadline();
  stage = 'browser';
  const cdp = browserCdp = startBrowser(executable, assets);
  const version = await cdp('Browser.getVersion');
  check(/Chrom(e|ium)/.test(version.product), 'BROWSER_IDENTITY');
  ({browserContextId} = await cdp('Target.createBrowserContext'));
  const {targetId} = await cdp('Target.createTarget', {url:'about:blank', browserContextId});
  controlledTargetId = targetId;
  const {sessionId} = await cdp('Target.attachToTarget', {targetId, flatten:true});
  await cdp('Target.activateTarget', {targetId});
  const call = (method, params = {}) => cdp(method, params, sessionId);
  await call('Runtime.enable');
  await call('Network.enable');
  await call('Network.setBypassServiceWorker', {bypass:true});
  await call('DOM.enable');
  await call('Page.enable');
  await call('Target.setAutoAttach', {autoAttach:true, waitForDebuggerOnStart:true, flatten:true});
  await call('Fetch.enable', {patterns:[{urlPattern:'*', requestStage:'Request'}]});
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
    check(!result.exceptionDetails, 'PAGE_EXPRESSION');
    return result.result.value;
  };
  const until = async (expression, code, timeout = 12000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      checkDeadline();
      if (await evaluate(expression)) return;
      await delay(80);
    }
    throw new CheckFailure(code);
  };
  const fid = name => '[data-fid="' + name + '"]';
  const selector = value => 'document.querySelector(' + JSON.stringify(value) + ')';
  const click = async name => {
    const node = selector(fid(name));
    await until('!!(' + node + ' && !' + node + '.disabled)', 'CONTROL_UNAVAILABLE');
    await evaluate(node + '.click()');
  };
  const api = async (path, body) => evaluate(`(async()=>{
    const response=await fetch(${JSON.stringify(path)}, ${JSON.stringify(body === undefined ? {} :
      {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)})});
    return {status:response.status, value:await response.json()};
  })()`);
  await call('Page.navigate', {url:workOrigin + '/#/work'});
  await until('!!' + selector(fid('access-file')), 'UNLOCK_VIEW');
  const {root:{nodeId}} = await call('DOM.getDocument');
  const input = await call('DOM.querySelector', {nodeId, selector:fid('access-file')});
  check(input.nodeId > 0, 'ACCESS_INPUT');
  await call('DOM.setFileInputFiles', {nodeId:input.nodeId, files:[ACCESS]});
  await click('unlock');
  await until('!!' + selector('a[href="#/new"]'), 'UNLOCK');

  for (const item of cases) {
    stage = item.id;
    const title = 'Synthetic brief ' + item.id;
    const scope = {kind:'brief', title, request:item.request, source:item.source.join('\n')};
    const created = await api('/api/tasks', scope);
    check(created.status === 201 && UUID.test(created.value?.id) && created.value.status === 'draft' &&
      created.value.request === scope.request && created.value.source === scope.source &&
      created.value.attempts?.length === 0, 'DRAFT_SCOPE');
    const id = created.value.id;
    taskIds.push(id);
    await evaluate('location.hash=' + JSON.stringify('#/task/' + id));
    await until('location.hash===' + JSON.stringify('#/task/' + id) + ' && document.querySelector("#main h1")?.textContent===' + JSON.stringify(title), 'TASK_VIEW');
    const route = 'input[name="route"][value="ollama:ollama:' + MODEL + '"]';
    await until('!!(' + selector(route) + ' && !' + selector(route) + '.disabled)', 'LOCAL_ROUTE');
    await evaluate('if(!' + selector(route) + '.checked)' + selector(route) + '.click()');
    await click('approve');
    await click('run');
    await until('!!document.querySelector("#artifact") && !!document.querySelector("[data-fid=accept]")', 'PROPOSAL_VIEW', 20000);
    const current = await api('/api/tasks/' + id);
    check(current.status === 200 && current.value.status === 'review' && current.value.attempts?.length === 1 &&
      current.value.attempts[0].provider === 'ollama' && current.value.attempts[0].backend === 'ollama' &&
      current.value.attempts[0].model === MODEL && current.value.attempts[0].approvedModelDigest === DIGEST &&
      current.value.request === scope.request && current.value.source === scope.source, 'REVIEW_STATE');
    const rendered = await evaluate(`(()=>{
      const artifact=document.querySelector('#artifact');
      return {text:artifact.textContent, missing:artifact.querySelectorAll('mark[data-citation="missing"]').length,
        invalid:artifact.querySelectorAll('mark[data-citation="invalid"]').length,
        links:[...artifact.querySelectorAll('a')].map(link=>({text:link.textContent, href:link.getAttribute('href'),
          label:link.getAttribute('aria-label')}))};
    })()`);
    check(rendered.text === current.value.attempts[0].artifact?.content && rendered.missing === 0 && rendered.invalid === 0, 'CITATION_MARKERS');
    check(rendered.links.length > 0 && rendered.links.every(link => /^\[[123]\]$/.test(link.text) &&
      link.href === '#brief-source-' + link.text.slice(1, -1) &&
      link.label === 'Read cited source line ' + link.text.slice(1, -1)), 'CITATION_LINKS');
    for (const n of [1,2,3]) {
      check(rendered.links.some(link => link.text === '[' + n + ']'), 'CITATION_COVERAGE');
    }
    for (let index = 0; index < rendered.links.length; index++) {
      const n = Number(rendered.links[index].text.slice(1, -1));
      const prepared = await evaluate(`(()=>{
        const link=document.querySelectorAll('#artifact a')[${index}];
        const details=document.querySelector('details[data-fid="source-context"]');
        if(!link||!details)return false;
        details.open=false; link.focus(); return document.activeElement===link;
      })()`);
      check(prepared, 'CITATION_ACTIVATION');
      await call('Input.dispatchKeyEvent', {type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13});
      await call('Input.dispatchKeyEvent', {type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13});
      const focused = await evaluate(`(()=>{
        const row=document.querySelector('#brief-source-${n}');
        return document.activeElement===row && row?.textContent===${JSON.stringify('[' + n + '] ' + item.source[n - 1])} &&
          document.querySelector('details[data-fid="source-context"]')?.open===true;
      })()`);
      check(focused, 'CITATION_FOCUS');
      focusChecks++;
    }
    const lines = rendered.text.split('\n');
    if (item.id === 'B01' || item.id === 'H01') {
      const recommendation = lines.find(line => line.startsWith('Recommendation:'));
      const expected = item.id === 'B01'
        ? 'Recommendation: wait to reserve because Cedar is below the required capacity for 28 people, and Maple is over the $250 budget [1] [2].'
        : 'Recommendation: wait to confirm because only 31 people have RSVP\u2019d, and the vendor needs at minimum 35 plates and 48-hour notice [1].';
      check(recommendation === expected, 'RECOMMENDATION');
    }
    if (item.id === 'H05') {
      const below = lines.find(line => line.includes('$550 below the limit'));
      const above = lines.find(line => line.includes('$350 above the limit'));
      check(!!below && /^- If the reported spend refers to this budget,/.test(below) &&
        /\[1\]\.$/.test(below), 'REPORTED_VARIANCE');
      check(!!above && /^- If the invoice applies to this budget,/.test(above) &&
        /\$12,350/.test(above) && /\[1\]\[2\]\.$/.test(above), 'CONDITIONAL_VARIANCE');
    }
  }
  stage = 'final-readback';
  for (const id of taskIds) {
    const result = await api('/api/tasks/' + id);
    check(result.status === 200 && result.value.status === 'review' && result.value.attempts?.length === 1, 'FINAL_REVIEW');
  }
  check(chats.size === 3 && cases.every(item => chats.has(item.id)) && providerViolations === 0, 'PROVIDER_TRAFFIC');
  check(browserRequests > 0 && blockedRequests === 0 && unapprovedNetworkEvents === 0 &&
    unexpectedTargets === 0 && browserExceptions === 0, 'BROWSER_TRAFFIC');
  await cdp('Target.disposeBrowserContext', {browserContextId});
  browserContextId = null;
}

try {
  await run();
} catch (error) {
  failure = error instanceof CheckFailure ? error.code : 'UNEXPECTED';
} finally {
  const browserChild = browser;
  let browserResult = null;
  if (browserCdp && browserChild?.exitCode === null && browserChild.signalCode === null) {
    await cleanupWait(browserCdp('Browser.close').catch(() => null), 1500);
    browserResult = await cleanupWait(browserClosed, 2000);
  }
  browserResult ??= await stopChild(browserChild, browserClosed, () => {
    if (browserChild.pid) process.kill(-browserChild.pid, 'SIGTERM');
  });
  browserChildClosed = browserResult !== null && browserResult.error !== true;
  try { browserGroupEnded = await stopBrowserGroup(browserChild?.pid); } catch {}
  browserExit = browserChildClosed && browserGroupEnded;
  const serviceResult = await stopChild(service, serviceExited, () => { if (service.connected) service.disconnect(); }, 8000);
  serviceExit = serviceResult !== null && serviceResult.error !== true;
  if (service && serviceExit && (serviceResult.code !== 0 || serviceResult.signal !== null)) failure ??= 'WORKSPACE_EXIT';
  console.log('CYDE_CITED_WORKSPACE_EXIT ' + JSON.stringify({
    observed:serviceExit, code:serviceResult?.code ?? null,
    signal:serviceResult?.signal ?? null, launchError:serviceResult?.error === true,
  }));
  if (provider?.listening) {
    for (const socket of ownedSockets) socket.destroy();
    providerExit = !!(await cleanupWait(new Promise(resolve => provider.close(error => resolve(!error))), 3000));
  } else providerExit = true;
  if (accessIdentity && serviceExit) {
    try {
      const current = await lstat(ACCESS);
      if (current.dev === accessIdentity.dev && current.ino === accessIdentity.ino && current.isFile()) await unlink(ACCESS);
      else failure ??= 'ACCESS_CLEANUP';
    } catch { failure ??= 'ACCESS_CLEANUP'; }
  }
  if (temp && browserExit && serviceExit && providerExit) {
    try {
      check(temp.startsWith('/tmp/cyde-cited-brief-') && await realpath(temp) === temp, 'TEMP_PATH');
      await rm(temp, {recursive:true});
    } catch { failure ??= 'TEMP_CLEANUP'; }
  }
  if (!browserExit || !serviceExit || !providerExit) failure ??= 'RESOURCE_CLEANUP';
}

// The database stays in the disposable state mount with all tasks in review.
// No keys, task text, provider payloads, process output or browser URLs are printed.
if (failure) {
  console.log('CYDE_CITED_BRIEF ' + JSON.stringify({result:'FAIL', stage, code:failure, browserChildClosed, browserGroupEnded,
    workspaceExited:serviceExit, providerClosed:providerExit}));
  process.exitCode = 1;
} else {
  console.log('CYDE_CITED_BRIEF ' + JSON.stringify({result:'PASS', cases:['B01','H01','H05'],
    tasksInReview:3, focusChecks, missingMarkers:0, invalidMarkers:0, blockedRequests, browserExceptions,
    providerViolations, synthetic:true, browserExited:browserExit, workspaceExited:serviceExit, providerClosed:providerExit}));
}
