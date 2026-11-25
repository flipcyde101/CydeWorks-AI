import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const enabled=process.platform==='win32' && process.env.CYDEWORKS_BROWSER_QUALIFICATION==='1';
const src=fileURLToPath(new URL('../../harness/server.mjs',import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

async function startPreview(key, runKey=process.env.CYDEWORKS_PROOF_RUN) {
  const child=spawn(process.execPath,[src],{windowsHide:true,stdio:['ignore','pipe','pipe','ipc'],
    env:{...process.env,BFE_UI:'experience',BFE_PORT:'0',BFE_STAGING_RUNNER:'qualified-qwen-two-file',
      BFE_TEST_MEMORY:'1',BFE_TEST_KEY:key,BFE_DESKTOP_BOOTSTRAP:'1',CYDEWORKS_PROOF_RUN:runKey}});
  const exited=once(child,'exit');
  let buffer='';
  const ready=Promise.withResolvers();
  child.stdout.on('data',chunk=>{
    buffer=(buffer+chunk).slice(-500);
    const match=buffer.match(/CydeWorks AI is available at (http:\/\/127\.0\.0\.1:\d+)/);
    if(match) ready.resolve(match[1]);
  });
  child.stderr.resume();
  const timeout=setTimeout(()=>ready.reject(Error('The staging workspace did not become ready.')),30000);
  const close=async()=>{
    if(child.exitCode===null && !child.signalCode)child.kill();
    await exited;
  };
  try {
    const origin=await Promise.race([ready.promise,exited.then(()=>{throw Error('Staged workspace exited before readiness.');})]);
    return {origin,close};
  } catch(error){await close();throw error;} finally{clearTimeout(timeout);}
}

test('a fresh approved browser task produces and replays the checked two-file patch on the Dell',
  {skip:!enabled,timeout:270000},async t=>{
    const env=process.env,root=env.TEMP,id=env.CYDEWORKS_PROOF_RUN;
    assert.match(id,/^[a-f0-9]{12}$/);
    const prefix=join(root,id+'-browser');
    const {chromium}=createRequire(import.meta.url)(env.CYDEWORKS_BROWSER_DRIVER);
    const profile=await mkdtemp(join(root,id+'-edge-'));
    const key=randomBytes(32).toString('hex');
    let preview=await startPreview(key),browser;
    try {
      const origins=new Set([preview.origin]),foreign=[];
      browser=await chromium.launchPersistentContext(profile,{headless:true,executablePath:env.CYDEWORKS_BROWSER_EXE,
        viewport:{width:1280,height:920},acceptDownloads:true,downloadsPath:profile,
        args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run']});
      await browser.route(/^https?:\/\//,async route=>{
        if(!origins.has(new URL(route.request().url()).origin)){foreign.push('external');await route.abort();return;}
        await route.continue();
      });
      const page=browser.pages()[0]??await browser.newPage();
      const openPage=async()=>{
        await page.goto(preview.origin);
        await page.getByRole('link',{name:'Open the two-file coding task'}).click();
        await page.locator('#key').waitFor({state:'visible',timeout:10000});
        await page.locator('#key').setInputFiles({name:'staging.key',mimeType:'text/plain',buffer:Buffer.from(key)});
        await page.locator('#task').waitFor({state:'visible',timeout:10000});
      };
      const url=()=>preview.origin+'/api/staging/two-file';
      const status=async()=>{const r=await browser.request.get(url());assert.equal(r.status(),200);return r.json();};
      const post=(action,data,origin=preview.origin)=>browser.request.post(url()+'/'+action,{data,headers:{Origin:origin}});
      assert.equal((await browser.request.get(url())).status(),401);
      await openPage();
      const scope=await status();
      assert.equal(scope.phase,'ready');assert.equal(await page.locator('#run').isEnabled(),false);
      const approval={requestId:scope.requestId,approval:scope.approval,approved:true};
      assert.equal((await post('start',approval,'http://example.invalid')).status(),403);
      assert.equal((await post('start',{...approval,approved:false})).status(),409);
      assert.equal((await post('start',{...approval,requestId:'other'})).status(),409);
      assert.equal((await post('start',{...approval,approval:'stale'})).status(),409);
      for(const field of ['path','command','model','endpoint','prompt','files','verdict'])
        assert.equal((await post('start',{...approval,[field]:'other'})).status(),400);
      assert.equal((await post('stop',{requestId:scope.requestId,generation:'stale'})).status(),409);
      assert.equal((await status()).phase,'ready');
      t.diagnostic('Authenticated scope, same origin, explicit consent, fixed fields and stale controls checked before dispatch.');
      await page.locator('#consent').check();
      await page.locator('#run').click();
      await page.waitForFunction(()=>document.querySelector('#phase').textContent!=='Ready for approval');
      assert.equal((await post('start',approval)).status(),200);
      await page.waitForFunction(()=>['Completed','Held for recovery','Stopped'].includes(document.querySelector('#phase').textContent),
        undefined,{timeout:170000});
      assert.equal(await page.locator('#phase').innerText(),'Completed');
      const completed=await status();
      assert.equal(completed.passedCases,12);assert.equal(completed.baseUnchanged,true);
      assert.equal(sha(completed.patch),completed.patchSha256);
      assert.deepEqual(scope.files.map(f=>f.name),['limits.py','measurement.py']);
      for(const f of scope.files)assert.equal(sha(await readFile(join(prefix+'-base',f.name))),f.sha256);
      assert.equal((await post('download',{requestId:scope.requestId,patchSha256:completed.patchSha256})).status(),409);
      assert.equal(await page.locator('#save').isVisible(),false);
      await page.getByRole('button',{name:'Accept checked patch'}).click();
      await page.locator('#save').waitFor({state:'visible'});
      const other=await browser.newPage();
      await other.goto(preview.origin+'/two-file');
      await other.locator('#lock-now').waitFor({state:'visible'});
      let deniedSaves=0;
      const countDeniedSave=()=>{deniedSaves++;};
      page.on('download',countDeniedSave);
      const release=Promise.withResolvers(),pending=new Set();
      const holdRead=async route=>{
        const wait=release.promise.then(()=>route.continue());
        pending.add(wait);try{await wait;}finally{pending.delete(wait);}
      };
      await page.route('**/api/staging/two-file',holdRead);
      try {
        await other.getByRole('button',{name:'Lock workspace'}).click();
        await other.locator('#key').waitFor({state:'visible'});
        await other.waitForFunction(()=>document.querySelector('#message').textContent.startsWith('Workspace locked.'));
        assert.equal((await post('download',{requestId:scope.requestId,patchSha256:completed.patchSha256})).status(),401);
        await page.locator('#key').waitFor({state:'visible'});
        assert.equal(await page.locator('#result').isVisible(),false);
        assert.equal(await page.locator('#patch').textContent(),'');assert.equal(deniedSaves,0);
      } finally {
        release.resolve();await Promise.allSettled([...pending]);
        await page.unroute('**/api/staging/two-file',holdRead);await other.close();page.off('download',countDeniedSave);
      }
      await page.reload();await page.locator('#key').waitFor({state:'visible'});
      await page.locator('#key').setInputFiles({name:'staging.key',mimeType:'text/plain',buffer:Buffer.from(key)});
      await page.locator('#result').waitFor({state:'visible'});
      assert.equal((await post('download',{requestId:scope.requestId,patchSha256:'0'.repeat(64)})).status(),409);
      t.diagnostic('Cross-tab lock returned 401 on a fresh download. Zero files saved and stale result cleared; explicitly unlocked again.');
      const downloadPromise=page.waitForEvent('download');await page.locator('#save').click();
      const downloaded=await downloadPromise;
      assert.equal(downloaded.suggestedFilename(),'measurement-limits.patch');
      const patch=await readFile(await downloaded.path());
      assert.equal(sha(patch),completed.patchSha256);
      await writeFile(prefix+'-download.patch',patch,{flag:'wx'});
      await page.screenshot({path:prefix+'-result.png',fullPage:true});
      await preview.close();preview=await startPreview(key);origins.add(preview.origin);
      await openPage();
      assert.equal((await post('start',approval)).status(),200);
      const replay=await status();assert.equal(replay.phase,'completed');
      assert.equal(replay.patch,completed.patch);assert.equal(replay.decision,'accepted');
      const rows=(await readFile(prefix+'.jsonl','utf8')).trim().split('\n').map(line=>JSON.parse(line));
      const count=state=>rows.filter(row=>row.state===state).length;
      assert.equal(count('launching'),1);assert.equal(count('model-intent'),1);
      assert.equal(count('proposal'),1);assert.equal(count('result-prepared'),1);assert.equal(foreign.length,0);
      t.diagnostic(JSON.stringify({browser:'Edge',newRequest:scope.requestId,files:scope.files.map(f=>f.name),checks:12,
        patchSha256:completed.patchSha256,workerLaunches:count('launching'),modelIntents:count('model-intent'),
        downloaded:true,serviceRestartReplay:true,baseUnchanged:true,externalPageRequests:foreign.length}));
      const stopId=sha(id+'-browser-stop').slice(0,12);
      await preview.close();preview=await startPreview(key,stopId);origins.add(preview.origin);
      await openPage();
      await page.locator('#consent').check();await page.locator('#run').click();
      const slots='http://127.0.0.1:'+env.CYDEWORKS_MODEL_PORT+'/slots';
      async function observeSlot(busy,waitMs) {
        const until=performance.now()+waitMs;
        do {
          const reply=await fetch(slots,{redirect:'error',signal:AbortSignal.timeout(2000)});
          const rows=await reply.json();
          if(reply.ok && rows.length===1 && rows[0].is_processing===busy) return rows[0].id;
          await delay(120);
        } while(performance.now()<until);
        throw Error('The dedicated model slot did not reach the expected state.');
      }
      await page.waitForFunction(()=>document.querySelector('#phase').textContent==='Waiting for local Qwen',undefined,{timeout:75000});
      const busySlot=await observeSlot(true,16000);
      await page.getByRole('button',{name:'Stop this attempt'}).click();
      await page.waitForFunction(()=>['Stopped','Held for recovery','Completed'].includes(document.querySelector('#phase').textContent),undefined,{timeout:35000});
      assert.equal((await status()).phase,'stopped');
      assert.equal(await observeSlot(false,10000),busySlot);
      const stoppedRows=(await readFile(join(root,stopId+'-browser.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
      assert.equal(stoppedRows.filter(row=>row.state==='model-intent').length,1);
      const stop=stoppedRows.at(-1);
      assert.equal(stop.state,'interrupted');assert.equal(stop.cleanup,'verified');assert.equal(stop.modelOutcome,'unknown');
      assert.equal(await page.locator('#result').isVisible(),false);assert.equal(foreign.length,0);
      t.diagnostic(JSON.stringify({browserStop:true,requestId:'browser-'+stopId,slotIdle:true,cleanup:stop.cleanup,modelOutcome:stop.modelOutcome}));
    } finally {try{await browser?.close();}finally{await preview.close();}}
  });
