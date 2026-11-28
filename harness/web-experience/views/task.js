import {quotaExpired, quotaPanel} from './auto-route.js';
import {h, icon, swap, stableKey} from '../core/dom.js';
import {button, chip, notice, kv, panel, disclosure, planned, simulated, approximation, confirmDialog, announce} from '../ui/primitives.js';
import {STATUS_LABEL, STATUS_TONE, STEPS, journeyStep, describeSituation, dispatchEvidence, attemptTiming, timingLine} from '../logic/situation.js';
import {progressUiState} from '../vendor/harness-web/progress-ui.js';
import {terminalTarget, terminalTargetHolds} from '../logic/approval.js';
import {describeCost, formatDuration, formatClock, formatDateTime, formatCount, formatAge, shortHash} from '../core/format.js';
import {demoAcceptance} from '../demo/acceptance.js';
import {openProposalEditor, openCopyDialog, openExportDialog, openRemovalDialog} from './dialogs.js';
import {summarizeUsage, describeStepReceipt} from '../vendor/harness-web/usage.js';
import {acceptedAttemptComparison} from '../logic/parity.js';

const QUESTIONS = [['happening', 'What is happening'], ['decision', 'What needs your decision'], ['next', 'What happens next'],
  ['data', 'Where your data goes'], ['cost', 'What this costs']];
