import assert from 'node:assert/strict';
import cp from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import net from 'node:net';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {ownedModelRoute} from './owned-model-connection.mjs';

const turn=()=>new Promise(resolve=>setImmediate(resolve));

test('Windows inspector protocol waits for its full greeting, checks the connected port and cleans up its own helper',async t=>{
  const platform=Object.getOwnPropertyDescriptor(process,'platform'),root=process.env.SystemRoot;
  const originalSpawn=cp.spawn,originalConnect=net.connect;
  t.after(()=>{
    Object.defineProperty(process,'platform',platform);
    if(root===undefined)delete process.env.SystemRoot;else process.env.SystemRoot=root;
    cp.spawn=originalSpawn;net.connect=originalConnect;syncBuiltinESMExports();
  });
  Object.defineProperty(process,'platform',{...platform,value:'win32'});
  process.env.SystemRoot='C:/Windows';
  async function scenario({parts,port=32123,result=0,abort=false}) {
    let sockets=0,kills=0,hidden,helper,consumed='';
    cp.spawn=(file,args,options)=>{
      assert.match(file,/powershell\.exe$/i);hidden=options.windowsHide;
      helper=new EventEmitter();
      Object.assign(helper,{stdout:new PassThrough(),stdin:new PassThrough(),exitCode:null,signalCode:null});
      helper.kill=()=>{
        kills++;
        if(helper.exitCode!==null || helper.signalCode!==null)return false;
        helper.signalCode='SIGTERM';setImmediate(()=>helper.emit('close',null));return true;
      };
      helper.stdin.on('data',chunk=>{consumed+=chunk.toString();});
      helper.stdin.once('end',()=>{
        helper.exitCode=result;helper.emit('close',result);
      });
      return helper;
    };
    net.connect=()=>{
      sockets++;const socket=new EventEmitter();
      Object.assign(socket,{localPort:port,writable:true,destroyed:false,readableEnded:false});
      socket.destroy=()=>{socket.destroyed=true;};
      setImmediate(()=>socket.emit('connect'));return socket;
    };
    syncBuiltinESMExports();
    const controller=new AbortController(),model={pid:5,port:23456,birthTicks:'638000000000000000',
      modelSha256:'a'.repeat(64),serverSha256:'b'.repeat(64),workerSha256:'c'.repeat(64)};
    const route=ownedModelRoute(model,{signal:controller.signal});
    const done=new Promise(resolve=>route.connectUpstream({host:'127.0.0.1',port:model.port},(error,socket)=>resolve({error,socket})));
    for(let i=0;i<parts.length;i++){
      assert.equal(sockets,0,'The inspector opened TCP before the complete readiness line.');
      helper.stdout.write(parts[i]);await turn();
    }
    if(abort)controller.abort();
    const outcome=await done;
    assert.equal(hidden,true);
    return {...outcome,kills,sockets,consumed,peer:route.peerEvidence()};
  }
  for(const parts of [['R','EAD','Y\r','\n'],['RE','ADY\n']]){
    const ok=await scenario({parts});assert.equal(ok.error,null);assert.equal(ok.kills,0);
    assert.equal(ok.sockets,1);assert.equal(ok.consumed,'32123\n');assert.equal(ok.peer.stage,'verified');
  }
  for(const port of [1,65535])assert.equal((await scenario({parts:['READY\n'],port})).error,null);
  for(const port of [0,-1,65536,'32123',undefined]){
    const bad=await scenario({parts:['READY\n'],port:port===undefined?NaN:port});
    assert.ok(bad.error);assert.equal(bad.consumed,'');assert.equal(bad.peer.reason,'owner-query-error');
  }
  for(const parts of [['BADSTART!'],['BAD','START!']]){
    const rejected=await scenario({parts});assert.ok(rejected.error);assert.equal(rejected.sockets,0);
    assert.equal(rejected.consumed,'');assert.ok(rejected.kills>=1);
  }
  const interrupted=await scenario({parts:['RE'],abort:true});
  assert.ok(interrupted.error);assert.equal(interrupted.kills,1);assert.equal(interrupted.sockets,0);
  const denied=await scenario({parts:['READY\n'],result:4});
  assert.ok(denied.error);assert.equal(denied.peer.reason,'owner-pid-mismatch');assert.equal(denied.kills,0);
});
