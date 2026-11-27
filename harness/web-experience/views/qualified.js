import {h, swap, stableKey} from '../core/dom.js';
import {announce, button, chip, confirmDialog, disclosure, kv, panel} from '../ui/primitives.js';
import {formatClock,formatDuration} from '../core/format.js';

const phase = {
  ready:'Ready for approval', starting:'Starting isolated OpenCode', inference:'Waiting for local Qwen',
  checking:'Checking cleanup and the patch', stopping:'Stopping', stopped:'Worker stopped',
  held:'Recovery required', failed:'Builder failed', 'awaiting-pair':'Builder complete', completed:'Checked patch available',
};
const live = new Set(['starting','inference','checking','stopping']);
const stagesDone = {ready:0,starting:0,inference:1,checking:2,'awaiting-pair':3,completed:3};
const explanations = {
  ready:'Approve the scope to start an attempt.',
  starting:'Waiting for the isolated worker to become ready.',
  inference:'Waiting for the local model to finish its response.',
  checking:'Verifying worker cleanup, the patch, and the protected checks.',
  stopping:'Waiting for the host to confirm worker cleanup.',
  stopped:'Worker cleanup is recorded. The interrupted model outcome is unknown.',
  held:'Inspect the saved attempt before starting any new work.',
  failed:'The attempt ended before a checked patch was available.',
  'awaiting-pair':'Open Agents to check the reviewer and finish the pair.',
  completed:'The checked patch is available for review.',
};
const stamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const validTime = (value, now) => stamp(value) && stamp(now) && value <= now;

export function qualifiedProgress(run, now, connection) {
  const pending=live.has(run.phase), finished=run.phase==='completed', connected=connection==='connected';
  const observed=validTime(run.observedAt,now);
  const delayed=pending && (!observed || now-run.observedAt>=8000);
  const current=connected && !delayed;
  const status=!connected?'Connection interrupted':delayed?'Host status delayed':phase[run.phase]??'Status unavailable';
  const explanation=!connected?'Reconnect to check the current attempt.':delayed?'Waiting for a fresh reply from the host.':
    explanations[run.phase]??'Reload to check the saved attempt.';
  const start=run.startedAt, end=run.terminal?.finishedAt;
  const elapsedEnd=pending&&current?now:end;
  const elapsed=validTime(start,now)&&validTime(elapsedEnd,now)&&elapsedEnd>=start
    ?formatDuration(elapsedEnd-start):'Unavailable';
  const activity=pending?run.phaseChangedAt:end;
  const count=current?stagesDone[run.phase]??null:null;
  const timing=finished&&current?'Complete':!current?'Unavailable until the host confirms the current state.':
    pending?'Unavailable until comparable work is measured.':'Unavailable for this attempt state.';
  const announcement=status+'. '+explanation+(count===null?'':' '+count+' of 3 stages complete.');
  return {status,explanation,count,announcement,rows:{
    elapsed,
    activity:validTime(activity,now)?formatClock(activity):'Unavailable',
    heartbeat:pending&&observed?formatClock(run.observedAt):'Unavailable',
    rate:finished&&current?'Unavailable. Stages measure different work.':timing,
    stepEta:timing,
    overallEta:timing,
    completion:finished&&current&&validTime(end,now)?'Completed at '+formatClock(end)+'.':timing,
  }};
}

const progressRows=[['Elapsed','elapsed'],['Latest activity','activity'],['Host heartbeat','heartbeat'],
  ['Measured rate','rate'],['Current-step ETA','stepEta'],['Overall ETA','overallEta'],['Projected local completion','completion']];

