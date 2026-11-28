import http from 'node:http';
import {spawn} from 'node:child_process';
import {createHash, randomUUID, randomBytes, timingSafeEqual} from 'node:crypto';
import {lstat, readFile, readdir, mkdir, writeFile} from 'node:fs/promises';
import {freemem} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {resolve, dirname, isAbsolute} from 'node:path';
import {fixture, ollama, ollamaEndpoint} from './providers.mjs';
import {unifiedPatch} from './patch.mjs';
import {opencode} from './opencode.mjs';
import {retryHold,recordInterruption,recordOutcomeUncertainty,recordObservedUsage} from './recovery.mjs';
import {acquireWorkspaceLock} from './workspace-lock.mjs';
import {exportTask,taskAuditMetadata} from './export.mjs';
import {exportReceipt} from './receipt-export.mjs';
import {RECEIPT_EXPORT_VERSION} from './receipt-contract.mjs';
import {attentionFor} from './attention.mjs';
import {describeProgress} from './web/progress.js';
import {assessRoute,matchesModelIdentity} from './route.mjs';
import {createOwnerLease} from './owner-lease.mjs';
import {previewRemoval,verifyRemoval} from './removal.mjs';
import {buildReadiness} from './readiness.mjs';
import {llamaCpp} from './llamacpp.mjs';
import {appendTerminalLine,createTerminalControl,terminalReplay} from './terminal-control.mjs';
import {draftCopyHold,copiedDraftScope} from './draft-copy.mjs';
import {inspectTaskConnections} from './connection-host.mjs';
import {evaluateSubmittedBatch} from './router-evaluation-api.mjs';
import {prepareRunSubmission,findRunSubmission,replayRunSubmission,submissionResult,publicAttempts,approvedRouteRevision} from './run-submission.mjs';
import {buildRouteInventory,routeRevision} from './route-inventory.mjs';
import {artifactDownloadRequest,acceptedArtifactDownload} from './artifact-download.mjs';
import {presentSubmittedCost,reviewSubmittedHandoff} from './contributor-api.mjs';
import {loadBrowserAssets} from './browser-assets.mjs';
import {summarizeReceiptExports} from './receipt-analytics.mjs';
import {createSubscriptionAdvice} from './native-subscription-quota.mjs';
import {createNativeSubscriptionHost} from './native-subscription-host.mjs';
import {openSubscriptionPolicy} from './subscription-policy.mjs';
import {createSubscriptionService} from './subscription-service.mjs';
import {openWorkstationQueue} from './workstation-live-queue.mjs';
import {createWorkstationGitHub, WorkstationGitHubError} from './workstation-github.mjs';
import {createGitHubWorkTransport, parseWorkstationPullUrl} from './workstation-github-host.mjs';
import {reconcileGitHubWork} from './github-work-evidence.mjs';
import {projectWorkstationEvidence} from './workstation-evidence-view.mjs';
import {loadWorkstationEvidenceSource} from './workstation-evidence-host.mjs';
import {evaluateTestReadiness} from './test-readiness-gate.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const serverRevision=createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex');
const port = Number(process.env.BFE_PORT || 15371);
if (!Number.isInteger(port)||port<0||port>65535) throw Error('The workspace port is invalid.');
const {mode:uiMode,assets}=await loadBrowserAssets(root,process.env.BFE_UI);
let host = '127.0.0.1:' + port;
let origin = 'http://' + host;
const scopedRequested=process.env.BFE_SCOPED_TERMINAL_BWRAP!==undefined||
  process.env.BFE_SCOPED_TERMINAL_STATE!==undefined;
const scopedTerminal=scopedRequested?(await import('./scoped-terminal.mjs')).scopedTerminalFactory():null;
const previewState=process.env.BFE_WORKSPACE_STATE_DIR;
if(previewState!==undefined) {
  if(!isAbsolute(previewState)||scopedTerminal||process.env.BFE_TEST_MEMORY==='1'||
      !(await lstat(previewState)).isDirectory()||
      !(await lstat(resolve(previewState,'access.key'))).isFile()||
      !(await lstat(resolve(previewState,'workspace.sqlite'))).isFile())
    throw Error('Choose an existing workspace state directory with its access and database files.');
}
const workspaceState=previewState??resolve(root,'.state');
const database = scopedTerminal?resolve(scopedTerminal.stateDir,'workspace.sqlite')
  :process.env.BFE_TEST_MEMORY === '1' ? ':memory:' : resolve(workspaceState,'workspace.sqlite');
const demo=process.env.BFE_DEMO==='1';
if(demo && (database!==':memory:' || uiMode!=='experience' || process.env.BFE_STAGING_RUNNER==='qualified-qwen-two-file'))
  throw Error('The fixture needs the isolated demo launch.');
if(demo) {
  const entry=assets.get('/');
  entry.data=Buffer.from(entry.data.toString('utf8')
    .replace('name="cydeworks-adapter" content="http"','name="cydeworks-adapter" content="demo"')
    .replace('>Local workspace</span>','>Synthetic demonstration</span>')
    .replace('Review the route and scope before you approve work.','This fixture runs in the browser using sample data.'));
}
if (database !== ':memory:') await mkdir(dirname(database), {recursive:true});
const workspaceLock=acquireWorkspaceLock(database);
process.once('exit',()=>workspaceLock.close());
const keyPath=resolve(workspaceState,'access.key');
let key=process.env.BFE_TEST_KEY;
if (database !== ':memory:'&&!scopedTerminal) {
  if(previewState===undefined) {
    try { await writeFile(keyPath,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600}); }
    catch (error) { if (error.code!=='EEXIST') throw error; }
  }
  key=(await readFile(keyPath,'utf8')).trim();
}
if (!/^[a-f0-9]{64}$/.test(key ?? '')) throw Error('The workspace access key is invalid.');
const twoFile=process.env.BFE_STAGING_RUNNER==='qualified-qwen-two-file'
  ? (await import('./two-file-staging.mjs')).createTwoFileStaging() : null;
const fixedWork=twoFile?.taskId && uiMode==='experience'?await import('./qualified-work.mjs'):null;
const fixedTask=()=>fixedWork?fixedWork.projectQualifiedWork(twoFile.status()):null;
// Electron can hard-stop its utility process on quit. Enable native probing in
// the browser preview until the Electron owner can drain this child on shutdown.
const subscriptionAdvice = !scopedTerminal && !twoFile && !process.parentPort
  ? createSubscriptionAdvice({cwd: root}) : null;
if(twoFile) {
  for(const [route,file,type] of [['/two-file','index.html','text/html'],['/two-file.js','page.js','text/javascript'],['/two-file.css','style.css','text/css']])
    assets.set(route,{data:await readFile(resolve(root,'staging-web',file)),type});
  const entry=assets.get('/');
  if(!fixedWork) {
    const link='<nav aria-label="Staging workspace"><a href="/two-file">Open the two-file coding task</a></nav>';
    entry.data=Buffer.from(entry.data.toString('utf8').replace(/<body(?:\s[^>]*)?>/i,opening=>opening+link));
  }
}
const digestAssets=collection=>createHash('sha256').update(JSON.stringify(collection)).digest('hex');
const uiSha256=digestAssets([...assets].map(([path,asset])=>[path,createHash('sha256').update(asset.data).digest('hex')])
  .sort(([left],[right])=>left.localeCompare(right,'en')));
