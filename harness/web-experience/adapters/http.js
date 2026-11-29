// HTTP implementation of the WorkspaceAdapter over the existing harness routes (harness/server.mjs).
//
// Rules this adapter keeps:
// - Subscription methods use the proposed host contract and may be unavailable on older hosts.
// - Request bodies are built by the caller (approval.js, dialogs) and sent unchanged. Nothing is
//   retried, refreshed or replayed here.
// - A rejection carries the HTTP status. A network failure, or a success whose body cannot be read,
//   carries no status, so the caller treats the outcome as unknown.
// - Host records are relabelled for display only. Facts the host does not record (permissions,
//   approval destination, model claims, attempt cost) are reported as not recorded, never invented.
// - Session secrets never pass through here except the access key, which is sent once to
//   POST /api/session and not kept. The session cookie is HttpOnly and handled by the browser.

import {assertAdapter} from './contract.js';
import {summarizeRun, compareRuns} from '../vendor/inspector-v1/accounting.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ADAPTER_LABEL = {opencode: 'OpenCode', ollama: 'Direct', fixture: 'None'};
const BACKEND_LABEL = {llamacpp: 'llama.cpp', ollama: 'Ollama', fixture: 'Workspace fixture'};
const NOT_RECORDED = 'Not recorded by the workspace';
export const RECEIPT_READ_LIMIT = 20;

const statusError = (status, message) => Object.assign(new Error(message), {status});
const unknownOutcome = (message, cause) => Object.assign(new Error(message), {cause});

const SUBSCRIPTION_STATUSES = ['signed-in', 'sign-in-required', 'unavailable'];
const POLICY_MODES = ['switch-provider', 'wait-for-reset'];
const POLICY_ROUTES = ['codex-subscription', 'local'];

function policyProblem(policy) {
  if (!policy || typeof policy !== 'object' || typeof policy.enabled !== 'boolean' ||
      !POLICY_MODES.includes(policy.mode) || !Number.isSafeInteger(policy.version) || policy.version < 0 ||
      !Array.isArray(policy.allowedRoutes) || policy.allowedRoutes.some(route => !POLICY_ROUTES.includes(route)) ||
      new Set(policy.allowedRoutes).size !== policy.allowedRoutes.length) return 'invalid routing policy';
  return null;
}

function subscriptionsProblem(value) {
  if (!value || !Array.isArray(value.providers) || policyProblem(value.policy)) return 'invalid subscription inventory';
  if (value.providers.some(provider => !provider || provider.id !== 'codex' || typeof provider.label !== 'string' ||
      !SUBSCRIPTION_STATUSES.includes(provider.status) || !Array.isArray(provider.windows) ||
      !(provider.reason === null || typeof provider.reason === 'string') || provider.windows.some(window =>
        !window || !['five-hour', 'weekly'].includes(window.window) ||
        typeof window.remainingPercent !== 'number' || !Number.isFinite(window.remainingPercent) ||
        window.remainingPercent < 0 || window.remainingPercent > 100 ||
        !(window.resetAtMs === null || Number.isSafeInteger(window.resetAtMs) &&
        window.resetAtMs >= 0 && window.resetAtMs <= 8_640_000_000_000_000))) || value.providers.length > 1)
    return 'invalid subscription provider';
  return null;
}

// Keep only the contract fields, dropping any internal account bindings or other host metadata.
function subscriptionView(value) {
  return {providers: value.providers.map(provider => ({id: provider.id, label: provider.label, status: provider.status,
    windows: provider.windows.map(window => ({window: window.window, remainingPercent: window.remainingPercent, resetAtMs: window.resetAtMs})),
    reason: provider.reason})),
    policy: {enabled: value.policy.enabled, mode: value.policy.mode, allowedRoutes: [...value.policy.allowedRoutes], version: value.policy.version},
    ...(['completed','busy','unavailable'].includes(value.refreshStatus)?{refreshStatus:value.refreshStatus}:{})};
}

export const routeKeyOf = ({engine, backend, id}) => [engine, backend, id].join(':');
const hostBackend = model => model.backend ?? (model.engine === 'fixture' ? 'fixture' : 'ollama');

