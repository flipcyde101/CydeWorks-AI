import {claimRun} from './runner-lifecycle.mjs';
import {openClaimRegistry} from './durable-request-claims.mjs';
import {buildScope,FIXED_CASES,isVerifiedPatch} from './verified-patch.mjs';
import {modelName} from './owned-qwen.mjs';
import {LOCAL_QWEN_PROFILE} from './opencode-stop-wsl.mjs';

// A server-owned claim for the fixed two-file route. Duplicate requests only read the
// existing registry state. Exclusive journal creation also fences uncertain storage.
export function reserveOwnedFixture({registryPath,journalPath,requestId,snapshot,route,baseRevision}) {
  const verification=buildScope({baseRevision,baseFileDigests:snapshot.fileDigests,cases:FIXED_CASES});
  const scope={requestId,model:modelName,profile:LOCAL_QWEN_PROFILE,fileDigests:snapshot.fileDigests,
    promptDigest:snapshot.promptDigest,route:route.identity,verification};
  const registry=openClaimRegistry(registryPath);
  const base={requestId,scope};
  let journal;
  try {
    const reservation=registry.reserve(base);
    if(reservation.outcome==='existing') {
      registry.close();
      return {existing:true, dispatchAuthorized:false, claim:reservation.claim, recovery:reservation.recovery};
    }
    const owner={...base,ownerToken:reservation.ownerToken};
    journal=claimRun(journalPath,scope);
    const {nonce}=registry.recordDispatchIntent(owner);
    journal.beginDispatch(nonce);
    return {existing:false,journal,nonce,verification,
      recordWorker(identity) {
        const {pid,start}=identity.init;
        if(identity.nonce!==nonce || !/^[0-9]+$/.test(String(start))) throw Error('Worker birth identity did not match.');
        registry.recordWorkerIdentity({...owner,nonce,birthIdentity:{pid,creationTime:String(start),bootId:identity.bootId}});
        journal.append({state:'owned',identity});
      },
      publish(checked,signal) {
        signal.throwIfAborted();
        if(!isVerifiedPatch(checked) || checked.claimId!==journal.id || checked.scopeHash!==verification.scopeHash ||
            checked.verification?.invocationNonce!==nonce || checked.verification.passedCases!==FIXED_CASES.length ||
            !checked.verification.provenanceAuthenticated || !checked.baseUnchanged)
          throw Error('Verified result does not belong to this request.');
        registry.recordHostCompletion({...owner,hostEvidence:{authority:'host',cleanup:'verified',inference:'settled',resultHash:checked.patchSha256}});
        journal.append({state:'complete',cleanup:'verified',inference:'settled',patchSha256:checked.patchSha256,protectedCases:FIXED_CASES.length});
      },
      close() { try {journal.close();} finally {registry.close();} },
    };
  } catch(error) { try {journal?.close();} finally {registry.close();} throw error; }
}