const runtimeFiles=(await readdir(root,{withFileTypes:true}))
  .filter(entry=>entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs'))
  .map(entry=>entry.name).sort();
const runtimeSources=[...runtimeFiles,...(twoFile?.runtimeSourcePaths??[]),...(scopedTerminal?['scoped-terminal.py']:[])];
const runtimeHashes=await Promise.all(runtimeSources.map(async name=>[name,createHash('sha256').update(await readFile(resolve(root,name))).digest('hex')]));
const buildInfo={uiMode,profile:demo?'fixture':twoFile?'qualified-staging':scopedTerminal?'scoped-terminal':'workspace',serverRevision,
  uiSha256,receiptExportVersion:RECEIPT_EXPORT_VERSION,buildSha256:digestAssets([runtimeHashes,uiSha256])};
const testIdle=database===':memory:'?Number(process.env.BFE_TEST_SESSION_IDLE_MS):NaN;
const configuredIdle=Number(process.env.BFE_SESSION_IDLE_SECONDS);
const idleMs=Number.isInteger(testIdle)&&testIdle>=500&&testIdle<=10000?testIdle:
  Number.isInteger(configuredIdle)&&configuredIdle>=60&&configuredIdle<=86400?configuredIdle*1000:0;
let session=randomBytes(32).toString('hex'),lastSessionActivity=Date.now();
function revokeSession() {
  session=randomBytes(32).toString('hex');
  lastSessionActivity=Date.now();
  active?.control.revoke();
}
function expireIdleSession() {
  if(idleMs) {
    const elapsed=Date.now()-lastSessionActivity;
    if(elapsed<0 || elapsed>=idleMs)revokeSession();
  }
}
const removalSecret=randomBytes(32);
function equal(candidate, expected) {
  return typeof candidate==='string' && /^[a-f0-9]{64}$/.test(candidate) &&
    timingSafeEqual(Buffer.from(candidate),Buffer.from(expected));
}
const db = new DatabaseSync(database);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, updated TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS task_removal_audit (id INTEGER PRIMARY KEY, reference TEXT NOT NULL, removed_at TEXT NOT NULL, scope TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS task_draft_copies (request_id TEXT PRIMARY KEY,source_id TEXT NOT NULL,source_version INTEGER NOT NULL,draft_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS task_creates (request_id TEXT PRIMARY KEY,scope_hash TEXT NOT NULL,task_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS task_archive (id TEXT PRIMARY KEY, archived_at TEXT NOT NULL,data TEXT NOT NULL)`);
const saveRow = db.prepare('INSERT INTO tasks VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data');
const find = db.prepare('SELECT data,updated FROM tasks WHERE id=?');
const list = db.prepare('SELECT data FROM tasks ORDER BY updated DESC');
const workspaceTaskCount = db.prepare('SELECT count(*) AS count FROM tasks');
const receiptSnapshot = db.prepare('SELECT data FROM tasks ORDER BY updated DESC,id LIMIT 100');
const indexedTasks=db.prepare('SELECT id,data FROM tasks WHERE id>? ORDER BY id LIMIT ?');
const archivePage=db.prepare('SELECT id,archived_at,data FROM task_archive WHERE id>? ORDER BY id LIMIT ?');
const archivedTask=db.prepare('SELECT data FROM task_archive WHERE id=?');
const saveArchive=db.prepare('INSERT INTO task_archive VALUES (?,?,?)');
const createdDraft=db.prepare('SELECT task_id,scope_hash FROM task_creates WHERE request_id=?');
const saveDraftIdentity=db.prepare('INSERT INTO task_creates VALUES (?,?,?)');
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const all = () => list.all().map(row => JSON.parse(row.data));
const now = () => new Date().toISOString();
const hash = value => createHash('sha256').update(value).digest('hex');
const providers = {fixture, ollama, opencode};
const queue=openWorkstationQueue(db);
// The native connection is available in the Windows workspace, not in fixture
// or staging mode. Sign-in opens only the provider-validated URL.
const nativeSubscriptionHostSupported=process.platform==='win32' && database!==':memory:' && !scopedTerminal && !twoFile && !demo;
let nativeSubscriptionHost=null;
if(nativeSubscriptionHostSupported) {
  const subscriptionTemp=resolve(root,'.state','subscription-tmp');
  await mkdir(subscriptionTemp,{recursive:true});
  const systemRoot=process.env.SystemRoot??process.env.SYSTEMROOT;
  const openLogin=({authUrl,signal})=>new Promise((accept,reject)=>{
    if(signal.aborted || !systemRoot || !isAbsolute(systemRoot)) return reject(Error('Provider sign-in is unavailable.'));
    const child=spawn(resolve(systemRoot,'explorer.exe'),[authUrl],{windowsHide:true,stdio:'ignore'});
    child.once('error',()=>reject(Error('Provider sign-in is unavailable.')));
    child.once('spawn',()=>{child.unref();accept();});
  });
  nativeSubscriptionHost=createNativeSubscriptionHost({cwd:root,tempDir:subscriptionTemp,openLogin});
}
const subscriptionService=createSubscriptionService({policy:openSubscriptionPolicy(db),driver:nativeSubscriptionHost});
if(database!==':memory:'&&process.env.BFE_TEST_WORKSTATION_GITHUB!==undefined)
  throw Error('Synthetic GitHub responses require an in-memory workspace.');
const githubGet=createGitHubWorkTransport(process.env.BFE_TEST_WORKSTATION_GITHUB);
const workstationGitHub=createWorkstationGitHub({getJson:githubGet});
const workstationEvidence=await loadWorkstationEvidenceSource(process.env.BFE_WORKSTATION_EVIDENCE_FILE);
const configuredChecks=readWorkstationCheckScopes(process.env.BFE_WORKSTATION_CHECK_SCOPE);
let active;
let queueDispatching=null;

const pendingQueueStates=new Set(['queued','dispatching']);
const taskQueued=id=>pendingQueueStates.has(queue.forTask(id)?.state);

function publicQueueJob(job) {
  if(!job)return null;
  const {id,taskId,state,reason,updatedAtMs}=job;
  return {id,taskId,state,reason,updatedAtMs};
}

function readWorkstationCheckScopes(raw) {
  if(raw===undefined)return [];
  try {
    if(raw.length>24_000)throw Error();
    const config=JSON.parse(raw),entries=Array.isArray(config)?config:[config];
    if(entries.length>100)throw Error();
    const unique=new Set(),sha=/^[a-f0-9]{40}$/,digest=/^[a-f0-9]{64}$/;
    for(const entry of entries) {
      if(Object.keys(entry).sort().join(',')!=='checkSetDigest,environmentDigest,head,number,repoId'||
          !Number.isSafeInteger(entry.repoId)||entry.repoId<=0||!Number.isSafeInteger(entry.number)||entry.number<=0||
          typeof entry.head!=='string'||!sha.test(entry.head)||
          ![entry.checkSetDigest,entry.environmentDigest].every(x=>typeof x==='string'&&digest.test(x)))
        throw Error();
      const key=entry.repoId+':'+entry.number;
      if(unique.has(key))throw Error();
      unique.add(key);
    }
    return entries;
  } catch { throw Error('The workstation check scope is invalid.'); }
}

function requiredCheck(task) {
  const link=task.workstationLink;
  return configuredChecks.find(entry=>entry.repoId===link?.repoId&&entry.number===link?.number)??null;
}

async function readTaskEvidence(task,scopeDigest=latest(task)?.scopeHash) {
  return workstationEvidence?.forTask({id:task.id,sourceHash:task.sourceHash,
    workstationLink:task.workstationLink??null,scopeDigest,revision:task.workstationLink?.head});
}

function workstationStatus(task,hostEvidence) {
  const link=task.workstationLink,nowMs=Date.now(),job=queue.forTask(task.id);
  const requirement=requiredCheck(task);
  const scope=requirement?.head===link?.head?requirement:null;
  const inputs=hostEvidence?.ok?hostEvidence:null;
  const quota=subscriptionAdvice?.describe(task);
  const routeDecision=quota?.advice?.decision;
  const routing=routeDecision==='ask'||routeDecision==='wait'?{decision:routeDecision,
    recheckAtMs:quota.quota.nextCapacityCheckAtMs,executionAuthorized:false}:null;
  const evidence=projectWorkstationEvidence({
    task,job:{id:task.id,queueState:active?.taskId===task.id?'running':
      job?.state==='dispatching'?'queued':job?.state,repoId:link?.repoId,number:link?.number,
      head:link?.head,checkSetDigest:scope?.checkSetDigest,environmentDigest:scope?.environmentDigest},
    link,snapshot:link?.snapshot,receipt:inputs?.scopeBound?inputs.verification:null,
    testPlan:link?inputs?.testPlan:null,observation:link?inputs?.observation:null,routing,artifacts:inputs?.artifacts,
    followups:inputs?.followups?{...inputs.followups,pulls:link?.snapshot?[link.snapshot]:[]}:null,nowMs,
  });
  const hostProblem=hostEvidence?.ok===false&&hostEvidence.code!=='evidence-not-found'?'evidence-unavailable':null;
  const recoveryHeld=job?.state==='held'||(job?.state==='cancelled'&&job.reason==='stop_attested'&&retryHold(task));
  return {queue:publicQueueJob(job),
    github:link?{...reconcileGitHubWork(link,link.snapshot,nowMs),url:link.url,head:link.head}:null,
    evidence:{...evidence,...(hostProblem?{ok:false,hostProblem}:{}),...(recoveryHeld?{
      recoveryState:job.reason==='interrupted_unknown'||job.reason==='stop_attested'?'reconcile':'held',
      recoveryLabel:job.reason==='interrupted_unknown'||job.reason==='stop_attested'
        ?'Earlier provider outcome needs review.':'Work is held. Review the reason before queuing a new request.'
    }:{})}};
}

function save(task, event) {
  task.version++;
  const at = now();
  task.events.push({seq:task.version, at, event});
  saveRow.run(task.id,at,JSON.stringify(task));
}
function fail(status, message) {
  throw Object.assign(Error(message), {status});
}
function need(value, max, label, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) fail(400,'Invalid ' + label + '.');
  return value;
}
function latest(task) {
  return task.attempts.at(-1);
}
function inspectedRoute(model,freeBytes) {
  return {...model,endpoint:model.engine==='fixture'?null:
    model.backend==='llamacpp'?llamaCpp.endpoint:ollamaEndpoint,readiness:assessRoute(model,freeBytes)};
}
function liveTerminal(run) {
  const control=run.control.snapshot();
  return {chars:run.chars,heartbeat:now(),lastActivity:run.lastActivity,steps:run.steps,
    stopping:run.controller.signal.aborted,owner:control.owner,control};
}
function taskAttention(task) {
  if(task.status!=='running'||active?.taskId!==task.id)return attentionFor(task);
  const live=liveTerminal(active),attempt=latest(task);
  if(live.stopping)return null;
  if(live.control.paused) {
    return live.control.owner==='None'
      ?{id:task.id,title:task.title,status:task.status,reasons:['Fixture checks paused']}:null;
  }
  return attentionFor(task,{attemptId:active.attemptId,progress:describeProgress({status:task.status,live},attempt,Date.now())});
}
function view(task,hostEvidence) {
  const run=active?.taskId===task.id ? active : null;
  const hold=retryHold(task);
  const copyHold=draftCopyHold(task,{active:!!run});
  const attempts=publicAttempts(task.attempts);
  const {workstationLink,...visible}=task;
  return {...visible,attempts,workstation:workstationStatus(task,hostEvidence), copy:{allowed:!copyHold,reason:copyHold},recovery:hold?{blocked:true,message:hold}:null,
    live:run?{...liveTerminal(run),terminal:run.terminal}:null};
}
function scope(data) {
  if (!['change','brief'].includes(data.kind)) fail(400,'Choose a supported workflow.');
  const title=need(data.title,120,'title'), request=need(data.request,800,'request'), source=need(data.source,5000,'source');
  const filename=data.kind==='change' ? need(data.filename,100,'file name') : null;
  if (filename && (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(filename) || filename.endsWith('.'))) fail(400,'Enter a single file name without folders.');
  const expected=data.kind==='change' ? need(data.expected,400,'expected text') : null;
  return {kind:data.kind,title,request,source,filename,expected,sourceHash:hash(source)};
}
function pageOptions(searchParams) {
  const after=searchParams.get('after')??'';
  const size=searchParams.get('limit')??'20';
  if([...searchParams.keys()].some(key=>!['limit','after'].includes(key)) ||
      searchParams.getAll('after').length>1 || searchParams.getAll('limit').length>1 ||
      (after!=='' && !uuid.test(after)) || !/^(?:[1-9]|1[0-9]|20)$/.test(size))
    fail(400,'Choose a valid cursor and a page size from 1 to 20.');
  return {after,limit:Number(size)};
}
function indexPage(searchParams) {
  const {after,limit}=pageOptions(searchParams);
  const tasks=indexedTasks.all(after,limit+1).map(row=>JSON.parse(row.data));
  const fixed=fixedTask();
  if(fixed && fixed.id>after)tasks.push(fixed);
  tasks.sort((left,right)=>left.id<right.id?-1:left.id>right.id?1:0);
  return {tasks:tasks.slice(0,limit),nextCursor:tasks.length>limit?tasks[limit-1].id:null,
    total:workspaceTaskCount.get().count+(fixed?1:0)};
}

function createDraft(data) {
  const scoped=scope(data),requestId=data.requestId;
  if(requestId!==undefined && (typeof requestId!=='string' || !uuid.test(requestId)))
    fail(400,'Use a valid draft request identity.');
  const fingerprint=hash(JSON.stringify(scoped));
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous=requestId===undefined?null:createdDraft.get(requestId);
    if(previous) {
      if(!previous.task_id)fail(410,'This draft request was closed.');
      if(previous.scope_hash!==fingerprint)fail(409,'This draft request already belongs to a different scope.');
      const row=find.get(previous.task_id);
      if(!row)fail(410,'The draft was created and its active record is no longer available.');
      db.exec('COMMIT');
      return {status:200,task:JSON.parse(row.data)};
    }
    if(workspaceTaskCount.get().count>=100)fail(409,'This workspace has reached its 100-task capacity.');
    const task={id:randomUUID(),version:0,status:'draft',...scoped,model:null,attempts:[],events:[]};
    save(task,'task.created');
    if(requestId!==undefined)saveDraftIdentity.run(requestId,fingerprint,task.id);
    db.exec('COMMIT');
    return {status:201,task};
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function moveArchive(id,action,data) {
  if(data.confirm!==true || !Number.isSafeInteger(data.version) || data.version<0 ||
      Object.keys(data).sort().join(',')!=='confirm,version')fail(400,'Confirm the exact task version.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const archive=action==='archive';
    const row=archive?find.get(id):archivedTask.get(id);
    if(!row)fail(404,archive?'Active task not found.':'Archived task not found.');
    const task=JSON.parse(row.data);
    if(task.version!==data.version)fail(409,'The task changed. Review its saved state.');
    if(archive) {
      if(taskQueued(id))fail(409,'Stop the queued attempt before archiving the task.');
      if(active?.taskId===id || ['running','cancelling','review'].includes(task.status) || retryHold(task))
        fail(409,'Resolve the current attempt before archiving its task.');
      const at=now();
      task.events.push({seq:++task.version,at,event:'task.archived'});
      saveArchive.run(id,at,JSON.stringify(task));
      db.prepare('DELETE FROM tasks WHERE id=?').run(id);
    } else {
      if(find.get(id))fail(409,'An active record already has this task identity.');
      if(workspaceTaskCount.get().count>=100)fail(409,'Archive another task to make room before restoring this one.');
      save(task,'task.restored');
      db.prepare('DELETE FROM task_archive WHERE id=?').run(id);
    }
    db.exec('COMMIT');
    return archive?{taskId:id,version:task.version,archived:true}:view(task);
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function inspect(task, result) {
  const artifact = result.artifact;
  if (!artifact || typeof artifact.summary !== 'string' || typeof artifact.content !== 'string' ||
      !artifact.content.trim() || artifact.content.length > 12000 || artifact.summary.length > 1200) {
    return {artifact:null, checks:[], problem:result.problem ?? 'The model returned an invalid proposal.'};
  }
  const checks = task.kind === 'change'
    ? [{name:'Proposed content differs from the approved snapshot', pass:artifact.content !== task.source},
       {name:'Contains the operator’s expected text', pass:artifact.content.includes(task.expected)}]
    : [{name:'Every citation points to a supplied source and at least one is present', pass:(() => {
      const refs = [...artifact.content.matchAll(/\[(\d+)\]/g)];
      const count = task.source.split(/\n+/).filter(line => line.trim()).length;
      return refs.length > 0 && refs.every(ref => +ref[1] >= 1 && +ref[1] <= count);
    })()}];
  const patch=task.kind==='change' ? unifiedPatch(task.filename,task.source,artifact.content) : null;
  return {artifact:{summary:artifact.summary,content:artifact.content,sha256:hash(artifact.content),patch,
    ...(typeof artifact.rawContent==='string'&&artifact.rawContent.length<=24000?{rawContent:artifact.rawContent}:{})},checks};
}

function prepareAttempt(task,data) {
  if (['running','cancelling','review'].includes(task.status)) fail(409,'Resolve the current attempt before starting another.');
  const hold=retryHold(task);
  if (hold) fail(409,hold);
  if (task.attempts.length>=20) fail(409,'This task has reached its 20-attempt capacity.');
  if (data.approve!==true || data.sourceHash!==task.sourceHash) fail(409,'Confirm the current source snapshot.');
  const model=need(data.model,100,'model');
  const provider=data.engine ?? (model==='fixture'?'fixture':'ollama');
  if(scopedTerminal&&provider!=='fixture')fail(409,'This disposable preview uses the scoped fixture.');
  if (!Object.hasOwn(providers,provider) || (provider==='fixture')!==(model==='fixture')) fail(400,'Choose a supported route.');
  const backend=provider==='fixture'?'fixture':data.backend??'ollama';
  if(!['fixture','ollama','llamacpp'].includes(backend)||(backend==='llamacpp'&&provider!=='opencode')||
      (backend==='fixture'&&provider!=='fixture'))fail(400,'Choose a supported local model route.');
  const approvedModelDigest=provider==='fixture'||backend==='llamacpp'?null:data.modelDigest;
  const approvedModelFingerprint=backend==='llamacpp'?data.modelFingerprint:null;
  const approvedIdentity=backend==='llamacpp'?approvedModelFingerprint:approvedModelDigest;
  if(provider!=='fixture'&&!matchesModelIdentity(approvedIdentity,approvedIdentity))
    fail(400,'Refresh routes and select a model with available identity information.');
  const revision=approvedRouteRevision(data);
  const scopeBinding=[task.sourceHash,task.request,task.expected,task.kind,model,provider,backend,approvedIdentity];
  if(revision!==undefined)scopeBinding.push(['routeRevision',revision]);
  const attempt={id:randomUUID(), model,provider,started:now(),status:'running', usage:null,
    backend,approvedModelDigest,approvedModelFingerprint,
    ...(revision!==undefined?{approvedRouteRevision:revision}:{}),scopeHash:hash(JSON.stringify(scopeBinding))};
  attempt.execution={phase:'claimed',claimId:attempt.id,claimedAt:now()};
  return attempt;
}

function beginAttempt(task,attempt,submission,queueClaim=null) {
  const relay=scopedTerminal?.create();
  if(relay)attempt.terminalMode='scoped';
  if(submission)attempt.submission=submission;
  task.model=attempt.model;
  task.attempts.push(attempt);
  task.status='running';
  save(task,'attempt.approved_and_started');
  attempt.terminal=[];
  const id=task.id;
  const run={taskId:id,queueClaim,attemptId:attempt.id,get version(){return task.version;},
    controller:new AbortController(),chars:0,lastActivity:now(),terminal:attempt.terminal,relay,
    persistTerminal:at=>saveRow.run(id,at,JSON.stringify(task)),
    control:createTerminalControl(attempt.id,{relay})};
  addTerminal(run,'Scope approved. Checking the selected route.');
  active=run;
  return run;
}

function scheduleQueue() {
  if(active||queueDispatching||twoFile||scopedTerminal||closingWorkspace)return;
  const next=queue.next();
  if(!next)return;
  const {won,record}=queue.claim(next.id);
  if(!won)return;
  const preflight={job:record,controller:new AbortController()};
  queueDispatching=preflight;
  void dispatchQueued(preflight);
}

async function dispatchQueued({job,controller}) {
  const signal=controller.signal;
  const settle=(state,reason)=>queue.settle(job.id,job.claimId,{state,reason});
  try {
    let row=find.get(job.taskId);
    let task=row?JSON.parse(row.data):null;
    const current=()=>task&&String(task.version)===job.taskVersion&&
      (task.workstationLink?.id??null)===job.linkId;
    if(!current())return settle('held','task_changed');
    if(task.workstationLink) {
      const link=task.workstationLink;
      const snapshot=await workstationGitHub.readPull(link,{signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
      signal.throwIfAborted();
      row=find.get(job.taskId);
      task=row?JSON.parse(row.data):null;
      if(!current())return settle('held','task_changed');
      task.workstationLink.snapshot=snapshot;
      const result=reconcileGitHubWork(link,snapshot,Date.now());
      if(result.state!=='current') {
        saveRow.run(task.id,row.updated??now(),JSON.stringify(task));
        return settle(result.state==='retire'?'cancelled':'held',
          result.state==='retire'?'github_work_closed':'github_head_changed');
      }
    }
    if(closingWorkspace)return settle('held','workspace_closing');
    const data=queue.dispatchInput(job.id);
    const submission=prepareRunSubmission(task.id,data);
    if(!submission) return settle('held','approval_missing');
    if(replayRunSubmission(task,submission))return settle('completed','attempt_already_recorded');
    const attempt=prepareAttempt(task,data);
    const scope=requiredCheck(task);
    if(workstationEvidence||scope) {
      const evidence=await readTaskEvidence(task,attempt.scopeHash);
      signal.throwIfAborted();
      const latestRow=find.get(job.taskId);
      if(!latestRow||JSON.parse(latestRow.data).version!==task.version||closingWorkspace)
        return settle('held','task_changed');
      const badRead=evidence?.ok===false&&!['evidence-not-found'].includes(evidence.code);
      if(badRead||(scope||evidence?.testPlan)&&(!scope||!evidence?.scopeBound||
          task.workstationLink?.head!==scope.head||evidence.testPlan?.repoRevision!==scope.head||
          evidence.testPlan?.checkSetDigest!==scope.checkSetDigest||
          evaluateTestReadiness({plan:evidence.testPlan,observation:evidence.observation,now:Date.now}).status!=='ready'))
        return settle('held','test_readiness_unverified');
      if(task.workstationLink&&reconcileGitHubWork(task.workstationLink,task.workstationLink.snapshot,Date.now()).state!=='current')
        return settle('held','github_readback_unverified');
    }
    signal.throwIfAborted();
    const run=beginAttempt(task,attempt,submission,job);
    void execute(task,run);
  } catch(error) {
    if(signal.aborted)settle('cancelled','stopped');
    else settle('held',error instanceof WorkstationGitHubError?'github_readback_unverified':'dispatch_preflight_failed');
  } finally {
    queueDispatching=null;
    if(!active)queueMicrotask(scheduleQueue);
  }
}

function queueRun(task,data) {
  if(twoFile||scopedTerminal)fail(409,'The Work queue is unavailable in this preview.');
  const submission=prepareRunSubmission(task.id,data);
  if(!submission||!data.routeRevision)fail(400,'Approve a current route with a unique request ID.');
  const {requestId,version,sourceHash,approve,model,engine,backend,modelDigest,modelFingerprint,routeRevision}=data;
  const input={requestId,version,sourceHash,approve,model,engine,backend,modelDigest,modelFingerprint,routeRevision};
  const previous=queue.get(requestId);
  if(previous && previous.taskId!==task.id)fail(409,'This queue request belongs to different work.');
  if(!previous) {
    if(version!==task.version)fail(409,'This task changed. Refresh and review its current state.');
    if(taskQueued(task.id))fail(409,'This task already has an attempt in the queue.');
    if(replayRunSubmission(task,submission))fail(409,'This request has already been used for a direct run.');
    prepareAttempt(task,data);
  }
  return queue.enqueue({id:requestId,taskId:task.id,taskVersion:version,
    routeId:submission.fingerprint,linkId:previous?previous.linkId:task.workstationLink?.id??null},input);
}

function enqueueResponse(task,data) {
  const result=queueRun(task,data);
  queueMicrotask(scheduleQueue);
  return {status:result.created?202:200,job:publicQueueJob(result.record)};
}

async function linkWorkstationPull(task,data,requireSession) {
  if(Object.keys(data).some(key=>!['version','url','repin'].includes(key))||
      (data.repin!==undefined&&data.repin!==true))
    fail(400,'Choose a supported pull request link action.');
  if(data.version!==task.version)fail(409,'Review the current task before linking a pull request.');
  if(active?.taskId===task.id||taskQueued(task.id))
    fail(409,'Stop the queued work before changing its GitHub link.');
  const saved=task.workstationLink;
  let link;
  try {
    const {owner,repo,number,url}=parseWorkstationPullUrl(data.url);
    const signal=AbortSignal.timeout(10000);
    const meta=await githubGet('/repos/'+owner+'/'+repo,{signal});
    if(!Number.isSafeInteger(meta?.id)||meta.id<=0||meta.private!==false||
        meta.full_name?.toLowerCase()!==(owner+'/'+repo).toLowerCase())throw new WorkstationGitHubError('github-identity-mismatch');
    const sameLink=saved?.url.toLowerCase()===url.toLowerCase()&&saved.repoId===meta.id;
    if((!sameLink||data.repin)&&(task.status!=='draft'||retryHold(task)))
      fail(409,'Create a draft to change the pull request or pin.');
    const pin=sameLink?saved.head:'0'.repeat(40);
    const request={owner,repo,repoId:meta.id,number,head:pin,visibility:'public'};
    const snapshot=await workstationGitHub.readPull(request,{signal});
    if((!sameLink||data.repin)&&snapshot.status!=='open')fail(409,'Choose an open pull request.');
    if(Date.now()-snapshot.observedAtMs>=60_000)fail(409,'Pull request readback expired.');
    link={...request,url,id:sameLink&&!data.repin?saved.id:randomUUID(),head:!sameLink||data.repin?snapshot.head:pin,snapshot};
  } catch(error) {
    if(error.status===400||error.status===409)throw error;
    fail(409,'The public GitHub pull request could not be verified.');
  }
  requireSession();
  const current=find.get(task.id);
  if(!current||JSON.parse(current.data).version!==task.version||active?.taskId===task.id||
      taskQueued(task.id))
    fail(409,'This task changed. Refresh and review its current state.');
  task.workstationLink=link;
  save(task,'workstation.github_linked');
  return view(task);
}

async function execute(task, run) {
  const attempt = latest(task);
  try {
    const adapter = providers[attempt.provider];
    const backend=attempt.backend??'ollama';
    const choices = await adapter.models({backend});
    const selected = choices.find(model => model.id === task.model &&
      (model.backend??(attempt.provider==='fixture'?'fixture':'ollama'))===backend);
    if (!selected) throw Error('The selected local model is unavailable or exceeds the configured model limit.');
    const approvedIdentity=backend==='llamacpp'?attempt.approvedModelFingerprint:attempt.approvedModelDigest;
    const reportedIdentity=backend==='llamacpp'?selected.fingerprint:selected.digest;
    if(attempt.provider!=='fixture'&&!matchesModelIdentity(approvedIdentity,reportedIdentity))
      throw Error('The model identity changed or is unavailable. Refresh routes and approve the current model again.');
    run.controller.signal.throwIfAborted();
    const currentRoute=inspectedRoute({...selected,engine:attempt.provider},freemem());
    const readiness=currentRoute.readiness;
    if(!readiness.eligible)throw Error(readiness.reason);
    if(attempt.approvedRouteRevision!==undefined) {
      const observedRevision=routeRevision(currentRoute);
      if(!matchesModelIdentity(attempt.approvedRouteRevision,observedRevision))
        throw Error('The selected route changed after review. Refresh routes and approve the current route again.');
      attempt.observedRouteRevision=observedRevision;
    }
    if(backend==='llamacpp') {
      attempt.modelFingerprint=selected.fingerprint;
      attempt.identityKind='server-metadata';
    } else attempt.modelDigest=selected.digest;
    attempt.quantization = selected.quantization ?? null;
    run.controller.signal.throwIfAborted();
    attempt.execution.phase='dispatching';
    attempt.execution.dispatchedAt=now();
    // Persist before crossing the provider boundary. A crash after this point
    // is conservatively treated as an unknown outcome.
    save(task,'attempt.dispatching');
    const signal=AbortSignal.any([run.controller.signal, AbortSignal.timeout(120000)]);
    if(run.relay) {
      await run.relay.run({signal,terminal:message=>addTerminal(run,message),recordProgress(completed,total){
        const at=now();
        run.steps??={measured:true,source:'worker',unit:'checks',samples:[],
          currentStep:{index:1,label:'Isolated terminal checks'}};
        Object.assign(run.steps,{completed,total});
        run.steps.samples.push({at,done:completed});
        run.lastActivity=at;attempt.progress=run.steps;
        run.persistTerminal(at);
      }});
      attempt.execution.phase='settled';
    }
    const result = await adapter.run({...task,backend}, {
      attemptId:attempt.id,
      signal,
      progress(chars) { if (chars !== run.chars) { run.chars=chars; run.lastActivity=now(); } },
      terminal(message) { addTerminal(run,message); },
    });
    attempt.usage = result.usage;
    if (result.settled===true) attempt.execution.phase='settled';
    else recordOutcomeUncertainty(attempt,now());
    if (result.sessionId) attempt.engineSessionId=result.sessionId;
    Object.assign(attempt,inspect(task,result));
    task.status = attempt.artifact ? 'review' : 'failed';
  } catch (error) {
    recordObservedUsage(attempt,error);
    if((run.relay&&error.processExited===true)||(attempt.provider==='fixture'&&!run.relay&&attempt.execution.phase==='dispatching'))
      attempt.execution.phase='settled';
    recordOutcomeUncertainty(attempt,now());
    task.status = run.controller.signal.aborted ? 'cancelled' : 'failed';
    attempt.problem = run.controller.signal.aborted
      ? attempt.execution.phase==='settled' && run.relay ? 'The scoped terminal process exited.'
        : error.processExited ? error.message : 'CydeWorks AI ended its request. Provider process termination has not been verified.'
      : error.name === 'TimeoutError' ? 'The local request exceeded 120 seconds. Check the recovery status before trying again.'
      : error instanceof TypeError || error instanceof SyntaxError ? 'The local provider connection or response was invalid.'
      : error.message;
  } finally {
    run.control.close();
    appendTerminalLine(run.terminal,now(),'Attempt '+task.status+'.');
    attempt.terminal=run.terminal;
    attempt.status=task.status;
    attempt.ended=now();
    attempt.elapsedMs=Date.parse(attempt.ended)-Date.parse(attempt.started);
    save(task,'attempt.'+task.status);
    try {
      if(run.queueClaim) {
        const {id,claimId}=run.queueClaim;
        if(attempt.recovery?.state==='unresolved')
          queue.reconcileInterrupted();
        else queue.settle(id,claimId,{state:task.status==='review'?'completed':task.status==='cancelled'?'cancelled':'failed'});
      }
    } finally {
      active=undefined;
      scheduleQueue();
    }
  }
}

function addTerminal(run,message) {
  const at=now();
  if (appendTerminalLine(run.terminal,at,message)) run.persistTerminal(at);
}

function readTerminalReplay(id,params) {
  const attemptId=params.get('attemptId'),cursor=params.get('after')??'0',includeLive=params.get('live');
  if(!uuid.test(attemptId??'')||!/^(?:0|[1-9][0-9]{0,15})$/.test(cursor)||
      (includeLive!==null && includeLive!=='1')||
      [...params.keys()].some(key=>!['attemptId','after','live'].includes(key)||params.getAll(key).length!==1))
    fail(400,'Choose one attempt and an optional terminal cursor.');
  if(includeLive && active?.taskId===id && active.attemptId===attemptId)
    return {...terminalReplay({id:attemptId,terminal:active.terminal},Number(cursor)),version:active.version,live:liveTerminal(active)};
  const row=find.get(id);
  if(!row)fail(404,'Task not found.');
  const attempt=JSON.parse(row.data).attempts.find(candidate=>candidate.id===attemptId);
  if(!attempt)fail(404,'No such terminal attempt.');
  const replay=terminalReplay(attempt,Number(cursor));
  return includeLive?{...replay,live:null}:replay;
}

async function jsonBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') fail(415,'Use application/json.');
  const chunks = [];
  let size=0;
  for await (const chunk of request) {
    size+=chunk.length;
    if (size>48000) fail(413,'Request exceeds the input limit.');
    chunks.push(chunk);
  }
  try {
    const data=JSON.parse(Buffer.concat(chunks).toString());
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400,'Expected a JSON object.');
    return data;
  } catch {
    fail(400,'Invalid JSON request.');
  }
}

const server=http.createServer(async (req,res) => {
  expireIdleSession();
  const sessionAtArrival=session;
  const send=(status,value) => {
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
    res.end(JSON.stringify(value));
  };
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"+
    (uiMode==='experience'?"; img-src 'self'":""));
  try {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) ||
        req.headers['sec-fetch-site'] === 'cross-site' || req.headers['sec-fetch-site'] === 'same-site') fail(403,'Use the CydeWorks AI loopback address.');
    const url=new URL(req.url,origin);
    const path=url.pathname;
    if(path==='/api/health') {
      if(req.method!=='GET') {
        res.setHeader('Allow','GET');
        fail(405,'Use GET to check preview health.');
      }
      return send(200,{status:'ready',serverRevision});
    }
    if(path==='/api/build' && req.method==='GET')return send(200,buildInfo);
    if (req.method==='GET' && assets.has(path)) {
      const asset=assets.get(path);
      res.writeHead(200,{'Content-Type':asset.type+'; charset=utf-8'});
      return res.end(asset.data);
    }
    if(demo)fail(404,'The demo uses synthetic tasks in this tab.');
    if (req.method==='POST' && req.headers.origin !== origin) fail(403,'A same-origin approval is required.');
    if (req.method==='POST' && path==='/api/session') {
      const data=await jsonBody(req);
      if (!equal(data.key,key)) fail(401,'Choose this workspace’s access.key file.');
      expireIdleSession();
      if(sessionAtArrival!==session)fail(409,'The workspace was locked while unlocking. Choose the access file again.');
      lastSessionActivity=Date.now();
      res.setHeader('Set-Cookie','bfe_session='+session+'; HttpOnly; SameSite=Strict; Path=/api');
      return send(200,{authorized:true});
    }
    const sessionCookies=req.headers.cookie?.split(';').map(value=>value.trim()).filter(value=>value.startsWith('bfe_session='))??[];
    const requireSession=()=>{
      expireIdleSession();
      if (sessionCookies.length!==1 || !equal(sessionCookies[0].slice('bfe_session='.length),session))
        fail(401,'Unlock this workspace with its local access.key file.');
    };
    requireSession();
    const authenticatedBody=async()=>{
      const data=await jsonBody(req);
      // Lock may have happened while an authenticated body was still arriving.
      requireSession();
      return data;
    };
    if(path==='/api/staging/two-file' || path.startsWith('/api/staging/two-file/')) {
      if(!twoFile) fail(404,'This workspace has no staged coding task.');
      if(path==='/api/staging/two-file' && req.method==='GET') return send(200,twoFile.status());
      if(path==='/api/staging/two-file/download') {
        if(req.method!=='POST') fail(405,'Use POST to download the checked patch.');
        const data=await authenticatedBody();
        if(twoFile.status().decision!=='accepted')fail(409,'Accept this checked patch before downloading.');
        const patch=twoFile.download(data);
        requireSession();
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="measurement-limits.patch"'});
        return res.end(patch);
      }
      if(path==='/api/staging/two-file/review') {
        if(req.method!=='POST')fail(405,'Use POST to review the checked proposal.');
        return send(200,twoFile.review(await authenticatedBody()));
      }
      const action=path==='/api/staging/two-file/start'?'start':path==='/api/staging/two-file/stop'?'stop':null;
      if(!action) fail(404,'Unknown two-file action.');
      if(req.method!=='POST') fail(405,'Use POST for this action.');
      const data=await authenticatedBody();
      if(action==='start' && active)fail(409,'Another workspace attempt is still active.');
      const result=twoFile.act(action,data);
      return send(200,result);
    }
    if(path==='/api/session/lock') {
      if(req.method!=='POST')fail(405,'Use POST to lock the workspace.');
      const data=await authenticatedBody();
      if(Object.keys(data).length)fail(400,'Use an empty object to lock the workspace.');
      revokeSession();
      res.setHeader('Set-Cookie','bfe_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/api');
      return send(200,{locked:true,scope:'all-workspace-views',terminalControlReleased:true,
        stopsWork:false,requiresAccessFile:true});
    }
    if(path==='/api/session/activity' && req.method==='POST') {
      const data=await authenticatedBody();
      if(Object.keys(data).length)fail(400,'Use an empty activity record.');
      lastSessionActivity=Date.now();
      return send(200,{active:true});
    }
    if(path==='/api/cost-presentation'||path==='/api/handoffs/review') {
      if(req.method!=='POST')fail(405,'Use POST for a bounded review request.');
      const data=await authenticatedBody();
      const result=path==='/api/cost-presentation'?presentSubmittedCost(data):
        reviewSubmittedHandoff(data,db.prepare('SELECT id FROM tasks').all().map(row=>row.id));
      return send(result.ok?200:400,result);
    }
    if(path==='/api/subscriptions' && req.method==='GET') return send(200,subscriptionService.inventory());
    if(path==='/api/subscriptions/refresh' && req.method==='POST') {
      const data=await authenticatedBody();
      if(Object.keys(data).length)fail(400,'A subscription check does not accept task content.');
      const result=await subscriptionService.refresh();
      requireSession();
      return send(200,result);
    }
    if(path==='/api/subscriptions/codex/login' && req.method==='POST') {
      const data=await authenticatedBody();
      if(Object.keys(data).length)fail(400,'Sign-in does not accept credentials here.');
      const result=await subscriptionService.login();
      requireSession();
      return send(200,result);
    }
    if(path==='/api/subscriptions/policy' && req.method==='POST') {
      const data=await authenticatedBody();
      return send(200,subscriptionService.savePolicy(data));
    }
    if(req.method==='POST'&&path==='/api/router/evaluate') {
      const data=await authenticatedBody();
      const result=evaluateSubmittedBatch(data,now());
      return send(result.ok?200:400,result);
    }
    const adviceMatch=/^\/api(?:\/tasks\/([a-f0-9-]{36}))?\/auto-route$/.exec(path);
    if(adviceMatch && (req.method==='GET'||req.method==='POST')) {
      if(!subscriptionAdvice)fail(404,'Subscription checks are unavailable in this preview.');
      const taskId=adviceMatch[1];
      if(taskId&&!find.get(taskId))fail(404,'Task not found.');
      if(req.method==='POST') {
        const data=await authenticatedBody();
        if(Object.keys(data).length!==0)fail(400,'A quota check does not accept task content.');
        await subscriptionAdvice.refresh();
        requireSession();
      }
      const row=taskId?find.get(taskId):null;
      if(taskId&&!row)fail(404,'Task not found.');
      return send(200,subscriptionAdvice.describe(row?JSON.parse(row.data):null));
    }
    const readinessMatch=/^\/api\/tasks\/([a-f0-9-]{36})\/readiness$/.exec(path);
    if (req.method==='GET' && (path==='/api/models'||readinessMatch)) {
      if(readinessMatch&&!find.get(readinessMatch[1]))fail(404,'Task not found.');
      const inventoryObservedAtMs=Date.now();
      const [inspection,codeCheck,llamaCheck]=await Promise.allSettled(scopedTerminal
        ?[{models:[]},'missing',{models:[]}]
        :[ollama.inspect(),opencode.availability(),llamaCpp.inspect()]);
      const installed=inspection.status==='fulfilled'?inspection.value.models:[];
      const engines=codeCheck.status==='fulfilled'&&codeCheck.value==='present'?installed:[];
      const llamaModels=codeCheck.status==='fulfilled'&&codeCheck.value==='present'&&llamaCheck.status==='fulfilled'
        ?llamaCheck.value.models:[];
      const diagnostics=buildReadiness(inspection,codeCheck);
      if(llamaCpp.configured&&llamaCheck.status==='rejected')diagnostics.messages.push({code:'llamacpp_unavailable',
        text:'Could not verify the configured local llama.cpp model. Check the service and refresh routes.'});
      const available=freemem();
      const models=[...engines.map(model=>({...model,engine:'opencode'})),
        ...llamaModels.map(model=>({...model,engine:'opencode'})),
        ...installed.map(model=>({...model,engine:'ollama'})),
        ...(await fixture.models()).map(model=>({...model,engine:'fixture'}))];
      requireSession(); // Do not disclose probe results to a view locked while waiting.
      if(readinessMatch) {
        // Re-read after asynchronous probes: do not bind evidence to a stale task.
        const current=find.get(readinessMatch[1]);
        if(!current)fail(404,'Task not found.');
        return send(200,{...inspectTaskConnections(JSON.parse(current.data),models,
          {now:now(),freeBytes:available,endpoints:{ollama:ollamaEndpoint,llamacpp:llamaCpp.endpoint}}),diagnostics});
      }
      return send(200,{...buildRouteInventory(models.map(model=>inspectedRoute(model,available)),
        {observedAtMs:inventoryObservedAtMs}),diagnostics,autoRouteAvailable:!!subscriptionAdvice});
    }
    if(req.method==='GET'&&path==='/api/workstation/queue')
      return send(200,{jobs:queue.list().filter(job=>find.get(job.taskId)).map(publicQueueJob)});
    if (req.method==='GET' && path==='/api/tasks') {
      const tasks=all(),fixed=fixedTask();
      if(fixed)tasks.unshift(fixed);
      return send(200,{tasks:tasks.map(({id,title,kind,status,workflow}) => ({id,title,kind,status,...(workflow?{workflow}:{}),
        queue:publicQueueJob(queue.forTask(id))}))});
    }
    if (req.method==='GET' && path==='/api/attention') {
      const tasks=all(),fixed=fixedTask();
      if(fixed)tasks.unshift(fixed);
      return send(200,{tasks:tasks.map(taskAttention).filter(Boolean)});
    }
    if(req.method==='GET' && path==='/api/archive') {
      const {after,limit}=pageOptions(url.searchParams);
      const rows=archivePage.all(after,limit+1);
      const tasks=rows.slice(0,limit).map(row=>{
        const {id,title,status,version}=JSON.parse(row.data);
        return {id,title,status,version,archivedAt:row.archived_at};
      });
      return send(200,{tasks,nextCursor:rows.length>limit?tasks.at(-1).id:null});
    }
    if(req.method==='GET' && (path==='/api/receipts' || path==='/api/audit')) {
      const {tasks,nextCursor,total}=indexPage(url.searchParams);
      if(path==='/api/receipts') return send(200,{total,nextCursor,receipts:tasks.map(task=>({
        id:task.id,title:task.title,status:task.status,envelope:exportReceipt(task),
      }))});
      const removals=db.prepare('SELECT reference,removed_at AS removedAt,scope FROM task_removal_audit ORDER BY id DESC LIMIT 100').all();
      return send(200,{total,nextCursor,tasks:tasks.map(taskAuditMetadata),removals});
    }
    if(path==='/api/receipts/analytics') {
      if(req.method!=='GET') {
        res.setHeader('Allow','GET');
        fail(405,'Use GET to read workspace receipt analytics.');
      }
      const fixed=fixedTask();
      const workspaceTasks=workspaceTaskCount.get().count+(fixed?1:0);
      const rows=receiptSnapshot.all();
      if(fixed)rows.unshift({data:JSON.stringify(fixed)});
      if(rows.length>100)rows.length=100;
      const envelopes=[];
      let unrunDrafts=0;
      for(const {data} of rows) {
        const envelope=exportReceipt(JSON.parse(data));
        if(!envelope.available && envelope.reasons.length===1 && envelope.reasons[0].code==='no-attempts-recorded') unrunDrafts++;
        else envelopes.push(envelope);
      }
      const summary=summarizeReceiptExports(envelopes,{maxEnvelopes:100});
      if(!summary.ok)fail(500,'Saved receipts could not be summarized.');
      return send(200,{coverage:{workspaceTasks,checkedTasks:rows.length,unrunDrafts,omittedTasks:workspaceTasks-rows.length},summary});
    }
    if (req.method==='GET' && path==='/api/removal-audit') {
      return send(200,{records:db.prepare('SELECT reference,removed_at AS removedAt,scope FROM task_removal_audit ORDER BY id DESC LIMIT 100').all()});
    }
    const runLookup=/^\/api\/tasks\/([a-f0-9-]{36})\/run-submissions\/([a-f0-9-]{36})$/.exec(path);
    if(req.method==='GET'&&runLookup) {
      const row=find.get(runLookup[1]);
      if(!row)fail(404,'Task not found.');
      const task=JSON.parse(row.data),attempt=findRunSubmission(task,runLookup[2]);
      if(!attempt)fail(404,'No recorded run submission was found.');
      return send(200,submissionResult(task,attempt,true));
    }
    const copyLookup=/^\/api\/draft-copies\/([a-f0-9-]{36})$/.exec(path);
    if(req.method==='GET'&&copyLookup) {
      const copy=db.prepare('SELECT draft_id FROM task_draft_copies WHERE request_id=?').get(copyLookup[1]);
      if(!copy)fail(404,'No saved copy result is visible.');
      if(!find.get(copy.draft_id))fail(410,'The recorded copy was removed.');
      return send(200,{taskId:copy.draft_id});
    }
    const closeDraftRequest=/^\/api\/draft-creates\/([a-f0-9-]{36})\/close$/.exec(path);
    if(req.method==='POST' && closeDraftRequest) {
      const data=await authenticatedBody(),id=closeDraftRequest[1];
      if(!uuid.test(id) || Object.keys(data).length)fail(400,'Close a single pending draft request.');
      const previous=createdDraft.get(id);
      if(previous?.task_id)fail(409,'The draft was already created. Check the saved draft.');
      if(!previous)saveDraftIdentity.run(id,'','');
      return send(200,{closed:true});
    }
    const createLookup=/^\/api\/draft-creates\/([a-f0-9-]{36})$/.exec(path);
    if(req.method==='GET' && createLookup) {
      const record=createdDraft.get(createLookup[1]);
      if(!record)fail(404,'No saved draft was found for this request.');
      if(!record.task_id)fail(410,'This draft request was closed.');
      if(!find.get(record.task_id))fail(410,'The draft was created and its active record is no longer available.');
      return send(200,{taskId:record.task_id});
    }
    if (req.method==='POST' && path==='/api/tasks') {
      const created=createDraft(await authenticatedBody());
      return send(created.status,view(created.task));
    }
    const match=/^\/api\/tasks\/([a-f0-9-]{36})(?:\/(scope|run|queue|queue-stop|queue-reconcile|workstation-link|cancel|review|revise|export|receipt|artifact|terminal|removal-preview|remove|copy-draft|archive|restore|apply))?$/.exec(path);
    if (!match) fail(404,'Route not found.');
    const [,id,action]=match;
    if(action==='apply') {
      if(!fixedWork || id!==twoFile.taskId || !twoFile.apply) fail(404,'This task has no local Apply destination.');
      if(req.method!=='POST') fail(405,'Use POST to apply the accepted patch.');
      const data=await authenticatedBody();
      return send(200,twoFile.apply(fixedWork.authorizeQualifiedApply(fixedTask(),data)));
    }
    if(fixedWork && id===twoFile.taskId) {
      const task=fixedTask();
      if(req.method==='GET' && !action)return send(200,task);
      if(req.method==='GET' && action==='receipt')return send(200,exportReceipt(task,{timebase:url.searchParams.get('timebase')??undefined}));
      if(req.method==='GET' && action==='artifact') {
        const binding=artifactDownloadRequest(url.searchParams),attempt=latest(task);
        if(task.status!=='accepted' || binding.version!==task.version || binding.attemptId!==attempt.id ||
            binding.artifactHash!==task.qualified.patchSha256 || binding.format!=='patch')
          fail(409,'Review the accepted checked patch before downloading.');
        const patch=twoFile.download({requestId:task.qualified.requestId,patchSha256:binding.artifactHash});
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="measurement-limits.patch"',
          'x-artifact-sha256':binding.artifactHash});
        return res.end(patch);
      }
      fail(409,'Use the controls for this fixed task in Work.');
    }
    if(req.method==='POST' && ['archive','restore'].includes(action))return send(200,moveArchive(id,action,await authenticatedBody()));
    if(action==='artifact') {
      if(req.method!=='GET')fail(405,'Use GET to download an accepted proposal.');
      const row=find.get(id);
      if(!row)fail(404,'Task not found.');
      const download=acceptedArtifactDownload(JSON.parse(row.data),artifactDownloadRequest(url.searchParams));
      const bytes=Buffer.from(download.content,'utf8');
      res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8',
        'Content-Disposition':'attachment; filename="'+download.filename+'"',
        'Content-Length':bytes.length,'X-Artifact-SHA256':download.sha256});
      return res.end(bytes);
    }
    if(req.method==='GET'&&action==='terminal')return send(200,readTerminalReplay(id,url.searchParams));
    if (req.method==='GET' && (!action || ['export','receipt','removal-preview'].includes(action))) {
      const row=find.get(id);
      if (!row) fail(404,'Task not found.');
      const task=JSON.parse(row.data);
      if(!action&&workstationEvidence) {
        const hostEvidence=await readTaskEvidence(task);
        requireSession();
        const latestRow=find.get(id);
        if(!latestRow)fail(404,'Task not found.');
        const current=JSON.parse(latestRow.data);
        return send(200,view(current,current.version===task.version?hostEvidence:null));
      }
      return send(200,action==='export' ? exportTask(task,url.searchParams.get('mode')??'standard')
        :action==='receipt'?exportReceipt(task,{timebase:url.searchParams.get('timebase')??undefined})
        :action==='removal-preview'?previewRemoval(task,{secret:removalSecret,active:active?.taskId===id}):view(task));
    }
    if (req.method!=='POST') fail(405,'Unsupported method.');
    const data=await authenticatedBody();
    // Read after awaiting the body, so concurrent submissions use current state.
    const row=find.get(id);
    if (!row) fail(404,'Task not found.');
    const task=JSON.parse(row.data);
    if(action==='queue') {
      const result=enqueueResponse(task,data);
      return send(result.status,{job:result.job});
    }
    if(action==='queue-stop') {
      if(!uuid.test(data.jobId??'')||Object.keys(data).length!==1)fail(400,'Choose the queued job to stop.');
      const job=queue.get(data.jobId);
      if(job?.taskId!==id)fail(404,'Queued job not found.');
      if(job.state==='dispatching'&&queueDispatching?.job.id===job.id&&active?.taskId!==id) {
        queueDispatching.controller.abort();
        const result=queue.settle(job.id,job.claimId,{state:'cancelled',reason:'stopped'});
        return send(200,{job:publicQueueJob(result.record)});
      }
      if(job.state!=='queued'&&job.state!=='cancelled')fail(409,'Use the active attempt controls or review its outcome.');
      const stopped=queue.stop(job.id);
      scheduleQueue();
      return send(200,{job:publicQueueJob(stopped)});
    }
    if(action==='queue-reconcile') {
      if(!uuid.test(data.jobId??'')||data.confirm!==true||
          Object.keys(data).sort().join(',')!=='confirm,jobId,version')fail(400,'Confirm verified provider Stop for this job.');
      if(data.version!==task.version)fail(409,'The task changed. Review its current state.');
      const job=queue.get(data.jobId);
      if(job?.taskId!==id)fail(404,'Queued job not found.');
      const result=queue.releaseAttestedStop(job.id);
      if(!result)fail(409,'This job has no unresolved dispatch slot.');
      scheduleQueue();
      return send(200,{job:publicQueueJob(result)});
    }
    if(action==='workstation-link')return send(200,await linkWorkstationPull(task,data,requireSession));
    const submission=action==='run'?prepareRunSubmission(id,data):null;
    const recordedAttempt=action==='run'?replayRunSubmission(task,submission):null;
    if(recordedAttempt)return send(200,{...view(task),runSubmission:submissionResult(task,recordedAttempt,true)});
    if(action==='copy-draft') {
      if(data.confirm!==true||!Number.isSafeInteger(data.version)||data.version<0||
          typeof data.requestId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(data.requestId))
        fail(400,'Confirm the saved scope with a valid copy request.');
      db.exec('BEGIN IMMEDIATE');
      let draft,reused=false;
      try {
        const existing=db.prepare('SELECT * FROM task_draft_copies WHERE request_id=?').get(data.requestId);
        if(existing) {
          if(existing.source_id!==id||existing.source_version!==data.version)fail(409,'This copy request belongs to a different scope.');
          const saved=find.get(existing.draft_id);
          if(!saved)fail(410,'The recorded copy was removed. This request cannot recreate it.');
          draft=JSON.parse(saved.data);reused=true;
        } else {
          const current=JSON.parse(find.get(id).data);
          if(current.version!==data.version)fail(409,'The task changed. Review the current scope before copying.');
          if(workspaceTaskCount.get().count>=100)fail(409,'This workspace has reached its 100-task capacity.');
          draft={id:randomUUID(),version:0,status:'draft',...scope(copiedDraftScope(current,{active:active?.taskId===id})),
            model:null,attempts:[],events:[]};
          save(draft,'task.copied_as_draft');
          db.prepare('INSERT INTO task_draft_copies VALUES (?,?,?,?)').run(data.requestId,id,data.version,draft.id);
        }
        db.exec('COMMIT');
      } catch(error){db.exec('ROLLBACK');throw error;}
      return send(reused?200:201,{task:view(draft),reused});
    }
    if (action==='terminal') {
      if (active?.taskId!==id || (!active.relay&&latest(task)?.provider!=='opencode')) fail(409,'No active managed terminal.');
      const run=active;
      const result=run.control.command(data);
      if(data.command==='resume'&&run.steps) {
        run.lastActivity=now();
        run.steps.samples=[{at:run.lastActivity,done:run.steps.completed}];
      }
      if(result.stop)run.controller.abort();
      if(result.message)addTerminal(run,result.message);
      return send(200,result.response);
    }
    if (data.version!==task.version) fail(409,'This task changed. Refresh and review its current state.');
    if (action==='remove') {
      if(taskQueued(id))fail(409,'Stop the queued attempt before removing the task.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const currentRow=find.get(id);
        if(!currentRow)fail(404,'Task not found.');
        const current=JSON.parse(currentRow.data);
        verifyRemoval(current,data,{secret:removalSecret,active:active?.taskId===id});
        const removed=db.prepare('DELETE FROM tasks WHERE id=?').run(id);
        if(removed.changes!==1)fail(409,'The task changed. Refresh before trying again.');
        db.prepare('INSERT INTO task_removal_audit (reference,removed_at,scope) VALUES (?,?,?)')
          .run(hash('task-removal:'+id),now(),'workspace-record-only-v1');
        db.exec('COMMIT');
      } catch(error) {db.exec('ROLLBACK');throw error;}
      return send(200,{removed:true,scope:'workspace-record-only-v1'});
    } else if (action==='scope') {
      if(taskQueued(id))fail(409,'Stop the queued attempt before changing the task.');
      if (task.status!=='draft') fail(409,'Create a new task to change an already approved scope.');
      Object.assign(task,scope(data));
      save(task,'scope.updated');
      return send(200,view(task));
    } else if (action==='run') {
      if(submission&&queue.get(submission.requestId))
        fail(409,'This approval was already recorded for the Work queue.');
      if(task.workstationLink)fail(409,'Queue a linked attempt so its GitHub head is verified before dispatch.');
      if(active||queueDispatching||queue.hasActiveSlot()||twoFile?.isActive?.()||taskQueued(id))
        fail(409,'Another attempt is still active or awaiting recovery.');
      const attempt=prepareAttempt(task,data);
      const run=beginAttempt(task,attempt,submission);
      send(202,{...view(task),...(submission?{runSubmission:submissionResult(task,attempt,false)}:{})});
      void execute(task,run);
    } else if (action==='cancel') {
      if (active?.taskId!==id || task.status!=='running') fail(409,'No active request can be cancelled.');
      if (active.relay||latest(task)?.provider==='opencode') fail(409,'Use Stop in the managed terminal.');
      // The executor owns its in-memory copy and records the final outcome.
      active.controller.abort();
      return send(202,{status:'cancelling'});
    } else if (action==='revise') {
      const attempt=latest(task);
      if(task.status!=='review'||!attempt?.artifact||data.artifactHash!==attempt.artifact.sha256)
        fail(409,'The proposal changed or is no longer reviewable.');
      const content=need(data.content,12000,'proposal');
      if(content===attempt.artifact.content)fail(400,'The proposal has no changes to save.');
      if((attempt.operatorEdits?.length??0)>=20)fail(409,'This attempt has reached its edit limit.');
      const revised=inspect(task,{artifact:{summary:'Edited by the operator. Review the changes and checks.',content}});
      if(!revised.artifact)fail(400,'The edited proposal could not be reviewed.');
      const previous=attempt.artifact;
      attempt.originalArtifact ??= previous;
      attempt.operatorEdits ??= [];
      attempt.operatorEdits.push({previousHash:previous.sha256,artifactHash:revised.artifact.sha256,at:now()});
      attempt.artifact=revised.artifact;
      attempt.checks=revised.checks;
      save(task,'proposal.operator_edited');
      return send(200,view(task));
    } else if (action==='review') {
      const attempt=latest(task);
      if (task.status!=='review' || data.artifactHash!==attempt?.artifact?.sha256) fail(409,'The proposal changed or is no longer reviewable.');
      if (!['accepted','rejected'].includes(data.decision)) fail(400,'Choose Accept or Reject.');
      if (data.decision==='accepted' && attempt.checks.some(check => !check.pass)) fail(409,'Resolve failed checks before accepting.');
      task.status=attempt.status=data.decision;
      save(task,'review.'+data.decision);
      return send(200,view(task));
    } else fail(404,'Route not found.');
  } catch (error) {
    if (!res.headersSent) send(error.status || 500,{error:error.status ? error.message : 'CydeWorks AI could not complete this operation.'});
    else res.end();
  }
});

const utilityParent=process.env.BFE_DESKTOP_BOOTSTRAP==='1'?process.parentPort:null;
const nodeParent=process.env.BFE_DESKTOP_BOOTSTRAP==='1'&&process.channel&&process.send?true:false;
const testTimeout=database===':memory:'?Number(process.env.BFE_TEST_OWNER_TIMEOUT_MS):NaN;
const ownerTimeout=Number.isInteger(testTimeout)&&testTimeout>=100&&testTimeout<=10000?testTimeout:15000;
const ownerLease=utilityParent?createOwnerLease(ownerTimeout):null;
function desktopSend(message) {
  if(utilityParent)utilityParent.postMessage(message);
  else if(nodeParent&&process.connected)process.send(message);
}
let closingWorkspace = false;
async function closeOrphanedWorkspace() {
  if (closingWorkspace) return;
  closingWorkspace = true;
  twoFile?.close();
  active?.controller.abort();
  queueDispatching?.controller.abort();
  server.closeAllConnections();
  server.close();
  await subscriptionAdvice?.close();
  await subscriptionService.close();
  process.exit(0);
}
function desktopMessage(message) {
    if(ownerLease?.expired()){closeOrphanedWorkspace();return;}
    if(message?.type==='bfe-owner-heartbeat' && ownerLease && !ownerLease.renew()){closeOrphanedWorkspace();return;}
    if(message?.type==='bfe-status-query' && typeof message.id==='string' &&
      /^[a-f0-9-]{36}$/.test(message.id)) {
      desktopSend({type:'bfe-status-result',id:message.id,active:!!(active||queueDispatching)||!!twoFile?.isActive?.()});
    }
}
if(utilityParent) {
  utilityParent.on('message',event=>desktopMessage(event.data));
  const watchdog=setInterval(()=>{if(ownerLease.expired())closeOrphanedWorkspace();},Math.min(2000,Math.max(50,ownerTimeout/2)));
  watchdog.unref();
} else if(nodeParent) {
  process.on('message',desktopMessage);
  process.once('disconnect',closeOrphanedWorkspace);
}

server.listen(port,'127.0.0.1',() => {
  host='127.0.0.1:'+server.address().port;
  origin='http://'+host;
  for (const task of all().filter(task => task.status==='running')) {
    recordInterruption(task,now());
    save(task,'attempt.interrupted');
  }
  queue.reconcileInterrupted(job=>{
    const row=find.get(job.taskId);
    const task=row?JSON.parse(row.data):null;
    const attempt=task?findRunSubmission(task,job.id):null;
    if(!attempt)return {state:'held',reason:'provider_not_started'};
    if(attempt.recovery?.state==='unresolved')return null;
    if(attempt.status==='review'||attempt.status==='accepted'||attempt.status==='rejected')
      return {state:'completed',reason:null};
    if(['claimed','settled'].includes(attempt.execution?.phase)||attempt.recovery?.state==='retry-safe')
      return {state:'held',reason:'interrupted_safe'};
    return null;
  });
  console.log('CydeWorks AI is available at '+origin);
  if(utilityParent||nodeParent)desktopSend({type:'bfe-desktop-ready',port:server.address().port,session});
  scheduleQueue();
});
