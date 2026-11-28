import {spawn} from 'node:child_process';
import {createHmac,randomBytes} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {createNativeSubscriptionDispatch} from './native-subscription-dispatch.mjs';

const MAX_WRITE = 262_144;
const MAX_WRITTEN = 2_000_000;
const ENV_NAMES = new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','USERPROFILE','HOME',
  'APPDATA','LOCALAPPDATA','CODEX_HOME','LANG']);
const ARGS = ['-c','features.shell_tool=false','app-server','--listen','stdio://'];

function absolute(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    !value.includes('\0') && isAbsolute(value);
}

function processEnvironment(environment,tempDir) {
  const selected = {};
  for (const [key,value] of Object.entries(environment)) {
    const name = key.toUpperCase();
    if (ENV_NAMES.has(name) && typeof value === 'string') selected[name] = value;
  }
  selected.TEMP = tempDir;
  selected.TMP = tempDir;
  selected.TMPDIR = tempDir;
  return selected;
}

// No executable is started until an explicit probe, login, or run call.
// cwd and tempDir must be existing, approved absolute directories. codexPath is
// the absolute path to the owner's verified official Codex binary. The default
// matches the supported Windows installation location when LOCALAPPDATA exists.
export function createNativeSubscriptionHost({cwd,tempDir,codexPath,
  openLogin,clock=Date.now,operationTimeoutMs=60_000,teardownTimeoutMs=1500,
  spawnImpl=spawn,accountBindingKey,accountBindingContext}={}) {
  const defaultCodex = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA,'Programs','OpenAI','Codex','bin','codex.exe') : null;
  const executable = codexPath ?? defaultCodex;
  if (!absolute(cwd) || !absolute(tempDir) || !absolute(executable) || typeof spawnImpl !== 'function')
    throw new TypeError('Provide absolute Codex executable, working directory and temporary directory paths.');
  const env = processEnvironment(process.env,tempDir);
  // The workspace can supply its own persistent random key so an existing
  // policy can be revalidated after restart. Never expose this key or the
  // provider's account fields in a response or diagnostic.
  if (accountBindingKey !== undefined && (!Buffer.isBuffer(accountBindingKey) || accountBindingKey.length !== 32))
    throw new TypeError('Invalid account binding key.');
  if (accountBindingContext !== undefined && !absolute(accountBindingContext))
    throw new TypeError('Invalid account binding context.');
  const bindingKey = accountBindingKey ?? randomBytes(32);
  const settings = JSON.stringify({executable,cwd:accountBindingContext ?? cwd,tempDir,codexHome:env.CODEX_HOME ?? null});

  function bindAccount({account}) {
    if (account?.type !== 'chatgpt' || typeof account.email !== 'string' ||
        !account.email.trim() || account.email.length > 320) return null;
    return createHmac('sha256',bindingKey).update(JSON.stringify({
      type:'chatgpt',email:account.email,planType:account.planType ?? null,settings,
    })).digest('hex');
  }

  function startProcess({command,args,purpose}) {
    if (command !== 'codex' || !['probe','login','run'].includes(purpose) ||
        !Array.isArray(args) || args.length !== ARGS.length || args.some((arg,i)=>arg !== ARGS[i]))
      throw Error('Unsupported app-server launch request.');
    const child = spawnImpl(executable,ARGS,{cwd,env,windowsHide:true,shell:false,
      stdio:['pipe','pipe','ignore']});
    if (!child || typeof child.on !== 'function' || !child.stdin || !child.stdout ||
        typeof child.kill !== 'function') throw Error('Invalid process handle.');
    let exited = false, closed = false, sent = 0, stopping = null, resolveClosed;
    const closeReceipt = new Promise(resolve => { resolveClosed = resolve; });
    child.on('error',()=>{});
    child.stdin.on('error',()=>{});
    child.stdout.on('error',()=>{});
    child.on('exit',()=>{ exited = true; });
    child.on('close',()=>{ closed = true; resolveClosed(exited); });
    return {
      stdout:child.stdout,
      write(line) {
        const size = typeof line === 'string' ? Buffer.byteLength(line,'utf8') : Infinity;
        if (stopping || closed || size > MAX_WRITE || sent + size > MAX_WRITTEN)
          throw Error('App-server input unavailable or too large.');
        sent += size;
        // A full pipe is treated as an error. Do not accumulate unbounded data.
        if (!child.stdin.write(line,'utf8')) throw Error('App-server input is backpressured.');
      },
      stop() {
        if (stopping) return stopping;
        stopping = (async () => {
          try { child.stdin.destroy(); } catch { /* Exit still needs verification. */ }
          try { if (!exited && !closed) child.kill('SIGKILL'); } catch { /* Wait for close. */ }
          try { child.stdout.destroy(); } catch { /* Exit still needs verification. */ }
          // Only the exact child and its pipes are observed here. This is not a
          // claim that an independently spawned descendant has exited.
          return closeReceipt;
        })();
        return stopping;
      },
    };
  }

  return createNativeSubscriptionDispatch({startProcess,bindAccount,openLogin,cwd,clock,
    operationTimeoutMs,teardownTimeoutMs});
}