const TYPE_LABEL = {local: 'Local', subscription: 'Subscription', metered: 'Metered API'};
// Closed vocabularies for host workstation state (adapters/http.js reduces host words to these keys).
// Anything else reads as unrecognized and is never shown as ready.
export const QUEUE_LABEL = {queued: 'Queued', dispatching: 'Starting', held: 'Held', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', unrecognized: 'Unrecognized state'};
export const QUEUE_TONE = {queued: 'decision', dispatching: 'active', held: 'warn', completed: 'ok', failed: 'danger', cancelled: 'neutral', unrecognized: 'warn'};
// Queue states surfaced by the Queued list filter (waiting, starting or held).
export const QUEUE_WAITING = ['queued', 'dispatching', 'held'];
// Terminal held reasons that prove no provider started, so a fresh reviewed request is safe.
// interrupted_unknown and any unrecognized or missing held reason stay fail-closed and block new runs.
const SAFE_HELD_HELP = {
  github_head_changed: 'Held before any provider started: the pull request head changed. Check the link again (or pin the current head), review scope, and queue a new request.',
  github_readback_unverified: 'Held before any provider started: the pull request could not be verified. Check the link again and queue a new request when ready.',
  test_readiness_unverified: 'Held before any provider started: test readiness was not verified. Refresh routes or check readiness, review scope, and approve a new request.',
  task_changed: 'Held before any provider started: the task scope or link changed. Review the current scope and approve a new request.',
  interrupted_safe: 'Held safely before any provider started. Review the current scope and approve a new request when ready.',
  provider_not_started: 'Held before any provider started. Review the current scope and approve a new request when ready.',
  dispatch_preflight_failed: 'Held before any provider started: preflight checks did not pass. Refresh routes, review scope, and approve a new request.',
  approval_missing: 'Held before any provider started: approval could not be verified. Review the current scope and approve a new request.',
  workspace_closing: 'Held before any provider started because the workspace was closing. Review the current scope and approve a new request.'};
export const safeHeld = job => job?.state === 'held' && Object.hasOwn(SAFE_HELD_HELP, job.reason);
// A job without a safe terminal end holds new submissions, including interrupted_unknown or unrecognized states.
export const queueHolds = job => !!job && !['completed', 'failed', 'cancelled'].includes(job.state) && !safeHeld(job);
// The host reconciles a linked pull request to current, hold or retire; nothing else is shown as fine.
const LINK_LABEL = {current: 'Current · head matches', hold: 'On hold', retire: 'Retired · no longer open', unrecognized: 'Unrecognized state'};
const LINK_TONE = {current: 'ok', hold: 'warn', retire: 'neutral', unrecognized: 'warn'};
// Tone for each host evidence word (the words are per section; adapters/http.js drops any other word).
// An unrecognized, invalid or unlisted word is never ok. The host's fixed label is the wording.
const EVIDENCE_TONE = {passed: 'ok', current: 'ok', ready: 'ok', clear: 'ok', clean: 'ok', settled: 'ok',
  'in-progress': 'active', starting: 'active', waiting: 'decision', wait: 'decision', ask: 'decision', recommend: 'decision', open: 'decision',
  candidates: 'decision', 'retry-reviewable': 'decision', held: 'warn', partial: 'warn', not_ready: 'warn', hold: 'warn', reconcile: 'warn', 'not-run': 'warn',
  unverified: 'warn', attention: 'warn', failed: 'danger', invalid: 'danger', historical: 'neutral', retire: 'neutral', unavailable: 'neutral', unrecognized: 'warn'};
const evidenceWords = state => state === 'unrecognized' ? 'Unrecognized state' : String(state).replace(/[-_]/g, ' ').replace(/^./, c => c.toUpperCase());
const evidenceText = item => {
  const trimmed = (item.label ?? '').replace(/^(?:Recovery|Receipt|Auto Route|GitHub|Readiness|Follow-ups|Closeout):\s*/i, '');
  return trimmed ? trimmed.replace(/^./, c => c.toUpperCase()) : evidenceWords(item.state);
};
const HOST_PROBLEM_TEXT = {
  'evidence-unavailable': 'Host verification evidence could not be read. Sections below remain unavailable until the host evidence source recovers.',
  'evidence-path-invalid': 'The configured host evidence file path is not valid.',
  'evidence-file-missing': 'The configured host evidence file does not exist.',
  'evidence-file-unsafe': 'The host evidence file failed safety checks and was not read.',
  'evidence-file-too-large': 'The host evidence file exceeds its size limit and was not read.',
  'evidence-file-unreadable': 'The host evidence file could not be read.',
  'evidence-file-invalid': 'The host evidence file is not in the expected format.',
  'evidence-task-invalid': 'The task identity for host evidence is not valid.',
  'evidence-not-found': 'No host evidence record matches this task and revision.',
  'evidence-ambiguous': 'More than one host evidence record matches this task.',
  unrecognized: 'The host reported an unrecognized evidence issue.'};
const HOST_PROBLEM_TONE = {'evidence-not-found': 'info', 'evidence-file-unsafe': 'danger', 'evidence-file-invalid': 'danger'};
const EVIDENCE_NAME = {recovery: 'Recovery', receipt: 'Receipt', autoRoute: 'Auto route', github: 'GitHub', readiness: 'Readiness', followups: 'Follow-ups', closeout: 'Closeout'};

export function renderTask(container, ctx) {
  const {state} = ctx, task = state.task;
  if (container.dataset.swapKey !== 'task:' + task.id) {
    container.replaceChildren(...['head', 'steps', 'overview', 'workstation', 'pending', 'primary', 'usage', 'foot'].map(id => h('div', {id: 'task-' + id, class: 'stack'})));
    container.dataset.swapKey = 'task:' + task.id;
    delete container.dataset.progressAnnouncement;
  }
  const region = id => container.querySelector('#task-' + id);
  const locked = state.connection !== 'connected' || state.needsReconcile || state.busy;
  const attempt = task.attempts.at(-1);
  const owns = ctx.ownsControl();
  const progressConnection = state.needsReconcile && state.connection === 'connected' ? 'checking' : state.connection;
  const {view: progressView, announcement} = progressUiState(task, state.now, progressConnection);
  if (container.dataset.progressAnnouncement !== announcement) {
    container.dataset.progressAnnouncement = announcement;
    if (announcement) announce(announcement);
  }

  swap(region('head'), stableKey([task.title,task.status,task.version,locked,task.copy,task.recovery]), () => [
    h('a', {class: 'btn btn-quiet back', href: '#/work'}, icon('back'), 'All tasks'),
    h('div', {class: 'row-between'},
      h('div', {class: 'row grow'}, h('h1', null, task.title), chip(STATUS_LABEL[task.status], STATUS_TONE[task.status])),
      h('div',{class:'row'},
        button('Copy as new draft',{kind:'quiet',fid:'copy-task',disabled:locked,onClick:event=>openCopyDialog(ctx,event.currentTarget)}),
        !ctx.demo && !['running','review'].includes(task.status) && !task.recovery?.blocked ?
          button('Archive',{kind:'quiet',fid:'archive-task',disabled:locked,onClick:event=>confirmDialog({
            title:'Archive this task?',opener:event.currentTarget,confirmLabel:'Archive task',
            lines:['This clears a slot in Work. You can restore the task and its full history from Data and access.'],
            onConfirm:()=>ctx.actions.archiveTask(task.id,task.version),
          })}) : null))]);

  const step = journeyStep(task);
  swap(region('steps'), stableKey(step), () => h('ol', {class: 'steps', 'aria-label': 'Task journey'}, STEPS.map((name, index) => {
    const status = index < step.index || (step.done && index === step.index) ? 'done' : index === step.index ? 'current' : 'todo';
    return h('li', {class: status + (step.done && index === step.index ? ' last' : ''), 'aria-current': status === 'current' ? 'step' : undefined},
      h('span', {class: 'dot', 'aria-hidden': 'true'}, status === 'done' ? '✓' : String(index + 1)), h('span', {class: 'name'}, name),
      h('span', {class: 'sr-only'}, status === 'done' ? ' (done)' : status === 'current' ? (step.problem ? ' (needs attention)' : ' (current)') : ''));
  })));

  // A short overview: one line per question. Warnings keep their detail in view; other supporting
  // detail is collected in one disclosure.
  const situation = describeSituation(task, {connection: state.needsReconcile && state.connection === 'connected' ? 'checking' : state.connection,
    route: ctx.selectedRoute(), ownsControl: owns});
  swap(region('overview'), stableKey(situation), () => {
    const inline = key => situation[key].tone === 'warn' && situation[key].detail;
    const details = QUESTIONS.filter(([key]) => situation[key].detail && !inline(key)).map(([key, label]) => [label, situation[key].detail]);
    return h('section', {class: 'panel overview', 'aria-label': 'Task situation'},
      h('dl', {class: 'situation'}, QUESTIONS.map(([key, label]) => h('div', {class: 'tone-' + situation[key].tone}, h('dt', null, label),
        h('dd', null, h('span', null, situation[key].text), inline(key) ? h('span', {class: 'detail'}, situation[key].detail) : null)))),
      details.length ? disclosure('More about this status', 'overview-more', kv(details)) : null);
  });

  // Absent on the demo and on a host that does not report it: nothing is drawn then.
  const draft = state.linkDraft?.taskId === task.id ? state.linkDraft : null;
  swap(region('workstation'), stableKey([task.workstation, task.status === 'running', locked, draft?.error]), () => task.workstation ? workstationPanel(ctx, locked) : []);

  const pending = state.pendingRun?.taskId === task.id && state.pendingRun.uncertain ? state.pendingRun : null;
  swap(region('pending'), stableKey([pending, locked]), () => pending ? pendingPanel(ctx, pending, locked) : []);

  const primary = region('primary');
  if (task.status === 'running') renderRunning(primary, ctx, {locked, owns, model: progressView, progressConnection});
  else {
    const decided = ['accepted', 'rejected'].includes(task.status);
    const showApproval = !task.recovery?.blocked && task.status !== 'review' && (!decided || state.anotherAttempt === task.id);
    const acceptance = attempt?.artifact ? demoAcceptance(task) : null;
    swap(primary, stableKey([task.version, task.status, state.routes, state.routeKey, state.approve, state.approvalNotice, locked, acceptance,
      state.taskAdvice, state.subscriptionQuota, state.subscriptions.data, quotaExpired(state.subscriptionQuota, state.now),
      showApproval, !!pending, task.workstation?.queue, task.workstation?.github != null, state.now - (state.now % 30000)]), () => [
      ['failed', 'cancelled', 'interrupted'].includes(task.status) ? problemPanel(task, attempt) : null,
      savedScopedProgress(attempt,progressView),
      savedTerminalPanel(attempt),
      attempt?.artifact ? reviewPanel(ctx, attempt, acceptance, locked, decided && !showApproval) : null,
      showApproval ? approvePanel(ctx, locked, {pending: !!pending, secondary: decided}) : null,
      task.status !== 'draft' ? disclosure('Scope and source snapshot', 'scope-after', scopeFacts(task)) : null,
    ]);
  }

  swap(region('usage'), stableKey([task.attempts, task.events.length]), () => usagePanel(ctx));
  swap(region('foot'), stableKey([task.events.length, task.approvals?.length, locked]), () => [
    panel('History and data',
      disclosure('Approval history (' + (task.approvals?.length ?? 0) + ')', 'approvals',
        task.approvals?.length ? h('ol', {class: 'stack'}, task.approvals.map(item => h('li', null, kv([
          ['Approved', formatDateTime(item.at) + ' for attempt ' + item.attemptNumber], ['Route', item.routeLabel + ' (' + (TYPE_LABEL[item.routeType] ?? item.routeType) + ')'],
          ['Data destination', item.destination], ['Source snapshot', shortHash(item.sourceHash)],
          ['Model identity', item.identity ? shortHash(item.identity) + ' (' + item.identityKind + ')' : 'None. No model ran.'],
          ['Permissions', item.permissions.length ? item.permissions.join('; ') : 'Not recorded by the workspace'], ['Validity', item.use]]))))
          : h('p', {class: 'muted'}, 'No approval has been given for this task.'),
        h('p', {class: 'faint'}, task.approvalsRecordedBy === 'host'
          ? 'From each attempt record: when it started, the model and the identity you approved. The workspace does not record the destination text or permissions shown at approval.'
          : 'Recorded when each approval was given. Simulated: the host does not store an approval history yet.')),
      disclosure('Task history (' + task.events.length + ' events)', 'events',
        h('ol', {class: 'stack faint'}, task.events.map(event => h('li', null, formatDateTime(event.at) + ' · ' + event.event.replaceAll('.', ' / ').replaceAll('_', ' '))))),
      h('div', {class: 'row'},
        button('Preview metadata export', {fid: 'export', disabled: locked, onClick: event => openExportDialog(ctx, event.currentTarget)}),
        button('Review task removal', {kind: 'danger', fid: 'remove', disabled: locked, onClick: event => openRemovalDialog(ctx, event.currentTarget)}))),
  ]);
}

// ---- Scope, route and approval ---------------------------------------------------------------

function scopeFacts(task) {
  return [kv([['Request', task.request], ['Workflow', task.kind === 'change' ? 'Proposed change to one file' : 'Written answer from supplied text'],
    task.kind === 'change' ? ['File', task.filename] : null, task.kind === 'change' ? ['Must contain', task.expected] : null,
    ['Snapshot SHA-256', h('span', {class: 'mono'}, task.sourceHash)]]),
  h('pre', {tabindex: '0', 'aria-label': 'Source snapshot'}, task.source)];
}

function routeOption(route, state, actions, locked, suggested) {
  return h('label', {class: 'route'},
    h('input', {type: 'radio', name: 'route', value: route.key, checked: route.key === state.routeKey, disabled: !route.readiness.eligible || locked,
      dataset: {fid: 'route-' + route.key}, onchange: () => actions.selectRoute(route.key)}),
    h('span', null,
      h('span', {class: 'name'}, route.label + (route.quantization ? ' · ' + route.quantization : ''), chip(TYPE_LABEL[route.type] ?? route.type),
        route.planned ? planned() : route.readiness.eligible ? chip('Preview check passed', 'ok', '✓') : chip('Held', 'warn', '!'),
        route.engine === 'fixture' ? null : simulated(), suggested ? chip('Suggested', 'decision') : null),
      h('span', {class: 'why'}, 'Adapter: ' + route.adapterLabel + ' · Model backend: ' + route.backendLabel),
      route.readiness.eligible ? null : h('span', {class: 'why'}, route.readiness.reason)));
}

// The decision sits directly under what will be sent and where it goes.
function approvePanel(ctx, locked, {pending, secondary}) {
  const {state, actions} = ctx, task = state.task, inventory = state.routes;
  if (!inventory) return panel('Review and approve', h('p', {class: 'loading', role: 'status'}, 'Reading available routes.'));
  const selected = ctx.selectedRoute(), suggestion = inventory.suggestion;
  const number = task.attempts.length + 1;
  const ready = !!selected?.readiness.eligible;
  const available = inventory.routes.filter(route => route.readiness.eligible);
  const unavailable = inventory.routes.filter(route => !route.readiness.eligible);
  const lines = task.source.split('\n').filter(line => line.trim()).length;
  // Queueing exists only where the host reports workstation state and the adapter can queue. A linked
  // task offers only Queue (the server also refuses a direct run); an unlinked task keeps the direct
  // run as the primary action and Queue as the secondary one. A job without a recorded end holds both.
  const ws = task.workstation, canQueue = !!ws && typeof ctx.adapter.queueRun === 'function';
  const linked = ws?.github != null, held = queueHolds(ws?.queue), reviewableHold = safeHeld(ws?.queue);
  const blockedBy = pending ? 'Resolve the earlier submission first.'
    : held ? (ws?.queue?.state === 'held'
      ? 'The earlier queue request has an unverified interruption outcome. Reconcile it under Workstation before starting another attempt.'
      : 'An earlier queue request has not ended. See Workstation above.')
    : !ready ? 'Choose a route that passes the preview check.'
    : !state.approve ? (reviewableHold ? 'Earlier request was held before start. Review scope and tick the approval to send a new request.' : 'Tick the approval to enable this.')
    : canQueue && linked ? 'Queues a new approved attempt. The server checks everything again before it starts.'
    : 'One attempt runs. The server checks everything again before it starts.';
  return h('section', {class: 'panel approve', id: 'approve-panel', 'aria-labelledby': 'approve-heading'},
    h('div', {class: 'panel-head'}, h('h2', {id: 'approve-heading', tabindex: '-1'}, number === 1 ? 'Review and approve' : 'Approve attempt ' + number),
      h('div', {class: 'row'},
        task.status === 'draft' ? button('Edit scope', {kind: 'quiet', fid: 'edit-scope', disabled: locked, onClick: actions.editScope}) : null,
        secondary ? button('Cancel', {kind: 'quiet', fid: 'cancel-another', onClick: actions.hideAnotherAttempt}) : null)),
    state.approvalNotice ? notice('warn', h('p', {dataset: {fid: 'approval-notice'}}, state.approvalNotice)) : null,
    h('div', {class: 'stack'}, h('h3', null, 'What will be sent'),
      kv([['Request', task.request], ['Workflow', task.kind === 'change' ? 'Proposed change to one file' : 'Written answer from supplied text'],
        task.kind === 'change' ? ['File', task.filename + ', must contain “' + task.expected + '”'] : null,
        ['Source', lines + (lines === 1 ? ' line' : ' lines') + ' · snapshot ' + shortHash(task.sourceHash)]]),
      disclosure('Source text and full hash', 'source-full', h('pre', {tabindex: '0', 'aria-label': 'Source snapshot'}, task.source),
        h('p', {class: 'faint mono'}, task.sourceHash))),
    inventory.autoRouteExecutionAvailable && typeof ctx.adapter.autoQueue === 'function' ?
      h('div', {class:'stack'}, h('h3', null, 'Automatic Work'),
        h('p', {class:'muted'}, 'Use the saved policy for this scope. The request and source go to the Codex subscription or an allowed verified local service. The model and capacity are checked before sending. A read-only sandbox does not prove that every integration is confined.'),
        h('label', null, 'Codex model override (optional)', h('input', {type:'text',value:state.autoModel, maxlength:100,
          dataset:{fid:'auto-model'}, oninput:event=>actions.setAutoModel(event.target.value)})),
        state.subscriptions.data?.policy?.enabled && state.subscriptions.data.policy.allowedRoutes.includes('codex-subscription')
          ? button('Submit using saved policy', {kind:'primary',fid:'auto-queue',disabled:locked||pending||held,onClick:actions.autoQueue})
          : h('p', {class:'faint'}, 'Enable and save a Codex subscription policy in Connections first.')) : null,
    h('div', {class: 'stack'}, h('div', {class: 'row-between'}, h('h3', null, 'Route'),
      button('Refresh routes', {kind: 'quiet', fid: 'refresh-routes', disabled: locked, onClick: actions.refreshRoutes})),
      available.length ? h('fieldset', {class: 'routes'}, h('legend', {class: 'sr-only'}, 'Routes that pass the preview check'),
        available.map(route => routeOption(route, state, actions, locked, route.key === suggestion?.routeKey)))
        : notice('warn', h('p', null, 'No route passes the preview check right now. Refresh routes, or see Connections for what each route needs.')),
      unavailable.length ? disclosure('Unavailable routes (' + unavailable.length + ')', 'routes-unavailable',
        h('fieldset', {class: 'routes'}, h('legend', {class: 'sr-only'}, 'Unavailable routes'), unavailable.map(route => routeOption(route, state, actions, true, false)))) : null,
      suggestion ? disclosure('Why the suggested route', 'why-route',
        h('ul', {class: 'stack'}, suggestion.reasons.map(reason => h('li', null, reason))),
        suggestion.designSample === false
          ? h('p', {class: 'faint'}, 'This is the workspace order: your previous route, then the smallest model that passes the preview check. It is not a quality judgment.')
          : h('p', {class: 'planned-line'}, planned('Design sample'), 'Today the workspace preselects your previous route, then the smallest model that passes the preview check.')) : null),
    inventory.autoRouteAvailable ? quotaPanel({quota: state.subscriptionQuota, nowMs: state.now,
      message: state.taskAdvice?.taskId === task.id && state.taskAdvice.taskVersion === task.version
        ? state.taskAdvice.advice.message : null,
      check: () => actions.checkAutoRoute(task.id), busy: locked,
      useLocal: available.some(route => route.type === 'local' && route.key === suggestion?.routeKey && route.key !== selected?.key)
        ? actions.useSuggestedLocalRoute : null}) : null,
    selected ? h('div', {class: 'stack destination'},
      kv([['Where it goes', selected.destination], ['Cost', (TYPE_LABEL[selected.type] ?? selected.type) + '. ' + selected.billing.detail]]),
      disclosure('Route details', 'route-details', kv([
        ['Endpoint', selected.endpoint ?? 'None'],
        ['Model identity', (selected.identity.value ? shortHash(selected.identity.value) + '. ' : '') + selected.identity.note],
        ['Permissions requested', selected.permissions.length ? selected.permissions.join('; ') : 'Not reported by the workspace'],
        ['Isolation', 'Not verified. A loopback address does not prove OS-level isolation.'],
        ['Evidence', 'Observed ' + formatAge(Math.max(0, state.now - Date.parse(inventory.observedAt)))],
        ['Preview check', selected.readiness.reason + ' Passing it is not permission to run.']]))) : null,
    h('div', {class: 'decision'},
      h('label', {class: 'check'},
        h('input', {type: 'checkbox', checked: state.approve, disabled: !ready || locked || pending || held, dataset: {fid: 'approve'},
          onchange: event => actions.setApprove(event.target.checked)}),
        h('span', null, 'I approve sending this source snapshot and request to ' + (selected?.label ?? 'the selected route') + ' for attempt ' + number + '.')),
      h('div', {class: 'row'},
        canQueue && linked ? null : button('Approve and run attempt ' + number, {kind: 'primary', fid: 'run', disabled: !ready || !state.approve || locked || pending || held, onClick: actions.run}),
        canQueue ? button('Queue approved attempt ' + number, {kind: linked ? 'primary' : 'default', fid: 'queue-run', disabled: !ready || !state.approve || locked || pending || held, onClick: actions.queueRun}) : null,
        h('span', {class: 'faint', id: 'run-hint'}, blockedBy)),
      h('p', {class: 'faint'}, 'A change to this task or to any material route fact (model identity or build, destination, cloud setting, permissions, readiness) clears the approval. A held route never falls back to a paid one.')));
}

// ---- Workstation: queue, GitHub link and host evidence ---------------------------------------
// Host facts reduced by adapters/http.js to closed vocabularies. Every host string is set with
// textContent. The pull request address is shown as text and is never an href, so this page follows
// no address the host or the person typed.

function workstationPanel(ctx, locked) {
  const {state, actions} = ctx, task = state.task, {queue, github, evidence, hostProblem} = task.workstation;
  const draft = state.linkDraft?.taskId === task.id ? state.linkDraft : null;
  const canStopQueue = queue?.state === 'queued' || (queue?.state === 'held' && queue.reason === 'quota_wait') ||
    (queue?.state === 'dispatching' && task.status !== 'running');
  const canReconcileQueue = queue?.state === 'held' && queue.reason === 'interrupted_unknown' && typeof ctx.adapter.queueReconcile === 'function';
  const stopQueued = event => {
    const target = {taskId: task.id, jobId: queue.id};
    confirmDialog({title: 'Stop the queued attempt?', opener: event.currentTarget, confirmLabel: 'Stop queued attempt', destructive: true,
      holds: () => state.task?.id === target.taskId && state.task.workstation?.queue?.id === target.jobId &&
        (state.task.workstation.queue.state === 'queued' ||
         (state.task.workstation.queue.state === 'held' && state.task.workstation.queue.reason === 'quota_wait') ||
         (state.task.workstation.queue.state === 'dispatching' && state.task.status !== 'running')),
      onInvalid: () => actions.setNotice('warn', 'The queue changed while the confirmation was open. Nothing was sent. Review the current state.'),
      onConfirm: () => actions.queueStop(target.jobId),
      lines: ['This stops queued or quota-waiting work and preflight. A running attempt uses its own Stop.',
        'If an attempt starts running or the queue changes first, this closes and sends nothing.']});
  };
  const releaseHeld = event => {
    const target = {taskId: task.id, version: task.version, jobId: queue.id};
    confirmDialog({title: 'Release after provider stops?', opener: event.currentTarget, confirmLabel: 'Release after provider stops', destructive: true,
      holds: () => state.task?.id === target.taskId && state.task.version === target.version &&
        state.task.workstation?.queue?.id === target.jobId && state.task.workstation.queue.state === 'held' &&
        state.task.workstation.queue.reason === 'interrupted_unknown',
      onInvalid: () => actions.setNotice('warn', 'The task or queue changed while the confirmation was open. Nothing was sent. Review the current state.'),
      onConfirm: () => actions.queueReconcile(target.jobId, target.version),
      lines: ['Confirm only if you have verified outside CydeWorks that the earlier provider is no longer working.',
        'This releases the queue slot for other work without replaying anything or proving provider exit. Any affected attempt on this task stays held for review.']});
  };
  // The host reports a state, a reason and an update time, but no count to measure against, so the
  // waiting or held reason stands in for a progress bar.
  const queueStatus = !queue ? null
    : queue.state === 'queued' ? 'Waiting to start. Progress is not measurable yet.' + (queue.reason ? ' Reason: ' + queue.reason : '')
    : queue.state === 'dispatching' ? (task.status === 'running'
      ? 'Attempt is running. Measured progress appears below.'
      : 'Checking GitHub and readiness before starting. Progress is not measurable yet.') + (queue.reason ? ' Reason: ' + queue.reason : '')
    : safeHeld(queue) ? SAFE_HELD_HELP[queue.reason] + ' (' + queue.reason + ')'
    : queue.state === 'held' ? (queue.reason === 'quota_wait'
      ? 'Waiting for a fresh subscription capacity check. The completion time is unknown; the host will check again before resuming.'
      : queue.reason === 'interrupted_unknown'
      ? 'Interrupted while starting; whether the earlier provider stopped is unverified (interrupted_unknown). Release below only after verifying outside CydeWorks that the provider is no longer working.'
      : 'Held with an unverified reason' + (queue.reason ? ' (' + queue.reason + ')' : '') + '; new runs stay held.')
    : queue.state === 'cancelled' && queue.reason === 'stop_attested'
      ? 'Queue slot released after your confirmation that the earlier provider stopped (stop_attested). CydeWorks did not verify provider exit; any affected attempt remains held for review.'
    : queue.state === 'cancelled' && queue.reason === 'stopped' ? 'Stopped before an attempt ran (stopped).'
    : queue.state === 'cancelled' && queue.reason === 'github_work_closed' ? 'Cancelled because the linked pull request is no longer open (github_work_closed).'
    : queue.state === 'unrecognized' ? 'This page does not recognize the state, so it treats the request as still holding.'
    : 'Ended.' + (queue.reason ? ' Reason: ' + queue.reason : '');
  const input = h('input', {type: 'text', id: 'link-url', inputmode: 'url', maxlength: 200, autocomplete: 'off', spellcheck: 'false', value: draft?.url ?? '',
    disabled: locked, dataset: {fid: 'link-url'}, 'aria-describedby': 'link-hint' + (draft?.error ? ' link-error' : ''), 'aria-invalid': draft?.error ? 'true' : undefined,
    oninput: event => actions.setLinkUrl(event.target.value)});
  // The repin box applies only to the same address already linked. It starts unticked on every build.
  const repin = github?.url ? h('input', {type: 'checkbox', id: 'link-repin', disabled: locked, dataset: {fid: 'link-repin'}}) : null;
  return panel([h('h2', {tabindex: '-1', dataset: {fid: 'queue-status'}}, 'Workstation')],
    h('div', {class: 'stack'}, h('h3', null, 'Queue'),
      queue ? kv([['State', chip(QUEUE_LABEL[queue.state] ?? QUEUE_LABEL.unrecognized, QUEUE_TONE[queue.state] ?? 'warn')],
        queue.destination ? ['Destination',queue.destination] : null,
        ['Status', queueStatus],
        ['Updated', formatDateTime(queue.updatedAtMs)]]) : h('p', {class: 'muted'}, 'Nothing is queued for this task.'),
      canStopQueue ? h('div', {class: 'row'}, button('Stop queued attempt', {kind: 'danger', fid: 'queue-stop', disabled: locked, onClick: stopQueued})) : null,
      canReconcileQueue ? h('div', {class: 'row'}, button('Release after provider stops', {kind: 'danger', fid: 'queue-reconcile', disabled: locked, onClick: releaseHeld})) : null,
      queue?.state === 'dispatching' && task.status === 'running' ? h('p', {class: 'faint'}, 'An attempt is running; use its Stop controls below.') : null),
    h('div', {class: 'stack'}, h('h3', null, 'GitHub pull request'),
      github ? kv([['Address', github.url ? h('span', {class: 'mono'}, github.url) : 'The workspace reported a link this page cannot read.'],
        ['Pinned head', github.head ? h('span', {class: 'mono'}, shortHash(github.head)) : 'Not reported'],
        ['State', chip(LINK_LABEL[github.state] ?? LINK_LABEL.unrecognized, LINK_TONE[github.state] ?? 'warn')],
        github.reason ? ['Reason', github.reason] : null]) : h('p', {class: 'muted'}, 'No pull request is linked to this task.'),
      h('form', {class: 'stack', novalidate: true, onsubmit: event => { event.preventDefault(); actions.linkWorkstation(input.value, {repin: !!repin?.checked}); }},
        h('label', {for: 'link-url'}, github ? 'Replace the linked pull request' : 'Link a pull request', input,
          h('span', {class: 'field-hint', id: 'link-hint'}, 'Public https://github.com/owner/repo/pull/number only. The host pins the head. This page never opens it.')),
        draft?.error ? notice('warn', h('p', {id: 'link-error'}, draft.error)) : null,
        repin ? h('label', {class: 'check'}, repin, h('span', null, 'Pin the current head. Unticked, the original pin is kept.')) : null,
        h('div', {class: 'row'},
          button(github ? 'Replace link' : 'Link pull request', {type: 'submit', fid: 'link-save', disabled: locked}),
          repin ? button('Check the same link again', {fid: 'link-refresh', disabled: locked, onClick: () => actions.linkWorkstation(github.url, {repin: repin.checked})}) : null))),
    h('div', {class: 'stack'},
      hostProblem ? notice(HOST_PROBLEM_TONE[hostProblem] ?? 'warn',
        h('p', {dataset: {fid: 'evidence-host-problem'}}, HOST_PROBLEM_TEXT[hostProblem] ?? HOST_PROBLEM_TEXT.unrecognized)) : null,
      disclosure('Host evidence', 'ws-evidence',
        // The host's fixed label is shown as text; the tone comes only from the closed state mapping.
        kv(evidence.map(item => [EVIDENCE_NAME[item.key], h('span', {dataset: {fid: 'evidence-' + item.key}},
          chip(evidenceText(item), EVIDENCE_TONE[item.state] ?? 'warn'),
          item.counts.length ? h('span', {class: 'faint mono', dataset: {fid: 'evidence-' + item.key + '-counts'}}, ' ' + item.counts.map(count => count.name + ' ' + count.value).join(' · ')) : null)])),
        h('p', {class: 'faint'}, 'Reported by the host. Diagnostic only; it approves nothing.'))));
}

function pendingPanel(ctx, pending, locked) {
  const {actions} = ctx, queued = ['queue','auto'].includes(pending.via);
  return h('section', {class: 'panel', 'aria-labelledby': 'pending-heading'},
    h('h2', {id: 'pending-heading'}, queued ? 'Queue request outcome unknown' : 'Run submission outcome unknown'),
    notice('danger', h('p', null, queued
      ? 'The response to your queue request for attempt ' + pending.attemptNumber + ' was lost or could not be matched to this task. The workspace may or may not have queued it.'
      : 'The response to your approval for attempt ' + pending.attemptNumber + ' was lost. The workspace may or may not have recorded it.')),
    pending.retryRejected ? notice('warn', h('p', {'data-fid': 'resend-refused'}, 'Your last resend was refused' +
      (pending.retryRejected.status ? ' (HTTP ' + pending.retryRejected.status + ')' : '') +
      '. That refusal applies only to the resend. Whether the original submission was recorded is still unknown, so this request is kept.')) : null,
    h('p', null, queued
      ? 'Sending again uses the same request identity and body, so the workspace can recognize a request it already holds. A new approval is unavailable until this is resolved.'
      : 'Check the result first. Sending again uses the same request, so a recorded submission is returned instead of starting a second attempt. A new approval is unavailable until this is resolved.'),
    h('div', {class: 'row'},
      queued ? null : button('Check submission result', {kind: 'primary', fid: 'check-submission', disabled: locked, onClick: actions.checkRunSubmission}),
      button(queued ? 'Send the same queue request again' : 'Send the same submission again', {kind: queued ? 'primary' : 'default', fid: 'resend-submission', disabled: locked, onClick: actions.resendRunSubmission})),
    h('p', {class: 'faint mono'}, 'Request ' + shortHash(pending.requestId) + ' · task version ' + pending.body.version + ' · kept in this tab, no task text'));
}

function problemPanel(task, attempt) {
  const held = task.recovery?.blocked, sent = dispatchEvidence(attempt);
  return panel(task.status === 'interrupted' ? 'Recovery' : task.status === 'cancelled' ? 'Stopped' : 'Problem',
    notice(held ? 'danger' : 'warn', h('p', null, attempt?.problem ?? 'The attempt did not finish.')),
    kv([['Data sent', sent.text], held ? ['Recorded evidence', attempt?.recovery?.evidence ?? 'none'] : null]),
    held ? h('div', {class: 'stack'},
      h('p', null, 'Starting another attempt, copying and removal are held until the earlier outcome is known. This prevents duplicate work and duplicate charges.'),
      h('p', {class: 'planned-line'}, planned(), 'A guided reconcile step for unknown outcomes. Today it clears only when the backend records that the request settled.'))
      : null);
}

// ---- Running: progress and terminal ----------------------------------------------------------

const logText = lines => lines.map(line => formatClock(line.at) + '  ' + line.message).join('\n');

function savedTerminalPanel(attempt) {
  if(attempt?.provider!=='opencode'&&!attempt?.terminalMode)return null;
  const lines=attempt.terminal??[];
  const description=lines.length
    ? lines[0].seq>1?'Some earlier observations are outside the retained history.':'These observations were saved before the attempt ended.'
    : 'Terminal history is unavailable for this saved attempt.';
  return panel('Terminal history',h('p',{class:'muted'},description),
    lines.length?disclosure('Read saved terminal observations','saved-terminal',
      h('pre',{class:'terminal-log',tabindex:'0','aria-label':'Saved terminal observations, read-only'},logText(lines))):null);
}

function updateProgressMeter(meter,counts) {
  meter.hidden=!(counts?.totalKnown&&counts.totalSteps>0&&Number.isSafeInteger(counts.completedSteps));
  if(meter.hidden)return;
  meter.max=counts.totalSteps;
  meter.value=counts.completedSteps;
  const valueText=counts.completedSteps+' of '+counts.totalSteps+' '+(counts.unit??'units')+' complete';
  if(meter.getAttribute('aria-valuetext')!==valueText)meter.setAttribute('aria-valuetext',valueText);
}
function savedScopedProgress(attempt,model) {
  if(attempt?.terminalMode!=='scoped')return null;
  if(!model)return panel('Progress summary',h('p',null,'Reconnect to view the saved progress.'));
  const meter=h('progress',{class:'run-progress-meter','aria-label':'Measured work completed'});
  updateProgressMeter(meter,model.counts);
  return panel('Progress summary',h('p',null,model.status),meter,
    kv(model.pairs.filter(([label])=>label!=='Heartbeat')));
}
function renderRunning(container, ctx, {locked, owns, model, progressConnection}) {
  const {state, actions} = ctx, task = state.task, attempt = task.attempts.at(-1);
  const scoped=attempt.terminalMode==='scoped';
  const managed=attempt.provider==='opencode'||scoped;
  if (container.dataset.swapKey !== 'running') {
    container.replaceChildren(h('div', {id: 'run-progress', class: 'stack'}), h('div', {id: 'run-terminal', class: 'stack'}));
    container.dataset.swapKey = 'running';
  }
  const stale = progressConnection !== 'connected';
  const progress=container.querySelector('#run-progress');
  const stopping=task.live?.stopping===true||model?.phase==='stopping';
  swap(progress, stableKey([model?.available,model?.status,model?.phase,model?.explanation,
    model?.pairs.map(([label])=>label),stale,locked,attempt.provider,stopping]), () => {
    if (!model) return panel('Progress', notice('warn', h('p', null, 'Progress is hidden while the connection is unverified. The last saved state may be out of date.')));
    const attention = !model.available || model.stalled || model.failed || stopping ||
      ['waiting', 'interrupted', 'cancelled', 'unavailable'].includes(model.phase);
    return panel([h('div', {class: 'row'}, h('h2', null, 'Progress'), attempt.provider==='codex-subscription' ? null : simulated()),
      h('div', {class: 'row'}, h('span', {class: 'pulse' + (attention ? ' pulse-off' : ''), 'aria-hidden': 'true'}), chip(model.status, attention ? 'warn' : 'active'))],
    h('p', null, model.explanation),
    h('progress',{class:'run-progress-meter', 'aria-label':'Measured work completed',hidden:true}),
    kv(model.pairs),
    !managed ? h('div', {class: 'row'},
      button('Stop this request', {kind: 'danger', fid: 'cancel-request', disabled: locked || stopping, onClick: event => confirmDialog({
        title: 'Stop this request?', opener: event.currentTarget, confirmLabel: 'Stop request', destructive: true, onConfirm: actions.cancelRequest,
        lines: ['Attempt ' + task.attempts.length + ' on ' + attempt.routeLabel + ' will be asked to stop.',
          'If the request was already sent, the workspace cannot confirm the route stopped working on it. The outcome is then recorded as unknown and a retry is held.']})}),
      stopping ? h('span', {class: 'faint'}, 'Stop requested. Waiting for confirmation.') : null) : null);
  });

  if(model) {
    updateProgressMeter(progress.querySelector('progress'),model.counts);
    progress.querySelectorAll('dd').forEach((element,index)=>{
      const value=model.pairs[index][1];
      if(element.textContent!==value)element.textContent=value;
    });
  }
  const live = task.live, control = live?.control;
  const lines = live?.terminal ?? [];
  swap(container.querySelector('#run-terminal'), stableKey([attempt.provider, control, owns, state.detached, live?.stopping, stale, locked]), () => {
    if (!managed) return [];
    const otherOwner = control?.owner === 'Operator' && !owns;
    const ownerChip = stale ? chip('Read-only · connection unverified', 'warn') : owns ? chip('You have control', 'active') : otherOwner ? chip('Another view has control', 'warn') : chip('Read-only', 'neutral', '○');
    const changed = what => () => actions.setNotice('warn', 'Terminal ' + what + ' changed while the confirmation was open. Nothing was sent. Review the current owner before deciding again.');
    // Each confirmation is bound to the attempt, generation and lease observed when it opened.
    const takeover = event => {
      const target = terminalTarget(task, null);
      confirmDialog({title: 'Take over terminal control?', opener: event.currentTarget, confirmLabel: 'Take over',
        holds: () => terminalTargetHolds(target, ctx.state.task, null), onInvalid: changed('ownership'),
        onConfirm: () => actions.terminal('take', true, target),
        lines: ['Another view controls attempt ' + task.attempts.length + ' (ownership generation ' + target.generation + '). Taking over ends that control immediately.',
          scoped?'The fixture remains paused while you control the terminal.':
            'The run itself is not affected. If ownership changes before you confirm, this closes without sending anything.']});
    };
    const stop = event => {
      const target = terminalTarget(task, state.lease);
      confirmDialog({title: 'Stop the managed process?', opener: event.currentTarget, confirmLabel: 'Stop process', destructive: true,
        holds: () => ctx.ownsControl() && terminalTargetHolds(target, ctx.state.task, ctx.state.lease), onInvalid: changed('control'),
        onConfirm: () => actions.terminal('stop', true, target),
        lines: ['Attempt ' + task.attempts.length + ' (' + attempt.routeLabel + ', generation ' + target.generation + ') will be asked to stop. Work in progress is discarded.',
          scoped?'Stop asks the isolated terminal to close its PTY.':
            'Stop asks the local OpenCode process to exit. If the request already reached the model server, the workspace cannot confirm that server stopped, so the outcome is recorded as unknown and a retry is held.',
          scoped?'Detach keeps the fixture paused.':'To leave the run going, use Detach instead.']});
    };
    const resume = event => {
      const target=terminalTarget(task);
      confirmDialog({title:'Resume the remaining fixture checks?',opener:event.currentTarget,confirmLabel:'Resume checks',
        holds:()=>terminalTargetHolds(target,ctx.state.task)&&ctx.state.task.live.control.paused===true,
        onInvalid:changed('ownership'),onConfirm:()=>actions.terminal('resume',true,target),
        lines:['The fixture continues its remaining checks in the isolated worker.']});
    };
    const canType=scoped&&control?.paused===true&&owns&&!state.detached&&!live?.stopping;
    const input=canType?h('input',{id:'scoped-input',type:'text',maxlength:96,required:true,
      autocomplete:'off',spellcheck:'false',disabled:locked,dataset:{fid:'scoped-input'}}):null;
    return panel([h('div', {class: 'row'}, h('h2', null, 'Terminal'), simulated()), ownerChip],
      h('p', {class: 'faint'}, 'Observing attempt ' + task.attempts.length + ' · ' + shortHash(control?.attemptId) + ' · ownership generation ' + (control?.generation ?? 'unknown')),
      state.detached
        ? notice('info', h('p', null, 'View detached. Reattach to observe the current run read-only.'))
        : h('pre', {id:'terminal-stream',class: 'terminal-log', tabindex: '0', role: 'log', 'aria-label': 'Terminal output, read-only',
          'aria-live':'off',dataset: {fid:'terminal-stream',keepScroll: 'terminal'}}),
      live?.stopping ? notice('warn', h('p', null, 'Stop requested. Waiting for the local process to exit. Nothing else can be sent.')) : null,
      scoped&&control?.paused ? h('p',null,control.owner==='None'?'Checks are paused. Choose Resume checks when ready.':'Checks are paused. Release control before resuming them.') : null,
      input?h('form',{class:'stack',onsubmit:event=>{
        event.preventDefault();
        actions.terminal('input',false,terminalTarget(task,state.lease),input.value);
      }},
        h('label',{for:'scoped-input'},'Fixture command'),
        h('p',{class:'muted'},'Enter help, status or check.'),
        h('div',{class:'row'},input,h('button',{type:'submit',class:'btn',disabled:locked},'Send command'))):null,
      h('div', {class: 'row'},
        state.detached ? button('Reattach', {fid: 'term-reattach', onClick: actions.reattach}) : [
          !owns && !live?.stopping ? button(otherOwner ? 'Take over' : 'Take control', {fid: 'term-take', disabled: locked, onClick: otherOwner ? takeover : () => actions.terminal('take')}) : null,
          owns ? button('Check status', {fid: 'term-status', disabled: locked, onClick: () => actions.terminal('status')}) : null,
          owns ? button('Release', {fid: 'term-release', disabled: locked, onClick: () => actions.terminal('release')}) : null,
          owns ? button('Stop', {kind: 'danger', fid: 'term-stop', disabled: locked, onClick: stop}) : null,
          scoped&&control?.paused&&control.owner==='None'
            ? button('Resume checks',{fid:'term-resume',disabled:locked,onClick:resume}):null,
          button('Detach', {kind: 'quiet', fid: 'term-detach', disabled: state.busy, onClick: () => actions.terminal('detach')})]),
      disclosure('About terminal control', 'term-about',
        h('p', {class: 'faint'}, owns ? 'Control expires after 15 seconds without a heartbeat from this view.'
          : scoped ? 'Taking control pauses the checks and lets this view send fixture commands or stop the run.'
          : 'Taking control lets this view check status and stop the run. Detach leaves the run going.'),
        scoped?null:h('p', {class: 'planned-line'}, planned(), 'Interactive input requires a qualified relay.')));
  });
  const log=container.querySelector('#terminal-stream'),output=logText(lines)||'Waiting for output.';
  if(log&&log.textContent!==output) {
    const atEnd=log.scrollHeight-log.clientHeight-log.scrollTop<8,position=log.scrollTop;
    log.textContent=output;
    log.scrollTop=atEnd?log.scrollHeight:position;
  }
}

// ---- Review ----------------------------------------------------------------------------------

// A patch carries the original source as well as the proposal, so that is said before it is saved.
// The dialog is bound to the accepted tuple it was opened for and closes unsent if that changes.
function confirmPatch(ctx, attempt, opener) {
  const {state, actions} = ctx, task = state.task;
  const bound = {id: task.id, version: task.version, attemptId: attempt.id, hash: attempt.artifact.sha256};
  confirmDialog({title: 'Download the patch?', opener, confirmLabel: 'Download patch',
    lines: ['The patch contains the original source of ' + task.filename + ' as well as the accepted proposal.',
      'Review it before sharing it outside this computer. Downloading applies nothing to any file or repository.'],
    holds: () => {
      const now = state.task, last = now?.attempts.at(-1);
      return now?.id === bound.id && now.version === bound.version && now.status === 'accepted' && last?.id === bound.attemptId && last?.artifact?.sha256 === bound.hash;
    },
    onInvalid: () => actions.setNotice('warn', 'The accepted proposal changed before the patch was downloaded. Nothing was downloaded.'),
    onConfirm: () => actions.downloadAccepted('patch')});
}

const briefSentenceSegmenter = new Intl.Segmenter('en', {granularity: 'sentence'});

function* briefPassages(proposal) {
  let pending = '';
  for (const {segment} of briefSentenceSegmenter.segment(proposal)) {
    if (/[!?]['"’”][ \t]+$/.test(pending) &&
        /^(?:in|on|at|by|to|from|for|with|before|after|during|about)\b/.test(segment)) {
      pending += segment;
      continue;
    }
    // Older proposals sometimes place citations just after the sentence punctuation.
    const trailingRefs = pending.trim() && !/[\r\n\v\f\u0085\u2028\u2029]\s*$/.test(pending)
      ? segment.match(/^(?:[ \t]*\[\d+\])+(?:[ \t]*[.!?])?[ \t]*/)?.[0] : null;
    if (trailingRefs) {
      pending += trailingRefs;
      if (trailingRefs.length === segment.length) continue;
    }
    if (pending) yield pending;
    pending = segment.slice(trailingRefs?.length ?? 0);
  }
  if (pending) yield pending;
}

function briefReview(source,proposal) {
  const lines=source.split(/\n+/).filter(line=>line.trim());
  const rows=lines.map((line,index)=>h('span',{id:'brief-source-'+(index+1),tabindex:'-1'},
    '['+(index+1)+'] '+line));
  const context=disclosure('Source context','source-context',
    h('pre',{tabindex:'0','aria-label':'Numbered source lines'},rows.flatMap((row,index)=>index?[ '\n',row ]:[row])));
  const content=[];
  let hasCitationGaps = false;
  function markCitation(kind, text, explanation) {
    hasCitationGaps = true;
    return h('mark', {dataset: {citation: kind}, title: explanation, 'aria-description': explanation}, text);
  }
  for (const passage of briefPassages(proposal)) {
    const refs = [...passage.matchAll(/\[(\d+)\]/g)];
    if (!refs.length && /[\p{L}\p{N}]/u.test(passage)) {
      content.push(markCitation('missing', passage, 'No source citation'));
      continue;
    }
    let after = 0;
    for (const ref of refs) {
      const number = Number(ref[1]);
      const row = rows[number - 1];
      content.push(passage.slice(after, ref.index), row ? h('a', {
        href: '#' + row.id, 'aria-label': 'Read cited source line ' + number,
        onclick: event => { event.preventDefault(); context.open = true; row.focus(); },
      }, ref[0]) : markCitation('invalid', ref[0], 'Citation does not point to a supplied source line'));
      after = ref.index + ref[0].length;
    }
    content.push(passage.slice(after));
  }
  return {content, context, hasCitationGaps};
}

function reviewPanel(ctx, attempt, acceptance, locked, offerAnother) {
  const {state, actions} = ctx, task = state.task, reviewing = task.status === 'review';
  const failed = attempt.checks.filter(check => !check.pass).length;
  const brief=task.kind==='brief'?briefReview(task.source,attempt.artifact.content):null;
  const decision = task.events.findLast(event => /^review\./.test(event.event));
  const edits = attempt.operatorEdits?.length ?? 0;
  const claims = attempt.claims ?? [];
  const human = task.status === 'accepted' ? ['pass', '✓', 'Accepted by you ' + formatDateTime(decision?.at) + (edits ? ', after ' + edits + ' edit' + (edits === 1 ? '' : 's') + ' of yours.' : ', as produced.')]
    : task.status === 'rejected' ? ['fail', '✕', 'Rejected by you ' + formatDateTime(decision?.at) + '.']
    : reviewing ? ['unverified', '○', 'Waiting for you. Read the result against the source before deciding.'] : ['unverified', '○', 'Not reviewed. The attempt did not reach a decision.'];
  return panel([h('h2', null, reviewing ? 'Review the proposal' : 'Result'), chip('Nothing applied', 'neutral')],
    h('p', null, attempt.artifact.summary),
    h('div', {class: task.kind === 'change' ? 'compare' : 'stack'},
      task.kind === 'change' ? h('div', {class: 'stack'}, h('h3', null, 'Approved source'), h('pre', {tabindex: '0', 'aria-label': 'Approved source'}, task.source)) : null,
      h('div', {class: 'stack'}, h('h3', null, edits ? 'Proposed result (edited by you)' : 'Proposed result'),
        brief?.hasCitationGaps ? h('p', {id: 'brief-citation-note', class: 'faint'},
          'Highlights indicate missing or invalid citations. Open a citation and verify each claim against its source.') : null,
        h('pre', {tabindex: '0', 'aria-label': 'Proposed result', id: 'artifact',
          'aria-describedby': brief?.hasCitationGaps ? 'brief-citation-note' : undefined}, brief?.content??attempt.artifact.content))),
    attempt.artifact.patch ? disclosure('Proposed changes as a patch', 'patch', h('pre', {tabindex: '0'}, attempt.artifact.patch)) : null,
    attempt.originalArtifact ? disclosure('Original proposal before your edits', 'original', h('pre', {tabindex: '0'}, attempt.originalArtifact.content)) : null,
    brief?.context,
    h('div', {class: 'evidence' + (claims.length ? '' : ' evidence-two')},
      h('section', {'aria-label': 'Structural validation'}, h('h3', null, 'Structural validation'),
        h('ul', {class: 'stack'}, attempt.checks.map(check => h('li', {class: check.pass ? 'pass' : 'fail'},
          h('span', {class: 'sym', 'aria-hidden': 'true'}, check.pass ? '✓' : '✕'), h('span', null, h('strong', null, check.pass ? 'Pass: ' : 'Fail: '), check.name)))),
        h('p', {class: 'faint'}, 'Checked by the workspace. These inspect form, not correctness.')),
      claims.length ? h('section', {'aria-label': 'Model claims'}, h('h3', null, 'Model claims'),
        h('ul', {class: 'stack'}, claims.map(claim => h('li', {class: 'unverified'},
          h('span', {class: 'sym', 'aria-hidden': 'true'}, '?'), h('span', null, h('strong', null, 'Unverified: '), claim.text, h('span', {class: 'faint'}, ' ' + claim.why))))),
        h('p', {class: 'faint'}, 'Statements from the model are not evidence.')) : null,
      h('section', {'aria-label': 'Human acceptance'}, h('h3', null, 'Human acceptance'),
        h('ul', {class: 'stack'}, h('li', {class: human[0]}, h('span', {class: 'sym', 'aria-hidden': 'true'}, human[1]), h('span', null, human[2]))),
        h('p', {class: 'faint'}, 'Only you can accept. Passing checks never accept a proposal.'))),
    acceptance ? disclosure('Advisory checklist: ' + acceptance.summary.satisfied + ' of ' + acceptance.summary.required + ' required checks satisfied', 'acceptance',
      h('p', {class: 'row'}, approximation(), h('span', {class: 'grow'}, acceptance.explanation)),
      Object.entries({structural: 'Structural (workspace inspection)', executed: 'Executed (test runner)', human: 'Human review (you)'}).map(([key, label]) =>
        h('div', {class: 'stack'}, h('h3', null, label), acceptance.groups[key].length ? h('ul', {class: 'stack'}, acceptance.groups[key].map(check => h('li', {class: 'row'},
          chip(check.label, check.category === 'satisfied' ? 'ok' : check.category === 'failing' ? 'danger' : 'warn', check.symbol),
          h('span', {class: 'grow'}, check.title, h('span', {class: 'faint'}, ' ' + check.explanation)))))
          : h('p', {class: 'faint'}, 'None required. No trusted test runner is configured, so a model saying tests pass counts for nothing here.'))),
      h('p', {class: 'faint'}, acceptance.reminder + ' This checklist is advisory and grants nothing.')) : null,
    reviewing ? h('div', {class: 'stack decision'},
      failed ? notice('warn', h('p', null, failed + ' structural check' + (failed === 1 ? '' : 's') + ' failed, so Accept is unavailable. Edit the proposal or reject it.')) : null,
      h('div', {class: 'row'},
        button('Accept proposal', {kind: 'primary', fid: 'accept', disabled: locked || failed > 0, onClick: () => actions.review('accepted')}),
        button('Edit proposal', {fid: 'edit-proposal', disabled: locked, onClick: event => openProposalEditor(ctx, event.currentTarget)}),
        button('Reject', {kind: 'danger', fid: 'reject', disabled: locked, onClick: () => actions.review('rejected')})),
      h('p', {class: 'faint'}, 'Accept records your decision and unlocks a download. It does not write to a file, a branch or a repository.'))
      : h('div', {class: 'stack'},
        task.status === 'accepted' ? h('div', {class: 'row'},
          button('Download accepted result', {kind: 'primary', fid: 'download', disabled: locked, onClick: () => actions.downloadAccepted('content')}),
          task.kind === 'change' ? button('Download patch', {fid: 'download-patch', disabled: locked, onClick: event => confirmPatch(ctx, attempt, event.currentTarget)}) : null,
          offerAnother ? button('Start another attempt', {kind: 'quiet', fid: 'another-attempt', disabled: locked || !!task.recovery?.blocked, onClick: actions.showAnotherAttempt}) : null)
          : offerAnother ? h('div', {class: 'row'}, button('Start another attempt', {fid: 'another-attempt', disabled: locked || !!task.recovery?.blocked, onClick: actions.showAnotherAttempt})) : null,
        task.status === 'accepted' ? h('p', {class: 'faint'}, 'Accepted in this workspace only. Applying it to your files is a separate step that you perform.') : null));
}

// ---- Usage -----------------------------------------------------------------------------------

// Coverage, engine and provider counters kept apart, and the within-task comparison, as the current
// frontend shows them (harness/web/usage.js summarizeUsage, run through its pinned copy).
const COUNTER_LABELS = {
  provider: [['Provider input', 'input'], ['Provider output', 'output'], ['Provider cache read', 'cached'], ['Provider reasoning', 'reasoning']],
  opencode: [['OpenCode input, engine-defined', 'input'], ['OpenCode output, engine-defined', 'output'], ['OpenCode cache read', 'cached'],
    ['OpenCode cache write', 'cacheWrite'], ['OpenCode reasoning', 'reasoning']]};
function coverageBlock(task) {
  const coverage = summarizeUsage(task.attempts);
  const comparison = acceptedAttemptComparison(task.attempts);
  const groups = [['provider', 'Direct provider reporting'], ['opencode', 'OpenCode engine reporting']].filter(([key]) => coverage.groups[key].attempts);
  return h('div', {class: 'stack', dataset: {fid: 'usage-coverage'}},
    h('p', null, coverage.attempts + (coverage.attempts === 1 ? ' attempt: ' : ' attempts: ') + coverage.finished + ' with a recorded outcome, ' + coverage.unresolved + ' unresolved, ' +
      coverage.active + ' active. ' + coverage.observed + ' have usage events and ' + coverage.reported + ' have numeric fields.'),
    coverage.totalElapsedMs !== null ? h('p', {class: 'muted'}, 'Recorded local attempt time: ' + formatDuration(coverage.totalElapsedMs) + ' across ' + coverage.timed + ' of ' + coverage.ended +
      ' ended attempts, including failures and retries. Unresolved work may continue beyond the recorded time.') : null,
    coverage.missing ? h('p', {class: 'muted'}, coverage.missing + ' ended attempt' + (coverage.missing === 1 ? ' has' : 's have') + ' no usable numeric usage. Missing values are not counted as zero.') : null,
    groups.map(([key, title]) => [h('h3', null, title), kv(COUNTER_LABELS[key].map(([label, field]) => {
      const item = coverage.groups[key].counters[field];
      const amount = item.overflow ? 'Unavailable: the reported counts exceed the safe range' : item.value === null ? 'Unavailable' : item.value.toLocaleString('en-US') + ' reported';
      return [label, amount + ' across ' + item.reported + ' of ' + item.attempts + ' attempts' + (item.partial ? ' (' + item.partial + ' with partial OpenCode coverage)' : '')];
    }))]),
    groups.length ? h('p', {class: 'faint'}, 'OpenCode figures are engine-reported, not a provider invoice, and are never added to direct provider figures. Cache and reasoning categories may overlap other counts.') : null,
    comparison ? h('p', {dataset: {fid: 'within-task-comparison'}}, 'Observed comparison on this task: ' + comparison.chosen + ' took ' + formatDuration(Math.abs(comparison.deltaMs)) +
      (comparison.deltaMs > 0 ? ' longer than ' : comparison.deltaMs < 0 ? ' less than ' : ' compared with ') + comparison.baseline +
      '. One run each. Both proposals were accepted, but equal quality was not measured.') : null);
}
function stepReceiptBlock(attempt) {
  const receipt = describeStepReceipt(attempt.usage);
  if (!receipt) return null;
  return disclosure('Observed OpenCode steps (' + receipt.items.length + ' recorded)', 'steps-' + attempt.id,
    h('ul', {class: 'stack'}, receipt.notes.map(text => h('li', {class: 'faint'}, text))),
    h('div', {class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Observed OpenCode steps'}, h('table', null,
      h('thead', null, h('tr', null, ['Step', 'Input', 'Output', 'Cache read', 'Cache write', 'Reasoning'].map(name => h('th', {scope: 'col'}, name)))),
      h('tbody', null, receipt.items.map((item, index) => h('tr', null, h('th', {scope: 'row'}, String(index + 1)),
        ['input', 'output', 'cached', 'cacheWrite', 'reasoning'].map(field => h('td', null, item[field] === null ? 'Unavailable' : item[field].toLocaleString('en-US')))))))));
}

function usagePanel({state}) {
  const task = state.task;
  if (!task.attempts.length) return panel('Usage and attempts', h('p', {class: 'muted'}, 'Usage appears here after an attempt runs. Each attempt gets its own record, including failed ones.'));
  return panel([h('h2', null, 'Usage and attempts'), h('a', {href: '#/usage', class: 'btn btn-quiet'}, 'Compare runs')],
    coverageBlock(task),
    task.attempts.map((attempt, index) => {
      const cost = describeCost(attempt.cost), usage = attempt.usage, timing = attemptTiming(task, index), sent = dispatchEvidence(attempt);
      const engine = usage?.evidence === 'OpenCode reported';
      return h('details', {dataset: {fid: 'attempt-' + attempt.id}, open: index === task.attempts.length - 1},
        h('summary', {dataset: {fid: 'attempt-s-' + attempt.id}}, 'Attempt ' + (index + 1) + ' · ' + (attempt.routeLabel ?? attempt.model) + ' · ' + (STATUS_LABEL[attempt.status] ?? attempt.status) + ' · Cost: ' + cost.primary),
        kv([
          ['Cost', h('span', null, cost.primary + ' ', chip(cost.label, cost.kind === 'unavailable' ? 'neutral' : cost.kind === 'estimated' ? 'warn' : 'ok'))],
          cost.exact ? ['Exact amount', cost.exact] : null, ['About this figure', cost.note],
          ['Time', timingLine(timing)], timing?.note ? ['Time note', timing.note] : null,
          ['Data sent', sent.text],
          ['Outcome', attempt.recovery?.state === 'unresolved' ? 'Unknown. ' + attempt.recovery.message : attempt.status === 'running' ? 'Still running' : 'Recorded'],
          ['Usage evidence', usage?.evidence === 'synthetic' ? 'Synthetic. No model ran.' : usage?.evidence ?? 'Unavailable'],
          [engine ? 'Input, engine-defined' : 'Input tokens', formatCount(usage?.input)], [engine ? 'Output, engine-defined' : 'Output tokens', formatCount(usage?.output)],
          ['Cached input', formatCount(usage?.cached)]]), stepReceiptBlock(attempt));
    }),
    h('p', {class: 'faint'}, 'Failed and stopped attempts count. Unknown is never zero, and local is not free.'));
}
