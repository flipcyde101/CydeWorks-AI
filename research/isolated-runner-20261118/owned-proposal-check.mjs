import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {isAbsolute} from 'node:path';
import {buildCandidatePatch, createVerifiedPatchController, FIXED_CASES, verifyAndBindPatch} from './verified-patch.mjs';

// Read the process-only key before the JSON. A separate anonymous pipe supplies
// the existing verifier's key FD. The module interprets a bounded Python AST.
const controllerBridge = [
  'import os, runpy, sys',
  'key = sys.stdin.buffer.read(32)',
  'if len(key) != 32: raise SystemExit(2)',
  'r, w = os.pipe()',
  'if os.write(w, key) != 32: raise SystemExit(2)',
  'os.close(w)',
  'del key',
  'v = runpy.run_path(sys.argv[1])',
  'try: result = v["_main"](["--key-fd", str(r)])',
  'finally: os.close(r)',
  'raise SystemExit(result)',
].join('\n');

function attest(python, key, envelope, signal) {
  if (!isAbsolute(python)) throw Error('A host-selected verifier runtime is required.');
  const script = fileURLToPath(new URL('./protected-fixture-verifier.py', import.meta.url));
  const control = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  return new Promise((resolve,reject) => {
    const child = spawn(python,['-I','-B','-c',controllerBridge,script],{signal:control, windowsHide:true,
      stdio:['pipe','pipe','ignore'],env:Object.fromEntries(['SystemRoot','PATH','TEMP','TMP']
        .filter(k=>typeof process.env[k]==='string').map(k=>[k,process.env[k]]))});
    let size = 0;
    let failure = null;
    const chunks = [];
    const rememberError = error => { failure ??= error; };
    child.once('error',rememberError);
    child.stdin.on('error',rememberError);
    child.stdout.on('data',chunk=>{
      size += chunk.length;
      if (size<=65536) chunks.push(chunk);
      else { rememberError(Error('Verifier output limit exceeded.')); child.kill(); }
    });
    child.once('close',code=>{
      try {
        if (failure) throw failure;
        if (code!==0) throw Error('Protected verifier declined the proposal (exit '+code+').');
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) { reject(error); }
    });
    child.stdin.write(key);
    child.stdin.end(JSON.stringify(envelope));
  });
}

export async function checkOwnedProposal({python, scope, claimId, nonce, candidateFiles, original,
  baseRepoDir, scratchRoot, signal, layout}) {
  signal.throwIfAborted();
  const key = randomBytes(32);
  const claimRecord = {claimId, scope:scope.scope, scopeHash:scope.scopeHash};
  const controller = createVerifiedPatchController({attestationKey:key, expectedInvocationNonce:nonce, claimRecord});
  const encode = files => Object.fromEntries(Object.entries(files).map(([name,bytes])=>[name,Buffer.from(bytes).toString('base64')]));
  try {
    const evidence = await attest(python,key,{baseFilesBase64:encode(original), candidateFilesBase64:encode(candidateFiles),
      claim:claimRecord, invocationNonce:nonce},signal);
    signal.throwIfAborted();
    const options = {baseRepoDir,baseRevision:scope.scope.baseRevision,candidateFiles,scratchRoot,layout};
    const {patch} = buildCandidatePatch(options);
    const checked = verifyAndBindPatch({...options, controller, evidence, patch, approvedCases:FIXED_CASES});
    signal.throwIfAborted();
    return {checked,patch};
  } finally { key.fill(0); }
}
