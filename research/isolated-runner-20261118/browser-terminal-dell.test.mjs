import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const enabled=process.platform==='win32'&&process.env.CYDEWORKS_PTY_BROWSER_PROOF==='1';
const entry=fileURLToPath(new URL('../../harness/server.mjs',import.meta.url));

async function startPreview(env) {
  const child=spawn(process.execPath,[entry],{windowsHide:true,env,stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');
  const stop=async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await exited;};
  let output='',errors='';
  const ready=Promise.withResolvers();
  child.stderr.on('data',chunk=>{errors+=chunk;});
  child.stdout.on('data',chunk=>{
    output+=chunk;
    const match=/CydeWorks AI is available at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
    if(match)ready.resolve(match[1]);
  });
  const limit=setTimeout(()=>ready.reject(Error('The disposable preview did not start.')),10000);
  try {
    const origin=await Promise.race([ready.promise,exited.then(([code])=>{throw Error('Preview exited '+code+' '+errors);})]);
    const build=await fetch(origin+'/api/build',{signal:AbortSignal.timeout(4000)});
    assert.equal(build.status,200);
    assert.equal((await build.json()).profile,'scoped-terminal');
    return {origin,stop};
  } catch(error){await stop();throw error;} finally{clearTimeout(limit);}
}

test('Dell Edge observes and controls the confined fixture in two views, then recovers from host restart',{
  skip:!enabled,timeout:110000,
},async t=>{
  for(const name of ['BFE_SCOPED_TERMINAL_BWRAP','CYDEWORKS_REVIEW_BROWSER_DRIVER','CYDEWORKS_REVIEW_BROWSER_EXE'])
    assert.ok(process.env[name],'Missing browser proof configuration: '+name);
  const stateDir=join('D:\\Codex\\Projects\\_scratch','cydeworks-pty-'+randomBytes(6).toString('hex'));
  await mkdir(stateDir);
  t.diagnostic('Disposable workspace: '+stateDir);
  const key=randomBytes(32).toString('hex');
  const env={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:process.env.TEMP,TMP:process.env.TEMP,
    BFE_UI:'experience',BFE_PORT:'0',BFE_TEST_KEY:key,BFE_SCOPED_TERMINAL_STATE:stateDir,
    BFE_SCOPED_TERMINAL_BWRAP:process.env.BFE_SCOPED_TERMINAL_BWRAP};
  let service=await startPreview(env);
  t.after(()=>service.stop());
  const {chromium}=createRequire(import.meta.url)(process.env.CYDEWORKS_REVIEW_BROWSER_DRIVER);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CYDEWORKS_REVIEW_BROWSER_EXE,
    timeout:15000,args:['--disable-gpu','--disable-background-networking','--disable-sync','--disable-component-update','--no-first-run']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const errors=[],external=[];
  await context.route(/^https?:\/\//,route=>{
    if(new URL(route.request().url()).origin===service.origin)return route.continue();
    external.push(true);return route.abort();
  });
  const first=await context.newPage();
  const opened=context.waitForEvent('page');
  await first.evaluate(()=>window.open('about:blank','fixtureObserver','popup,width=650,height=700'));
  const second=await opened;
  for(const page of [first,second]){
    page.setDefaultTimeout(10000);
    page.on('pageerror',()=>errors.push(true));
  }
  const button=(page,name,container=page)=>container.getByRole('button',{name,exact:true});
  const log=page=>page.getByRole('log',{name:'Terminal output, read-only'});
  const input=page=>page.getByRole('textbox',{name:'Fixture command'});
  const status=page=>page.locator('#live');
  const href=id=>service.origin+'/#/task/'+id;
  const taskApi=id=>service.origin+'/api/tasks/'+id;
  const confirm=async(page,name,action)=>{
    const dialog=page.getByRole('dialog',{name,exact:true});
    await dialog.waitFor();
    await button(page,action,dialog).click();
  };
  const post=(page,url,data)=>page.request.post(url,{headers:{Origin:service.origin},data});
  async function unlock(){
    await first.locator('#access-file').setInputFiles({name:'synthetic.key',mimeType:'text/plain',buffer:Buffer.from(key)});
    await button(first,'Unlock workspace').click();
    await first.getByRole('navigation',{name:'Sections'}).waitFor();
  }
  async function draft(title){
    const response=await post(first,service.origin+'/api/tasks',{kind:'change',title,
      filename:'sample.txt',source:'Before',request:'Use the scoped terminal fixture to review this sample.',expected:'After'});
    assert.equal(response.status(),201);
    return (await response.json()).id;
  }
  async function start(id){
    await first.goto(href(id));
    await first.getByRole('checkbox',{name:/I approve sending this source snapshot/}).check();
    await button(first,'Approve and run attempt 1').click();
    await log(first).filter({hasText:'The confined fixture terminal is ready.'}).waitFor();
  }
  async function take(page){
    const captured=page.waitForResponse(response=>response.url().endsWith('/terminal')&&
      response.request().method()==='POST'&&response.status()===200);
    const control=button(page,'Take control');
    await control.focus();
    await page.keyboard.press('Enter');
    await input(page).waitFor();
    return (await captured).json();
  }
  const readTask=async(page,id)=>{
    const response=await page.request.get(taskApi(id));
    assert.equal(response.status(),200);
    return response.json();
  };

  await first.goto(service.origin);
  await unlock();
  const firstId=await draft('Scoped terminal progress');
  await second.goto(href(firstId));
  await start(firstId);
  const full=await first.request.get(taskApi(firstId));
  const progressPoll=await first.waitForResponse(response=>response.url().startsWith(taskApi(firstId)+'/terminal?')&&
    response.url().includes('live=1')&&response.status()===200);
  const fullBytes=(await full.body()).length,liveBytes=(await progressPoll.body()).length;
  assert.ok(liveBytes<fullBytes);
  const liveSample=await progressPoll.json(),fullTask=await full.json();
  assert.deepEqual(liveSample.entries,[]);
  assert.equal(liveSample.version,fullTask.version);
  assert.equal(fullTask.attempts[0].execution.phase,'dispatching');
  t.diagnostic('Observed JSON bytes: full task '+fullBytes+', unchanged live poll '+liveBytes);
  await log(first).filter({hasText:'PTY check 1 of 3 passed.'}).waitFor();
  await first.getByText(/^1 of 3 checks \(/).waitFor();
  assert.doesNotMatch(await first.locator('#run-progress').textContent(),/request has not yet been dispatched/i);
  assert.equal(await first.getByRole('progressbar',{name:'Measured work completed'}).getAttribute('aria-valuetext'),'1 of 3 checks complete');
  const held=await take(first);
  await first.getByText('Paused for terminal control',{exact:true}).waitFor();
  await status(first).filter({hasText:'Checks paused.'}).waitFor();
  const snapshot=await first.locator('#run-terminal').ariaSnapshot();
  assert.match(snapshot, /textbox "Fixture command"/);
  assert.match(snapshot, /log "Terminal output, read-only"/);
  assert.equal(await status(first).getAttribute('aria-live'),'polite');
  assert.equal(await input(second).count(),0);
  await first.emulateMedia({forcedColors:'active',reducedMotion:'reduce'});
  await first.setViewportSize({width:375,height:760});
  await input(first).focus();
  await first.keyboard.type('help');
  // Wait through an observation poll without replacing the input or its focus.
  await first.waitForResponse(response=>response.url().startsWith(taskApi(firstId)+'/terminal?')&&response.status()===200);
  assert.equal(await input(first).inputValue(),'help');
  assert.equal(await input(first).evaluate(element=>element===document.activeElement),true);
  assert.equal(await input(first).evaluate(element=>getComputedStyle(element).outlineStyle),'solid');
  assert.equal(await first.evaluate(()=>matchMedia('(forced-colors: active)').matches),true);
  assert.ok(await first.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  if(process.env.CYDEWORKS_PTY_SCREENSHOT)
    await first.screenshot({path:process.env.CYDEWORKS_PTY_SCREENSHOT,animations:'disabled',fullPage:true});
  await first.keyboard.press('Enter');
  await log(first).filter({hasText:'Available fixture commands are help, status and check.'}).waitFor();
  await button(second,'Take over').click();
  await confirm(second,'Take over terminal control?','Take over');
  await input(second).waitFor();
  await input(first).waitFor({state:'detached'});
  assert.equal((await post(first,taskApi(firstId)+'/terminal',{...held,command:'input',input:'help'})).status(),409);
  await input(second).fill('status');
  await button(second,'Send command').click();
  await log(second).filter({hasText:'The isolated fixture terminal is active.'}).waitFor();
  await button(second,'Detach').click();
  await button(second,'Reattach').click();
  assert.equal(await input(second).count(),0);
  const attention=await (await second.request.get(service.origin+'/api/attention')).json();
  assert.deepEqual(attention.tasks.find(item=>item.id===firstId)?.reasons,['Fixture checks paused']);
  await button(second,'Resume checks').click();
  await confirm(second,'Resume the remaining fixture checks?','Resume checks');
  await second.getByRole('heading',{name:'Terminal history',exact:true}).waitFor({timeout:22000});
  const completed=await readTask(second,firstId);
  assert.equal(completed.status,'review');
  assert.equal(completed.attempts[0].progress.completed,3);
  const finalProgress=second.getByRole('heading',{name:'Progress summary',exact:true});
  await finalProgress.waitFor();
  assert.equal(await second.getByRole('progressbar',{name:'Measured work completed'}).getAttribute('aria-valuetext'),'3 of 3 checks complete');
  assert.equal(await second.getByText('Heartbeat',{exact:true}).count(),0);
  await second.getByText('Read saved terminal observations',{exact:true}).click();
  await second.getByText('Attempt review.',{exact:false}).waitFor();
  t.diagnostic('Keyboard, two-window transfer, forced-colors focus, 375px width, real PTY acknowledgements and explicit resume passed.');

  const stopId=await draft('Scoped terminal stop');
  await start(stopId);
  await take(first);
  await button(first,'Stop').click();
  await confirm(first,'Stop the managed process?','Stop process');
  await first.getByRole('heading',{name:'Terminal history',exact:true}).waitFor();
  const stopped=await readTask(first,stopId);
  assert.equal(stopped.status,'cancelled');
  assert.equal(stopped.attempts[0].execution.phase,'settled');
  assert.equal(stopped.attempts[0].problem,'The scoped terminal process exited.');

  const restartId=await draft('Scoped terminal restart');
  await start(restartId);
  const beforeRestart=await take(first);
  await input(first).fill('check');
  await button(first,'Send command').click();
  await log(first).filter({hasText:'The PTY round trip passed.'}).waitFor();
  await second.goto(href(restartId));
  await log(second).waitFor();
  const port=new URL(service.origin).port;
  await service.stop();
  await first.getByText('Connection interrupted.',{exact:false}).first().waitFor();
  await second.getByText('Connection interrupted.',{exact:false}).first().waitFor();
  service=await startPreview({...env,BFE_PORT:port});
  await first.locator('#access-file').waitFor();
  await unlock();
  await first.getByRole('heading',{name:'Scoped terminal restart',exact:true}).waitFor();
  await second.reload();
  await second.getByRole('heading',{name:'Scoped terminal restart',exact:true}).waitFor();
  for(const page of [first,second]){
    await page.getByRole('heading',{name:'Terminal history',exact:true}).waitFor();
    await page.getByText('Read saved terminal observations',{exact:true}).click();
    await page.getByText('The PTY round trip passed.',{exact:false}).waitFor();
    assert.equal(await input(page).count(),0);
  }
  const recovered=await readTask(second,restartId);
  assert.equal(recovered.status,'interrupted');
  assert.equal(recovered.recovery.blocked,true);
  assert.equal(recovered.attempts.length,1);
  const history=taskApi(restartId)+'/terminal?attemptId='+beforeRestart.attemptId;
  const saved=await (await second.request.get(history+'&live=1')).json();
  assert.equal(saved.live,null);
  const since=await (await second.request.get(history+'&after='+saved.cursor)).json();
  assert.deepEqual(since.entries,[]);
  assert.equal((await post(second,taskApi(restartId)+'/terminal',{...beforeRestart,command:'input',input:'help'})).status(),409);
  assert.equal(errors.length,0);
  assert.equal(external.length,0);
  t.diagnostic('Confirmed PTY process exit after Stop and saved read-only replay after abrupt restart. Retry stayed held.');
});
