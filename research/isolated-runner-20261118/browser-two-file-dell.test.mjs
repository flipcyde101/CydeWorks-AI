import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {appendFile,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const enabled=process.platform==='win32' && process.env.CYDEWORKS_BROWSER_QUALIFICATION==='1';
const pairEnabled=enabled&&process.env.CYDEWORKS_PAIR_QUALIFICATION==='1';
const src=fileURLToPath(new URL('../../harness/server.mjs',import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

async function startPreview(key, runKey=process.env.CYDEWORKS_PROOF_RUN,{pair=false}={}) {
  const child=spawn(process.execPath,[src],{windowsHide:true,stdio:['ignore','pipe','pipe','ipc'],
    env:{...process.env,BFE_UI:'experience',BFE_PORT:'0',BFE_STAGING_RUNNER:'qualified-qwen-two-file',
      BFE_STAGING_PAIR:pair?'1':'0',BFE_TEST_MEMORY:'1',BFE_TEST_KEY:key,BFE_DESKTOP_BOOTSTRAP:'1',CYDEWORKS_PROOF_RUN:runKey}});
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

test('a fresh approved Work task produces and replays the checked two-file patch on the Dell',
  {skip:!enabled||pairEnabled,timeout:270000},async t=>{
    const env=process.env,root=env.TEMP,id=env.CYDEWORKS_PROOF_RUN;
    assert.match(id,/^[a-f0-9]{12}$/);
    const nested=env.CYDEWORKS_FIXTURE_LAYOUT==='nested',suffix=nested?'-nested':'';
    const title=nested?'Repair package measurements':'Repair measurement limits';
    const files=['limits.py','measurement.py'].map(name=>nested?'src/'+name:name);
    const prefix=join(root,id+'-browser'+suffix);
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
      const run=()=>page.getByRole('button',{name:'Approve and run',exact:true});
      const consent=()=>page.getByRole('checkbox',{name:'I approve one attempt with this scope and local route.'});
      const checkedPatch=()=>page.locator('pre[aria-label="Checked multi-file patch"]');
      const downloadChecked=()=>page.getByRole('button',{name:'Download checked patch',exact:true});
      const openPage=async()=>{
        await page.goto(preview.origin);
        const access=page.locator('#access-file');
        await access.waitFor({state:'visible',timeout:10000});
        await access.setInputFiles({name:'staging.key',mimeType:'text/plain',buffer:Buffer.from(key)});
        await page.getByRole('button',{name:'Unlock workspace',exact:true}).click();
        await page.locator('nav[aria-label="Sections"] a[href="#/work"]').click();
        await page.getByRole('link',{name:new RegExp('^'+title)}).click();
        await page.getByRole('heading',{name:title,exact:true}).waitFor({timeout:10000});
      };
      const url=()=>preview.origin+'/api/staging/two-file';
      const status=async()=>{const r=await browser.request.get(url());assert.equal(r.status(),200);return r.json();};
      const post=(action,data,origin=preview.origin)=>browser.request.post(url()+'/'+action,{data,headers:{Origin:origin}});
      assert.equal((await browser.request.get(url())).status(),401);
      await openPage();
      const scope=await status();
      assert.equal(scope.phase,'ready');assert.equal(await run().isEnabled(),false);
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
      await consent().check();
      await run().click();
      await page.getByText(/^(Starting isolated OpenCode|Waiting for local Qwen|Checking cleanup and the patch|Checked patch available)$/).waitFor({timeout:30000});
      assert.equal((await post('start',approval)).status(),200);
      await page.getByText(/^(Checked patch available|Recovery required|Worker stopped)$/).waitFor({timeout:170000});
      const completed=await status();
      assert.equal(completed.phase,'completed');
      await checkedPatch().waitFor({state:'visible'});
      assert.equal(completed.passedCases,12);assert.equal(completed.baseUnchanged,true);
      assert.equal(sha(completed.patch),completed.patchSha256);
      assert.deepEqual(scope.files.map(f=>f.name),files);
      const reviewPanel=page.locator('section.panel').filter({has:page.getByRole('heading',{name:'Review the checked patch',exact:true})});
      const affected=reviewPanel.locator('dt').filter({hasText:/^Affected files$/}).locator('xpath=following-sibling::dd[1]');
      assert.deepEqual(await affected.locator('code').allTextContents(),files);
      await reviewPanel.getByText(scope.baseRevision,{exact:true}).waitFor();
      await reviewPanel.getByText('Verified on a disposable copy',{exact:true}).waitFor();
      await reviewPanel.getByText('12 of 12 passed',{exact:true}).waitFor();
      await reviewPanel.getByText('Not run',{exact:true}).waitFor();
      await reviewPanel.getByText('Awaiting review',{exact:true}).waitFor();
      for(const f of scope.files)assert.equal(sha(await readFile(join(prefix+'-base',f.name))),f.sha256);
      assert.equal((await post('download',{requestId:scope.requestId,patchSha256:completed.patchSha256})).status(),409);
      assert.equal(await downloadChecked().isVisible(),false);
      await page.getByRole('button',{name:'Accept patch',exact:true}).click();
      await downloadChecked().waitFor({state:'visible'});
      await reviewPanel.getByText('Accepted',{exact:true}).waitFor();
      const taskUrl=()=>preview.origin+'/api/tasks/'+scope.taskId;
      const acceptedResponse=await browser.request.get(taskUrl());
      assert.equal(acceptedResponse.status(),200);
      const accepted=await acceptedResponse.json();
      assert.equal(accepted.status,'accepted');
      const receiptResponse=await browser.request.get(taskUrl()+'/receipt');
      assert.equal(receiptResponse.status(),200);
      const receipt=await receiptResponse.json();
      assert.equal(receipt.available,true);
      assert.equal(receipt.run.accepted,true);
      assert.equal(receipt.run.attempts.length,1);
      assert.equal(receipt.evidence.attempts[0].checks.passed,12);
      const artifactQuery=new URLSearchParams({version:String(accepted.version),
        attemptId:accepted.attempts.at(-1).id,artifactHash:completed.patchSha256,format:'patch'});
      const artifactUrl=()=>taskUrl()+'/artifact?'+artifactQuery;
      const other=await browser.newPage();
      await other.goto(page.url());
      await other.getByRole('heading',{name:title,exact:true}).waitFor();
      let deniedSaves=0;
      const countDeniedSave=()=>{deniedSaves++;};
      page.on('download',countDeniedSave);
      const release=Promise.withResolvers(),pending=new Set();
      const holdRead=async route=>{
        const wait=release.promise.then(()=>route.continue());
        pending.add(wait);try{await wait;}finally{pending.delete(wait);}
      };
      const heldTask=taskUrl();
      await page.route(heldTask,holdRead);
      try {
        await other.getByRole('button',{name:'Lock workspace',exact:true}).click();
        await other.getByRole('button',{name:'Lock every view',exact:true}).click();
        await other.locator('#access-file').waitFor({state:'visible'});
        assert.equal((await browser.request.get(artifactUrl())).status(),401);
        await page.locator('#access-file').waitFor({state:'visible'});
        assert.equal(await checkedPatch().count(),0);
        assert.equal(deniedSaves,0);
      } finally {
        release.resolve();await Promise.allSettled([...pending]);
        await page.unroute(heldTask,holdRead);await other.close();page.off('download',countDeniedSave);
      }
      await openPage();
      await downloadChecked().waitFor({state:'visible'});
      assert.equal((await post('download',{requestId:scope.requestId,patchSha256:'0'.repeat(64)})).status(),409);
      t.diagnostic('Work Lock returned 401 on artifact read, saved zero files, and concealed the checked patch in the other view.');
      const downloadPromise=page.waitForEvent('download');await downloadChecked().click();
      const downloaded=await downloadPromise;
      assert.equal(downloaded.suggestedFilename(),'measurement-limits.patch');
      const patch=await readFile(await downloaded.path());
      assert.equal(sha(patch),completed.patchSha256);
      assert.equal((await status()).apply?.state,'ready');
      await page.getByRole('button',{name:'Apply to local review branch',exact:true}).click();
      await page.getByRole('dialog',{name:'Apply to a local review branch?'}).getByRole('button',{name:'Create review branch',exact:true}).click();
      await page.getByRole('heading',{name:'Applied to a local review branch',exact:true}).waitFor({timeout:20000});
      const applied=(await status()).apply;
      assert.equal(applied.state,'applied');
      assert.equal(applied.branch,'cydeworks/review/'+scope.taskId);
      assert.match(applied.commit,/^[a-f0-9]{40}$/);
      for(const f of scope.files)assert.equal(sha(await readFile(join(prefix+'-base',f.name))),f.sha256);
      await writeFile(prefix+'-download.patch',patch,{flag:'wx'});
      await page.screenshot({path:prefix+'-result.png',fullPage:true});
      await preview.close();preview=await startPreview(key);origins.add(preview.origin);
      await openPage();
      assert.equal((await post('start',approval)).status(),200);
      const replay=await status();assert.equal(replay.phase,'completed');
      assert.equal(replay.patch,completed.patch);assert.equal(replay.decision,'accepted');
      assert.deepEqual(replay.apply,applied);
      const rows=(await readFile(prefix+'.jsonl','utf8')).trim().split('\n').map(line=>JSON.parse(line));
      const count=state=>rows.filter(row=>row.state===state).length;
      assert.equal(count('launching'),1);assert.equal(count('model-intent'),1);
      assert.equal(count('proposal'),1);assert.equal(count('result-prepared'),1);assert.equal(foreign.length,0);
      t.diagnostic(JSON.stringify({browser:'Edge',newRequest:scope.requestId,files:scope.files.map(f=>f.name),checks:12,
        patchSha256:completed.patchSha256,workerLaunches:count('launching'),modelIntents:count('model-intent'),
        downloaded:true,serviceRestartReplay:true,baseUnchanged:true,receiptVerified:true,applyCommit:applied.commit,externalPageRequests:foreign.length}));
      const stopId=sha(id+'-browser-stop').slice(0,12);
      await preview.close();preview=await startPreview(key,stopId);origins.add(preview.origin);
      await openPage();
      await consent().check();await run().click();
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
      await page.getByText('Waiting for local Qwen',{exact:true}).waitFor({timeout:75000});
      const busySlot=await observeSlot(true,16000);
      await page.getByRole('button',{name:'Stop this attempt'}).click();
      await page.getByText(/^(Worker stopped|Recovery required|Checked patch available)$/).waitFor({timeout:35000});
      assert.equal((await status()).phase,'stopped');
      assert.equal(await observeSlot(false,10000),busySlot);
      const stoppedRows=(await readFile(join(root,stopId+'-browser'+suffix+'.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
      assert.equal(stoppedRows.filter(row=>row.state==='model-intent').length,1);
      const stop=stoppedRows.at(-1);
      assert.equal(stop.state,'interrupted');assert.equal(stop.cleanup,'verified');assert.equal(stop.modelOutcome,'unknown');
      assert.equal(await checkedPatch().count(),0);assert.equal(foreign.length,0);
      t.diagnostic(JSON.stringify({browserStop:true,requestId:'browser-'+stopId+suffix,slotIdle:true,cleanup:stop.cleanup,modelOutcome:stop.modelOutcome}));
    } finally {try{await browser?.close();}finally{await preview.close();}}
  });

test('the Dell Agents view runs one real pair, preserves review across restart, and holds a stopped reviewer safely',
  {skip:!pairEnabled,timeout:720000},async t=>{
    const env=process.env,root=env.TEMP,runKey=env.CYDEWORKS_PROOF_RUN;
    assert.match(runKey,/^[a-f0-9]{12}$/);
    const stopKey=sha(runKey+'-pair-stop').slice(0,12);
    const key=randomBytes(32).toString('hex');
    const {chromium}=createRequire(import.meta.url)(env.CYDEWORKS_BROWSER_DRIVER);
    const profile=await mkdtemp(join(root,runKey+'-pair-edge-'));
    const slots='http://127.0.0.1:'+env.CYDEWORKS_MODEL_PORT+'/slots';
    const origins=new Set(),foreign=[];
    const progress=join(root,runKey+'-pair-progress.jsonl');
    async function mark(phase,receipt={}){
      await appendFile(progress,JSON.stringify({phase,at:new Date().toISOString(),...receipt})+'\n');
    }
    let browser,preview,page;
    async function open(id){
      await preview?.close();
      preview=await startPreview(key,id,{pair:true});
      origins.add(preview.origin);
      assert.equal((await browser.request.get(preview.origin+'/api/staging/pair')).status(),401);
      await page.goto(preview.origin+'/#/agents');
      const access=page.locator('#access-file');
      await access.setInputFiles({name:'staging.key',mimeType:'text/plain',buffer:Buffer.from(key)});
      await page.getByRole('button',{name:'Unlock workspace',exact:true}).click();
      await page.getByRole('link',{name:/^Agents/}).click();
      await page.getByRole('heading',{name:'Agent progress',exact:true}).waitFor({timeout:12000});
    }
    async function read(path='/api/staging/pair'){
      const response=await browser.request.get(preview.origin+path,{timeout:5000});
      assert.equal(response.status(),200);
      return response.json();
    }
    async function post(action,value){
      return browser.request.post(preview.origin+'/api/staging/pair/'+action,{
        data:value,headers:{Origin:preview.origin},timeout:5000});
    }
    const binding=({id,version,planHash,scopeHash})=>({id,version,planHash,scopeHash});
    async function waitState(probe,accept,limit,problem){
      const end=performance.now()+limit;
      while(performance.now()<end){
        const value=await probe();
        if(accept(value))return value;
        await delay(125);
      }
      throw Error(problem);
    }
    const step=name=>page.getByRole('button',{name,exact:true});
    const approve=async()=>{
      assert.equal(await step('Approve this plan').isDisabled(),true);
      await page.getByRole('checkbox',{name:/I approve both steps/}).check();
      await step('Approve this plan').click();
    };
    const afterBuilder=()=>waitState(read,value=>['completed','needs-attention','needs-recovery','stopped'].includes(value.status)||
      value.nodes[0].status==='succeeded',205000,'The staged builder did not reach a terminal outcome.');
    const terminal=()=>waitState(read,value=>['completed','needs-attention','needs-recovery','stopped'].includes(value.status),
      205000,'The staged reviewer did not reach a terminal outcome.');
    const observeSlot=busy=>waitState(async()=>{
      const response=await fetch(slots,{redirect:'error',signal:AbortSignal.timeout(2000)});
      assert.equal(response.ok,true);
      const state=await response.json();
      assert.equal(state.length,1);
      return state[0];
    },state=>state.is_processing===busy,busy?75000:12000,'The pinned model slot did not reach the requested state.');
    const journal=async name=>(await readFile(join(root,name),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const count=(rows,state)=>rows.filter(row=>row.state===state).length;
    try {
      await mark('browser-starting');
      browser=await chromium.launchPersistentContext(profile,{headless:true,executablePath:env.CYDEWORKS_BROWSER_EXE,
        viewport:{width:1280,height:920},args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run']});
      await browser.route(/^https?:\/\//,async route=>{
        if(!origins.has(new URL(route.request().url()).origin)){foreign.push('external');await route.abort();return;}
        await route.continue();
      });
      page=browser.pages()[0]??await browser.newPage();
      await open(runKey);
      const draft=await read();
      assert.equal(draft.status,'draft');
      assert.equal(draft.plan.maxConcurrent,1);
      assert.equal(draft.plan.parentCompletionTokenCap,1024);
      assert.deepEqual(draft.plan.nodes.map(node=>node.writes.length),[2,0]);
      await mark('builder-starting');
      await approve();
      await step('Start builder').click();
      const built=await afterBuilder();
      assert.equal(built.nodes[0].status,'succeeded');
      assert.equal(built.nodes[1].status,'pending');
      assert.equal(built.nodes[0].receipt.cleanup,'verified');
      const waiting=await read('/api/staging/two-file');
      assert.equal(waiting.phase,'awaiting-pair');
      assert.equal(Object.hasOwn(waiting,'patch'),false);
      await mark('builder-verified-restarting');
      t.diagnostic('Real bounded builder settled. The protected patch remains withheld until review.');
      await open(runKey);
      const recovered=await read();
      assert.equal(recovered.id,built.id);
      assert.equal(recovered.status,'needs-approval');
      assert.deepEqual(recovered.nodes[0].receipt,built.nodes[0].receipt);
      assert.equal((await post('run',binding(built))).status(),409);
      await mark('reviewer-starting');
      await approve();
      await step('Start reviewer').click();
      const passed=await terminal();
      assert.equal(passed.status,'completed');
      assert.equal(passed.nodes[1].receipt.reviewedArtifactHash,built.nodes[0].artifactHash);
      assert.equal(passed.nodes[1].receipt.cleanup,'verified');
      assert.notEqual(passed.nodes[1].receipt.receiptId,built.nodes[0].receipt.receiptId);
      const result=await read('/api/staging/two-file');
      assert.equal(result.phase,'completed');
      assert.equal(result.passedCases,12);
      assert.equal(result.baseUnchanged,true);
      assert.equal(result.decision,null);
      assert.equal(sha(result.patch),built.nodes[0].artifactHash);
      await page.getByRole('link',{name:'Review the checked patch',exact:true}).click();
      await page.locator('pre[aria-label="Checked multi-file patch"]').waitFor({timeout:10000});
      await page.screenshot({path:join(root,runKey+'-pair-review.png'),fullPage:true});
      await open(runKey);
      const replay=await read();
      assert.deepEqual(replay.nodes,passed.nodes);
      assert.equal(replay.status,'completed');
      assert.equal((await read('/api/staging/two-file')).patchSha256,result.patchSha256);
      const suffix=env.CYDEWORKS_FIXTURE_LAYOUT==='nested'?'-nested':'';
      const builtRows=await journal(runKey+'-browser'+suffix+'.pair-builder.jsonl');
      const reviewRows=await journal(passed.nodes[1].requestId+'.review.jsonl');
      assert.equal(count(builtRows,'model-intent'),1);
      assert.equal(count(reviewRows,'model-intent'),1);
      assert.equal(count(reviewRows,'review-completed'),1);
      const pairReceipt={realPair:true,workerLimit:draft.plan.maxConcurrent,protectedCases:result.passedCases,
        parentCompletionTokenCap:draft.plan.parentCompletionTokenCap,
        patchSha256:result.patchSha256,builderIntents:1,reviewerIntents:1,restartAndApproval:true,checkedPatchInWork:true};
      await mark('pair-verified',pairReceipt);
      t.diagnostic(JSON.stringify(pairReceipt));

      await mark('stop-specimen-builder-starting');
      await open(stopKey);
      await approve();
      await step('Start builder').click();
      assert.equal((await afterBuilder()).nodes[0].status,'succeeded');
      await step('Start reviewer').click();
      await step('Stop reviewer').waitFor({timeout:15000});
      const occupied=await observeSlot(true);
      await step('Stop reviewer').click();
      await mark('windows-stop-sent');
      const stopped=await terminal();
      assert.equal(stopped.status,'stopped','Stop must verify both worker exit and model settlement');
      assert.equal(stopped.stopRequested,true);
      assert.equal((await observeSlot(false)).id,occupied.id);
      const stopRows=await waitState(async()=>{
        try{return await journal(stopped.nodes[1].requestId+'.review.jsonl');}
        catch(error){if(error.code==='ENOENT'||error instanceof SyntaxError)return [];throw error;}
      },rows=>rows.at(-1)?.state==='review-interrupted',40000,'The reviewer did not publish terminal Stop evidence.');
      const stop=stopRows.at(-1);
      assert.equal(count(stopRows,'model-intent'),1);
      assert.equal(stop.state,'review-interrupted');
      assert.equal(stop.workerCleanup,'verified');
      assert.equal(stop.liveWorkerStop,true);
      assert.equal(Object.hasOwn(await read('/api/staging/two-file'),'patch'),false);
      await open(stopKey);
      const stopReplay=await read();
      assert.equal(stop.modelOutcome,'settled');
      assert.equal(stopReplay.status,'stopped');
      assert.equal(stopReplay.stopRequested,true);
      assert.equal((await post('run',binding(stopReplay))).status(),409);
      assert.equal(foreign.length,0);
      const stopReceipt={windowsStop:true,reviewerLaunched:true,liveWorkerStop:true,workerCleanup:stop.workerCleanup,slotIdle:true,
        modelOutcome:stop.modelOutcome,initialDisposition:stopped.status,controllerDisposition:stopReplay.status,stopSurvivedRestart:true,
        externalPageRequests:foreign.length};
      await mark('stop-and-restart-verified',stopReceipt);
      t.diagnostic(JSON.stringify(stopReceipt));
    } finally {try{await browser?.close();}finally{await preview?.close();}}
  });
