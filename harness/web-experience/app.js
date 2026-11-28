// Candidate controller: one state object, one read loop, explicit actions.
// The read loop only reads. Commands, approvals and submissions are never replayed automatically.

import {createDemoAdapter} from './demo/adapter.js';
import {createHttpAdapter, publicPullUrl} from './adapters/http.js';
import {classifyError} from './adapters/contract.js';
import {swap, stableKey} from './core/dom.js';
import {mode, readAdapterMode} from './core/mode.js';
import {shortHash} from './core/format.js';
import {progressAfterRead} from './vendor/harness-web/progress-ui.js';
import {announce, revalidateDialogs, closeAllDialogs} from './ui/primitives.js';
import {readSourceFile, rememberedTask, rememberTask} from './logic/parity.js';
import {captureApproval, approvalProblems, submissionBody, terminalTargetHolds, evidenceProblem} from './logic/approval.js';
import {renderSidebar, renderBanner, openDemoControls, renderUnlock} from './views/shell.js';
import {renderWork} from './views/work.js';
import {QUEUE_LABEL, queueHolds} from './views/task.js';
import {qualifiedProgress} from './views/qualified.js';
import {renderConnections} from './views/connections.js';
import {renderUsage} from './views/usage.js';
import {renderData} from './views/data.js';
import {renderAgents} from './views/agents.js';
import {renderDeveloper} from './views/developer.js';

const $ = id => document.getElementById(id);
const PROFILE_KEY = 'cydeworks-candidate-profile';
const PENDING_DRAFT_KEY = 'cydeworks-pending-draft';
const pendingRunKey = taskId => 'cydeworks-candidate-pending-run:' + taskId;
const storage = (() => { try { return globalThis.sessionStorage; } catch { return null; } })();
const profile = (() => { try { return storage?.getItem(PROFILE_KEY) === 'first-use' ? 'first-use' : 'returning'; } catch { return 'returning'; } })();
mode.adapter = readAdapterMode();
// The HTTP adapter talks to the workspace service that served this page. The demo adapter runs the
// synthetic in-page workspace. Views behave the same on both; only labels differ.
const {adapter, demo} = mode.adapter === 'http' ? {adapter: createHttpAdapter(), demo: null} : await createDemoAdapter({profile});

const lockChannel=!mode.synthetic && typeof BroadcastChannel==='function'?new BroadcastChannel('cydeworks-workspace-lock-v1'):null;
let actionRevision=0;
const emptySubscriptions = () => ({data: null, draft: null, loading: null, error: null, message: null,
  policyWatermark: null, loginPending: false, loginUnknown: false, saveUnknown: false, mustRefresh: false});
const state = {
  session: {unlocked: false, firstUse: mode.synthetic && profile === 'first-use'}, sessionEpoch: 0, unlockError: null, lockNotice: null,
  path: [], tasks: [], task: null, routes: null, routeKey: null, taskAdvice: null, subscriptionQuota: null,
  // approve mirrors the checkbox. approval is the captured binding; both are cleared together.
  approve: false, approval: null, approvalNotice: null, announcedNotice: null,
  pendingRun: null, anotherAttempt: null, linkDraft: null, autoModel: '',
  connection: 'connected', failures: 0, retryAt: 0, needsReconcile: false,
  taskReadError: null, pendingNavigation: false, sourceRead: null, pendingDraft: mode.synthetic ? null : readPendingDraft(),
  lease: null, leaseHeartbeatAt: 0, detached: false, filter: 'all', query: '', busy: false, notice: null,
  compose: {kind: 'brief', title: '', request: '', source: '', filename: '', expected: '', editing: null, error: null, rev: 0},
  cache: {}, connectionsError: null, subscriptions: emptySubscriptions(), now: Date.now(), tick: 0, pendingFocus: null,
};

const ownsControl = () => {
  const control = state.task?.live?.control;
  return !!state.lease && state.task?.status === 'running' && control?.owner === 'Operator' && !control.closed &&
    state.lease.attemptId === control.attemptId && state.lease.generation === control.generation;
};
const selectedRoute = () => state.routes?.routes.find(route => route.key === state.routeKey) ?? null;
const navigate = hash => { if (location.hash !== hash) location.hash = hash; else onRoute(); };
function setNotice(tone, text) { state.notice = text ? {tone, text} : null; if (text) announce(text, tone === 'danger'); }
function clearApproval(message = null) { state.approve = false; state.approval = null; state.approvalNotice = message; }

// ---- Reading --------------------------------------------------------------------------------

// Route invalidation never depends on an inventory revision: the host has none. With a captured
// approval, its bound facts are compared to the current route. Without one, any change to the
// selected route other than observation time clears a checked box.
function applyRoutes(inventory, {initial = false} = {}) {
  const before = selectedRoute();
  state.routes = inventory;
  if (initial || !before) {
    state.routeKey = inventory.suggestion?.routeKey ?? null;
    state.approve = false; state.approval = null; state.approvalNotice = null;
    return;
  }
  const after = selectedRoute();
  const material = route => route ? stableKey({...route, observedAt: null, revision: null}) : null;
  const problems = state.approval ? approvalProblems(state.approval, state.task, after) : [];
  const changed = state.approval ? problems.length > 0 : material(before) !== material(after);
  if ((state.approve || state.approval) && changed) {
    state.approve = false; state.approval = null;
    state.approvalNotice = 'Your approval was cleared because ' + (problems.length ? problems.join('; ') : 'the route details changed') +
      '. Review the route and approve again.';
    announce(state.approvalNotice);
  }
}

// A list read that finishes after a Lock or session end is discarded (state.sessionEpoch, see lockUi).
async function refreshList() {
  const epoch = state.sessionEpoch;
  const list = await adapter.listTasks();
  if (state.sessionEpoch === epoch) state.tasks = list.tasks;
}

async function openTask(id, current) {
  const task = await ctx.adapter.getTask(id);
  if (!current()) return;
  const inventory = task.qualified ? null : await ctx.adapter.listRoutes(id);
  if (!current()) return;
  state.task = task; state.lease = null; state.detached = false; state.needsReconcile = false; state.anotherAttempt = null;
  rememberTask(storage, id);
  // Session storage first; if it is unavailable, keep the in-memory identity for this task.
  state.pendingRun = restorePendingRun(id) ?? (state.pendingRun?.taskId === id ? {...state.pendingRun, uncertain: true} : null);
  if (inventory) applyRoutes(inventory, {initial: true});
  if (inventory?.autoRouteExecutionAvailable && typeof adapter.subscriptions === 'function') {
    void adapter.subscriptions().then(data=>{if(current()) {installSubscriptions(data);render();}}).catch(()=>{});
  }
  render();
  focusMain();
  void ctx.adapter.listTasks().then(list => {
    if (current()) { state.tasks = list.tasks; render(); }
  }).catch(() => {});
}

function connected() {
  const was = state.connection;
  state.connection = 'connected'; state.failures = 0;
  if (was !== 'connected' && was !== 'locked') announce('Connection restored.');
  if (state.needsReconcile) {
    state.needsReconcile = false;
    setNotice('info', 'Saved state restored. Review the current status before taking another action.');
  }
}

function readFailed(error) {
  const kind = classifyError(error).kind;
  state.lease = null;
  if (kind === 'locked') return lockUi();
  if (kind === 'missing') { state.connection = 'missing'; return; }
  state.failures++;
  state.needsReconcile = true;
  const retryMs = Math.min(8000, 1000 * 2 ** Math.min(state.failures - 1, 3));
  state.retryAt = Date.now() + retryMs;
  state.retryMs = retryMs;
  if (state.connection !== 'reconnecting') announce('Connection interrupted. The saved view may be out of date.', true);
  state.connection = 'reconnecting';
}

