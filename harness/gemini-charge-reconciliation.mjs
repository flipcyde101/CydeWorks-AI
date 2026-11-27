import {createHash} from 'node:crypto';
import {types} from 'node:util';
import {UsageLedger} from './usage-ledger.mjs';

const MAX_RECORDS=128;
const MAX_MICROS=1000000000000n; // The existing UsageLedger's maximum amount.
const SCOPE_KEYS=['projectRef','accountRef','currency','attemptId','reservationId'];
const BINDING_KEYS=['projectRef','accountRef'];
const RESPONSE_KEYS=['projectRef','accountRef','complete','records'];
const RECORD_KEYS=['projectRef','accountRef','currency','attemptId','reservationId',
  'chargeRef','status','amount'];
const id=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(value);
const validCurrency=value=>typeof value==='string'&&/^[A-Z]{3}$/.test(value);
const hold=reason=>({status:'held',reason,chargeMicros:null});

function dataRecord(value,keys) {
  if(value===null||typeof value!=='object'||types.isProxy(value))return null;
  const prototype=Object.getPrototypeOf(value);
  if((prototype!==Object.prototype&&prototype!==null)||Reflect.ownKeys(value).length!==keys.length)
    return null;
  const record={};
  for(const key of keys) {
    const descriptor=Object.getOwnPropertyDescriptor(value,key);
    if(!descriptor?.enumerable||!Object.hasOwn(descriptor,'value'))return null;
    record[key]=descriptor.value;
  }
  return record;
}

// Decimal units are strings, never floating point numbers. Fractions smaller than a
// micro-unit, exponent notation, rounding and amounts outside the ledger are rejected.
export function decimalToMicros(value) {
  if(typeof value!=='string'||value.length>14||
      !/^(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,6})?$/.test(value))
    throw Error('Invalid exact decimal charge.');
  const [whole,fraction='']=value.split('.');
  const micros=BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,'0'));
  if(micros>MAX_MICROS)throw Error('Charge exceeds the ledger limit.');
  return Number(micros);
}

function validScope(scope) {
  return scope!==null&&id(scope.projectRef)&&id(scope.accountRef)&&
    validCurrency(scope.currency)&&id(scope.attemptId)&&id(scope.reservationId);
}

function bindingMatches(input,scope) {
  const binding=dataRecord(input,BINDING_KEYS);
  return binding!==null&&binding.projectRef===scope.projectRef&&binding.accountRef===scope.accountRef;
}

function inspectDispatchBinding(ledger,lookup,scope) {
  try {
    const binding=dataRecord(ledger.readDispatchBinding(lookup),SCOPE_KEYS);
    if(!validScope(binding))return 'dispatch-binding-unverified';
    if(SCOPE_KEYS.some(key=>binding[key]!==scope[key]))return 'dispatch-binding-mismatch';
    return null;
  } catch {
    return 'dispatch-binding-unverified';
  }
}

function inspectReservation(ledger,scope) {
  try {
    const row=ledger.db.prepare(`SELECT id,attempt_id,currency,state,dispatch_claimed,body
      FROM ledger_reservations WHERE id=?`).get(scope.reservationId);
    if(!row)return 'reservation-not-found';
    const body=JSON.parse(row.body);
    if(row.id!==scope.reservationId||row.attempt_id!==scope.attemptId||
        row.currency!==scope.currency||body.id!==scope.reservationId||
        body.attemptId!==scope.attemptId||body.currency!==scope.currency||
        body.accountRef!==scope.accountRef)return 'reservation-mismatch';
    if(row.dispatch_claimed!==1||!['dispatching','cancellation-unsettled','settled'].includes(row.state))
      return 'reservation-not-dispatched';
    return null;
  } catch {
    return 'ledger-unavailable';
  }
}

