import {randomUUID} from 'node:crypto';

const deny=message=>{throw Object.assign(Error(message),{status:409});};
const invalid=message=>{throw Object.assign(Error(message),{status:400});};
const historyLimit=150;

export function appendTerminalLine(lines, at, message) {
  if(typeof message!=='string'||!message||message.length>512||/[\x00-\x1f\x7f]/.test(message)||
      lines.at(-1)?.message===message) return false;
  lines.push({at,message,seq:(lines.at(-1)?.seq??0)+1});
  if(lines.length>historyLimit)lines.shift();
  return true;
}

export function terminalReplay(attempt, after=0) {
  if(!Number.isSafeInteger(after)||after<0)invalid('Choose a nonnegative terminal cursor.');
  const lines=Array.isArray(attempt.terminal)?attempt.terminal.slice(-historyLimit):[];
  const first=lines[0]?.seq;
  const sequenced=Number.isSafeInteger(first)&&first>0&&lines.every((line,index)=>line?.seq===first+index);
  const cursor=sequenced?lines.at(-1).seq:null;
  if(after>0&&(cursor===null||after>cursor))deny('The terminal cursor is unavailable for this attempt.');
  const history=!lines.length?'unavailable':!sequenced?'legacy':first>after+1?'truncated':'retained';
  return {attemptId:attempt.id,cursor,history,entries:sequenced?lines.filter(line=>line.seq>after):lines};
}

// The host can attach a scoped relay to this per-attempt lease.
// Observer snapshots exclude the bearer token and its clocks.
export function createTerminalControl(attemptId,{
  timeout=15000,monotonic=()=>performance.now(),wall=()=>Date.now(),token=randomUUID,relay,
}={}) {
  if(typeof attemptId!=='string'||!attemptId||!Number.isSafeInteger(timeout)||timeout<=0)
    throw Error('Invalid terminal control configuration.');
  if(relay!=null&&!['pause','write','resume'].every(name=>typeof relay[name]==='function'))
    throw Error('Invalid scoped relay.');
  let lease,generation=0,closed=false,paused=false,lastMono,lastWall;
  function revoke() {if(lease){lease=undefined;generation++;}}
  function sample() {
    const mono=monotonic(),real=wall();
    const reliable=Number.isFinite(mono)&&Number.isFinite(real)&&
      (lastMono===undefined||mono>=lastMono)&&(lastWall===undefined||real>=lastWall);
    lastMono=Number.isFinite(mono)?mono:undefined;
    lastWall=Number.isFinite(real)?real:undefined;
    if(lease&&(!reliable||mono>=lease.monoEnd||real>=lease.wallEnd))revoke();
    return {mono,real,reliable};
  }
  function snapshot() {
    sample();
    return {attemptId,generation,owner:lease?'Operator':'None',closed,
      ...(relay?{inputMode:'scoped',paused}:{}),
    };
  }
  return {
    snapshot,
    revoke(){revoke();},
    close(){closed=true;revoke();},
    command(data) {
      const clock=sample();
      if(!clock.reliable)deny('The control clock changed. Refresh before taking control again.');
      if(closed)deny('This terminal is stopping or finished.');
      if(data?.attemptId!==attemptId)deny('The terminal attempt changed. Refresh and review the current run.');
      if(!Number.isSafeInteger(data.generation)||data.generation!==generation)
        deny('Terminal ownership changed. Refresh before taking another action.');
      if(data.command==='take') {
        if(lease&&data.confirm!==true)deny('Another view controls this terminal. Confirm takeover after refreshing.');
        if(relay&&!paused) {
          if(relay.pause()!==true)deny('Wait for a terminal boundary before taking control.');
          paused=true;
        }
        const transferred=!!lease;
        lease={id:token(),monoEnd:clock.mono+timeout,wallEnd:clock.real+timeout};
        generation++;
        return {response:{lease:lease.id,attemptId,generation},
          message:transferred?'Operator transferred control to this view.':'Operator took control.'};
      }
      if(data.command==='resume') {
        if(!relay||!paused||lease||data.confirm!==true)deny('Release terminal control and confirm Resume.');
        if(relay.resume()!==true)deny('The scoped worker could not resume.');
        paused=false;generation++;
        return {response:{accepted:true},message:'Operator resumed the scoped worker.'};
      }
      if(!lease||typeof data.lease!=='string'||data.lease!==lease.id)
        deny('Terminal control expired or belongs to another view.');
      if(data.command==='input') {
        if(!relay||!paused)deny('This attempt has no scoped terminal input.');
        if(typeof data.input!=='string'||!/^[\x20-\x7e]{1,96}$/.test(data.input))
          invalid('Enter one line of up to 96 printable characters.');
        if(relay.write(data.input)!==true)deny('The scoped terminal is unavailable or busy.');
        return {response:{queued:true}};
      }
      if(data.command==='heartbeat') {
        lease.monoEnd=clock.mono+timeout;lease.wallEnd=clock.real+timeout;
        return {response:{accepted:true}};
      }
      if(data.command==='release'||data.command==='detach') {
        revoke();
        return {response:{accepted:true},message:relay
          ?'Operator left control. The scoped worker is paused.'
          :data.command==='release'
          ?'Operator released control.':'Operator detached. OpenCode continues.'};
      }
      if(data.command==='status')return {response:{accepted:true},message:relay?'Scoped terminal is active.':'OpenCode is running.'};
      if(data.command==='stop'&&data.confirm===true) {
        closed=true;revoke();
        return {response:{accepted:true},message:'Operator requested Stop.',stop:true};
      }
      throw Object.assign(Error('Choose a supported terminal control.'),{status:400});
    },
  };
}