// The single concealment path. Used by Lock, by any 401 the controller or a view observes, and by
// an expired session. Synchronous: nothing here waits for the network.
// - A new session generation starts (state.sessionEpoch). Async work started before it may still
//   settle, but its continuation no longer changes state, opens dialogs, saves files or announces
//   content, including after a later unlock.
// - Open dialogs close without acting. Application-held task content is dropped: the open task, the
//   task list, routes, cached page data, the unsent compose text and notices.
// - Local authority is discarded: the terminal lease and any captured approval.
// - Kept: pending run submission identifiers (task ID, request ID, version, hashes, route names) for
//   reconciliation, and the ID of the task that was open, so it can reopen read-only after unlock.
// JavaScript cannot erase browser memory, the clipboard or files already saved; the Lock dialog says so.
function lockUi() { concealSession({explicit: false}); }
// explicit: this view pressed Lock, so no task reopens after unlock.
function concealSession({explicit}) {
  state.sessionEpoch = (state.sessionEpoch ?? 0) + 1;
  state.lockedTaskId = explicit ? null : state.task?.id ?? state.lockedTaskId ?? null;
  state.session.unlocked = false; state.connection = 'locked';
  state.lease = null; state.approve = false; state.approval = null; state.approvalNotice = null;
  state.task = null; state.tasks = []; state.routes = null; state.routeKey = null; state.cache = {};
  state.taskAdvice = null; state.subscriptionQuota = null;
  state.subscriptions = emptySubscriptions(); state.connectionsError = null;
  state.notice = null; state.anotherAttempt = null; state.linkDraft = null; state.detached = false; state.needsReconcile = false;
  state.sourceRead = null; state.taskReadError = null; state.pendingNavigation = false;
  state.compose = {kind: state.compose?.kind ?? 'brief', title: '', request: '', source: '', filename: '', expected: '', editing: null, error: null, rev: (state.compose?.rev ?? 0) + 1};
  state.busy = false; state.busyToken = null;
  closeAllDialogs();
  $('live').textContent='';
  announce('The workspace is locked. Unlock to continue.', true);
}

// The adapter handed to views and dialogs. A 401 from any of their reads enters lockUi, and a result
// that arrives after the session changed is refused as stale instead of reaching the view.
function observedAdapter(target) {
  return new Proxy(target, {get(object, name) {
    const value = object[name];
    if (typeof value !== 'function') return value;
    return (...args) => {
      const epoch = state.sessionEpoch;
      return Promise.resolve().then(() => value.apply(object, args)).then(result => {
        if (state.sessionEpoch !== epoch) throw staleError();
        return result;
      }, error => {
        if (state.sessionEpoch !== epoch) throw staleError();
        if (error?.status === 401 && state.session.unlocked) { lockUi(); render(); }
        throw error;
      });
    };
  }});
}

async function refreshRunningTask(task) {
  const live=task.live;
  if(!adapter.terminalLive||!live?.control||state.connection!=='connected'||state.needsReconcile)
    return adapter.getTask(task.id);
  const attempt=Array.isArray(task.attempts)?task.attempts.at(-1):undefined;
  if(attempt?.provider!=='opencode'&&live.control.inputMode!=='scoped') return adapter.getTask(task.id);
  const lines=live.terminal??[];
  const sample=await adapter.terminalLive(task.id,live.control.attemptId,lines.at(-1)?.seq??0);
  if(!sample.live||sample.version!==task.version)return adapter.getTask(task.id);
  const terminal=sample.history==='truncated'?sample.entries
    :sample.entries.length?[...lines,...sample.entries].slice(-150):lines;
  return {...task,live:{...sample.live,terminal}};
}

async function loop() {
  state.now = Date.now(); state.tick++;
  // Reads that finish after a Lock or session end change nothing (see lockUi).
  const epoch = state.sessionEpoch, current = () => state.sessionEpoch === epoch;
  const view = state.path, taskId = state.task?.id, revision=actionRevision;
  const stillViewing = () => current() && revision===actionRevision && view === state.path && !state.busy && state.task?.id === taskId;
  if (state.session.unlocked && !state.busy && Date.now() >= state.retryAt) {
    try {
      const running = state.task?.status === 'running';
      if (state.task && (running || state.tick % 3 === 0 || state.connection !== 'connected')) {
        const latest = running ? await refreshRunningTask(state.task) : await adapter.getTask(taskId);
        const previous = state.task;
        if (stillViewing() && latest.id === previous?.id && latest.version >= previous.version) {
          state.task = latest;
          // An approval belongs to one task version. Any newer version, from this view or another,
          // clears it. The newer values are never carried into the old approval.
          if (latest.version !== previous.version && (state.approve || state.approval)) {
            state.approve = false; state.approval = null;
            state.approvalNotice = 'Your approval was cleared because the task changed after you approved it (version ' +
              previous.version + ' is now ' + latest.version + '). Review the current scope and approve again.';
          }
          if (previous.status !== latest.status) { announce(statusAnnouncement(latest)); await refreshList(); }
          const queueNow = latest.workstation?.queue?.state;
          if (queueNow !== undefined && queueNow !== previous.workstation?.queue?.state) announce('Queue: ' + (QUEUE_LABEL[queueNow] ?? QUEUE_LABEL.unrecognized) + '.');
          if ((state.approve || state.approval) && queueHolds(latest.workstation?.queue))
            clearApproval('Your approval was cleared because a queue request is holding this task. Review Workstation above.');
        }
        if (stillViewing() && state.lease && running) {
          const lease = state.lease;
          if (!ownsControl()) { state.lease = null; setNotice('warn', 'Terminal control ended. Another view took over or the lease expired. You are observing read-only.'); }
          else if (performance.now()-state.leaseHeartbeatAt>=4000) {
            state.leaseHeartbeatAt=performance.now();
            await adapter.terminal(taskId, {command: 'heartbeat', ...lease}).catch(() => {
              if (stillViewing() && state.lease === lease) state.lease = null;
            });
          }
        }
      }
      if (current() && (state.tick % 3 === 0 || state.connection !== 'connected')) {
        await refreshList();
        if (stillViewing() && state.task && !state.task.qualified && !['running', 'review'].includes(state.task.status)) {
          const inventory = await adapter.listRoutes(taskId);
          if (stillViewing()) applyRoutes(inventory);
        }
      }
      if (current()) connected();
    } catch (error) {
      if (current() && (error.status === 401 || view === state.path)) readFailed(error);
    }
  }
  render();
  setTimeout(loop, 1000);
}

function statusAnnouncement(task) {
  const progressConnection = state.needsReconcile && state.connection === 'connected' ? 'checking' : state.connection;
  if(task.qualified)return qualifiedProgress(task.qualified,Date.now(),progressConnection).announcement;
  return progressAfterRead(task, progressConnection);
}

// ---- Pending run submissions -----------------------------------------------------------------
// Kept per task while an outcome is uncertain, as RUN-SUBMISSIONS.md requires. Holds identifiers,
// version, hashes and route names only, never request or source text.

function rememberPendingRun(pending) { try { storage?.setItem(pendingRunKey(pending.taskId), JSON.stringify(pending)); } catch { /* memory copy remains */ } }
function forgetPendingRun(taskId) { try { storage?.removeItem(pendingRunKey(taskId)); } catch { /* nothing to remove */ } if (state.pendingRun?.taskId === taskId) state.pendingRun = null; }
function restorePendingRun(taskId) {
  try {
    const saved = JSON.parse(storage?.getItem(pendingRunKey(taskId)) ?? 'null');
    return saved && saved.taskId === taskId && typeof saved.requestId === 'string' && saved.body?.requestId === saved.requestId ? {...saved, uncertain: true} : null;
  } catch { return null; }
}