function inspectResponse(input,scope) {
  const response=dataRecord(input,RESPONSE_KEYS);
  if(!response||typeof response.complete!=='boolean')return {reason:'invalid-evidence'};
  const {records}=response;
  if(types.isProxy(records)||!Array.isArray(records)||Object.getPrototypeOf(records)!==Array.prototype||
      records.length>MAX_RECORDS||Reflect.ownKeys(records).length!==records.length+1)
    return {reason:'invalid-evidence'};
  if(response.projectRef!==scope.projectRef||response.accountRef!==scope.accountRef)
    return {reason:'conflicting-evidence'};

  let observed=null;
  for(let i=0;i<records.length;i++) {
    const entry=Object.getOwnPropertyDescriptor(records,String(i));
    if(!entry?.enumerable||!Object.hasOwn(entry,'value'))return {reason:'invalid-evidence'};
    const record=dataRecord(entry.value,RECORD_KEYS);
    if(!record||!['pending','settled'].includes(record.status)||
        !(record.chargeRef===null||id(record.chargeRef))||
        !(record.amount===null||typeof record.amount==='string'))
      return {reason:'invalid-evidence'};
    if(SCOPE_KEYS.some(key=>record[key]!==scope[key]))return {reason:'conflicting-evidence'};
    if(record.status==='settled'&&(record.chargeRef===null||record.amount===null))
      return {reason:'invalid-evidence'};
    let chargeMicros=null;
    if(record.amount!==null) {
      try {chargeMicros=decimalToMicros(record.amount);}
      catch {return {reason:'invalid-evidence'};}
    }
    const fact={chargeRef:record.chargeRef,status:record.status,chargeMicros};
    if(observed&&(observed.chargeRef!==fact.chargeRef||observed.status!==fact.status||
        observed.chargeMicros!==fact.chargeMicros))return {reason:'conflicting-evidence'};
    observed=fact;
  }
  if(!response.complete)return {reason:'incomplete-evidence'};
  if(!observed)return {reason:'charge-not-reported'};
  if(observed.status==='pending')return {reason:'charge-pending',pendingReportedMicros:observed.chargeMicros};
  return {fact:observed};
}

// The host supplies the authenticated reader. The ledger independently verifies
// the project recorded when dispatch was claimed.
// readCharges receives the approved scope and returns a bounded canonical response:
// {projectRef, accountRef, complete, records}. Each record has exactly RECORD_KEYS.
// complete means the reader has returned all relevant evidence, including prior
// conflicting observations, not merely one page or the latest selected record.
// Only a final, unambiguous reported charge can reach UsageLedger.settle.
export function createGeminiChargeReconciler({ledger,reader,approved}={}) {
  const scope=dataRecord(approved,SCOPE_KEYS);
  if(!(ledger instanceof UsageLedger)||!validScope(scope)||
      !reader||typeof reader.readCharges!=='function'||!bindingMatches(reader.binding,scope))
    throw TypeError('Configure an approved scope and matching settlement reader.');
  Object.freeze(scope);
  const lookup=Object.freeze({attemptId:scope.attemptId,reservationId:scope.reservationId});
  const readCharges=reader.readCharges.bind(reader);

  // No caller-supplied statement or invocation-time scope is accepted.
  return async function reconcile(...args) {
    if(args.length)throw TypeError('Reconciliation accepts no caller-supplied arguments.');
    let reason=inspectReservation(ledger,scope);
    if(reason)return hold(reason);
    reason=inspectDispatchBinding(ledger,lookup,scope);
    if(reason)return hold(reason);
    try {
      if(!bindingMatches(reader.binding,scope))return hold('reader-binding-changed');
    } catch {return hold('reader-binding-changed');}
    let response;
    try {response=await readCharges(Object.freeze({...scope}));}
    catch {return hold('reader-failed');}
    try {
      if(!bindingMatches(reader.binding,scope))return hold('reader-binding-changed');
    } catch {return hold('reader-binding-changed');}
    let evidence;
    try {evidence=inspectResponse(response,scope);}
    catch {return hold('invalid-evidence');}
    if(evidence.reason) {
      if(evidence.reason==='charge-pending')
        return {...hold(evidence.reason),pendingReportedMicros:evidence.pendingReportedMicros};
      return hold(evidence.reason);
    }
    reason=inspectReservation(ledger,scope);
    if(reason)return hold(reason);
    reason=inspectDispatchBinding(ledger,lookup,scope);
    if(reason)return hold(reason);

    const {chargeRef,chargeMicros}=evidence.fact;
    // Project and attempt are committed into the event identity because the
    // ledger does not otherwise store a provider project on its charge record.
    const eventId='gemini-charge:'+createHash('sha256')
      .update(JSON.stringify([scope.projectRef,scope.accountRef,scope.attemptId,chargeRef]))
      .digest('hex');
    try {
      const result=ledger.settle({eventId,reservationId:scope.reservationId,
        accountRef:scope.accountRef,projectRef:scope.projectRef,currency:scope.currency,chargeRef,chargeMicros});
      return {
        status:'settled',duplicate:result.duplicate,chargeMicros,
        ledgerVerified:{reservationId:scope.reservationId,attemptId:scope.attemptId,
          accountRef:scope.accountRef,currency:scope.currency,dispatchClaimed:true,
          chargeRef,chargeMicros},
        providerEvidence:{projectRef:scope.projectRef,accountRef:scope.accountRef,
          source:'host-reader-asserted',binding:'requires-approved-provider-integration'},
      };
    } catch {
      // UsageLedger settles in a transaction. A rejection must leave its writes rolled back.
      return hold('ledger-rejected');
    }
  };
}