// One host inventory row (GET /api/models models[]) as a route view. Every host fact is kept under
// its host name. Labels are derived from engine, backend, endpoint and readiness only.
export function routeFromHost(model) {
  const backend = hostBackend(model), engine = model.engine;
  const fixture = engine === 'fixture', llama = backend === 'llamacpp';
  const endpoint = model.endpoint ?? null;
  const identity = fixture ? {kind: 'none', value: null, note: 'No model runs on this route.'}
    : llama ? {kind: 'server-metadata', value: model.fingerprint ?? null, note: 'Server metadata fingerprint reported by the workspace. It does not verify model weights.'}
    : {kind: 'digest', value: model.digest ?? null, note: 'Digest reported at preflight. The model tag could change before execution.'};
  const adapterLabel = ADAPTER_LABEL[engine] ?? String(engine), backendLabel = BACKEND_LABEL[backend] ?? String(backend);
  const remote = model.remote === true;
  const destination = fixture ? 'Nothing leaves the workspace. The workspace fixture returns a sample without a model.'
    : remote ? 'The workspace reports this model as remote. The approved request and source could leave this computer.'
    : adapterLabel + ' sends the approved request and source to ' + backendLabel + (endpoint ? ' at ' + endpoint : '') + '. Network isolation is not verified.';
  const type = remote ? 'unknown' : 'local';
  return {...model, key: routeKeyOf({engine, backend, id: model.id}), backend, endpoint, label: String(model.id),
    type, adapterLabel, backendLabel, terminal: engine === 'opencode', identity, destination,
    billing: {type, detail: fixture ? 'No model runs. No usage is recorded.' : remote ? 'Billing is not reported by the workspace.' : 'No provider charge is recorded. Electricity and hardware are not metered.'},
    permissions: [], permissionsReported: false,
    readiness: {eligible: model.readiness?.eligible === true, reason: typeof model.readiness?.reason === 'string' ? model.readiness.reason : 'The workspace did not explain this check.'}};
}

// The host preselects the previous route, then the smallest eligible model. This reproduces that
// order so the same route is selected, and says so. It is not a recommendation.
export function preselect(routes, task) {
  const last = task?.attempts?.at(-1);
  const previous = last ? routes.find(route => route.readiness.eligible && route.id === last.model && route.engine === last.provider &&
    route.backend === (last.backend ?? (last.provider === 'fixture' ? 'fixture' : 'ollama'))) : null;
  if (previous) return {routeKey: previous.key, designSample: false, reasons: ['You used this route for the previous attempt on this task.',
    'Preselected the same way the workspace does. Review it before approving.']};
  const eligible = routes.filter(route => route.readiness.eligible);
  const sized = eligible.filter(route => route.engine !== 'fixture').sort((a, b) => (a.bytes ?? Infinity) - (b.bytes ?? Infinity));
  const pick = sized[0] ?? eligible[0];
  return pick ? {routeKey: pick.key, designSample: false, reasons: [pick.engine === 'fixture'
    ? 'It is the only route that passes the preview check. It runs no model.'
    : 'It is the smallest model by reported size that passes the preview check.', 'Preselected the same way the workspace does. Review it before approving.']} : null;
}

// What the host records about each approval: the attempt's start, model, route and approved identity.
// Destination text and permissions were not recorded at approval time, so they are not shown.
export function hostApprovals(task) {
  return (task.attempts ?? []).map((attempt, index) => {
    const backend = attempt.backend ?? (attempt.provider === 'fixture' ? 'fixture' : 'ollama');
    const identity = attempt.approvedModelFingerprint ?? attempt.approvedModelDigest ?? null;
    return {at: attempt.started ?? null, attemptId: attempt.id, attemptNumber: index + 1, routeLabel: attempt.model ?? 'Unknown model',
      routeType: 'local', destination: NOT_RECORDED, sourceHash: task.sourceHash ?? null, identity,
      identityKind: attempt.approvedModelFingerprint ? 'server-metadata' : attempt.approvedModelDigest ? 'digest' : 'none',
      permissions: [], scopeHash: attempt.scopeHash ?? null, routeRevision: attempt.approvedRouteRevision ?? null,
      route: [ADAPTER_LABEL[attempt.provider] ?? attempt.provider, BACKEND_LABEL[backend] ?? backend].join(' · '),
      use: 'Single use. Consumed by this attempt.', recordedBy: 'host'};
  });
}

// ---- Workstation projection -------------------------------------------------------------------
// Host queue job, GitHub link and evidence sections, reduced to closed vocabularies. An unlisted state
// becomes 'unrecognized' and the raw word is dropped. Reasons and the host's fixed section labels are
// bounded plain text for textContent only. URLs are validated and shown as text, never as links.
const QUEUE_STATES = ['queued', 'dispatching', 'held', 'completed', 'failed', 'cancelled'];
// The host reconciles a linked pull request to exactly one of these.
const LINK_STATES = ['current', 'hold', 'retire'];
// Each section has its own state words (workstation-evidence-view.mjs). A word from another section is unrecognized.
const EVIDENCE_STATES = {
  recovery: ['in-progress', 'starting', 'waiting', 'held', 'settled', 'retry-reviewable', 'reconcile', 'unavailable', 'invalid'],
  receipt: ['passed', 'failed', 'not-run', 'historical', 'unverified', 'unavailable', 'invalid'],
  autoRoute: ['recommend', 'wait', 'ask', 'unavailable', 'invalid'],
  github: ['current', 'hold', 'retire', 'unavailable', 'invalid'],
  readiness: ['ready', 'partial', 'not_ready', 'unavailable', 'invalid'],
  followups: ['clear', 'open', 'attention', 'unavailable', 'invalid'],
  closeout: ['clean', 'candidates', 'attention', 'unavailable', 'invalid']};