function renderProgress(container, model, taskId) {
  const status=container.querySelector('#qualified-status');
  if(status.textContent!==model.status)status.textContent=model.status;
  const reason=container.querySelector('#qualified-reason');
  if(reason.textContent!==model.explanation)reason.textContent=model.explanation;
  const meter=container.querySelector('#qualified-stage-meter');
  const counts=container.querySelector('#qualified-stage-counts');
  meter.hidden=model.count===null;
  if(model.count!==null) {
    meter.value=model.count;
    meter.setAttribute('aria-valuetext',model.count+' of 3 stages complete');
  }
  const countText=model.count===null?'Stage counts unavailable.':model.count+' of 3 stages complete. '+(3-model.count)+' remaining.';
  if(counts.textContent!==countText)counts.textContent=countText;
  for(const [,key] of progressRows) {
    const row=container.querySelector('#qualified-'+key);
    if(row.textContent!==model.rows[key])row.textContent=model.rows[key];
  }
  const announcement=taskId+'\n'+model.announcement;
  if(container.dataset.qualifiedAnnouncement!==announcement) {
    container.dataset.qualifiedAnnouncement=announcement;
    announce(model.announcement);
  }
}

function checkedPatchDetails(run, status) {
  const {affectedFiles = [], reproduction, protectedChecks} = run.patchReview ?? {};
  const decision = status === 'accepted' ? chip('Accepted','ok') :
    status === 'rejected' ? chip('Rejected') :
    run.reviewUnavailable ? chip('Unavailable','warn') : chip('Awaiting review','decision');
  return [
    kv([
      ['Affected files', affectedFiles.length
        ? h('span',{class:'row'},affectedFiles.map(name => h('code',null,name)))
        : 'Unavailable'],
      ['Base revision', h('code',null,run.baseRevision)],
      ['Patch SHA-256', h('code',null,run.patchSha256)],
    ]),
    h('h3',null,'Checks and decision'),
    kv([
      ['Host patch reproduction', reproduction === 'verified'
        ? chip('Verified on a disposable copy','ok') : chip('Unavailable','warn')],
      ['Protected fixture checks', protectedChecks
        ? chip(protectedChecks.passed+' of '+protectedChecks.total+' passed','ok') : chip('Unavailable','warn')],
      ['Repository checks', chip('Not run')],
      ['Your decision', decision],
    ]),
  ];
}

function applyControls(task, state, actions, busy) {
  const target = task.qualified.apply;
  if (!target) return null;
  if (target.state === 'applied') return h('div',{class:'stack',role:'status'},
    h('h3',null,'Applied to a local review branch'),
    kv([['Branch',h('code',null,target.branch)],['Commit',h('code',null,target.commit)]]));
  if (target.state === 'blocked') return h('p',{role:'status'},'The saved Apply record and review branch need inspection.');
  if (!['ready','prepared'].includes(target.state)) return null;
  const binding = {
    version:task.version, attemptId:task.attempts.at(-1).id, artifactHash:task.qualified.patchSha256,
    baseRevision:task.qualified.baseRevision, branch:target.branch, confirmed:true,
  };
  const prepared = target.state === 'prepared';
  const confirm = opener => confirmDialog({
    title:prepared?'Resume Apply to the local review branch?':'Apply to a local review branch?',
    opener,
    confirmLabel:prepared?'Finish Apply':'Create review branch',
    lines:[
      'Write the accepted patch to a new commit in this disposable repository. The base checkout stays unchanged.',
      kv([['Branch',h('code',null,binding.branch)],['Base revision',h('code',null,binding.baseRevision)],
        ['Patch SHA-256',h('code',null,binding.artifactHash)]]),
    ],
    holds:() => {
      const current = state.task, run = current?.qualified;
      return state.session.unlocked && !state.busy && state.connection === 'connected' &&
        current?.id === task.id && current.status === 'accepted' && current.version === binding.version &&
        current.attempts.at(-1)?.id === binding.attemptId && run?.patchSha256 === binding.artifactHash &&
        run.baseRevision === binding.baseRevision && run.apply?.branch === binding.branch && run.apply.state === target.state;
    },
    onInvalid:() => actions.setNotice('warn','The checked patch or destination changed. Review the current Apply details.'),
    onConfirm:() => actions.applyQualified(task.id,binding),
  });
  return h('div',{class:'stack'},
    prepared ? h('p',{role:'status'},'Apply was interrupted before the branch was created. Confirm again to finish the saved operation.') : null,
    button(prepared?'Resume Apply':'Apply to local review branch',{disabled:busy,onClick:event=>confirm(event.currentTarget)}));
}

