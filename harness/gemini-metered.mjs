import {createHash} from 'node:crypto';
import {createGeminiStream} from './gemini-stream.mjs';

const hold=reason=>({
  status:'held',reason,dispatchAttempted:false,text:null,usage:null,cost:null,
});

// The host supplies a project-bound client, approved billing account and cost ceiling.
// It must authenticate any charge records before settling them in the ledger.
export function createMeteredGeminiAttempt({connection,model,ledger,billing,deadlineMs=60_000,now=()=>performance.now()}={}) {
  const {models,accountRef:connectedAccount,projectRef:connectedProject,signal:connectionSignal}=connection??{};
  const generate=models?.generateContentStream;
  const {accountRef,projectRef,id,attemptId,currency,maxMicros,budgets}=billing??{};
  if(typeof generate!=='function'||typeof now!=='function'||!(connectionSignal instanceof AbortSignal)||
      typeof accountRef!=='string'||accountRef!==connectedAccount||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(accountRef)||
      typeof projectRef!=='string'||projectRef!==connectedProject||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(projectRef)||!Array.isArray(budgets))
    throw TypeError('Configure an approved Gemini billing account, project and budget.');
  const reservation={id,attemptId,accountRef,currency,maxMicros,budgets:[...budgets]};
  const account={accountRef};

  return async function run(input) {
    const {contents,signal}=input??{};
    const deadline=now()+deadlineMs;
    let blocked=null;
    let claimed=false;
    const holdReason=()=>{
      if(connectionSignal.aborted)return 'connection-revoked';
      if(signal?.aborted)return 'stopped';
      if(now()>=deadline)return 'timeout';
      return null;
    };
    const releaseBeforeDispatch=()=>{
      const eventId='gemini-no-dispatch:'+createHash('sha256').update(id).digest('hex');
      try {
        ledger.releaseUndispatched({eventId,reservationId:id,
          reason:'cancelled-before-dispatch',accountRef});
      } catch {
        blocked='billing-reconciliation-required';
      }
    };
    const stream=createGeminiStream({model,deadlineMs,models:{
      generateContentStream(request) {
        try {
          blocked=holdReason();
          if(blocked)throw Error('Dispatch stopped.');
          const reserved=ledger.reserve(reservation);
          if(reserved.duplicate) {
            blocked='billing-reservation-exists';
            throw Error('Existing reservation.');
          }
          blocked=holdReason();
          if(blocked) {
            releaseBeforeDispatch();
            throw Error('Dispatch stopped before claim.');
          }
          const claim=ledger.claimDispatch(id,{accountRef,projectRef});
          if(!claim.claimed) {
            blocked='billing-dispatch-held';
            if(claim.state==='budget-hold')releaseBeforeDispatch();
            throw Error('Dispatch claim held.');
          }
          claimed=true;
          // SQLite calls may span the deadline before the event loop can fire its abort timer.
          blocked=holdReason();
          if(blocked)throw Error('Dispatch stopped after claim.');
        } catch(error) {
          blocked??='billing-reservation-held';
          throw error;
        }
        return generate.call(models,request);
      },
    }});
    const streamOutcome=await stream({contents,signal,connectionSignal});
    const outcome=blocked?hold(blocked):streamOutcome;
    if(!claimed)return outcome;
    const billingState=blocked?'reconciliation-required':'awaiting-provider-charge';
    if(outcome.status==='settled')return {...outcome,billingState};
    try {
      ledger.markCancellation(id,account);
    } catch {
      // A successful dispatch claim already holds the reservation for reconciliation.
      return {...outcome,reason:'billing-reconciliation-required',billingState:'reconciliation-required'};
    }
    return {...outcome,billingState};
  };
}
