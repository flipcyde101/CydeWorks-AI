import {execFile} from 'node:child_process';
import {connect} from 'node:net';
import {join} from 'node:path';
import {promisify} from 'node:util';

const runFile = promisify(execFile);
const launcherRoutes = new WeakSet();
export const isLauncherModelRoute = route => launcherRoutes.has(route);
const ownerQuery = [
  "$ErrorActionPreference='Stop'",
  "$row=@(Get-NetTCPConnection -State Established -LocalAddress 127.0.0.1 -RemoteAddress 127.0.0.1 -LocalPort ([int]$env:CW_SERVER_PORT) -RemotePort ([int]$env:CW_CLIENT_PORT))",
  "if($row.Count -ne 1 -or $row[0].OwningProcess -ne [int]$env:CW_MODEL_PID){exit 4}",
  "$p=Get-Process -Id $row[0].OwningProcess",
  "if($p.StartTime.ToUniversalTime().Ticks.ToString() -ne $env:CW_MODEL_BIRTH -or $p.ProcessName -ne 'llama-server'){exit 5}",
].join('\n');

async function checkWindowsPeer({model, localPort, signal}) {
  if (process.platform !== 'win32') throw Error('The owned endpoint requires Windows TCP ownership.');
  const root = process.env.SystemRoot;
  const system32 = join(root, 'System32');
  await runFile(join(system32,'WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command',ownerQuery],
    {timeout:7000, maxBuffer:2048, windowsHide:true, signal,
      env:{SystemRoot:root, windir:root, PATH:system32, TEMP:process.env.TEMP,
        PSModulePath:join(system32,'WindowsPowerShell','v1.0','Modules'),
        CW_MODEL_PID:String(model.pid), CW_MODEL_BIRTH:model.birthTicks,
        CW_SERVER_PORT:String(model.port), CW_CLIENT_PORT:String(localPort)}});
}

// The launcher owns the process handle and holds read handles on the binary and model.
// Node's HTTP agent receives the connected socket only after its server-side peer matches.
export function ownedModelRoute(model, {checkPeer=checkWindowsPeer, signal}={}) {
  if (!model || !Number.isInteger(model.pid) || model.pid<1 ||
      !Number.isInteger(model.port) || model.port<1024 || model.port>65535 ||
      !/^[0-9]{17,19}$/.test(model.birthTicks) ||
      ![model.modelSha256,model.serverSha256,model.workerSha256].every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)))
    throw Error('Incomplete owned model identity.');
  const pinned = Object.freeze({...model});
  function connectUpstream(options, callback) {
    if ((options.hostname ?? options.host)!=='127.0.0.1' || Number(options.port)!==pinned.port) {
      callback(Error('Endpoint differs from the owned model.'));
      return;
    }
    const socket = connect({host:'127.0.0.1',port:pinned.port,signal});
    let finished = false;
    const settle = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) socket.destroy();
      callback(error, error ? undefined : socket);
      socket.off('error',settle);
    };
    const timer = setTimeout(()=>settle(Error('Model ownership check exceeded its deadline.')),8500);
    socket.once('error',settle);
    socket.once('close',()=>settle(Error('Owned model connection closed.')));
    socket.once('connect',async () => {
      try {
        await checkPeer({model:pinned, localPort:socket.localPort, signal});
        signal?.throwIfAborted();
        if (socket.destroyed || !socket.writable) throw Error('Model socket closed during verification.');
        settle(null);
      } catch { settle(Error('Connected socket ownership could not be verified.')); }
    });
  }
  const route=Object.freeze({endpoint:'http://127.0.0.1:'+pinned.port, identity:pinned, connectUpstream});
  if (checkPeer === checkWindowsPeer) launcherRoutes.add(route);
  return route;
}
