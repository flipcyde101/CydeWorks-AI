import {h, swap, stableKey} from '../core/dom.js';
import {button, chip, disclosure, kv, panel} from '../ui/primitives.js';

const phase = {
  ready:'Ready for approval', starting:'Starting isolated OpenCode', inference:'Waiting for local Qwen',
  checking:'Checking cleanup and the patch', stopping:'Stopping', stopped:'Worker stopped',
  held:'Recovery required', completed:'Protected checks passed',
};
const live = new Set(['starting','inference','checking','stopping']);
const stagesDone = {ready:0,starting:0,inference:1,checking:2,completed:3};

export function renderQualifiedTask(container, {state,actions}) {
  const task = state.task, run = task.qualified;
  const busy = state.busy || state.connection !== 'connected';
  const send = (action, body) => actions.qualifiedAction(task.id, action, {requestId:run.requestId,...body});
  swap(container, stableKey(['qualified',task.version,run.phase,run.approval,run.patchSha256,busy]), () => {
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
        h('p',null,run.passedCases+' protected cases passed. The original files stayed unchanged.'),
        h('p',null,'Patch SHA-256 ',h('code',null,run.patchSha256)),
        h('pre',{tabindex:'0','aria-label':'Checked multi-file patch'},run.patch),
        task.status==='review'?h('div',{class:'row'},
          button('Accept patch',{kind:'primary',disabled:reviewHeld,onClick:()=>review('accepted')}),
          button('Reject patch',{disabled:reviewHeld,onClick:()=>review('rejected')})):
          h('div',{class:'row'},chip(task.status==='accepted'?'Accepted':'Rejected',task.status==='accepted'?'ok':'neutral'),
            task.status==='accepted'?button('Download checked patch',{disabled:busy,onClick:actions.downloadQualified}):null)) : null,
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
