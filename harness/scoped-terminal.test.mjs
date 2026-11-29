import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createScopedTerminal,scopedTerminalFactory} from './scoped-terminal.mjs';

const guest=fileURLToPath(new URL('./scoped-terminal.py',import.meta.url));
const server=fileURLToPath(new URL('./server.mjs',import.meta.url));

test('an incomplete scoped preview fails before starting a normal workspace',()=>{
  const {BFE_SCOPED_TERMINAL_BWRAP:unusedBwrap,BFE_SCOPED_TERMINAL_STATE:unusedState,...current}=process.env;
  for(const config of [{BFE_SCOPED_TERMINAL_STATE:'disposable-state-only'},{BFE_SCOPED_TERMINAL_BWRAP:''}]) {
    const result=spawnSync(process.execPath,[server],{encoding:'utf8',windowsHide:true,timeout:5000,env:{...current,
      BFE_UI:'experience',BFE_PORT:'0',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:'f'.repeat(64),...config}});
    assert.equal(result.status,1);
    assert.match(result.stderr,/qualified Dell disposable terminal|designated disposable terminal state/i);
    assert.doesNotMatch(result.stdout,/available at/);
  }
});
const wsl=process.platform==='win32'&&Boolean(process.env.BFE_SCOPED_TERMINAL_BWRAP);
const pythonReady=process.platform==='linux'&&spawnSync('python3',['-I','-B','-c','import pty'],{stdio:'ignore'}).status===0;
if(process.env.BFE_REQUIRE_NATIVE_PTY==='1'&&!wsl&&!pythonReady)throw Error('A native PTY is required for this test run.');
const fixture=()=>wsl?scopedTerminalFactory().create():createScopedTerminal(
  ()=>spawn('python3',['-I','-B',guest],{stdio:['pipe','pipe','pipe']}),{stepMs:250});

async function until(predicate,timeout=5000) {
  const until=performance.now()+timeout;
  while(!predicate()) {
    if(performance.now()>=until)throw Error('Expected terminal state was not observed.');
    await delay(20);
  }
}

test('native PTY acknowledges bounded input, pauses the checks and closes after explicit resume',{
  skip:!(wsl||pythonReady),timeout:30000,
},async t=>{
  const relay=fixture(),controller=new AbortController(),events=[],progress=[];
  const run=relay.run({signal:controller.signal,terminal:message=>events.push(message),
    recordProgress:(done,total)=>progress.push([done,total])});
  void run.catch(()=>{});
  t.after(async()=>{controller.abort();await run.catch(()=>{});});
  await until(()=>progress.length===1);
  assert.equal(relay.write('status'),false);
  assert.equal(relay.pause(),true);
  await delay(350);
  assert.deepEqual(progress,[[0,3]]);
  assert.equal(relay.write('status\nhelp'),false);
  assert.equal(relay.write('help'),true);
  assert.equal(relay.write('status'),false);
  await until(()=>events.includes('Available fixture commands are help, status and check.'));
  assert.equal(relay.write('fixture canary'),true);
  await until(()=>events.includes('Choose help, status or check.'));
  assert.ok(!events.some(message=>message.includes('fixture canary')));
  assert.deepEqual(progress,[[0,3]]);
  assert.equal(relay.resume(),true);
  await run;
  assert.deepEqual(progress,[[0,3],[1,3],[2,3],[3,3]]);
  assert.equal(relay.write('status'),false);
});

test('native PTY Stop closes the owned process and refuses later writes',{
  skip:!(wsl||pythonReady),timeout:12000,
},async t=>{
  const relay=fixture(),controller=new AbortController();
  let ready=false;
  const run=relay.run({signal:controller.signal,terminal:()=>{ready=true;},recordProgress:()=>{}});
  void run.catch(()=>{});
  t.after(async()=>{controller.abort();await run.catch(()=>{});});
  await until(()=>ready);
  assert.equal(relay.pause(),true);
  controller.abort();
  await assert.rejects(run,{processExited:true});
  assert.equal(relay.write('help'),false);
});
