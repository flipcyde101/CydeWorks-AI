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
  let observedAt=0;
  const library=createProjectContextLibrary({clock:()=>observedAt});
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
    } catch {throw storageFailure();}
  }
  function read(operation,input) {
    observe();
    return library[operation](input);
  }
  function write(operation,input) {
    observe();
    const payload=JSON.stringify(input);
    const nextSequence=sequence+1;
    let opened=false,validating=false,applied=false;
    try {
      db.exec('BEGIN IMMEDIATE');
      opened=true;
      append.run(nextSequence,observedAt,operation,payload);
      setCheckpoint(nextSequence,observedAt);
      validating=true;
      const result=library[operation](JSON.parse(payload));
      validating=false;
      applied=true;
      db.exec('COMMIT');
      sequence=nextSequence;
      return result;
    } catch(error) {
      if(opened) {
        try {db.exec('ROLLBACK');}
        catch {unavailable=true;}
      }
      // A failed or uncertain commit after applying the change invalidates
      // this in-memory copy. A restart can replay committed storage.
      if(applied)unavailable=true;
      if(validating&&!unavailable)throw error;
      throw storageFailure();
    }
  }
  return Object.freeze({
    registerEntry:input=>write('registerEntry',input),
    proposeEntryVersion:input=>write('proposeEntryVersion',input),
    approveEntry:input=>write('approveEntry',input),
    revokeEntry:input=>write('revokeEntry',input),
    getEntry:input=>read('getEntry',input),
    listEntries:input=>read('listEntries',input),
    previewRunContext:input=>read('previewRunContext',input),
    resolveRunContext:input=>read('resolveRunContext',input),
  });
}