// ---- Actions --------------------------------------------------------------------------------

// Runs one action. fn receives the session generation it started in; after each await it passes the
// result through fresh(epoch, value), which throws if a Lock or session end happened meanwhile, so
// nothing from the earlier session is saved, shown or stored. busyToken makes sure a stale action
// cannot clear the busy state of a newer one (lockUi resets busy, so Lock never waits on it).
async function act(fn) {
  if (state.busy) return;
  const epoch = state.sessionEpoch, token = {};
  actionRevision++;
  state.busy = true; state.busyToken = token; state.notice = null;
  render();
  try { await fn(epoch); }
  catch (error) {
    if (error?.stale || epoch !== state.sessionEpoch) return;
    const {kind, message} = classifyError(error);
    if (kind === 'locked') lockUi();
    else if (kind === 'conflict') { state.needsReconcile = !!state.task; setNotice('warn', message + (state.task ? ' Checking the current saved state.' : '')); }
    else if (kind === 'unknown') { state.needsReconcile = !!state.task; state.connection = state.task ? 'checking' : state.connection; setNotice('danger', message); }
    else setNotice('warn', message);
  } finally {
    if (state.busyToken === token) {
      state.busy = false; state.busyToken = null; state.retryAt = 0;
      if (state.pendingNavigation) {
        state.pendingNavigation = false;
        onRoute();
      }
    }
    render();
  }
}

function staleError() { return Object.assign(new Error('The workspace was locked while this was in progress. Nothing from it was kept.'), {stale: true}); }
// Passes a value through only if the session generation is still the one the action started in.
function fresh(epoch, value) { if (epoch !== state.sessionEpoch) throw staleError(); return value; }

function samePolicy(a, b) {
  return a.enabled === b.enabled && a.mode === b.mode && a.version === b.version &&
    a.allowedRoutes.length === b.allowedRoutes.length && a.allowedRoutes.every(route => b.allowedRoutes.includes(route));
}

function installSubscriptions(data) {
  const current = state.subscriptions.policyWatermark, next = data.policy;
  if (current && (next.version < current.version || (next.version === current.version && !samePolicy(current, next))))
    throw new Error('Subscription policy response is older or inconsistent.');
  state.subscriptions.data = data;
  state.subscriptions.policyWatermark = {...next, allowedRoutes: [...next.allowedRoutes]};
  state.subscriptions.draft = {...next, allowedRoutes: [...next.allowedRoutes]};
  state.subscriptions.mustRefresh = false;
}

function subscriptionFailure(error, operation) {
  if (error?.status === 404 || error?.status === 405) return 'This workspace does not support the subscription ' + operation + ' yet.';
  if (error?.status === 409) return 'The saved policy changed. Refresh subscription status before saving again.';
  return operation === 'read' ? 'Subscription status could not be read. Refresh to try again.'
    : 'The subscription ' + operation + ' could not be confirmed. Check the current status before taking further action.';
}

function readPendingDraft() {
  try {
    const record=JSON.parse(storage?.getItem(PENDING_DRAFT_KEY)??'null');
    return /^[a-f0-9-]{36}$/.test(record?.id??'') && /^[a-f0-9]{64}$/.test(record.fingerprint) ? record : null;
  } catch { return null; }
}
function rememberDraft(record) {
  state.pendingDraft=record;
  try {
    if(record)storage?.setItem(PENDING_DRAFT_KEY,JSON.stringify(record));
    else storage?.removeItem(PENDING_DRAFT_KEY);
  } catch { /* This tab can still reconcile in memory. */ }
}
async function draftFingerprint(fields) {
  const bytes=new TextEncoder().encode(JSON.stringify([fields.kind,fields.title,fields.request,fields.source,fields.filename,fields.expected]));
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  return [...digest].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}

function releaseView() {
  if (state.task && state.lease) void adapter.terminal(state.task.id, {command: 'detach', ...state.lease}).catch(() => {});
  state.lease = null;
}

// Sends one keyed run body. Two cases differ:
// - First send. A rejection with a definite status means the host refused this request, so nothing
//   is pending. A rejection without a status (or 5xx) leaves the outcome unknown: keep the identity.
// - Resend of an already-uncertain submission. Any rejection, 401 included, refuses only the resend.
//   The first send may still have been recorded, so the exact body and request ID stay pending until
//   a correlated result (a run response, or a lookup that finds the record) resolves them.
// Nothing is ever replayed automatically. Identity is kept in session storage when available and in
// memory otherwise; it does not survive a browser restart.
// A malformed or uncorrelated success is rejected by the adapter without a status, so it is handled
// exactly like a lost response. A result that arrives after a Lock resolves the pending identity (it
// is correlated) but is not shown.
// pending.via === 'queue' sends the same keyed body to the queue route instead. The identity, the
// exact-resend rule and the uncertainty handling are identical. A queue success returns a job, not a
// task, so the task is read again and the pending identity is already cleared by then.
async function sendRun(pending) {
  const epoch = state.sessionEpoch;
  const retry = pending.uncertain === true, queued = ['queue','auto'].includes(pending.via);
  const record = {taskId: pending.taskId, requestId: pending.requestId, attemptNumber: pending.attemptNumber, body: pending.body};
  if (queued) record.via = pending.via;
  if (pending.retryRejected) record.retryRejected = pending.retryRejected;
  rememberPendingRun(record);
  state.pendingRun = {...record, uncertain: retry};
  let result;
  try { result = await (pending.via === 'auto' ? adapter.autoQueue(pending.taskId,pending.body) :
    queued ? adapter.queueRun(pending.taskId, pending.body) : adapter.run(pending.taskId, pending.body)); }
  catch (error) {
    if (retry) {
      // A resend with no definite answer is not a refusal; only a status is recorded as one.
      const kept = typeof error?.status === 'number' ? {...record, retryRejected: {status: error.status}} : record;
      rememberPendingRun(kept);
      state.pendingRun = {...kept, uncertain: true};
      throw error;
    }
    if (classifyError(error).kind === 'unknown') {
      state.pendingRun = {...record, uncertain: true};
      throw error;
    }
    forgetPendingRun(pending.taskId);
    throw error;
  }
  forgetPendingRun(pending.taskId);
  if (queued) {
    // The returned job already matches this task and request ID (checked by the adapter). Re-read the
    // task to observe current queue/run state, since dispatch may already have started or finished.
    const task = await adapter.getTask(pending.taskId);
    if (state.sessionEpoch === epoch && state.task?.id === task.id) state.task = task;
    const observed = task.workstation?.queue ?? null;
    return {job: result, observed, confirmed: observed?.id === result.id};
  }
  if (state.sessionEpoch === epoch) state.task = result;
  return result;
}

// Consumes the captured approval for a run or a queue request. A diverged approval is cleared and
// nothing is returned. Otherwise the keyed body is built only from the binding, never current values.
function takeApproval(via) {
  const binding = state.approval;
  if (queueHolds(state.task?.workstation?.queue)) {
    clearApproval('Nothing was sent. An earlier queue request is holding this task. Review Workstation above.');
    return null;
  }
  const problems = approvalProblems(binding, state.task, selectedRoute(), {inventory: state.routes, now: Date.now()});
  if (problems.length) {
    clearApproval('Nothing was sent. Your approval no longer matches what is on screen: ' + problems.join('; ') + '. Review and approve again.');
    return null;
  }
  const pending = {taskId: binding.taskId, requestId: binding.requestId, attemptNumber: binding.attemptNumber, body: submissionBody(binding)};
  if (via === 'queue') pending.via = 'queue';
  clearApproval();
  return pending;
}

