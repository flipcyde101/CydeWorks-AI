import {h, swap, stableKey} from '../core/dom.js';
import {button, chip, notice, panel, planned, kv} from '../ui/primitives.js';
import {SWARM_SAMPLE} from '../demo/fixtures.js';

const STATUS = {succeeded: ['Done', 'ok', '✓'], running: ['Working', 'active', '▸'], blocked: ['Blocked', 'warn', '!'], pending: ['Waiting', 'neutral', '○']};
const ROLE = {planner: 'Planner', builder: 'Builder', reviewer: 'Reviewer', researcher: 'Researcher', human: 'You'};

const pairState = {
  draft:'Review and approve the plan', 'needs-approval':'Review and approve the plan again',
  approved:'Ready to start the builder', running:'Agent work in progress', stopping:'Waiting for Stop evidence',
  stopped:'Stopped', 'needs-attention':'An agent failed. Review the recorded outcome.',
  'needs-recovery':'An interrupted step needs recovery. Further work is held.',
  completed:'Ready for your patch review',
};
const pairNodeState={pending:'Waiting',running:'Working',succeeded:'Completed',failed:'Failed',unknown:'Needs recovery',stopped:'Stopped'};
const activityLabels={'plan.created':'Plan saved','plan.approved':'Plan approved','node.claimed':'Step started',
  'approval.expired':'Approval expired','node.stop-requested':'Stop requested','plan.stopped':'Plan stopped'};
const timeLabel=value=>Number.isFinite(value)?new Date(value).toLocaleTimeString():null;

function renderPair(main,{state,actions},pair) {
  const busy=state.busy||state.connection!=='connected'||state.needsReconcile;
  const [,reviewer]=pair.nodes;
  const running=pair.nodes.find(node=>node.status==='running');
  const completed=pair.nodes.filter(node=>node.status==='succeeded').length;
  const next=completed===0?'builder':'reviewer';
  const label=pair.status==='running'&&!running?'Builder finished. Start the reviewer when ready.':
    pair.status==='approved'?'Ready to start the '+next:pairState[pair.status];
  const approve=['draft','needs-approval'].includes(pair.status);
  const canRun=['approved','running'].includes(pair.status)&&!running;
  const canStop=['approved','running','needs-approval'].includes(pair.status);
  const binding={id:pair.id,version:pair.version,planHash:pair.planHash,scopeHash:pair.scopeHash};
  swap(main,stableKey(['staged-pair',pair.id,pair.version,busy]),()=>{
    const checkbox=h('input',{type:'checkbox',disabled:busy,dataset:{fid:'pair-confirm'}});
    const approveButton=button('Approve this plan',{kind:'primary',fid:'pair-approve',disabled:true,onClick:()=>{
      if(checkbox.checked)actions.stagedPairAction('approve',{...binding,confirm:true});
    }});
    checkbox.addEventListener('change',()=>{approveButton.disabled=busy||!checkbox.checked;});
    return h('div',{class:'page'},
      h('div',{class:'page-head'},h('h1',null,'Agents'),h('p',null,'Run one builder and one read-only reviewer on the fixed local task.')),
      panel('Scope and route',
        kv([['Route','OpenCode on this computer, using the pinned Qwen3 4B model'],
          ['Builder request',pair.plan.nodes[0].request],['Builder files',pair.plan.nodes[0].writes.join(', ')],
          ['Reviewer access','Checked patch only. Read-only.'],['Worker limit','One at a time.']]),
        approve?h('div',{class:'stack'},h('label',{class:'row'},checkbox,'I approve both steps for this exact source and local model.'),approveButton):null),
      panel('Agent progress',h('p',null,label),
        h('progress',{value:completed,max:2,'aria-label':'Agent steps completed',class:'run-progress-meter'}),
        h('p',null,completed+' of 2 steps completed. '+(2-completed)+' remaining.'),
        h('ol',{class:'stack','aria-label':'Agent steps'},pair.nodes.map((node,index)=>h('li',{class:'row'},
          h('strong',null,index===0?'Builder':'Reviewer'),chip(pairNodeState[node.status],node.status==='succeeded'?'ok':node.status==='unknown'||node.status==='failed'?'warn':'neutral')))),
        kv([['Elapsed',h('span',{id:'pair-elapsed'})],['Latest activity',h('span',{id:'pair-activity'})],
          ['Host heartbeat',h('span',{id:'pair-heartbeat'})],['Measured rate','Unavailable. The two steps do different work.'],
          ['Current-step ETA',h('span',{id:'pair-step-eta'})],['Overall ETA',h('span',{id:'pair-eta'})],
          ['Projected local completion',h('span',{id:'pair-completion'})]]),
        h('div',{class:'row'},
          canRun?button('Start '+next,{kind:'primary',fid:'pair-run',disabled:busy,onClick:()=>actions.stagedPairAction('run',binding)}):null,
          canStop?button(running?'Stop '+(running.id===reviewer.id?'reviewer':'builder'):'Stop this plan',{
            kind:'danger',fid:'pair-stop',disabled:busy,onClick:()=>actions.stagedPairAction('stop',binding)}):null,
          pair.status==='completed'?h('a',{class:'btn btn-primary',href:'#/task/'+pair.plan.parentTaskId,dataset:{fid:'pair-owner-review'}},'Review the checked patch'):null)));
  });
  const mark=(id,value)=>{const node=main.querySelector('#pair-'+id);if(node&&node.textContent!==value)node.textContent=value;};
  const end=pair.activity?.finishedAt??pair.activity?.observedAt;
  const elapsed=Number.isFinite(end)&&Number.isFinite(pair.activity?.startedAt)?Math.max(0,Math.floor((end-pair.activity.startedAt)/1000)):null;
  mark('elapsed',elapsed===null?'Waiting for a worker start.':elapsed+' s');
  const eventTime=timeLabel(pair.activity?.at);
  mark('activity',eventTime?(activityLabels[pair.activity.event]??'Worker status recorded')+' at '+eventTime:'No activity timestamp available.');
  const sample=timeLabel(pair.activity?.observedAt);
  mark('heartbeat',sample?(state.connection==='connected'?'Last checked at ':'Connection interrupted. Last checked at ')+sample:'Waiting for a status check.');
  const eta=state.connection!=='connected'?'Unavailable until a fresh host reply.':running?'Unavailable until comparable work is measured.':
    pair.status==='completed'?'Both steps finished.':pair.status==='stopped'?'The plan stopped.':
      ['needs-recovery','needs-attention'].includes(pair.status)?'Unavailable pending review.':'The next step waits for you.';
  mark('step-eta',eta);
  mark('eta',eta);
  mark('completion',pair.status==='completed'&&timeLabel(pair.activity?.finishedAt)?'Completed at '+timeLabel(pair.activity.finishedAt):eta);
}

