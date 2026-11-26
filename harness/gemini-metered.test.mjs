import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createMeteredGeminiAttempt} from './gemini-metered.mjs';
import {UsageLedger} from './usage-ledger.mjs';

const input=(overrides={})=>({
  contents:'Summarize synthetic notes.',
  signal:new AbortController().signal, connectionSignal:new AbortController().signal,
  ...overrides,
});

function setup(t,generate,billing={},options={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const ledger=new UsageLedger(db);
  for(const accountRef of ['account-a','account-b'])
    ledger.createBudget({id:accountRef,currency:'USD',capMicros:100,accountRef});
  const connection=new AbortController();
  const run=createMeteredGeminiAttempt({
    connection:{models:{generateContentStream:generate},accountRef:'account-a',signal:connection.signal},
    model:'gemini-stream-fixture',ledger,
    billing:{id:'reservation',attemptId:'attempt',accountRef:'account-a',currency:'USD',
      maxMicros:70,budgets:['account-a'],...billing},
    ...options,
  });
  return {run,ledger,connection};
}

test('the Gemini SDK sees an active budget hold and replay cannot call it twice',async t=>{
  let calls=0;
  const {run,ledger}=setup(t,async function*() {
    calls++;
    assert.equal(ledger.getBudget('account-a').reservedMicros,70);
    assert.equal(ledger.getBudget('account-b').reservedMicros,0);
    yield {candidates:[{content:{parts:[{text:'A brief.'}]},finishReason:'STOP'}]};
  });
  const [first,replay]=await Promise.all([run(input()),run(input())]);
  assert.equal(calls,1);
  assert.equal(first.status,'settled');
  assert.equal(first.cost,null);
  assert.equal(first.billingState,'awaiting-provider-charge');
  assert.equal(replay.reason,'billing-reservation-exists');
  assert.equal(replay.dispatchAttempted,false);
  assert.equal(ledger.getBudget('account-a').reservedMicros,70);
  ledger.settle({eventId:'verified-charge',reservationId:'reservation',accountRef:'account-a',
    chargeRef:'receipt-1',chargeMicros:42,currency:'USD'});
  assert.equal(ledger.getBudget('account-a').reservedMicros,0);
  assert.equal(ledger.getBudget('account-a').spentMicros,42);
});

test('ineligible attempts hold before the SDK and send no request',async t=>{
  for(const [billing,reason] of [
    [{budgets:['account-b']},'billing-reservation-held'],
    [{maxMicros:101},'billing-reservation-held'],
    [{},'connection-revoked'],
  ]) {
    let calls=0;
    const {run,ledger,connection}=setup(t,()=>{calls++;},billing);
    if(reason==='connection-revoked')connection.abort();
    const result=await run(input());
    assert.equal(result.reason,reason);
    assert.equal(result.dispatchAttempted,false);
    assert.equal(calls,0);
    assert.equal(ledger.getBudget('account-a').reservedMicros,0);
  }
});

test('the selected SDK connection and billed account must match',t=>{
  assert.throws(()=>setup(t,()=>{}, {accountRef:'account-b',budgets:['account-b']}),
    /approved Gemini billing account/);
});

test('a missing SDK method, host revocation signal, clock or budget list rejects configuration',t=>{
  const accountRef='account-a';
  const signal=new AbortController().signal;
  const models={generateContentStream(){}};
  for(const connection of [{models:{},accountRef,signal},{models,accountRef},{models,accountRef,signal:{}}])
    assert.throws(()=>setup(t,()=>{}, {},{connection}),/approved Gemini billing account/);
  assert.throws(()=>setup(t,()=>{}, {},{now:5}),/approved Gemini billing account/);
  assert.throws(()=>setup(t,()=>{}, {budgets:'account-a'}),/approved Gemini billing account/);
  assert.throws(()=>setup(t,()=>{}, {accountRef:'bad ref'},{
    connection:{models,accountRef:'bad ref',signal},
  }),/approved Gemini billing account/);
});

test('claiming the budget cannot extend the deadline or override owner revocation',async t=>{
  for(const reason of ['timeout','connection-revoked']) {
    let calls=0;
    let clock=100;
    const {run,ledger,connection}=setup(t,()=>{calls++;},{},{deadlineMs:20,now:()=>clock});
    const claim=ledger.claimDispatch.bind(ledger);
    t.mock.method(ledger,'claimDispatch',(...args)=>{
      const result=claim(...args);
      if(reason==='timeout')clock+=20;
      else connection.abort();
      return result;
    });
    const outcome=await run(input());
    assert.equal(outcome.reason,reason);
    assert.equal(outcome.dispatchAttempted,false);
    assert.equal(outcome.billingState,'reconciliation-required');
    assert.equal(calls,0);
    assert.equal(ledger.getBudget('account-a').reservedMicros,70);
  }
});

test('confirmed budget denial releases the unused hold while retaining the prior charge',async t=>{
  let calls=0;
  const {run,ledger}=setup(t,()=>{calls++;});
  const accountRef='account-a';
  ledger.reserve({id:'other',attemptId:'other-attempt',accountRef,currency:'USD',
    maxMicros:30,budgets:[accountRef]});
  ledger.claimDispatch('other',{accountRef});
  const claim=ledger.claimDispatch.bind(ledger);
  t.mock.method(ledger,'claimDispatch',(...args)=>{
    ledger.settle({eventId:'other-charge',reservationId:'other',accountRef,chargeRef:'other-receipt',
      chargeMicros:31,currency:'USD'});
    return claim(...args);
  });
  const outcome=await run(input());
  assert.equal(outcome.reason,'billing-dispatch-held');
  assert.equal(outcome.dispatchAttempted,false);
  assert.equal(calls,0);
  assert.equal(ledger.getBudget(accountRef).availableMicros,69);
  assert.equal(ledger.getBudget(accountRef).spentMicros,31);
});

test('revocation during reservation releases the hold before any claim',async t=>{
  let calls=0;
  const {run,ledger,connection}=setup(t,()=>{calls++;});
  const reserve=ledger.reserve.bind(ledger);
  t.mock.method(ledger,'reserve',grant=>{
    const result=reserve(grant);
    connection.abort();
    return result;
  });
  const claim=t.mock.method(ledger,'claimDispatch');
  const outcome=await run(input());
  assert.equal(outcome.reason,'connection-revoked');
  assert.equal(outcome.dispatchAttempted,false);
  assert.equal(calls,0);
  assert.equal(claim.mock.callCount(),0);
  assert.equal(ledger.getBudget('account-a').reservedMicros,0);
});

test('provider quota rejection after dispatch holds the original reservation',async t=>{
  let calls=0;
  const {run,ledger}=setup(t,()=>{calls++;throw Object.assign(Error('details'),{status:429});});
  const outcome=await run(input());
  assert.equal(outcome.reason,'quota');
  assert.equal(outcome.dispatchAttempted,true);
  assert.equal(calls,1);
  assert.equal(ledger.getBudget('account-a').reservedMicros,70);
  assert.deepEqual(ledger.claimDispatch('reservation',{accountRef:'account-a'}),
    {claimed:false,state:'cancellation-unsettled'});
  assert.throws(()=>ledger.releaseUndispatched({eventId:'release',reservationId:'reservation',
    reason:'cancelled-before-dispatch',accountRef:'account-a'}),/before dispatch/i);
});