const actions = {
  navigate, setNotice,
  // file: the chosen access file (HTTP adapter only). Its text is read here, sent once to the
  // workspace and dropped. It is never stored, logged or kept in state.
  unlock: file => act(async epoch => {
    state.unlockError = null;
    let key;
    if (!mode.synthetic) {
      if (!file) { state.unlockError = 'Choose the workspace access file first.'; return; }
      if (file.size > 1024) { state.unlockError = 'That file is too large to be a workspace access key. Nothing was sent.'; return; }
      try { key = (await file.text()).trim(); } catch { fresh(epoch); state.unlockError = 'The access file could not be read. Nothing was sent.'; return; }
      fresh(epoch);
    }
    try { fresh(epoch, await adapter.unlock(key)); }
    catch (error) {
      if (error?.stale) throw error;
      state.unlockError = error.status === 401 ? error.message
        : error.status === 409 ? 'The workspace was locked while unlocking. Choose the access file again.'
        : 'The workspace did not respond. Nothing was sent again.';
      return;
    } finally { key = undefined; }
    const session = fresh(epoch, await adapter.session());
    state.lockNotice = null; state.session = session;
    state.connection = 'connected'; state.failures = 0; state.lease = null;
    fresh(epoch,await refreshList());
    announce('Workspace unlocked.' + (state.lockedTaskId ? ' The task you had open reopens read-only.' : ''));
    state.lockedTaskId = null;
  }).then(() => { if (state.session.unlocked) onRoute(); }),
  // Lock every workspace view (SESSION-LOCK.md). This view conceals and discards local authority
  // first, synchronously, then asks the workspace. The response only changes the wording on the lock
  // screen: a slow, lost or failed response never restores the unlocked view, and nothing is resent.
  // It does not wait for another action to finish, so Lock is never blocked by a slow request.
  lock() {
    concealSession({explicit: true});
    const epoch = state.sessionEpoch;
    state.lockNotice = 'This view is locked. Waiting for the host to revoke the shared session.';
    navigate('#/work');
    render();
    return Promise.resolve().then(() => adapter.lock({}))
      .then(() => { lockChannel?.postMessage('locked'); return 'locked'; }, error => classifyError(error).kind === 'locked' ? 'already' : 'unconfirmed')
      .then(outcome => {
        // A later unlock or Lock owns the screen now.
        if (state.sessionEpoch !== epoch || state.session.unlocked) return;
        state.lockNotice = outcome === 'unconfirmed'
          ? 'The lock response was lost, so this view locked itself. Whether other views were locked is not confirmed. Unlock with the access file; nothing was sent again.'
          : outcome === 'already' ? 'The workspace session had already ended. This view is locked.'
          : mode.synthetic ? 'The synthetic workspace is locked.' :
            'The shared session ended and released terminal control. Approved work keeps running. Other views conceal content as they receive Lock. Unlock with the access file.';
        render();
      });
  },
  // Accepted proposal download, bound to the exact accepted tuple on screen. A refusal is shown and
  // the task is re-read; nothing is retried, accepted or refreshed into another proposal. A response
  // that arrives after a Lock is never saved.
  downloadAccepted: format => act(async epoch => {
    const task = state.task, attempt = task?.attempts.at(-1);
    if (task?.status !== 'accepted' || attempt?.status !== 'accepted' || !attempt.artifact) { setNotice('warn', 'Only an accepted proposal can be downloaded.'); return; }
    const file = fresh(epoch, await adapter.downloadArtifact(task.id, {version: task.version, attemptId: attempt.id, artifactHash: attempt.artifact.sha256, format}));
    actions.download(file.filename, file.bytes);
    setNotice('info', 'Saved ' + file.filename + ': ' + file.byteLength.toLocaleString('en-US') + ' bytes, SHA-256 ' + shortHash(file.sha256) +
      ' matched the workspace. Downloading applies nothing and does not make the content safe to run.');
  }),
  reconnect: () => { state.retryAt = 0; },
  retryTask: () => onRoute(),
  setFilter(filter) { state.filter = filter; render(); },
  setQuery(query) { state.query = query; render(); },
  compose(patch) {
    const replacesSource = state.sourceRead && ['source', 'filename', 'kind'].some(key => key in patch);
    if (replacesSource) state.sourceRead = null;
    Object.assign(state.compose, patch);
    if (replacesSource || 'kind' in patch || 'error' in patch) render();
  },
  // A later selection, manual source edit, navigation, Discard or Lock cancels the continuation.
  async loadSourceFile(file) {
    if (!file || state.busy) return;
    const request = {};
    state.sourceRead = request;
    render();
    try {
      const loaded = await readSourceFile(file);
      if (state.sourceRead !== request) return;
      const patch = {source: loaded.source, error: null, rev: state.compose.rev + 1};
      if (state.compose.kind === 'change' && loaded.filename) patch.filename = loaded.filename;
      Object.assign(state.compose, patch);
      state.pendingFocus = '#compose-source';
      announce('Loaded ' + loaded.source.length.toLocaleString('en-US') + ' characters from the file.');
    } catch (error) {
      if (state.sourceRead !== request) return;
      state.compose.error = error.message;
      announce(error.message, true);
    } finally {
      if (state.sourceRead === request) {
        state.sourceRead = null;
        render();
      }
    }
  },
  discardCompose() {
    state.sourceRead = null;
    state.compose = {kind: 'brief', title: '', request: '', source: '', filename: '', expected: '', editing: null, error: null, rev: state.compose.rev + 1};
    render();
  },
  editScope() {
    state.sourceRead = null;
    const task = state.task;
    state.compose = {kind: task.kind, title: task.title, request: task.request, source: task.source, filename: task.filename ?? '', expected: task.expected ?? '',
      editing: {id: task.id, version: task.version}, error: null, rev: state.compose.rev + 1};
    navigate('#/new');
  },
  submitScope: () => act(async epoch => {
    if (state.sourceRead) return;
    const {editing, error, rev, ...fields} = state.compose;
    const previous=state.pendingDraft;
    let requestId;
    try {
      if(!mode.synthetic && !editing) {
        const fingerprint=fresh(epoch,await draftFingerprint(fields));
        if(previous && previous.fingerprint!==fingerprint) {
          setNotice('warn','Check the earlier draft save before sending different text.');
          return;
        }
        requestId=previous?.id??crypto.randomUUID();
        rememberDraft({id:requestId,fingerprint});
      }
      const saved=fresh(epoch,editing ? await adapter.updateScope(editing.id,{...fields,version:editing.version}) :
        await adapter.createTask({...fields,...(requestId?{requestId}:{})}));
      if(requestId)rememberDraft(null);
      actions.discardCompose();
      navigate('#/task/'+saved.id);
      setNotice('info','Draft saved. Nothing runs until you approve a route.');
    } catch(failure) {
      if(failure.stale || epoch!==state.sessionEpoch)throw failure;
      if(requestId && Number.isInteger(failure.status) && failure.status<500 && !previous)rememberDraft(null);
      if(failure.status===400) { state.compose.error=failure.message;announce(failure.message,true);return; }
      throw failure;
    }
  }),
  checkDraftCreation: () => act(async epoch => {
    const record=state.pendingDraft;
    if(!record)return;
    try {
      const result=fresh(epoch,await adapter.lookupDraftCreation(record.id));
      rememberDraft(null);
      actions.discardCompose();
      navigate('#/task/'+result.taskId);
      setNotice('info','The workspace already saved this draft.');
    } catch(error) {
      if(error.status===404 && epoch===state.sessionEpoch) {
        setNotice('warn','The workspace has no matching draft yet. You can save the same text again using the original request.');
        return;
      }
      if(error.status===410 && epoch===state.sessionEpoch)rememberDraft(null);
      throw error;
    }
  }),
  closeDraftCreation: () => act(async epoch => {
    const record=state.pendingDraft;
    if(!record)return;
    fresh(epoch,await adapter.closeDraftCreation(record.id));
    rememberDraft(null);
    setNotice('info','The earlier draft request closed. You can save new text.');
  }),
  archiveTask: (id,version) => act(async epoch => {
    fresh(epoch,await adapter.archiveTask(id,version));
    state.task=null;
    navigate('#/work');
    fresh(epoch,await refreshList());
    setNotice('info','Task archived. You can restore it from Data and access.');
  }),
  restoreTask: (id,version) => act(async epoch => {
    const task=fresh(epoch,await adapter.restoreTask(id,version));
    fresh(epoch,await refreshList());
    navigate('#/task/'+task.id);
    setNotice('info','Task restored with its original identity and history.');
  }),
  moreArchive: () => act(async epoch => {
    const data=state.cache.data,previous=data?.archive;
    if(!previous?.nextCursor)return;
    const page=fresh(epoch,await adapter.archiveList(previous));
    state.cache.data={...data,archive:{tasks:[...previous.tasks,...page.tasks],nextCursor:page.nextCursor}};
  }),
  loadConnections: () => act(async epoch => {
    const page = state.path, subscription = state.subscriptions;
    subscription.loading = 'Reading subscription status.'; subscription.error = null;
    state.connectionsError = null;
    render();
    const [connections, subscriptions] = fresh(epoch, await Promise.allSettled([
      LOADERS.connections(), typeof adapter.subscriptions === 'function' ? adapter.subscriptions() :
        Promise.reject(Object.assign(new Error('Unavailable'), {status: 404}))]));
    for (const result of [connections, subscriptions])
      if (result.status === 'rejected' && result.reason?.status === 401) throw result.reason;
    if (state.path !== page) { subscription.loading = null; return; }
    if (connections.status === 'fulfilled') state.cache.connections = connections.value;
    else { state.cache.connections = null; state.connectionsError = 'Connection diagnostics could not be read. Reopen Connections to try again.'; }
    if (subscriptions.status === 'fulfilled') {
      try { installSubscriptions(subscriptions.value); }
      catch { subscription.data = null; subscription.draft = null; subscription.mustRefresh = true;
        subscription.error = 'The saved policy response was inconsistent. Refresh subscription status.'; }
    } else {
      subscription.data = null; subscription.draft = null; subscription.mustRefresh = true;
      subscription.error = subscriptionFailure(subscriptions.reason, 'read');
    }
    subscription.loading = null;
  }),
  subscriptionLogin: () => act(async epoch => {
    const subscription = state.subscriptions, page = state.path;
    if (!subscription.data?.providers.some(provider => provider.id === 'codex' && provider.status === 'sign-in-required') ||
        subscription.loginPending || subscription.loginUnknown || typeof adapter.subscriptionLogin !== 'function') return;
    subscription.loading = 'Opening the provider sign-in flow.'; subscription.error = null; subscription.message = null; render();
    try {
      const result = fresh(epoch, await adapter.subscriptionLogin());
      if (result.status === 'started' || result.status === 'signed-in') subscription.loginPending = true;
      if (state.path === page) {
        if (result.status === 'unavailable') subscription.data = {...subscription.data,
          providers: subscription.data.providers.map(provider => provider.id === 'codex' ? {...provider, status: 'unavailable'} : provider)};
        subscription.message = result.status === 'started' ? 'The host started the official sign-in flow. Complete it and refresh status.'
          : result.status === 'signed-in' ? 'The host reports that Codex is signed in. Refresh status to verify the current connection.'
          : 'The host reports that Codex sign-in is unavailable.';
      }
    } catch (error) {
      fresh(epoch);
      if (error?.status === 401) throw error;
      if (!error?.status || error.status >= 500) subscription.loginUnknown = true;
      if (state.path === page) subscription.error = subscriptionFailure(error, 'sign-in');
    } finally { if (epoch === state.sessionEpoch) subscription.loading = null; }
  }),
  refreshSubscriptions: () => act(async epoch => {
    const subscription = state.subscriptions, page = state.path;
    if (typeof adapter.refreshSubscriptions !== 'function') { subscription.error = 'This workspace does not support subscription refresh yet.'; return; }
    subscription.loading = 'Refreshing subscription status.'; subscription.error = null; subscription.message = null; render();
    try {
      if((subscription.loginPending||subscription.loginUnknown) && typeof adapter.subscriptionLoginStatus==='function') {
        const status=fresh(epoch,await adapter.subscriptionLoginStatus());
        if(status.status==='pending') {
          subscription.loginPending=true;
          subscription.message='The sign-in operation is still in progress. Check again after it finishes.';
          return;
        }
        if(status.status==='idle' && subscription.loginUnknown) {
          subscription.message='The host has no sign-in record yet. The original request could still arrive; check again before retrying.';
          return;
        }
        subscription.loginPending=false;subscription.loginUnknown=false;
      }
      const result = fresh(epoch, await adapter.refreshSubscriptions());
      if (state.path !== page) return;
      installSubscriptions(result);
      subscription.message = result.refreshStatus==='busy' ? 'Another provider operation is in progress. No new quota reading was obtained.' :
        result.refreshStatus==='unavailable' ? 'The provider check was unavailable. No current quota reading was obtained.' :
          'Subscription status and saved policy refreshed.';
    } catch (error) {
      fresh(epoch);
      if (error?.status === 401) throw error;
      if (state.path === page) { subscription.mustRefresh = true; subscription.error = subscriptionFailure(error, 'refresh'); }
    } finally { if (epoch === state.sessionEpoch) subscription.loading = null; }
  }),
  editSubscriptionPolicy(field, value, checked) {
    const subscription = state.subscriptions, draft = subscription.draft;
    if (!draft || state.busy || subscription.saveUnknown || subscription.mustRefresh) return;
    if (field === 'enabled' && typeof value === 'boolean') draft.enabled = value;
    else if (field === 'mode' && ['switch-provider', 'wait-for-reset'].includes(value)) draft.mode = value;
    else if (field === 'route' && ['codex-subscription', 'local'].includes(value) && typeof checked === 'boolean')
      draft.allowedRoutes = checked ? [...new Set([...draft.allowedRoutes, value])] : draft.allowedRoutes.filter(route => route !== value);
    subscription.error = null; subscription.message = null; render();
  },
  saveSubscriptionPolicy: () => act(async epoch => {
    const subscription = state.subscriptions, page = state.path, saved = subscription.data?.policy, draft = subscription.draft;
    if (!saved || !draft || subscription.saveUnknown || subscription.mustRefresh || typeof adapter.saveSubscriptionPolicy !== 'function' || samePolicy(saved, draft)) return;
    const submitted = {...draft, allowedRoutes: [...draft.allowedRoutes]};
    let accepted = false;
    subscription.loading = 'Saving and checking the routing policy.'; subscription.error = null; subscription.message = null; render();
    try {
      fresh(epoch, await adapter.saveSubscriptionPolicy(submitted));
      accepted = true;
      const result = fresh(epoch, await adapter.subscriptions());
      if (state.path !== page) return;
      installSubscriptions(result);
      if (result.policy.version <= submitted.version || !samePolicy(result.policy, {...submitted, version: result.policy.version})) {
        subscription.mustRefresh = true;
        subscription.error = 'The save was acknowledged, but the current policy did not confirm these changes. Refresh and review it before saving again.';
      } else subscription.message = 'Routing policy saved and read back.';
    } catch (error) {
      fresh(epoch);
      if (error?.status === 401) throw error;
      subscription.mustRefresh = true;
      if (!accepted && (!error?.status || error.status >= 500)) subscription.saveUnknown = true;
      if (state.path === page) subscription.error = accepted ? 'The save was acknowledged, but the policy could not be read back. Refresh before saving again.'
        : subscriptionFailure(error, 'policy save');
    } finally { if (epoch === state.sessionEpoch) subscription.loading = null; }
  }),
  selectRoute(key) { state.routeKey = key; clearApproval(); render(); },
  checkAutoRoute: (taskId) => act(async epoch => {
    if (!adapter.autoRoute) return;
    const version = taskId ? state.task?.version : null;
    const requestedPage = state.path;
    const result = fresh(epoch, await adapter.autoRoute(taskId, true));
    if (state.path !== requestedPage) return;
    if (taskId && (state.task?.id !== taskId || state.task.version !== version ||
        result.taskId !== taskId || result.taskVersion !== version)) {
      setNotice('warn', 'The task changed while quota was checked. Run the check again.');
      return;
    }
    state.subscriptionQuota = result.quota;
    state.taskAdvice = taskId ? result : null;
    setNotice('info', 'Showing the latest subscription quota result.');
  }),
  useSuggestedLocalRoute() {
    const inventory = state.routes;
    const suggested = inventory?.routes.find(route => route.key === inventory.suggestion?.routeKey);
    if (suggested?.type !== 'local' || !suggested.readiness.eligible ||
        evidenceProblem(inventory, Date.now())) {
      setNotice('warn', 'Refresh routes before choosing a current local route.');
      render();
      return;
    }
    actions.selectRoute(suggested.key);
  },
  setApprove(value) {
    if (!value) { clearApproval(); render(); return; }
    const route = selectedRoute();
    if (!state.task || !route?.readiness.eligible || state.pendingRun?.uncertain || queueHolds(state.task.workstation?.queue)) { clearApproval(); render(); return; }
    const stale = evidenceProblem(state.routes, Date.now());
    if (stale) { clearApproval('Approval is unavailable because ' + stale + '. Refresh routes first.'); render(); return; }
    state.approval = captureApproval(state.task, route, {requestId: crypto.randomUUID()});
    state.approve = true; state.approvalNotice = null;
    render();
  },
  refreshRoutes: () => act(async epoch => {
    const hadApproval = !!state.approval;
    applyRoutes(fresh(epoch, await adapter.refreshRoutes(state.task?.id)));
    if (hadApproval && state.approval) setNotice('info', 'Routes refreshed. No material route fact changed, so your approval still holds.');
    else if (!hadApproval) setNotice('info', 'Routes refreshed.');
  }),
  showAnotherAttempt() { state.anotherAttempt = state.task?.id ?? null; state.pendingFocus = '#approve-heading'; render(); },
  hideAnotherAttempt() { state.anotherAttempt = null; clearApproval(); state.pendingFocus = '[data-fid="another-attempt"]'; render(); },
  // Submits the captured approval, never current values. A diverged approval is cleared, not sent.
  run: () => act(async epoch => {
    const pending = takeApproval();
    if (!pending) return;
    fresh(epoch, await sendRun(pending));
    state.detached = false; state.anotherAttempt = null; state.pendingFocus = '#main h1';
    announce('Attempt started. You are observing read-only.');
    await refreshList();
  }),
  // Queues the same approved attempt: the same captured binding and the same keyed body as run.
  queueRun: () => act(async epoch => {
    const pending = takeApproval('queue');
    if (!pending) return;
    const sent = fresh(epoch, await sendRun(pending));
    state.anotherAttempt = null; state.pendingFocus = '[data-fid="queue-status"]';
    announce(sent.confirmed
      ? 'Queue request recorded (' + (QUEUE_LABEL[sent.observed.state] ?? QUEUE_LABEL.unrecognized) + ').'
      : 'Queue request recorded, but the task view shows a different queue record. Check the queue state.');
    await refreshList();
  }),
  setAutoModel(value) { state.autoModel=value; },
  autoQueue: () => act(async epoch => {
    const task=state.task, policy=state.subscriptions.data?.policy, model=state.autoModel.trim();
    if(!task || !policy?.enabled || !policy.allowedRoutes.includes('codex-subscription') ||
        (model && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)) || state.pendingRun?.uncertain ||
        queueHolds(task.workstation?.queue)) {
      setNotice('warn','Check the model override, saved policy and queue.'); return;
    }
    const requestId=crypto.randomUUID();
    const pending={taskId:task.id,requestId,attemptNumber:task.attempts.length+1,via:'auto',
      body:{requestId,version:task.version,sourceHash:task.sourceHash,policyVersion:policy.version,...(model?{model}:{})}};
    const sent=fresh(epoch,await sendRun(pending));
    state.pendingFocus='[data-fid="queue-status"]';
    announce(sent.confirmed?'Automatic Work request recorded.':'Request recorded. Check the current queue state.');
    await refreshList();
  }),
  // Stops a queued or preflight-dispatching job. An unknown outcome is never resent; the task is read again.
  queueStop: jobId => act(async epoch => {
    const task = state.task;
    if (!task) return;
    const stopped = fresh(epoch, await adapter.queueStop(task.id, jobId));
    state.task = fresh(epoch, await adapter.getTask(task.id));
    await refreshList();
    const observed = state.task.workstation?.queue;
    const label = QUEUE_LABEL[(observed?.id === stopped.id ? observed : stopped).state] ?? QUEUE_LABEL.unrecognized;
    setNotice('info', 'Queue stop recorded (' + label + ').');
  }),
  // Releases an interrupted_unknown queue hold only after explicit operator confirmation outside CydeWorks.
  // Never replays anything and never claims proof of provider exit; affected attempts stay held for review.
  queueReconcile: (jobId, version) => act(async epoch => {
    const task = state.task;
    if (!task || task.version !== version) {
      setNotice('warn', 'The task changed before this confirmation was sent. Review the current state.');
      return;
    }
    const released = fresh(epoch, await adapter.queueReconcile(task.id, {jobId, version, confirm: true}));
    state.task = fresh(epoch, await adapter.getTask(task.id));
    await refreshList();
    const observed = state.task.workstation?.queue;
    const label = QUEUE_LABEL[(observed?.id === released.id ? observed : released).state] ?? QUEUE_LABEL.unrecognized;
    setNotice('info', 'Queue slot released by your confirmation (' + label + '). CydeWorks did not verify provider exit; any affected attempt remains held for review and nothing was replayed.');
  }),
  // Typing never renders, so the field keeps its caret. An earlier error stays until the next save.
  setLinkUrl(url) { state.linkDraft = {taskId: state.task?.id ?? null, url, error: state.linkDraft?.error ?? null}; },
  // Links or refreshes the public GitHub pull request. The host pins the head; the page sends only the
  // task version and the address, and shows the task view the host returns.
  // repin is honoured only for the address already linked; otherwise the host just refreshes the pin.
  linkWorkstation: (url, {repin = false} = {}) => act(async epoch => {
    const task = state.task, address = publicPullUrl(url);
    if (!task) return;
    if (!address) {
      state.linkDraft = {taskId: task.id, url: typeof url === 'string' ? url : '', error: 'Use a public GitHub pull request address, such as https://github.com/owner/repo/pull/1. Nothing was sent.'};
      state.pendingFocus = '[data-fid="link-url"]';
      return;
    }
    state.linkDraft = {taskId: task.id, url: address, error: null};
    const pinCurrent = repin === true && address === task.workstation?.github?.url;
    const saved = fresh(epoch, await adapter.linkWorkstation(task.id, {version: task.version, url: address, repin: pinCurrent}));
    state.linkDraft = null;
    if (state.task?.id === saved.id && saved.version >= state.task.version) {
      if (saved.version !== state.task.version && (state.approve || state.approval))
        clearApproval('Your approval was cleared because the task changed after you approved it (version ' + state.task.version + ' is now ' + saved.version + '). Review the current scope and approve again.');
      state.task = saved;
    }
    setNotice('info', pinCurrent ? 'Pull request link saved with the current head pinned.' : 'Pull request link saved. The host pinned the head.');
  }),
  // After an uncertain response: look up the same task and request ID. A 404 is not proof.
  checkRunSubmission: () => act(async epoch => {
    const pending = state.pendingRun;
    if (!pending || ['queue','auto'].includes(pending.via)) return;
    try {
      // A lookup result is correlated by the adapter (request and task ID); then the identity clears.
      const found = await adapter.lookupRunSubmission(pending.taskId, pending.requestId);
      forgetPendingRun(pending.taskId);
      state.task = fresh(epoch, await adapter.getTask(pending.taskId));
      setNotice('info', 'Your submission was recorded as attempt ' + pending.attemptNumber + '. It was not sent again.' +
        (found.attemptStatus === 'running' ? ' You are observing it read-only.' : ''));
      await refreshList();
    } catch (error) {
      if (error.status === 404 && epoch === state.sessionEpoch) { setNotice('warn', 'No recorded submission is visible yet. That does not prove it will never arrive. Keep this request and check again. Nothing new was sent.'); return; }
      throw error;
    }
  }),
  // Sends the identical body with the same request ID. The host replays a recorded submission
  // instead of starting another attempt, and refuses one whose inputs differ.
  resendRunSubmission: () => act(async epoch => {
    const pending = state.pendingRun;
    if (!pending) return;
    const result = fresh(epoch, await sendRun(pending));
    state.pendingFocus = ['queue','auto'].includes(pending.via) ? '[data-fid="queue-status"]' : '#main h1';
    setNotice('info', ['queue','auto'].includes(pending.via)
      ? (result.confirmed
        ? 'Queue request recorded (' + (QUEUE_LABEL[result.observed.state] ?? QUEUE_LABEL.unrecognized) + ').'
        : 'Queue request recorded, but the task view shows a different queue record. Check the queue state.')
      : result.runSubmission?.replayed
      ? 'The workspace already had this submission as attempt ' + pending.attemptNumber + '. No new attempt was started.'
      : 'Submission recorded as attempt ' + pending.attemptNumber + '.');
    await refreshList();
  }),
  qualifiedAction: (target, action, body) => act(async epoch => {
    if (state.task?.id !== target) return;
    fresh(epoch, await adapter.qualifiedAction(action, body));
    state.task = fresh(epoch, await adapter.getTask(target));
    await refreshList();
  }),
  applyQualified: (target, body) => act(async epoch => {
    if (state.task?.id !== target || state.task.status !== 'accepted' || state.connection !== 'connected') return;
    const result = fresh(epoch, await adapter.applyQualified(target,body));
    state.task = fresh(epoch, await adapter.getTask(target));
    setNotice('info',result.replayed ? 'The local review branch already contains the checked patch.' : 'Created the local review branch.');
  }),
  downloadQualified: () => act(async epoch => {
    const task = state.task;
    if (!task?.qualified || task.status !== 'accepted') return;
    const file = fresh(epoch, await adapter.downloadArtifact(task.id, {version: task.version,
      attemptId: task.attempts.at(-1).id, artifactHash: task.qualified.patchSha256, format:'patch'}));
    actions.download(file.filename, file.bytes);
    setNotice('info', 'Saved the verified patch. The original repository is unchanged.');
  }),
  cancelRequest: () => act(async epoch => { fresh(epoch, await adapter.cancel(state.task.id, {version: state.task.version})); setNotice('info', 'Stop requested. Waiting for the request to end.'); }),
  // target: the attempt, generation and lease observed when the action was chosen. Take and Stop
  // send exactly those values. If what is observed now differs, nothing is sent.
  // A lease that arrives after a Lock is never stored: the host already revoked it.
  terminal: (command, confirm = false, target = null, input) => act(async epoch => {
    const task = state.task, control = task.live?.control;
    if (command === 'take') {
      const chosen = target ?? {attemptId: control.attemptId, generation: control.generation};
      if (target && !terminalTargetHolds(target, task, null)) { setNotice('warn', 'Terminal ownership changed before this was sent. Nothing was sent.'); return; }
      state.lease = fresh(epoch, await adapter.terminal(task.id, {command, confirm, attemptId: chosen.attemptId, generation: chosen.generation}));
      state.leaseHeartbeatAt=performance.now();
      state.pendingFocus = '[data-fid="term-status"]';
      announce('You have terminal control.');
    } else if (command === 'detach') {
      const held = state.lease;
      state.lease = null; state.detached = true; state.pendingFocus = '[data-fid="term-reattach"]';
      announce(control?.paused?'View detached. Checks remain paused.':'View detached. The run continues.');
      if (held) await adapter.terminal(task.id, {command: 'detach', ...held}).catch(() => {});
      fresh(epoch);
    } else if (command === 'resume') {
      if(!terminalTargetHolds(target,task)||control?.paused!==true) { setNotice('warn','Review the current terminal before resuming.'); return; }
      fresh(epoch,await adapter.terminal(task.id,{command,confirm,attemptId:target.attemptId,generation:target.generation}));
      announce('Fixture checks resumed.');
      state.pendingFocus='[data-fid="term-take"]';
    } else if(command==='input') {
      if(!ownsControl()||!terminalTargetHolds(target,task,state.lease)||control?.inputMode!=='scoped'||control.paused!==true) {
        setNotice('warn','Terminal control changed. Review the current terminal.');
        return;
      }
      fresh(epoch,await adapter.terminal(task.id,{command,input,attemptId:target.attemptId,generation:target.generation,lease:target.lease}));
      announce('Command queued.');
      state.pendingFocus='[data-fid="scoped-input"]';
    } else if (command === 'stop') {
      if (!target || !terminalTargetHolds(target, task, state.lease)) { setNotice('warn', 'Terminal control changed before Stop was sent. Nothing was sent.'); return; }
      fresh(epoch, await adapter.terminal(task.id, {command, confirm, attemptId: target.attemptId, generation: target.generation, lease: target.lease}));
      state.lease = null; state.pendingFocus = '[data-fid="term-detach"]';
      announce('Stop requested. Waiting for the local process to exit.');
    } else {
      fresh(epoch, await adapter.terminal(task.id, {command, confirm, ...state.lease}));
      if (command === 'release') { state.lease = null; state.pendingFocus = '[data-fid="term-take"]'; }
      announce(command === 'release' ? 'Control released.' : 'Status requested.');
    }
    state.task = fresh(epoch, await adapter.getTask(task.id));
  }),
  reattach() { state.detached = false; state.pendingFocus = '[data-fid="term-detach"]'; announce('Reattached read-only.'); render(); },
  review: decision => act(async epoch => {
    const attempt = state.task.attempts.at(-1);
    state.task = fresh(epoch, await adapter.review(state.task.id, {version: state.task.version, decision, artifactHash: attempt.artifact.sha256}));
    state.pendingFocus = decision === 'accepted' ? '[data-fid="download"]' : '#main h1';
    setNotice('info', decision === 'accepted' ? 'Accepted. Nothing was applied to a file or repository. Download the result to use it.' : 'Rejected. The proposal stays in this task for reference.');
    await refreshList();
  }),
  revise(content) {
    const epoch = state.sessionEpoch;
    return adapter.revise(state.task.id, {version: state.task.version, artifactHash: state.task.attempts.at(-1).artifact.sha256, content})
      .then(saved => fresh(epoch, saved), error => { fresh(epoch); throw error; });
  },
  taskSaved(task, message) { if (!state.session.unlocked) return; if (task.id === state.task?.id && task.version >= state.task.version) state.task = task; setNotice('info', message); render(); },
  copyOpened: id => act(async () => { navigate('#/task/' + id); setNotice('info', 'Opened the copy. It has no route, approval or result. Review its scope before approving a run.'); }),
  removed(id) {
    if (state.task?.id === id) state.task = null;
    if (rememberedTask(storage) === id) rememberTask(storage, null);
    navigate('#/work');
    setNotice('info', 'Task record removed. Working files, backups and provider copies were not removed.');
    void refreshList().then(render).catch(() => {});
  },
  download(name, content, type = 'text/plain') {
    const url = URL.createObjectURL(new Blob([content], {type}));
    const anchor = document.createElement('a');
    anchor.href = url; anchor.download = name; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  load: (key, fn) => act(async epoch => { state.cache[key] = fresh(epoch, await fn()); }),
  resetProfile(next) { try { storage?.setItem(PROFILE_KEY, next); } catch { /* storage may be disabled */ } location.hash = '#/work'; location.reload(); },
};