const HOST_PROBLEMS = ['evidence-unavailable', 'evidence-path-invalid', 'evidence-file-missing', 'evidence-file-unsafe',
  'evidence-file-too-large', 'evidence-file-unreadable', 'evidence-file-invalid', 'evidence-task-invalid', 'evidence-not-found', 'evidence-ambiguous'];
// Proven counts the host reports flat, shown beside the state. Anything but a small whole number is dropped.
const EVIDENCE_COUNTS = {
  readiness: [['readinessChecks', 'Checks'], ['readinessReady', 'Ready'], ['readinessUnavailable', 'Unavailable'], ['readinessUnknown', 'Unknown'], ['readinessStale', 'Stale']],
  followups: [['followupsTotal', 'Total'], ['followupsOpen', 'Open'], ['followupsClosed', 'Closed'], ['followupsHold', 'Hold'], ['followupsConflict', 'Conflict'], ['followupsIssues', 'Issues']],
  closeout: [['closeoutTotal', 'Total'], ['closeoutKeep', 'Keep'], ['closeoutCleanupCandidates', 'Cleanup candidates'], ['closeoutBlocked', 'Blocked'], ['closeoutReview', 'Review']]};
const MAX_COUNT = 10000;
// The host's evidence is flat: <section>State and <section>Label for exactly these section prefixes.
const EVIDENCE_SECTIONS = ['recovery', 'receipt', 'autoRoute', 'github', 'readiness', 'followups', 'closeout'];
const PULL_URL = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}\/)[A-Za-z0-9._-]{1,100}\/pull\/[1-9][0-9]{0,9}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const boundedText = (value, max = 200) => typeof value === 'string' ? value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, max) || null : null;
const closed = (list, value) => list.includes(value) ? value : 'unrecognized';
// The only URL shape the link form accepts: a public https GitHub pull request, no query or fragment.
export const publicPullUrl = value => typeof value === 'string' && PULL_URL.test(value.trim()) ? value.trim() : null;

// {id, taskId, state, reason, updatedAtMs}, or null when it is not a job for this task.
export function queueJob(value, taskId) {
  if (!isRecord(value) || typeof value.id !== 'string' || !UUID.test(value.id) || value.taskId !== taskId ||
      !Number.isSafeInteger(value.updatedAtMs) || value.updatedAtMs < 0) return null;
  return {id: value.id, taskId, state: closed(QUEUE_STATES, value.state), reason: boundedText(value.reason), updatedAtMs: value.updatedAtMs,
    ...(['Local Ollama service','OpenAI Codex subscription'].includes(value.destination)?{destination:value.destination}:{})};
}
// null means no link. A link the page cannot read keeps {url: null} so the task still counts as linked.
function githubLink(value) {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return {url: null, head: null, state: 'unrecognized', reason: null};
  return {url: publicPullUrl(value.url), head: typeof value.head === 'string' && COMMIT.test(value.head) ? value.head : null,
    state: closed(LINK_STATES, value.state), reason: boundedText(value.reason)};
}
// Always seven sections in a fixed order. Only the listed keys are read, so no other host key (nor the
// per-read evaluation time) reaches the page. Absent reads as unavailable; malformed or unlisted values
// read as unrecognized and drop untrusted labels and counts. Zero counts are preserved.
function hostEvidence(value) {
  if (value !== null && value !== undefined && !isRecord(value))
    return EVIDENCE_SECTIONS.map(key => ({key, label: null, counts: [], state: 'unrecognized'}));
  const source = value ?? {};
  return EVIDENCE_SECTIONS.map(key => {
    const raw = source[key + 'State'];
    const state = raw === undefined ? 'unavailable' : typeof raw === 'string' ? closed(EVIDENCE_STATES[key], raw) : 'unrecognized';
    const counts = state === 'unrecognized' ? [] : (EVIDENCE_COUNTS[key] ?? []).flatMap(([field, name]) => {
      const n = source[field];
      return Number.isSafeInteger(n) && n >= 0 && n <= MAX_COUNT ? [{name, value: n}] : [];
    });
    return {key, label: state === 'unrecognized' ? null : boundedText(source[key + 'Label'], 80), counts, state};
  });
}
function evidenceHostProblem(value) {
  if (!isRecord(value) || value.hostProblem === undefined || value.hostProblem === null) return null;
  return typeof value.hostProblem === 'string' ? closed(HOST_PROBLEMS, value.hostProblem) : 'unrecognized';
}
export function workstationView(value, taskId) {
  const source = isRecord(value) ? value : {};
  return {queue: queueJob(source.queue, taskId), github: githubLink(source.github), evidence: hostEvidence(source.evidence),
    hostProblem: evidenceHostProblem(source.evidence)};
}
// POST /queue, /queue-stop and /queue-reconcile return {job}. The job must belong to this task, carry the
// identity that was sent (the request ID for a queue, the job ID for stop/reconcile) and a state this page
// knows. Anything else is an unknown outcome, not an acknowledgement.
function jobAckProblem(id, expectedId, value) {
  if (typeof expectedId !== 'string' || !UUID.test(expectedId)) return 'the request has no valid identity';
  const job = queueJob(value?.job, id);
  if (!job) return 'the queue record is missing or names a different task';
  if (job.id !== expectedId) return 'the queue record does not match the request';
  return job.state === 'unrecognized' ? 'the queue record has a state this page does not know' : null;
}
export const queueResultProblem = (id, body, value) => jobAckProblem(id, body?.requestId, value);
export const queueStopProblem = (id, jobId, value) => jobAckProblem(id, jobId, value);
export const queueReconcileProblem = (id, jobId, value) => jobAckProblem(id, jobId, value);
// Display annotations for a host task view. Host fields are kept as returned.
export function annotateTask(task) {
  if (!task || typeof task !== 'object' || !Array.isArray(task.attempts)) return task;
  const attempts = task.attempts.map(attempt => {
    const backend = attempt.backend ?? (attempt.provider === 'fixture' ? 'fixture' : 'ollama');
    return {...attempt, routeKey: routeKeyOf({engine: attempt.provider, backend, id: attempt.model}), routeLabel: String(attempt.model ?? 'Unknown model'),
      cost: attempt.cost ?? null, claims: attempt.claims ?? []};
  });
  return {...task, attempts, approvals: hostApprovals(task), approvalsRecordedBy: 'host',
    ...(task.workstation === undefined ? {} : {workstation: workstationView(task.workstation, task.id)})};
}

