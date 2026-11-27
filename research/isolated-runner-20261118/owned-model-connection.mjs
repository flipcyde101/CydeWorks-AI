import {spawn} from 'node:child_process';
import {connect} from 'node:net';
import {join} from 'node:path';

const launcherRoutes = new WeakSet();
export const isLauncherModelRoute = route => launcherRoutes.has(route);

const ownerQuery = [
  "$ErrorActionPreference='Stop'",
  // Load the networking provider before the model's first-byte timer starts.
  "$serverPort=[int]$env:CW_SERVER_PORT",
  "Get-NetTCPConnection -State Listen -LocalPort $serverPort -LocalAddress 127.0.0.1 -ErrorAction SilentlyContinue | Out-Null",
  "[Console]::Out.WriteLine('READY')",
  "[Console]::Out.Flush()",
  "$text=[Console]::In.ReadLine()",
  "if($text -notmatch '^[0-9]{1,5}$'){exit 7}",
  "try {$row=@(Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -LocalPort $serverPort -RemotePort ([int]$text))} catch {if ($_.CategoryInfo.Category -eq 'ObjectNotFound'){exit 6};exit 7}",
  "if($row.Count -eq 0){exit 6}",
  "if($row.Count -ne 1 -or $row[0].OwningProcess -ne [int]$env:CW_MODEL_PID){exit 4}",
  "$p=Get-Process -Id $row[0].OwningProcess",
  "if($p.StartTime.ToUniversalTime().Ticks.ToString() -ne $env:CW_MODEL_BIRTH -or $p.ProcessName -ne 'llama-server'){exit 5}",
].join('\n');

const reasons = new Map([[4,'owner-pid-mismatch'],[5,'owner-birth-or-name-mismatch'],[6,'owner-row-absent']]);

async function prepareWindowsPeer({model, signal}) {
  if (process.platform !== 'win32') throw Error('The owned endpoint requires Windows TCP ownership.');
  signal.throwIfAborted();
  const root = process.env.SystemRoot;
  const system32 = join(root, 'System32');
  const child = spawn(join(system32,'WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command',ownerQuery],
    {windowsHide:true,stdio:['pipe','pipe','ignore'],
      env:{SystemRoot:root, windir:root, PATH:system32, TEMP:process.env.TEMP,
        PSModulePath:join(system32,'WindowsPowerShell','v1.0','Modules'),
        CW_MODEL_PID:String(model.pid), CW_MODEL_BIRTH:model.birthTicks, CW_SERVER_PORT:String(model.port)}});
  const ready=Promise.withResolvers();
  const done=new Promise(resolve=>{
    child.once('error',()=>resolve(7));
    child.once('close',code=>resolve(code));
  });
  const close=()=>{
    if (child.exitCode===null && child.signalCode===null) child.kill();
  };
  signal.addEventListener('abort',close,{once:true});
  void done.then(()=>signal.removeEventListener('abort',close));
  // The helper's exit is authoritative if the pipe closes during cancellation.
  child.stdin.on('error',()=>{});
  let greeting='';
  child.stdout.setEncoding('ascii');
  child.stdout.on('data',chunk=>{
    if (chunk.length>8 || greeting.length+chunk.length>8) {
      ready.reject(Error('Unexpected inspector output.'));close();return;
    }
    greeting+=chunk;
    if (greeting==='READY\r\n' || greeting==='READY\n') ready.resolve();
  });
  try {
    await Promise.race([ready.promise,done.then(()=>{throw Error('Inspector exited before readiness.');})]);
    signal.throwIfAborted();
    return {close,async verify({localPort}){
      if (!Number.isInteger(localPort) || localPort<1 || localPort>65535) throw Error('Invalid connected socket.');
      child.stdin.end(String(localPort)+'\n');
      const code=await done;
      if (code!==0) throw Object.assign(Error('Connected peer identity check failed.'),{code});
    }};
  } catch(error) { close();throw error; }
}

// The launcher holds the original process and the pinned binary and model files.
// Only the established server-side four-tuple can authorize releasing HTTP bytes.
export function ownedModelRoute(model, {checkPeer, preparePeer=prepareWindowsPeer, signal}={}) {
  if (!model || !Number.isInteger(model.pid) || model.pid<1 ||
      !Number.isInteger(model.port) || model.port<1024 || model.port>65535 ||
      !/^[0-9]{17,19}$/.test(model.birthTicks) ||
      ![model.modelSha256,model.serverSha256,model.workerSha256].every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)))
    throw Error('Incomplete owned model identity.');
  const pinned = Object.freeze({...model});
  let evidence=Object.freeze({stage:'not-started',reason:null,elapsedMs:0});
  function connectUpstream(options, callback) {
    const started=performance.now();
    const report=(stage,reason=null)=>{
      evidence=Object.freeze({stage,reason,elapsedMs:Math.round(performance.now()-started)});
    };
    if ((options.hostname ?? options.host)!=='127.0.0.1' || Number(options.port)!==pinned.port) {
      report('failed','endpoint-mismatch');
      callback(Error('Endpoint differs from the owned model.'));
      return;
    }
    const lifetime=new AbortController();
    let inspector,socket,peerTimer,finished=false;
    const aborted=()=>settle(Error('Owned connection cancelled.'),'cancelled');
    const socketError=()=>settle(Error('Owned model socket failed.'),'socket-error');
    const socketClosed=()=>settle(Error('Owned model connection closed.'),'socket-closed');
    const deadline=setTimeout(()=>settle(Error('Model ownership check exceeded its deadline.'),'ownership-deadline'),18000);
    function settle(error,reason=null) {
      if (finished) return;
      finished=true;
      clearTimeout(deadline);clearTimeout(peerTimer);
      signal?.removeEventListener('abort',aborted);
      report(error?'failed':'verified',reason);
      if (error) { lifetime.abort();socket?.destroy(); }
      inspector?.close();
      socket?.off('close',socketClosed);
      callback(error,error?undefined:socket);
      if (!error) socket?.off('error',socketError);
    }
    async function open() {
      if (signal?.aborted) {aborted();return;}
      signal?.addEventListener('abort',aborted,{once:true});
      report('preparing-inspector');
      inspector=checkPeer ? {verify:checkPeer,close(){}} : await preparePeer({model:pinned,signal:lifetime.signal});
      if (finished) {inspector.close();return;}
      report('opening-socket');
      // The operator signal owns connection setup. Once attested, the broker owns this socket.
      socket=connect({host:'127.0.0.1',port:pinned.port,signal:lifetime.signal});
      socket.once('error',socketError);
      socket.once('close',socketClosed);
      socket.once('connect',async()=>{
        report('checking-owner');
        peerTimer=setTimeout(()=>settle(Error('Connected peer inspection timed out.'),'owner-query-timeout'),4300);
        try {
          await inspector.verify({model:pinned,localPort:socket.localPort,signal:lifetime.signal});
          if (finished) return;
          if (socket.destroyed || !socket.writable || socket.readableEnded) {socketClosed();return;}
          settle(null);
        } catch(error) {
          settle(Error('Connected socket ownership could not be verified.'),reasons.get(error?.code)??'owner-query-error');
        }
      });
    }
    void open().catch(()=>settle(Error('Windows model peer inspector was unavailable.'),'inspector-startup-failed'));
  }
  const route=Object.freeze({endpoint:'http://127.0.0.1:'+pinned.port, identity:pinned, connectUpstream,
    peerEvidence:()=>evidence});
  if (checkPeer===undefined && preparePeer===prepareWindowsPeer) launcherRoutes.add(route);
  return route;
}