// Views and dialogs get the observed adapter: their 401s conceal through lockUi, and their stale
// results are refused. The controller handles its own reads in act and loop.
const ctx = {state, adapter: observedAdapter(adapter), demo, actions, ownsControl, selectedRoute};

// ---- Routing and rendering -------------------------------------------------------------------

const PAGES = {connections: renderConnections, usage: renderUsage, data: renderData, agents: renderAgents, developer: renderDeveloper};
// The host's readiness diagnostic is per task: the open task, else the most recent one.
const LOADERS = {connections: () => {
    const task=state.task;
    return Promise.all([adapter.readiness(task?.qualified?undefined:task?.id), adapter.listRoutes()])
      .then(([readiness, routes]) => ({readiness, routes, fixedTask:!!task?.qualified, diagnosticForOpenTask:!!task&&!task.qualified}));
  },
  usage: () => adapter.receipts(),
  data: () => Promise.all([adapter.audit(),adapter.archiveList?.()]).then(([audit,archive])=>({...audit,archive})),
  developer: () => adapter.diagnostics()};

function onRoute() {
  const segments = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const path = segments.length ? segments : ['work'];
  state.sourceRead = null;
  state.path = path;
  const [page, id] = path;
  if (!state.session.unlocked) { render(); return; }
  if (state.busy) {
    state.pendingNavigation = true;
    render();
    return;
  }
  state.taskReadError = null;
  if (page === 'task' && id && state.task?.id !== id) {
    const epoch = state.sessionEpoch;
    const current = () => epoch === state.sessionEpoch && state.path === path;
    releaseView();
    state.task = null;
    state.routes = null;
    clearApproval();
    render();
    void openTask(id, current).catch(error => {
      if (!current()) return;
      if (error.status === 404) {
        navigate('#/work');
        setNotice('warn', 'That task is no longer in the workspace.');
      } else {
        state.taskReadError = 'The task could not be opened. Check the connection and try again.';
        announce(state.taskReadError, true);
        render();
      }
    });
    return;
  }
  if (page !== 'task' && page !== 'new' && state.task && page !== 'work') { releaseView(); }
  if (page === 'work') { releaseView(); state.task = null; clearApproval(); rememberTask(storage, null); }
  if (page === 'connections') void actions.loadConnections();
  else if (LOADERS[page]) void actions.load(page, LOADERS[page]);
  render();
  focusMain();
}