// ---- Response validation ----------------------------------------------------------------------
// A success the page cannot correlate with what it asked for is not a known outcome. Each check uses
// only fields the host actually returns (harness/server.mjs view(), run-submission.mjs
// submissionResult). A failed check rejects without a status, so callers treat it like a lost response.

const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
// A task view for the requested task: harness/server.mjs view() always carries these.
export function taskViewProblem(id, value) {
  if (!isRecord(value)) return 'the response is not a task';
  if (value.id !== id) return 'the response describes a different task';
  if (!Number.isSafeInteger(value.version) || value.version < 0 || typeof value.status !== 'string' || !Array.isArray(value.attempts) || !Array.isArray(value.events))
    return 'the task response is incomplete';
  return null;
}
// harness/run-submission.mjs submissionResult(): {requestId, taskId, attemptId, attemptStatus, replayed, executionAuthorized}.
export function submissionProblem(id, requestId, value) {
  if (!isRecord(value)) return 'the submission record is missing';
  if (value.requestId !== requestId) return 'the submission record names a different request';
  if (value.taskId !== id) return 'the submission record names a different task';
  if (typeof value.attemptId !== 'string' || !UUID.test(value.attemptId) || typeof value.replayed !== 'boolean' || value.executionAuthorized !== false)
    return 'the submission record is incomplete';
  return null;
}
// POST /run with a keyed body returns the task view plus runSubmission (202 new, 200 replay). The
// recorded attempt must be in the returned task. An unkeyed body (never sent by this candidate) has
// no runSubmission, so only the task view is checked.
export function runResultProblem(id, body, value) {
  const task = taskViewProblem(id, value);
  if (task) return task;
  if (typeof body?.requestId !== 'string') return null;
  const submission = submissionProblem(id, body.requestId, value.runSubmission);
  if (submission) return submission;
  if (!value.attempts.some(attempt => attempt?.id === value.runSubmission.attemptId)) return 'the recorded attempt is not in the returned task';
  return null;
}

// Like Promise.allSettled, with one exception: the first 401 rejects at once, without waiting for
// unrelated reads, so a revoked session reaches concealment immediately. Every read stays observed,
// so a later rejection is never unhandled, and once the aggregate has settled late results are
// dropped and cannot reach any caller.
export function settleUnlessDenied(promises) {
  return new Promise((resolve, reject) => {
    const outcomes = new Array(promises.length);
    let left = promises.length, finished = false;
    if (!left) { resolve(outcomes); return; }
    promises.forEach((promise, index) => {
      Promise.resolve(promise).then(value => ({status: 'fulfilled', value}), reason => ({status: 'rejected', reason})).then(outcome => {
        if (finished) return;
        if (outcome.status === 'rejected' && outcome.reason?.status === 401) { finished = true; reject(outcome.reason); return; }
        outcomes[index] = outcome;
        if (--left === 0) { finished = true; resolve(outcomes); }
      });
    });
  });
}

