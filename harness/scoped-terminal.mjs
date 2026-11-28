import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';

const lines = {
  help:'Available fixture commands are help, status and check.',
  status:'The isolated fixture terminal is active.',
  checked:'The PTY round trip passed.',
  unsupported:'Choose help, status or check.',
};
const total=3;

// A private child pipe is the only bridge into the device. The scheduler and
// operator share that pipe at acknowledged boundaries.
export function createScopedTerminal(launch,{stepMs=5000}={}) {
  let child,emit,progress,timer,termination,finish,pending,ready=false,paused=false,closing=false;
  let completed=0;

  function close(error) {
    if(closing)return;
    closing=true;
    clearTimeout(timer);
    finish=error;
    child.stdin.end();
    termination=setTimeout(()=>child.kill(),2500);
    termination.unref();
  }

  function queue(line,kind) {
    if(closing||!ready||pending||!child.stdin.writable)return false;
    pending=kind;
    child.stdin.write(line+'\n');
    return true;
  }

  function advance() {
    if(paused||closing||!ready||pending)return;
    timer=setTimeout(()=>{
      if(!queue('check','step'))close(Error('The scoped terminal could not start the next check.'));
    },stepMs);
  }

  function receive(line) {
    if(closing)return;
    if(!ready && line==='ready') {
      ready=true;
      emit('The confined fixture terminal is ready.');
      progress(0,total);
      advance();
      return;
    }
    if(!pending||!Object.hasOwn(lines,line)||(pending==='step'&&line!=='checked'))
      return close(Error('The scoped terminal returned an invalid acknowledgement.'));
    const step=pending==='step';
    pending=null;
    if(step) {
      progress(++completed,total);
      emit('PTY check '+completed+' of '+total+' passed.');
      if(completed===total)close();
      else advance();
    } else emit(lines[line]);
  }

  return {
    pause() {
      if(!ready||closing||pending)return false;
      clearTimeout(timer);
      paused=true;
      return true;
    },
    resume() {
      if(!paused||closing||pending)return false;
      paused=false;
      advance();
      return true;
    },
    write(line) {
      return paused&&typeof line==='string'&&/^[\x20-\x7e]{1,96}$/.test(line)&&queue(line,'operator');
    },
    async run({signal,terminal,recordProgress}) {
      signal.throwIfAborted();
      if(child)throw Error('The scoped terminal was already started.');
      emit=terminal;progress=recordProgress;
      child=launch();
      const abort=()=>close(signal.reason);
      let buffer='';
      try {
        await new Promise((accept,reject)=>{
          child.stderr.resume();
          child.once('error',()=>reject(Error('The scoped terminal could not launch.')));
          child.stdin.on('error',()=>close(Error('The scoped terminal pipe closed.')));
          child.stdout.on('data',chunk=>{
            buffer+=chunk.toString('utf8');
            if(buffer.length>1024)return close(Error('The scoped terminal sent an oversized frame.'));
            const frames=buffer.split('\n');
            buffer=frames.pop();
            try { for(const frame of frames)receive(frame); }
            catch { close(Error('The scoped terminal observation could not be recorded.')); }
          });
          child.once('close',code=>{
            if(code!==0||buffer||!closing)return reject(Error('Scoped terminal exit is unconfirmed.'));
            if(finish)return reject(Object.assign(
              signal.aborted&&finish===signal.reason?Error('The scoped terminal process exited.'):finish,
              {name:finish.name,processExited:true}));
            if(completed!==total)return reject(Error('The scoped terminal did not finish all checks.'));
            accept();
          });
          signal.addEventListener('abort',abort,{once:true});
          if(signal.aborted)abort();
        });
      } finally {
        closing=true;
        clearTimeout(timer);
        clearTimeout(termination);
        signal.removeEventListener('abort',abort);
      }
    },
  };
}

const bwrapHash='e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71';
const python='/usr/bin/python3.12';
const libraries=['/usr/lib/x86_64-linux-gnu','/usr/lib64','/usr/lib/python3.12',python];

export function scopedTerminalFactory(env=process.env) {
  if(process.platform!=='win32'||env.BFE_UI!=='experience'||
      env.BFE_DEMO==='1'||env.BFE_STAGING_RUNNER==='qualified-qwen-two-file')
    throw Error('Use the qualified Dell disposable terminal profile.');
  const stateDir=env.BFE_SCOPED_TERMINAL_STATE;
  if(!/^D:\\Codex\\Projects\\_scratch\\cydeworks-pty-[a-f0-9]{12}$/i.test(stateDir??'')||
      realpathSync.native(stateDir).toLowerCase()!==stateDir.toLowerCase()||!lstatSync(stateDir).isDirectory())
    throw Error('Use a designated disposable terminal state directory.');
  const stateFiles=new Set(['workspace.sqlite','workspace.sqlite-shm','workspace.sqlite-wal',
    'workspace.sqlite.owner.sqlite','workspace.sqlite.owner.sqlite-journal']);
  for(const name of readdirSync(stateDir)) {
    const file=join(stateDir,name);
    const stat=lstatSync(file);
    if(!stateFiles.has(name)||!stat.isFile()||stat.nlink!==1||realpathSync.native(file).toLowerCase()!==file.toLowerCase())
      throw Error('Disposable terminal state contains an unexpected file.');
  }
  const bwrap=env.BFE_SCOPED_TERMINAL_BWRAP;
  if(!/^D:\\Codex\\Projects\\_scratch\\cydeworks-combined-[a-f0-9]{12}\\runner-bwrap$/i.test(bwrap??'')||
      realpathSync.native(bwrap).toLowerCase()!==bwrap.toLowerCase()||
      !lstatSync(bwrap).isFile()||lstatSync(bwrap).size!==72160)
    throw Error('The pinned terminal sandbox is unavailable.');
  const guest=readFileSync(new URL('./scoped-terminal.py',import.meta.url),'utf8');
  const create=()=>createScopedTerminal(()=>{
    if(createHash('sha256').update(readFileSync(bwrap)).digest('hex')!==bwrapHash)
      throw Error('The pinned terminal sandbox failed verification.');
    const linux='/mnt/d/'+bwrap.slice(3).replaceAll('\\','/');
    const args=['--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session','--clearenv',
      ...libraries.flatMap(path=>['--ro-bind',path,path]),'--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--dev','/dev','--proc','/proc','--size','16777216','--tmpfs','/work',
      '--size','16777216','--tmpfs','/tmp','--size','16777216','--tmpfs','/state',
      '--setenv','HOME','/state','--setenv','TMPDIR','/tmp','--setenv','PATH','/usr/bin','--chdir','/work',
      '--',python,'-I','-B','-c',guest,'isolated'];
    return spawn(resolve(process.env.SystemRoot,'System32','wsl.exe'),[
      '--distribution','Ubuntu-24.04','--user','nobody','--exec','/usr/bin/env','-i',linux,...args,
    ],{env:{SystemRoot:process.env.SystemRoot},windowsHide:true,stdio:['pipe','pipe','pipe']});
  });
  return {stateDir,create};
}