function focusMain() {
  const heading = $('main').querySelector('h1');
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({preventScroll: false}); }
}

function render() {
  state.now = Date.now();
  const main = $('main'), sidebar = $('sidebar');
  const [page] = state.path;
  revalidateDialogs();
  // Old route evidence must not keep an approval alive, including while the workspace is unreachable.
  const stale = state.approval ? evidenceProblem(state.routes, Date.now()) : null;
  if (stale) clearApproval('Your approval was cleared because ' + stale + '. Refresh routes and approve again.');
  if (state.approvalNotice && state.approvalNotice !== state.announcedNotice) { state.announcedNotice = state.approvalNotice; announce(state.approvalNotice); }
  if (!state.session.unlocked) {
    sidebar.hidden = true;
    swap($('banner'), 'none', () => []);
    swap(main, stableKey(['unlock', state.session.firstUse, state.unlockError, state.busy, state.connection === 'locked', state.lockedTaskId, state.lockNotice, !!state.pendingRun]), () => renderUnlock(ctx));
    document.title = 'Unlock · CydeWorks AI';
    return;
  }
  sidebar.hidden = false;
  renderSidebar(sidebar, ctx);
  renderBanner($('banner'), ctx);
  if (page === 'work' || page === 'new' || page === 'task') renderWork(main, ctx);
  else if (PAGES[page]) PAGES[page](main, ctx);
  else swap(main, 'notfound', () => { const p = document.createElement('p'); p.textContent = 'That page does not exist.'; return p; });
  if (state.pendingFocus && !state.busy) {
    const target = document.querySelector(state.pendingFocus);
    state.pendingFocus = null;
    if (target) { if (/^H[12]$/.test(target.tagName)) target.setAttribute('tabindex', '-1'); target.focus({preventScroll: true}); }
  }
  document.title = (page === 'task' && state.task ? state.task.title : ({work: 'Work', new: 'New task', connections: 'Connections', usage: 'Usage', data: 'Data and access',
    agents: 'Agents', developer: 'Developer'}[page] ?? 'CydeWorks AI')) + ' · CydeWorks AI';
}