export function renderAgents(main,ctx) {
  if(ctx.state.cache.agents)return renderPair(main,ctx,ctx.state.cache.agents);
  swap(main, 'agents', () => h('div', {class: 'page'},
    h('div', {class: 'page-head'}, h('div', {class: 'row'}, h('h1', null, 'Agents'), planned()),
      h('p', null, 'A design for splitting one approved piece of work across several agents, with a reviewer and you at the end.')),
    notice('planned', h('p', null, h('strong', null, 'Design preview. No agents are running. '),
      'The cards below are a fixed illustration. They are not connected to any worker, they do not update, and nothing was produced by them. A plan validator and coordinator exist in source and pass synthetic tests, but they are not connected to real routes.')),
    panel([h('h2', null, 'Example plan'), chip('Illustration only', 'warn')],
      h('ol', {class: 'stack', 'aria-label': 'Example plan steps'}, SWARM_SAMPLE.nodes.map((node, index) => {
        const [label, tone, symbol] = STATUS[node.status];
        return h('li', {class: 'panel'},
          h('div', {class: 'panel-head'}, h('h3', null, (index + 1) + '. ' + node.title), h('div', {class: 'row'}, chip(ROLE[node.role]), chip(label, tone, symbol))),
          kv([['Assigned to', node.owner], ['Depends on', node.dependsOn.length ? node.dependsOn.map(id => SWARM_SAMPLE.nodes.find(item => item.id === id).title).join('; ') : 'Nothing'],
            ['Owns files', node.writes.length ? node.writes.join(', ') : 'None. Read-only step.'], node.blockedBy ? ['Blocked because', node.blockedBy] : null]));
      }))),
    panel('What the design guarantees',
      kv([['Ownership', 'Each file is owned by one step at a time. Two steps that touch the same file must be ordered by a dependency.'],
        ['Approval', 'You approve the whole plan against one source snapshot. ' + SWARM_SAMPLE.approval.ttl + '. A changed plan or snapshot needs a new approval.'],
        ['Resource limit', 'At most ' + SWARM_SAMPLE.maxConcurrent + ' agents work at once in this example. The limit is part of what you approve.'],
        ['Blocked work', 'A failed or unknown step stops the steps that depend on it. Nothing is retried until you review it.'],
        ['Review', 'A reviewer agent reads the results first. Its opinion is a model claim, not acceptance. You still decide.'],
        ['Needs you', 'One alert per plan, listing every step that waits on you.']])),
    panel('What has to exist first',
      h('ul', {class: 'stack'}, ['A qualified model route. None has passed the coding check yet.', 'OS-level confinement before any agent may write files or run commands.',
        'The coordinator connected to real workers, with live tests of stop, interruption and recovery.', 'Per-agent receipts so cost and time are attributable.']
        .map(item => h('li', {class: 'row'}, chip('Not yet', 'neutral', '○'), h('span', {class: 'grow'}, item)))))));
}
