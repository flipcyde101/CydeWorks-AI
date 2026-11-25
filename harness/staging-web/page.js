const el=id=>document.getElementById(id);
const phases={ready:['Ready for approval',0],starting:['Starting isolated OpenCode',1],inference:['Waiting for local Qwen',2],
  checking:['Verifying cleanup and the patch',3],stopping:['Stopping this attempt',1],completed:['Completed',4],
  stopped:['Stopped',0],held:['Held for recovery',0]};
let current=null,epoch=0,sequence=0,busy=null,polling=null,locked=false,lockPending=false;
const lockChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('cydeworks-workspace-lock-v1'):null;
if(lockChannel)lockChannel.onmessage=event=>{
  if(event.data==='locked' && (!locked || (el('key').disabled && !lockPending))){
    conceal();el('message').textContent='The shared workspace session ended.';
  }
};
function conceal(){
  epoch++;locked=true;current=null;busy=null;polling=null;
  el('task').hidden=true;el('lock').hidden=false;el('lock-now').hidden=true;el('consent').checked=false;
  for(const id of ['scope','route','phase','activity','timing','checks','patch','decision'])el(id).textContent='';
  el('result').hidden=true;el('stop').hidden=true;el('run').disabled=true;
}
async function api(path,body){
  const stamp=epoch;
  const options=body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)};
  const response=await fetch(path,{...options,signal:AbortSignal.timeout(8000)});
  if(response.status===401){
    if(stamp===epoch && !locked)conceal();
    throw Object.assign(Error('Unlock this workspace to continue.'),{status:401});
  }
  const data=await response.json();
  if(!response.ok)throw Error(data.error??'The workspace did not accept that action.');
  return data;
}
function show(data){
  if(current?.approval!==data.approval)el('consent').checked=false;
  current=data;el('lock').hidden=true;el('lock-now').hidden=false;el('task').hidden=false;el('route').textContent=data.route;
  el('scope').textContent=[data.request,'Base '+data.baseRevision,'Model SHA-256 '+data.modelSha256,
    ...data.files.map(f=>f.name+'  '+f.sha256+'\n'+f.source)].join('\n\n');
  const [name,count]=phases[data.phase];
  if(el('phase').textContent!==name)el('phase').textContent=name;
  el('progress').hidden=['stopping','stopped','held'].includes(data.phase);
  el('progress').value=count;
  el('approval').hidden=data.phase!=='ready';el('run').disabled=!!busy||!el('consent').checked;
  el('stop').hidden=!['starting','inference','checking','stopping'].includes(data.phase);
  el('stop').disabled=!!busy||data.phase==='stopping';
  el('activity').textContent=data.reason??(['ready','completed'].includes(data.phase)?'':count+' of 4 stages reached. The server last responded at '+new Date().toLocaleTimeString()+'.');
  const stopAt=data.terminal?.finishedAt;
  const activePhase=['starting','inference','checking','stopping'].includes(data.phase);
  el('timing').textContent=data.startedAt&&(activePhase||Number.isSafeInteger(stopAt))?
    'Elapsed '+Math.max(0,Math.floor(((stopAt??Date.now())-data.startedAt)/1000))+' s.'+
      (activePhase?' Completion time is unavailable while the isolated worker is active.':''):'';
  const done=data.phase==='completed';el('result').hidden=!done;
  el('checks').textContent=done?data.passedCases+' protected checks passed. Original files unchanged. Patch SHA-256 '+data.patchSha256:'';
  el('patch').textContent=done?data.patch:'';
  const decide=done&&!data.decision&&!data.reviewUnavailable;
  el('accept').hidden=!decide;el('reject').hidden=!decide;
  el('accept').disabled=!!busy;el('reject').disabled=!!busy;
  el('save').hidden=!done||data.decision!=='accepted';
  el('decision').textContent=data.decision==='accepted'?'Accepted.':data.decision==='rejected'?'Rejected.':'';
}
async function refresh(){
  if(polling||busy||locked)return;
  const read={};polling=read;
  const stamp=epoch,order=++sequence;
  try{const value=await api('/api/staging/two-file');if(stamp===epoch && order===sequence){show(value);el('message').textContent='';}}
  catch(e){if(stamp===epoch || (e.status===401 && locked && !lockPending))el('message').textContent=e.message;}
  finally{if(polling===read)polling=null;}
}
async function act(action,decision){
  if(busy||!current)return;
  const data=current,stamp=epoch,actionToken={};++sequence;busy=actionToken;
  const body=action==='start'?{requestId:data.requestId,approved:el('consent').checked,approval:data.approval}:
    action==='review'?{requestId:data.requestId,patchSha256:data.patchSha256,decision}:
    {requestId:data.requestId,generation:data.generation};
  el('consent').checked=false;el('run').disabled=true;el('stop').disabled=true;
  el('accept').disabled=true;el('reject').disabled=true;
  try{const value=await api('/api/staging/two-file/'+action,body);if(stamp===epoch){show(value);el('message').textContent='';}}
  catch(e){if(stamp===epoch)el('message').textContent=e.message;}
  finally{if(busy===actionToken){busy=null;if(current)show(current);}}
}
el('key').onchange=async event=>{
  const selected=event.target.files[0];event.target.value='';
  if(!selected||selected.size>256||lockPending)return;
  const stamp=epoch;
  el('key').disabled=true;
  try {
    const key=(await selected.text()).trim();
    if(stamp!==epoch)return;
    await api('/api/session',{key});
    if(stamp!==epoch)return;
    locked=false;
    await refresh();
  } catch(e){if(stamp===epoch)el('message').textContent=e.message;}
  finally{if(stamp===epoch||!lockPending)el('key').disabled=false;}
};
el('consent').onchange=()=>{el('run').disabled=!!busy||!el('consent').checked;};
el('lock-now').onclick=async()=>{
  conceal();
  const stamp=epoch;
  lockPending=true;
  el('key').disabled=true;
  el('message').textContent='This view is locked. Waiting for the workspace to confirm Lock.';
  try {
    await api('/api/session/lock',{});
    lockChannel?.postMessage('locked');
    if(stamp===epoch)el('message').textContent='Workspace locked. Approved work can continue.';
  } catch(e) {
    if(stamp===epoch)el('message').textContent=e.status===401?'The workspace session had already ended.':
      'This view is locked. The server could not confirm that other views locked.';
  } finally {
    lockPending=false;
    el('key').disabled=false;
    if(stamp===epoch)el('key').focus?.();
  }
};
el('run').onclick=()=>act('start');el('stop').onclick=()=>act('stop');
el('accept').onclick=()=>act('review','accepted');el('reject').onclick=()=>act('review','rejected');
el('save').onclick=async()=>{
  if(current?.phase!=='completed' || current.decision!=='accepted' || el('save').disabled)return;
  const {requestId,patchSha256}=current,stamp=epoch;
  el('save').disabled=true;
  try {
    const response=await fetch('/api/staging/two-file/download',{method:'POST',cache:'no-store',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId,patchSha256})});
    if(response.status===401){
      if(stamp===epoch)conceal();
      throw Object.assign(Error('Unlock this workspace to download the patch.'),{status:401});
    }
    if(!response.ok)throw Error('The server could not authorize this checked patch.');
    const bytes=await response.arrayBuffer();
    const calculated=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
    if(calculated!==patchSha256)throw Error('The downloaded file differs from the checked patch.');
    if(stamp!==epoch || current?.requestId!==requestId)return;
    const url=URL.createObjectURL(new Blob([bytes],{type:'text/x-diff;charset=utf-8'}));
    const anchor=document.createElement('a');anchor.href=url;anchor.download='measurement-limits.patch';anchor.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  } catch(e){if(stamp===epoch || (e.status===401 && locked && !lockPending))el('message').textContent=e.message;}
  finally{el('save').disabled=false;}
};
let lastActivityReport=0;
function reportActivity(event){
  if(!event.isTrusted || event.repeat || locked || !current || Date.now()-lastActivityReport<15000)return;
  lastActivityReport=Date.now();
  void api('/api/session/activity',{}).catch(()=>{});
}
document.addEventListener('pointerdown',reportActivity,{passive:true});
document.addEventListener('keydown',reportActivity);

await refresh();setInterval(()=>{if(!document.hidden && current)void refresh();},1400);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
