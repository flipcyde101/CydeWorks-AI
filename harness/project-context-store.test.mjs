import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const projectId='default-workspace';
const query={projectId,taskId:'synthetic-task',scopeHash:'a'.repeat(64),entryIds:['format']};
const createInput=(entryId='format',version='1.0.0')=>({projectId,entryId,kind:'skill',
  purposeLabel:'Synthetic formatting',content:'Use an explicit newline.',
  provenance:{selectionMode:'explicit',sourceKind:'owner-authored',sourceRef:'style',version}});
const approval=entry=>({projectId,entryId:entry.entryId,version:entry.provenance.version,
  approvedBy:'owner-local',expectedDigest:entry.approvalDigest});

test('project content, approvals, version history and revocations survive a SQLite restart', async t=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const scratch=mkdtempSync(join(tmpdir(),'cyde-context-'));
  const path=join(scratch,'workspace.sqlite');
  let now=1000;
  let db=new DatabaseSync(path);
  t.after(()=>{db.close();rmSync(scratch,{recursive:true,force:true});});
  const open=()=>openStoredProjectContext(db,{clock:()=>now});
  let store=open();
  const first=store.registerEntry(createInput());
  store.approveEntry(approval(first));
  const used=store.previewRunContext(query);
  const drop=store.registerEntry(createInput('omit'));
  store.approveEntry(approval(drop));
  store.revokeEntry({projectId,entryId:'omit',revokedBy:'owner-local'});
  const editing=store.registerEntry(createInput('edit'));
  store.approveEntry(approval(editing));
  const updated=store.proposeEntryVersion({projectId,entryId:'edit',content:'Use explicit indentation.',
    provenance:createInput('edit','2.0.0').provenance});
  db.close();
  db=new DatabaseSync(path);store=open();
  const entries=Object.fromEntries(store.listEntries({projectId}).map(entry=>[entry.entryId,entry]));
  assert.equal(entries.format.content,first.content);
  assert.equal(entries.format.status,'approved');
  assert.equal(entries.omit.status,'revoked');
  assert.equal(entries.edit.status,'pending-approval');
  assert.equal(entries.edit.revisionId,updated.revisionId);
  assert.throws(()=>store.proposeEntryVersion({projectId,entryId:'edit',content:'Do not reuse old versions.',
    provenance:createInput('edit').provenance}),/cannot reuse/);
  assert.throws(()=>store.approveEntry(approval(drop)),/revoked/);
  assert.throws(()=>store.resolveRunContext({...query,expectedBindingDigest:used.bindingDigest}),/stale/);
  assert.equal(store.previewRunContext(query).promptSha256,used.promptSha256);
});

test('a persisted clock observation prevents approval expiry from reviving after restart', async t=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const scratch=mkdtempSync(join(tmpdir(),'cyde-context-clock-'));
  const path=join(scratch,'workspace.sqlite');
  let db=new DatabaseSync(path);
  t.after(()=>{db.close();rmSync(scratch,{recursive:true,force:true});});
  let now=1000;
  const open=()=>openStoredProjectContext(db,{clock:()=>now});
  const store=open();
  store.approveEntry({...approval(store.registerEntry(createInput())),expiresAt:1020});
  now=1020;
  assert.throws(()=>store.previewRunContext(query),/eligible/);
  db.close();
  now=1001;
  db=new DatabaseSync(path);
  assert.equal(open().listEntries({projectId})[0].status,'expired');
});

test('a storage failure leaves the previous approval intact and a truncated journal fails closed', async t=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let store=openStoredProjectContext(db,{clock:()=>1000});
  store.approveEntry(approval(store.registerEntry(createInput())));
  const reviewed=store.previewRunContext(query);
  db.exec("CREATE TRIGGER context_test_block BEFORE INSERT ON project_context_events BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
  assert.throws(()=>store.revokeEntry({projectId,entryId:'format',revokedBy:'owner-local'}),/context storage/i);
  assert.equal(store.resolveRunContext({...query,expectedBindingDigest:reviewed.bindingDigest}).promptSha256,reviewed.promptSha256);
  db.exec('DROP TRIGGER context_test_block');
  store=openStoredProjectContext(db,{clock:()=>1000});
  assert.equal(store.listEntries({projectId})[0].status,'approved');
  store.revokeEntry({projectId,entryId:'format',revokedBy:'owner-local'});
  db.exec('DELETE FROM project_context_events WHERE sequence=(SELECT max(sequence) FROM project_context_events)');
  assert.throws(()=>openStoredProjectContext(db,{clock:()=>1000}),/reviewed context journal/i);
});