function base64(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createHttpAdapter({base = '', fetchImpl = globalThis.fetch?.bind(globalThis)} = {}) {
  if (typeof fetchImpl !== 'function') throw Error('A fetch implementation is required.');

  async function send(method, path, body, signal) {
    try {
      return await fetchImpl(base + path, {method, signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: body === undefined ? {Accept: 'application/json'} : {Accept: 'application/json', 'Content-Type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body)});
    } catch (error) {
      throw unknownOutcome('The local workspace did not respond.', error);
    }
  }
  // keepRejection: return a 400 body that carries a structured result (cost formatter and handoff
  // review report their own invalid-input reasons) instead of throwing it away.
  async function call(method, path, body, {keepRejection = false, signal} = {}) {
    const response = await send(method, path, body, signal);
    let data = null, readable = true;
    try { data = await response.json(); } catch { readable = false; }
    if (keepRejection && response.status === 400 && readable && data && typeof data === 'object' && data.ok === false) return data;
    if (!response.ok) throw statusError(response.status, typeof data?.error === 'string' ? data.error : 'The workspace refused the request (HTTP ' + response.status + ').');
    // A success whose body is lost or unreadable is not a known outcome.
    if (!readable || data === null || typeof data !== 'object') throw unknownOutcome('The workspace response could not be read. The outcome is unknown.');
    return data;
  }
  const get = path => call('GET', path, undefined, {signal:AbortSignal.timeout(8000)});
  const post = (path, body) => call('POST', path, body, {signal:AbortSignal.timeout(12000)});
  // Resolves only with a value that passes check(value) === null.
  const checked = (promise, check) => promise.then(value => {
    const problem = check(value);
    if (problem) throw unknownOutcome('The workspace response could not be matched to this request (' + problem + '). The outcome is unknown.');
    return value;
  });
  const taskRead = (id, promise) => checked(promise, value => taskViewProblem(id, value)).then(annotateTask);
  const taskPath = id => {
    if (typeof id !== 'string' || !UUID.test(id)) throw statusError(404, 'Task not found.');
    return '/api/tasks/' + id;
  };

  async function listRows() {
    const [list, attention] = await Promise.all([get('/api/tasks'), get('/api/attention')]);
    const needs = new Map((attention.tasks ?? []).map(item => [item.id, item]));
    return (list.tasks ?? []).map(task => ({id: task.id, title: task.title, kind: task.kind, status: task.status, workflow: task.workflow,
      updated: null, attempts: null, attention: needs.get(task.id) ?? null, queue: queueJob(task.queue, task.id)}));
  }
  async function inventory(taskId) {
    // The task read only informs preselection, so its ordinary failures are ignored, but a 401 is not.
    const [hosted, task] = await Promise.all([get('/api/models'), taskId ? get(taskPath(taskId)).catch(error => { if (error?.status === 401) throw error; return null; }) : null]);
    const routes = (hosted.models ?? []).map(model => {
      const route = routeFromHost(model);
      // The existing run body binds one concrete model. The subscription contract does not yet
      // define an Auto Route model identity or a policy-bound submission, so never turn a host
      // row into an executable choice merely because it reports the capability flag.
      const automatic = model.routeKind === 'auto-route' || model.id === 'auto-route' ||
        model.engine === 'auto-route' || model.backend === 'auto-route';
      return automatic ? {...route, label: 'Auto Route', type: 'subscription',
        readiness: {eligible: false, reason: 'The Work execution contract for Auto Route is not available.'}} : route;
    });
    return {observedAt: hosted.observedAt ?? null, expiresAt: hosted.expiresAt ?? null, revision: hosted.revision ?? null,
      revisionKind: hosted.revisionKind ?? null, executionAuthorized: false, routes, diagnostics: hosted.diagnostics ?? null,
      autoRouteAvailable: hosted.autoRouteAvailable === true,
      autoRouteExecutionAvailable: hosted.autoRouteExecutionAvailable === true, suggestion: preselect(routes, task)};
  }
  const pagePath=(path,previous)=>path+'?limit='+RECEIPT_READ_LIMIT+
    (previous?.nextCursor?'&after='+encodeURIComponent(previous.nextCursor):'');

  const api = {
    // No session endpoint. A read decides: 200 means unlocked, 401 means locked.
    async session() {
      try { const list = await get('/api/tasks'); return {unlocked: true, firstUse: (list.tasks ?? []).length === 0}; }
      catch (error) { if (error.status === 401) return {unlocked: false, firstUse: false}; throw error; }
    },
    // The key is read from the access file by the caller, sent once and not retained.
    async unlock(key) {
      if (typeof key !== 'string' || !DIGEST.test(key)) throw statusError(401, 'That file is not a workspace access key. Choose the access.key file in the workspace state folder.');
      return post('/api/session', {key});
    },
    lock: () => post('/api/session/lock', {}),
    activity: () => post('/api/session/activity',{}),

    listTasks: async () => ({tasks: await listRows()}),
    getTask: async id => taskRead(id, get(taskPath(id))),
    // The host requires a title. A neutral default is sent when none is given; request text is
    // never copied into the title because titles appear in standard exports.
    createTask: async data => annotateTask(await checked(post('/api/tasks', {...withTitle(data), ...(data.requestId?{requestId:data.requestId}:{})}),
      value => taskViewProblem(value?.id, value) ?? (UUID.test(value.id) ? null : 'the new task has no valid ID'))),
    lookupDraftCreation: requestId => {
      if (!UUID.test(requestId)) throw statusError(400, 'Use a valid draft request identity.');
      return checked(get('/api/draft-creates/' + requestId), value => UUID.test(value.taskId) ? null : 'missing draft ID');
    },
    closeDraftCreation: id => post('/api/draft-creates/'+encodeURIComponent(id)+'/close',{}),
    updateScope: async (id, data) => taskRead(id, post(taskPath(id) + '/scope', withTitle(data))),

    listRoutes: taskId => inventory(taskId),
    refreshRoutes: taskId => inventory(taskId),

    subscriptions: () => checked(get('/api/subscriptions'), subscriptionsProblem).then(subscriptionView),
    subscriptionLogin: () => checked(post('/api/subscriptions/codex/login', {}), value =>
      ['started', 'signed-in', 'unavailable'].includes(value?.status) ? null : 'invalid sign-in status')
      .then(value => ({status: value.status})),
    subscriptionLoginStatus: () => checked(get('/api/subscriptions/codex/login'),value =>
      ['idle','pending','signed-in','unavailable','cancelled'].includes(value?.status)?null:'invalid sign-in status'),
    refreshSubscriptions: () => checked(post('/api/subscriptions/refresh', {}), subscriptionsProblem).then(subscriptionView),
    saveSubscriptionPolicy: async policy => {
      const problem = policyProblem(policy);
      if (problem) throw statusError(400, 'The routing policy is invalid. Nothing was sent.');
      const response = await send('POST', '/api/subscriptions/policy', {version: policy.version, enabled: policy.enabled,
        mode: policy.mode, allowedRoutes: [...policy.allowedRoutes]}, AbortSignal.timeout(12000));
      if (!response.ok) throw statusError(response.status, 'The workspace did not accept the policy save.');
      // The contract does not specify a response body. The controller reads the policy back.
      return {acknowledged: true};
    },

    // Resolves only with the requested task carrying the runSubmission for this request ID, whose
    // attempt is in that task. Anything else, including {} or another task, is an unknown outcome:
    // the caller keeps the original request ID and body for lookup or an exact resend.
    async run(id, body) {
      return annotateTask(await checked(post(taskPath(id) + '/run', body), value => runResultProblem(id, body, value)));
    },
    // Queue the same approved attempt. The body is the exact submissionBody(binding) sent to /run, so
    // the request ID is the same kind of identity. Anything but a {job} for this task is an unknown
    // outcome, and the caller keeps the original body for an exact resend.
    queueRun: async (id, body) => queueJob((await checked(post(taskPath(id) + '/queue', body), value => queueResultProblem(id, body, value))).job, id),
    autoQueue: async (id, body) => queueJob((await checked(post(taskPath(id) + '/auto-queue', body), value => queueResultProblem(id, body, value))).job, id),
    // Stops a queued or preflight-dispatching job before an attempt starts running.
    queueStop: async (id, jobId) => {
      if (typeof jobId !== 'string' || !UUID.test(jobId)) throw statusError(400, 'Use a valid queue job.');
      return queueJob((await checked(post(taskPath(id) + '/queue-stop', {jobId}), value => queueStopProblem(id, jobId, value))).job, id);
    },
    // Releases the global dispatch slot for an interrupted_unknown job after explicit operator confirmation
    // outside CydeWorks. Never proves provider exit or replays anything; affected attempts remain held.
    queueReconcile: async (id, {jobId, version, confirm}) => {
      if (typeof jobId !== 'string' || !UUID.test(jobId) || !Number.isSafeInteger(version) || version < 0 || confirm !== true)
        throw statusError(400, 'Confirm verified provider Stop for this job.');
      return queueJob((await checked(post(taskPath(id) + '/queue-reconcile', {jobId, version, confirm: true}), value => queueReconcileProblem(id, jobId, value))).job, id);
    },
    // Public GitHub pull request URL only. The host pins the head; the response is the normal task view.
    // repin: true is sent only when asked for explicitly, for the same address, to pin the current head.
    // Without it the same address only refreshes the original pin.
    linkWorkstation: async (id, {version, url, repin}) => {
      if (!publicPullUrl(url)) throw statusError(400, 'Use a public GitHub pull request address, such as https://github.com/owner/repo/pull/1.');
      return taskRead(id, post(taskPath(id) + '/workstation-link', {version, url: url.trim(), ...(repin === true ? {repin: true} : {})}));
    },
    lookupRunSubmission: (id, requestId) => {
      if (typeof requestId !== 'string' || !UUID.test(requestId)) throw statusError(400, 'Use a valid, scope-bound run submission.');
      return checked(get(taskPath(id) + '/run-submissions/' + requestId), value => submissionProblem(id, requestId, value));
    },
    cancel: (id, data) => post(taskPath(id) + '/cancel', {version: data.version}),
    terminalLive: (id, attemptId, after) => {
      if(!UUID.test(attemptId)||!Number.isSafeInteger(after)||after<0)
        throw statusError(400,'Use a valid terminal attempt and cursor.');
      const query=new URLSearchParams({attemptId,after,live:'1'});
      return checked(get(taskPath(id)+'/terminal?'+query),value => {
        const {entries,cursor,history,live,version}=value??{};
        const first=entries?.[0]?.seq;
        const serial=Array.isArray(entries)&&entries.length<=150&&entries.every((line,index)=>
          Number.isSafeInteger(first)&&first>after&&line?.seq===first+index&&typeof line.message==='string'&&typeof line.at==='string');
        if(value?.attemptId!==attemptId||!serial||!['retained','truncated','unavailable'].includes(history)||
            (cursor!==null && (!Number.isSafeInteger(cursor)||cursor<after))||
            (entries.length?cursor!==entries.at(-1).seq:cursor!==after&&(after!==0||cursor!==null))||
            (live!==null&&(live?.control?.attemptId!==attemptId||!Number.isSafeInteger(version)||version<0)))
          return 'the terminal observation does not match the requested attempt';
        return null;
      });
    },
    terminal: (id, data) => post(taskPath(id) + '/terminal', data),
    qualifiedAction: (action, body) => {
      if (!['start','stop','review'].includes(action)) throw statusError(400, 'Use the controls for the fixed task.');
      return post('/api/staging/two-file/' + action, body);
    },
    applyQualified: (id, body) => checked(post(taskPath(id) + '/apply',body), value => {
      const commit = value?.commit;
      return value?.state === 'applied' && value.branch === body.branch && value.baseRevision === body.baseRevision &&
        typeof value.replayed === 'boolean' && typeof commit === 'string' &&
        commit.length === body.baseRevision.length && /^[a-f0-9]+$/.test(commit)
        ? null : 'the review commit does not match the confirmed destination';
    }),

    revise: async (id, data) => taskRead(id, post(taskPath(id) + '/revise', data)),
    review: async (id, data) => taskRead(id, post(taskPath(id) + '/review', data)),
    async copyDraft(id, data) {
      const result = await post(taskPath(id) + '/copy-draft', data);
      return {...result, task: annotateTask(result.task)};
    },
    lookupCopy: requestId => {
      if (typeof requestId !== 'string' || !UUID.test(requestId)) throw statusError(400, 'Use a valid copy request.');
      return get('/api/draft-copies/' + requestId);
    },
    exportPreview: (id, mode = 'minimal') => get(taskPath(id) + '/export?mode=' + encodeURIComponent(mode)),
    removalPreview: id => get(taskPath(id) + '/removal-preview'),
    remove: (id, data) => post(taskPath(id) + '/remove', {version: data.version, expiresAt: data.expiresAt, token: data.token, confirmation: data.confirmation}),

    // Accepted proposal download (ARTIFACT-DOWNLOAD.md). The binding is the exact accepted tuple the
    // person reviewed; a failed request is never refreshed into a different proposal.
    async downloadArtifact(id, {version, attemptId, artifactHash, format = 'content'}) {
      const query = new URLSearchParams({version: String(version), attemptId, artifactHash, format});
      const response = await send('GET', taskPath(id) + '/artifact?' + query);
      if (!response.ok) {
        let data = null;
        try { data = await response.json(); } catch { /* static error body */ }
        throw statusError(response.status, typeof data?.error === 'string' ? data.error : 'The download was refused (HTTP ' + response.status + ').');
      }
      let bytes;
      try { bytes = new Uint8Array(await response.arrayBuffer()); } catch (error) { throw unknownOutcome('The download did not complete. Nothing changed in the task.', error); }
      const reported = response.headers.get('x-artifact-sha256'), computed = await sha256Hex(bytes);
      if (reported !== computed) throw statusError(409, 'The downloaded bytes did not match the workspace hash. Nothing was saved.');
      const disposition = response.headers.get('content-disposition') ?? '';
      const filename = /filename="([^"]+)"/.exec(disposition)?.[1] ?? (format === 'patch' ? 'proposal.patch' : 'download.txt');
      return {filename, bytes, sha256: computed, byteLength: bytes.length, format};
    },

    autoRoute: (taskId, refresh = false) => {
      const path=(taskId ? taskPath(taskId) : '/api') + '/auto-route';
      return refresh ? post(path, {}) : get(path);
    },
    readiness: async taskId => {
      const id = taskId ?? (await get('/api/tasks')).tasks?.find(task=>task.workflow!=='qualified-two-file')?.id;
      return id ? get(taskPath(id) + '/readiness') : null;
    },
    receipt: id => get(taskPath(id) + '/receipt'),
    archiveTask: (id,version) => post(taskPath(id)+'/archive',{version,confirm:true}),
    restoreTask: (id,version) => taskRead(id,post(taskPath(id)+'/restore',{version,confirm:true})),
    archiveList: (previous=null) => get(pagePath('/api/archive',previous)),
    async receipts(previous=null) {
      const [page,aggregate] = await settleUnlessDenied([
        get(pagePath('/api/receipts',previous)),
        call('GET','/api/receipts/analytics',undefined,{signal:AbortSignal.timeout(5000)}),
      ]);
      if(page.status==='rejected')throw page.reason;
      const {receipts:received,nextCursor,total}=page.value;
      if(!Array.isArray(received) || !Number.isSafeInteger(total))throw unknownOutcome('The receipt index was incomplete.');
      const analytics=aggregate.status==='fulfilled' && aggregate.value?.summary?.format==='cydeworks.receipt-analytics-summary'
        ? aggregate.value : previous?.analytics??null;
      const receipts=[...(previous?.receipts??[])], unavailable=[...(previous?.unavailable??[])],rows=[...(previous?.rows??[])];
      for(const row of received) {
        rows.push({id:row.id,title:row.title,status:row.status});
        const envelope=row.envelope;
        if(!isRecord(envelope) || typeof envelope.available!=='boolean') {
          unavailable.push({taskId:row.id,title:row.title,status:null,reason:'no-response'});
          continue;
        }
        let summary=null;
        try { summary=envelope.available?summarizeRun(envelope.run):null; } catch { /* Show the receipt without its index summary. */ }
        receipts.push({taskId:row.id,title:row.title,key:row.id,envelope,summary});
      }
      const coverage={listed:total,read:receipts.length,unavailable:unavailable.length,omitted:Math.max(0,total-rows.length),limit:RECEIPT_READ_LIMIT};
      const byKey = new Map(receipts.map(item => [item.key, item]));
      return {rows,receipts,analytics,unavailable,nextCursor,omitted:[],partial:unavailable.length>0||!!nextCursor,coverage,comparisons:[],compare(baselineKey,candidateKey) {
        const a = byKey.get(baselineKey), b = byKey.get(candidateKey);
        if (!a?.envelope.available || !b?.envelope.available) return null;
        try { return compareRuns(a.envelope.run, b.envelope.run); }
        catch { return {comparable: false, reasons: [{code: 'INSPECTOR_ERROR', message: 'The Run Inspector could not compare these receipts.'}]}; }
      }};
    },
    async audit(previous=null) {
      const {tasks,removals,nextCursor,total}=await get(pagePath('/api/audit',previous));
      const byLatest=(a,b)=>String(b.at??'').localeCompare(String(a.at??''));
      const approvals=[...(previous?.approvals??[]),...tasks.flatMap(task=>hostApprovals(task)
        .map(item=>({...item,taskId:task.id,taskTitle:task.title})))].sort(byLatest);
      const decisions=[...(previous?.decisions??[]),...tasks.flatMap(task=>task.events
        .map(event=>({at:event.at,event:event.event,taskId:task.id,taskTitle:task.title})))].sort(byLatest);
      return {approvals,decisions,removals,nextCursor,total,read:(previous?.read??0)+tasks.length,recordedBy:'host'};
    },
    async diagnostics() {
      const [hosted,build]=await Promise.all([get('/api/models'),get('/api/build')]);
      const messages=hosted.diagnostics?.messages??[];
      return {synthetic:false,build,checks:messages.map(message=>({id:message.code,label:message.code.replaceAll('_',' '),
        state:'warn',value:message.text,help:'Reported by the local route inspection.'}))};
    },

    // Reviewed contributor interfaces (CONTRIBUTOR-INTEGRATION.md). Processing only: nothing is
    // stored, no task is created and no permission is granted.
    presentCost: input => call('POST', '/api/cost-presentation', input, {keepRejection: true}),
    reviewHandoff({manifest, artifacts = []}) {
      const body = {manifest};
      if (artifacts.length) body.artifacts = artifacts.map(item => {
        const record = {artifactId: item.artifactId};
        if (item.bytes) record.bytesBase64 = base64(item.bytes);
        if (item.claimedDigest !== undefined) record.claimedDigest = item.claimedDigest;
        if (item.byteLength !== undefined) record.byteLength = item.byteLength;
        return record;
      });
      return call('POST', '/api/handoffs/review', body, {keepRejection: true});
    },
  };
  return assertAdapter(api);
}

function withTitle(data) {
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 120) : data.kind === 'change' ? 'Untitled change' : 'Untitled brief';
  const body = {kind: data.kind, title, request: data.request, source: data.source};
  if (data.kind === 'change') { body.filename = data.filename; body.expected = data.expected; }
  if (data.version !== undefined) body.version = data.version;
  return body;
}