if (demo) $('demo-open').addEventListener('click', () => openDemoControls(ctx));
else {
  // HTTP adapter: no demo controls, and the notice says what this page is connected to.
  $('demo-open').remove();
  document.querySelector('.demo-tag').textContent = 'Local workspace';
  document.querySelector('.demo-text').textContent = 'Review the route and scope before you approve work.';
}
let lastActivityReport=0;
function reportActivity(event) {
  if(!event.isTrusted || event.repeat || !state.session.unlocked || !ctx.adapter.activity ||
      Date.now()-lastActivityReport<15000)return;
  lastActivityReport=Date.now();
  void ctx.adapter.activity().catch(()=>{});
}
window.addEventListener('pointerdown',reportActivity,{passive:true});
window.addEventListener('keydown',reportActivity);
window.addEventListener('hashchange', onRoute);
window.addEventListener('pagehide', releaseView);
if(lockChannel)lockChannel.onmessage=event=>{
  if(event.data==='locked' && (state.session.unlocked || state.busy || state.sessionEpoch===0)) {
    lockUi();
    state.lockNotice='The shared workspace session ended. Unlock with the access file.';
    render();
  }
};
const initialEpoch=state.sessionEpoch;
const initialSession=await adapter.session().catch(()=>state.session);
if(initialEpoch===state.sessionEpoch)state.session=initialSession;
// Parity with harness/web remember(): opening the workspace root in this tab reopens the last task,
// read-only, once unlocked. Only its ID was kept. A removed task falls back to the list with a notice.
// The demo rebuilds its synthetic tasks on every load, so there is nothing to resume there.
{
  const resume = !mode.synthetic && /^#?\/?$/.test(location.hash) ? rememberedTask(storage) : null;
  if (resume) history.replaceState(null, '', '#/task/' + resume);
}
onRoute();
void loop();
