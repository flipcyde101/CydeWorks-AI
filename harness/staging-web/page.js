const el=id=>document.getElementById(id);
const phases={ready:['Ready for approval',0],starting:['Starting isolated OpenCode',1],inference:['Waiting for local Qwen',2],
  checking:['Verifying cleanup and the patch',3],stopping:['Stopping this attempt',1],completed:['Completed',4],
  stopped:['Stopped',0],held:['Held for recovery',0]};
let current=null,epoch=0,sequence=0,busy=false,polling=false;
function conceal(){
  epoch++;current=null;el('task').hidden=true;el('lock').hidden=false;el('lock-now').hidden=true;el('consent').checked=false;
  for(const id of ['scope','route','phase','activity','timing','checks','patch'])el(id).textContent='';
  el('result').hidden=true;el('stop').hidden=true;el('run').disabled=true;
}
async function api(path,body){
  const response=await fetch(path,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(response.status===401){conceal();throw Error('Unlock this workspace to continue.');}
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
  el('phase').textContent=name;el('progress').value=count;
  el('approval').hidden=data.phase!=='ready';el('run').disabled=busy||!el('consent').checked;
  el('stop').hidden=!['starting','inference','checking','stopping'].includes(data.phase);
  el('stop').disabled=busy||data.phase==='stopping';
  el('activity').textContent=data.reason??(['ready','completed'].includes(data.phase)?'':count+' of 4 stages reached. The server last responded at '+new Date().toLocaleTimeString()+'.');
  el('timing').textContent=data.startedAt?'Elapsed '+Math.max(0,Math.floor((Date.now()-data.startedAt)/1000))+' s. Completion time is unknown while the local worker is active.':'';
  const done=data.phase==='completed';el('result').hidden=!done;
  el('checks').textContent=done?data.passedCases+' protected checks passed. Original files unchanged. Patch SHA-256 '+data.patchSha256:'';
  el('patch').textContent=done?data.patch:'';
}
async function refresh(){
  if(polling||busy)return;polling=true;
  const stamp=epoch,order=++sequence;
  try{const value=await api('/api/staging/two-file');if(stamp===epoch && order===sequence){show(value);el('message').textContent='';}}
  catch(e){if(stamp===epoch || !current)el('message').textContent=e.message;}
  finally{polling=false;}
}
async function act(action){
  if(busy||!current)return;
  const data=current,stamp=epoch;++sequence;busy=true;
  const body=action==='start'?{requestId:data.requestId,approved:el('consent').checked,approval:data.approval}:
    {requestId:data.requestId,generation:data.generation};
  el('consent').checked=false;el('run').disabled=true;el('stop').disabled=true;
  try{const value=await api('/api/staging/two-file/'+action,body);if(stamp===epoch){show(value);el('message').textContent='';}}
  catch(e){el('message').textContent=e.message;}
  finally{busy=false;if(current)show(current);}
}
el('key').onchange=async event=>{
  const selected=event.target.files[0];event.target.value='';if(!selected||selected.size>256)return;
  try{await api('/api/session',{key:(await selected.text()).trim()});el('lock').hidden=true;await refresh();}
  catch(e){el('message').textContent=e.message;}
};
el('consent').onchange=()=>{el('run').disabled=busy||!el('consent').checked;};
el('lock-now').onclick=async()=>{
  try{await api('/api/session/lock',{});conceal();el('message').textContent='Workspace locked.';}
  catch(e){el('message').textContent=e.message;}
};
el('run').onclick=()=>act('start');el('stop').onclick=()=>act('stop');
el('save').onclick=async()=>{
  if(current?.phase!=='completed' || el('save').disabled)return;
  const {requestId,patchSha256}=current,stamp=epoch;
  el('save').disabled=true;
  try {
    const response=await fetch('/api/staging/two-file/download',{method:'POST',cache:'no-store',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId,patchSha256})});
    if(response.status===401){conceal();throw Error('Unlock this workspace to download the patch.');}
    if(!response.ok)throw Error('The server could not verify the checked patch.');
    const bytes=await response.arrayBuffer();
    const calculated=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
    if(calculated!==patchSha256)throw Error('The downloaded file differs from the checked patch.');
    if(stamp!==epoch || current?.requestId!==requestId)return;
    const url=URL.createObjectURL(new Blob([bytes],{type:'text/x-diff;charset=utf-8'}));
    const anchor=document.createElement('a');anchor.href=url;anchor.download='measurement-limits.patch';anchor.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  } catch(e){el('message').textContent=e.message;}
  finally{el('save').disabled=false;}
};
await refresh();setInterval(()=>{if(!document.hidden && current)void refresh();},1400);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});
