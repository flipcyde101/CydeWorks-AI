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
