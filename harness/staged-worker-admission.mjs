import {DatabaseSync} from 'node:sqlite';
import {acquireWorkspaceLock} from './workspace-lock.mjs';

// This ledger belongs to the staging host, so replacing the model or
// controller cannot silently discard an unsettled worker.
export function openStagedWorkerAdmission(filename,scopeHash) {
  if(!/^[a-f0-9]{64}$/.test(scopeHash))throw Error('The staged worker scope is invalid.');
  const lock=acquireWorkspaceLock(filename);
  let db;
  try {
    db=new DatabaseSync(filename,{timeout:0});
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS staged_worker(
        slot INTEGER PRIMARY KEY CHECK(slot=1),scope_hash TEXT NOT NULL,request_id TEXT NOT NULL
      );`);
    const read=db.prepare('SELECT scope_hash,request_id FROM staged_worker WHERE slot=1');
    const pending=read.get();
    if(pending&&pending.scope_hash!==scopeHash)throw Error('A previous staged worker needs recovery.');
    const insert=db.prepare('INSERT INTO staged_worker VALUES (1,?,?)');
    const remove=db.prepare('DELETE FROM staged_worker WHERE slot=1 AND scope_hash=? AND request_id=?');
    return {
      pending:()=>read.get()?.request_id??null,
      begin(requestId){
        if(read.get())throw Error('A previous staged worker needs recovery.');
        insert.run(scopeHash,requestId);
      },
      settle:requestId=>remove.run(scopeHash,requestId).changes===1,
      close(){try{db.close();}finally{lock.close();}},
    };
  } catch(error) {
    try{db?.close();}finally{lock.close();}
    throw error;
  }
}
