import {h, swap, stableKey} from '../core/dom.js';
import {button, chip, confirmDialog, disclosure, kv, panel} from '../ui/primitives.js';

const phase = {
  ready:'Ready for approval', starting:'Starting isolated OpenCode', inference:'Waiting for local Qwen',
  checking:'Checking cleanup and the patch', stopping:'Stopping', stopped:'Worker stopped',
  held:'Recovery required', completed:'Checked patch available',
};
const live = new Set(['starting','inference','checking','stopping']);
const stagesDone = {ready:0,starting:0,inference:1,checking:2,completed:3};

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
  const busy = state.busy || state.connection !== 'connected';
  const send = (action, body) => actions.qualifiedAction(task.id, action, {requestId:run.requestId,...body});
  swap(container, stableKey(['qualified',task.id,task.version,task.status,run.phase,run.approval,run.patchSha256,
    run.patchReview,run.reviewUnavailable,run.apply,busy]), () => {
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
        run.phase==='ready' ? h('div',{class:'stack'},
          h('label',{class:'row'},confirmed,'I approve one attempt with this scope and local route.'),start) : null),
      panel('Attempt',
        h('p',{role:'status'},phase[run.phase] ?? 'Status unavailable'),
        run.reason ? h('p',null,run.reason) : null,
        Number.isInteger(stagesDone[run.phase]) ? h('div',{class:'stack'},
          h('progress',{value:stagesDone[run.phase],max:3,'aria-label':'Run stages completed'}),
          h('p',{class:'muted'},stagesDone[run.phase]+' of 3 stages complete. '+(3-stagesDone[run.phase])+' remaining.')) : null,
        h('p',{id:'qualified-timing',class:'muted'}),
        h('p',{id:'qualified-heartbeat',class:'muted'}),
        live.has(run.phase) ? button(run.phase==='stopping'?'Stop requested':'Stop this attempt',{
          kind:'danger',disabled:busy || run.phase==='stopping',onClick:()=>send('stop',{generation:run.generation})}) : null),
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
  const timing = container.querySelector('#qualified-timing');
  const heartbeat=container.querySelector('#qualified-heartbeat');
  const ended = run.terminal?.finishedAt;
  if (timing && Number.isSafeInteger(run.startedAt) && (live.has(run.phase)||Number.isSafeInteger(ended))) {
    const seconds = Math.max(0,Math.floor(((ended??state.now)-run.startedAt)/1000));
    timing.textContent = 'Elapsed '+seconds+' s.'+(live.has(run.phase)?' Finish time is unavailable until this stage reports measurable progress.':'');
  }
  if (heartbeat && live.has(run.phase) && Number.isSafeInteger(run.observedAt)) {
    const stale=state.now-run.observedAt>8000;
    const parts=[(stale?'Status delayed. Last host reply ':'Host replied at ')+new Date(run.observedAt).toLocaleTimeString()+'.'];
    if(Number.isSafeInteger(run.phaseChangedAt))parts.push('Current stage since '+new Date(run.phaseChangedAt).toLocaleTimeString()+'.');
    heartbeat.textContent=parts.join(' ');
  }
}
