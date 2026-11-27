import {createProjectContextLibrary} from './project-context.mjs';

const operations=new Set(['registerEntry','proposeEntryVersion','approveEntry','revokeEntry']);
const validTime=value=>Number.isSafeInteger(value)&&value>=0;
const badJournal=()=>Object.assign(Error('The reviewed context journal is inconsistent.'),{status:503});
const storageFailure=()=>Object.assign(Error('Project context storage is unavailable.'),{status:503});

// Only the workspace server opens this adapter, while it holds the workspace
// lock. Inputs originate in its authenticated JSON API.
export function openStoredProjectContext(db,{clock=Date.now}={}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_context_events (
      sequence INTEGER PRIMARY KEY, observed_at INTEGER NOT NULL,
      operation TEXT NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_context_checkpoint (
      id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL, observed_at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO project_context_checkpoint VALUES (1,0,0) ON CONFLICT(id) DO NOTHING;
  `);
  let observedAt=0,replaying=true;
  const library=createProjectContextLibrary({clock:()=>observedAt,commitEntry(operation,input){
    if(!replaying)commit(operation,input);
  }});
  const checkpoint=db.prepare('SELECT sequence,observed_at FROM project_context_checkpoint WHERE id=1');
  const append=db.prepare('INSERT INTO project_context_events VALUES (?,?,?,?)');
  const advance=db.prepare(`UPDATE project_context_checkpoint
    SET sequence=?,observed_at=? WHERE id=1 AND sequence=? AND observed_at=?`);
  let sequence=0;
  try {
    const saved=checkpoint.get();
    if(!saved||!validTime(saved.sequence)||!validTime(saved.observed_at))throw badJournal();
    for(const event of db.prepare('SELECT * FROM project_context_events ORDER BY sequence').iterate()) {
      if(event.sequence!==sequence+1||event.sequence>saved.sequence||!validTime(event.observed_at)||
          event.observed_at<observedAt||event.observed_at>saved.observed_at||!operations.has(event.operation))
        throw badJournal();
      observedAt=event.observed_at;
      library[event.operation](JSON.parse(event.payload));
      sequence=event.sequence;
    }
    if(sequence!==saved.sequence)throw badJournal();
    observedAt=saved.observed_at;
  } catch {
    throw badJournal();
  }
  replaying=false;

  let unavailable=false;
  function setCheckpoint(nextSequence,nextTime) {
    if(advance.run(nextSequence,nextTime,sequence,observedAt).changes!==1) {
      unavailable=true;
      throw storageFailure();
    }
  }
  function observe() {
    if(unavailable)throw storageFailure();
    try {
      const now=clock();
      if(!validTime(now))throw storageFailure();
      if(now>observedAt) {
        // Persist observations of expiry, even for a refused preview.
        setCheckpoint(sequence,now);
        observedAt=now;
      }
    } catch {
      unavailable=true;
      throw storageFailure();
    }
  }
  function run(operation,input) {
    observe();
    return library[operation](input);
  }
  function commit(operation,input) {
    const nextSequence=sequence+1;
    let opened=false,committing=false;
    try {
      db.exec('BEGIN IMMEDIATE');
      opened=true;
      append.run(nextSequence,observedAt,operation,JSON.stringify(input));
      setCheckpoint(nextSequence,observedAt);
      committing=true;
      db.exec('COMMIT');
      sequence=nextSequence;
    } catch {
      if(opened) {
        try {db.exec('ROLLBACK');}
        catch {unavailable=true;}
      }
      // An uncertain commit may differ from memory. Resume only after
      // replaying the committed journal in a new instance.
      if(committing)unavailable=true;
      throw storageFailure();
    }
  }
  return Object.freeze({
    registerEntry:input=>run('registerEntry',input),
    proposeEntryVersion:input=>run('proposeEntryVersion',input),
    approveEntry:input=>run('approveEntry',input),
    revokeEntry:input=>run('revokeEntry',input),
    getEntry:input=>run('getEntry',input),
    listEntries:input=>run('listEntries',input),
    previewRunContext:input=>run('previewRunContext',input),
    resolveRunContext:input=>run('resolveRunContext',input),
  });
}