export function renderQualifiedTask(container, {state,actions}) {
  const task = state.task, run = task.qualified;
  const busy = state.busy || state.connection !== 'connected' || state.needsReconcile;
  const connection=state.needsReconcile?'checking':state.connection;
  const send = (action, body) => actions.qualifiedAction(task.id, action, {requestId:run.requestId,...body});
  swap(container, stableKey(['qualified',task.id,task.version,task.status,run.phase,run.approval,run.patchSha256,
    run.patchReview,run.reviewUnavailable,run.apply,run.pairManaged,busy]), () => {
    const binding = {patchSha256:run.patchSha256};
    const headers = run.files.map(file => file.name);
    const confirmed = h('input',{type:'checkbox',disabled:busy});
    const start = button('Approve and run',{kind:'primary',disabled:true,onClick:()=>{
      if (confirmed.checked) send('start',{approval:run.approval,approved:true});
    }});
    confirmed.addEventListener('change',()=>{start.disabled=busy || !confirmed.checked;});
    const review = decision => send('review',{decision,...binding});
    const reviewHeld=busy || run.reviewUnavailable===true;
    return h('div',{class:'stack'},
      h('a',{class:'btn btn-quiet back',href:'#/work'},'All tasks'),
      h('div',{class:'page-head'},h('h1',null,task.title),h('p',null,'Fixed two-file local task')),
      panel('Scope and route',
        h('p',null,run.request),
        kv([['Files',headers.join(', ')],['Base revision',h('code',null,run.baseRevision)],
          ['Route',run.route],['Data destination','The isolated Windows test lane sends these files to the pinned local model.']]),
        disclosure('Inspect approved files and digests','qualified-snapshot',
          run.files.map(file=>h('section',null,h('h3',null,file.name),h('p',{class:'mono'},file.sha256),
            h('pre',{tabindex:'0','aria-label':file.name},file.source)))),
        run.pairManaged&&run.phase!=='completed'?h('a',{class:'btn btn-primary',href:'#/agents'},'Open Agents controls'):null,
        run.phase==='ready' && !run.pairManaged ? h('div',{class:'stack'},
          h('label',{class:'row'},confirmed,'I approve one attempt with this scope and local route.'),start) : null),
      panel('Attempt',
        h('p',{id:'qualified-status',class:'label'}),
        h('p',{id:'qualified-reason'}),
        run.reason ? h('p',null,run.reason) : null,
        h('progress',{id:'qualified-stage-meter',class:'run-progress-meter',max:3,'aria-label':'Run stages completed'}),
        h('p',{id:'qualified-stage-counts',class:'muted'}),
        kv(progressRows.map(([label,key])=>[label,h('span',{id:'qualified-'+key})])),
        live.has(run.phase) && !run.pairManaged ? button(run.phase==='stopping'?'Stop requested':'Stop this attempt',{
          kind:'danger',fid:'qualified-stop',disabled:busy || run.phase==='stopping',onClick:()=>send('stop',{generation:run.generation})}) : null),
      run.phase==='completed' ? panel('Review the checked patch',
        checkedPatchDetails(run,task.status),
        h('pre',{tabindex:'0','aria-label':'Checked multi-file patch'},run.patch),
        task.status==='review'?h('div',{class:'stack'},
          h('p',{class:'muted'},'Acceptance records your decision and enables a patch download.'),
          h('div',{class:'row'},
            button('Accept patch',{kind:'primary',disabled:reviewHeld,onClick:()=>review('accepted')}),
            button('Reject patch',{disabled:reviewHeld,onClick:()=>review('rejected')}))):
          task.status==='accepted'?h('div',{class:'stack'},
            button('Download checked patch',{disabled:busy,onClick:actions.downloadQualified}),
            applyControls(task,state,actions,busy)):null) : null,
      task.attempts.length ? h('a',{class:'btn btn-quiet',href:'#/usage'},'Find the run receipt in Usage') : null);
  });
  renderProgress(container,qualifiedProgress(run,Math.max(state.now,Date.now()),connection),task.id);
}