test('a lost clock checkpoint acknowledgement cannot revive a binding after observed expiry',async t=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let now=1000,loseAck=false;
  const intercepted={exec:sql=>db.exec(sql),prepare(sql){
    const statement=db.prepare(sql);
    if(!sql.startsWith('UPDATE project_context_checkpoint'))return statement;
    return {run(...args){
      const result=statement.run(...args);
      if(loseAck)throw Error('Synthetic lost checkpoint acknowledgement');
      return result;
    }};
  }};
  const store=openStoredProjectContext(intercepted,{clock:()=>now});
  store.approveEntry({...approval(store.registerEntry(createInput())),expiresAt:1020});
  const preview=store.previewRunContext(query);
  now=1020;loseAck=true;
  assert.throws(()=>store.previewRunContext(query),/context storage/i);
  now=1000;loseAck=false;
  assert.throws(()=>store.resolveRunContext({...query,expectedBindingDigest:preview.bindingDigest}),/context storage/i);
  assert.equal(openStoredProjectContext(db,{clock:()=>now}).listEntries({projectId})[0].status,'expired');
});

test('input rejected by context validation is never passed to journal insertion',async t=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let insertCalls=0;
  const intercepted={exec:sql=>db.exec(sql),prepare(sql){
    const statement=db.prepare(sql);
    if(!sql.startsWith('INSERT INTO project_context_events'))return statement;
    return {run(...args){insertCalls++;return statement.run(...args);}};
  }};
  const store=openStoredProjectContext(intercepted,{clock:()=>1000});
  const invalid={...createInput(),content:'Bearer SYNTHETIC_FIXTURE_ONLY'};
  assert.throws(()=>store.registerEntry(invalid),/credential material/);
  assert.equal(insertCalls,0);
  assert.equal(store.listEntries({projectId}).length,0);
  store.registerEntry(createInput());
  assert.equal(insertCalls,1);
});

test('an uncertain entry commit invalidates the running store until committed state can be replayed',async t=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let loseAck=false;
  const intercepted={prepare:sql=>db.prepare(sql),exec(sql){
    db.exec(sql);
    if(sql==='COMMIT'&&loseAck)throw Error('Synthetic lost commit acknowledgement');
  }};
  const store=openStoredProjectContext(intercepted,{clock:()=>1000});
  store.approveEntry(approval(store.registerEntry(createInput())));
  const preview=store.previewRunContext(query);
  loseAck=true;
  assert.throws(()=>store.revokeEntry({projectId,entryId:'format',revokedBy:'owner-local'}),/context storage/i);
  assert.throws(()=>store.resolveRunContext({...query,expectedBindingDigest:preview.bindingDigest}),/context storage/i);
  const restored=openStoredProjectContext(db,{clock:()=>1000});
  assert.equal(restored.listEntries({projectId})[0].status,'revoked');
});

test('stored journal boundaries reject invalid clocks, gaps, and timestamps in the wrong order',async()=>{
  const {openStoredProjectContext}=await import('./project-context-store.mjs');
  const corruptions=[
    'UPDATE project_context_checkpoint SET sequence=-1',
    'UPDATE project_context_checkpoint SET observed_at=-1',
    'UPDATE project_context_events SET sequence=3 WHERE sequence=2',
    'UPDATE project_context_events SET observed_at=-1 WHERE sequence=1',
    'UPDATE project_context_events SET observed_at=1101 WHERE sequence=2',
    'UPDATE project_context_events SET observed_at=999 WHERE sequence=2',
    "UPDATE project_context_events SET operation='getEntry' WHERE sequence=2",
  ];
  for(const sql of corruptions){
    const db=new DatabaseSync(':memory:');
    try {
      let now=1000;
      const store=openStoredProjectContext(db,{clock:()=>now});
      const entry=store.registerEntry(createInput());
      now=1100;
      store.approveEntry(approval(entry));
      db.exec(sql);
      assert.throws(()=>openStoredProjectContext(db,{clock:()=>now}),/reviewed context journal/i,sql);
    } finally {db.close();}
  }
  const db=new DatabaseSync(':memory:');
  try {
    for(const invalid of [-1,1.5,Number.NaN]){
      const store=openStoredProjectContext(db,{clock:()=>invalid});
      assert.throws(()=>store.listEntries({projectId}),/context storage/i);
    }
  } finally {db.close();}
});
