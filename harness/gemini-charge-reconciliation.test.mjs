import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {UsageLedger} from './usage-ledger.mjs';
import {createGeminiChargeReconciler,decimalToMicros} from './gemini-charge-reconciliation.mjs';

const approvedScope=()=>({projectRef:'project-a',accountRef:'account-a',currency:'USD',
  attemptId:'attempt-a',reservationId:'reservation-a'});
const record=(scope,changes={})=>({...scope,chargeRef:'charge-1',status:'settled',
  amount:'0.000042',...changes});
const response=(scope,records=[record(scope)],changes={})=>({projectRef:scope.projectRef,
  accountRef:scope.accountRef,complete:true,records,...changes});

function reserve(ledger,scope,maxMicros=70,claim=true,bind=true) {
  ledger.reserve({id:scope.reservationId,attemptId:scope.attemptId,
    accountRef:scope.accountRef,currency:scope.currency,maxMicros,budgets:[scope.accountRef]});
  if(claim) {
    const binding=bind?{projectRef:scope.projectRef}:{};
    assert.equal(ledger.claimDispatch(scope.reservationId,{accountRef:scope.accountRef,...binding}).claimed,true);
  }
}

function setup(t,{claim=true,cancel=false,bind=true}={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const ledger=new UsageLedger(db);
  for(const accountRef of ['account-a','account-b'])
    ledger.createBudget({id:accountRef,accountRef,currency:'USD',capMicros:1000});
  const scope=approvedScope();
  reserve(ledger,scope,70,claim,bind);
  if(cancel)ledger.markCancellation(scope.reservationId,{accountRef:scope.accountRef});
  const calls=[];
  let read=async()=>response(scope);
  const reader={binding:{projectRef:scope.projectRef,accountRef:scope.accountRef},
    async readCharges(request) {calls.push(request);return read(request);}};
  const reconcile=createGeminiChargeReconciler({ledger,reader,approved:scope});
  return {db,ledger,scope,reader,reconcile,calls,
    setRead:fn=>{read=fn;}};
}

function assertHeld(ledger,accountRef='account-a',reservedMicros=70,spentMicros=0) {
  const budget=ledger.getBudget(accountRef);
  assert.equal(budget.reservedMicros,reservedMicros);
  assert.equal(budget.spentMicros,spentMicros);
}

test('decimal strings convert exactly to bounded micro-units without floating point rounding',()=>{
  for(const [decimal,micros] of [
    ['0',0],['0.000000',0],['0.000001',1],['0.000010',10],['0.1',100000],
    ['1.234567',1234567],['12.000001',12000001],['999999.999999',999999999999],
    ['1000000',1000000000000],['1000000.000000',1000000000000],
  ])assert.equal(decimalToMicros(decimal),micros,decimal);
  for(const decimal of [null,0,0.1,'','-0','+1','01','1.',' .1','0.1 ','1e-6',
    '0.0000001','1.0000000','1000000.000001','1000001','999999999999999999999'])
    assert.throws(()=>decimalToMicros(decimal),/invalid|exceeds/i,String(decimal));
});

test('only the injected reader supplies evidence and raw caller statements cannot settle',async t=>{
  const {ledger,scope,reader,reconcile,calls}=setup(t);
  assert.throws(()=>createGeminiChargeReconciler({ledger,approved:scope,
    reader:response(scope)}),/settlement reader/i);
  for(const approved of [null,undefined]) {
    assert.throws(()=>createGeminiChargeReconciler({ledger,reader,approved}),
      /approved scope/i);
  }
  for(const currency of ['usd','USDX',123,['USD']]) {
    assert.throws(()=>createGeminiChargeReconciler({ledger,reader,
      approved:{...scope,currency}}),/approved scope/i);
  }
  await assert.rejects(()=>reconcile(response(scope)),/no caller-supplied arguments/i);
  assert.equal(calls.length,0);
  assertHeld(ledger);

  const result=await reconcile();
  assert.equal(result.status,'settled');
  assert.equal(result.duplicate,false);
  assert.equal(result.chargeMicros,42);
  assert.deepEqual(calls,[scope]);
  assert.equal(Object.isFrozen(calls[0]),true);
  assert.deepEqual(result.ledgerVerified,{reservationId:scope.reservationId,attemptId:scope.attemptId,
    accountRef:scope.accountRef,currency:scope.currency,dispatchClaimed:true,
    chargeRef:'charge-1',chargeMicros:42});
  assert.deepEqual(result.providerEvidence,{projectRef:'project-a',accountRef:'account-a',
    source:'host-reader-asserted',binding:'requires-approved-provider-integration'});
  assertHeld(ledger,'account-a',0,42);
  assert.equal(reader.binding.accountRef,'account-a');
});

test('read failure, missing reports and pending zero keep a cancelled reservation held',async t=>{
  const {ledger,scope,reconcile,setRead}=setup(t,{cancel:true});
  setRead(async()=>{throw Error('synthetic private reader error');});
  assert.deepEqual(await reconcile(),{status:'held',reason:'reader-failed',chargeMicros:null});
  assertHeld(ledger);

  setRead(async()=>response(scope,[]));
  assert.deepEqual(await reconcile(),{status:'held',reason:'charge-not-reported',chargeMicros:null});
  assertHeld(ledger);

  setRead(async()=>response(scope,[record(scope,{status:'pending',amount:'0',chargeRef:null})]));
  assert.deepEqual(await reconcile(),{status:'held',reason:'charge-pending',chargeMicros:null,
    pendingReportedMicros:0});
  assertHeld(ledger);

  setRead(async()=>response(scope,[record(scope,{status:'pending',amount:null,chargeRef:null})]));
  assert.deepEqual(await reconcile(),{status:'held',reason:'charge-pending',chargeMicros:null,
    pendingReportedMicros:null});
  assertHeld(ledger);

  setRead(async()=>response(scope,[record(scope,{amount:'0'})]));
  const zero=await reconcile();
  assert.equal(zero.status,'settled');
  assert.equal(zero.chargeMicros,0);
  assert.equal(zero.duplicate,false);
  assertHeld(ledger,'account-a',0,0);
  assert.equal((await reconcile()).duplicate,true);
});

test('a cancelled but undispatched reservation cannot be settled from a zero report',async t=>{
  const {ledger,reconcile,calls}=setup(t,{claim:false,cancel:true});
  assert.deepEqual(await reconcile(),{status:'held',reason:'reservation-not-dispatched',chargeMicros:null});
  assert.equal(calls.length,0);
  assertHeld(ledger);
});

test('reader identity, the ledger reservation and returned evidence must match both accounts',async t=>{
  const {ledger,scope,reader,reconcile,calls,setRead}=setup(t);
  assert.throws(()=>createGeminiChargeReconciler({ledger,approved:scope,
    reader:{binding:{projectRef:'project-a',accountRef:'account-b'},readCharges:async()=>({})}}),
  /settlement reader/i);
  const otherScope={...scope,accountRef:'account-b'};
  let otherCalls=0;
  const otherReader={binding:{projectRef:'project-a',accountRef:'account-b'},
    async readCharges() {otherCalls++;return response(otherScope);}};
  const wrongAccount=createGeminiChargeReconciler({ledger,reader:otherReader,approved:otherScope});
  assert.equal((await wrongAccount()).reason,'reservation-mismatch');
  assert.equal(otherCalls,0);
  assertHeld(ledger,'account-b',0,0);

  for(const reply of [
    response(scope,undefined,{accountRef:'account-b'}),
    response(scope,[record(scope,{accountRef:'account-b'})]),
    response(scope,undefined,{projectRef:'project-b'}),
    response(scope,[record(scope,{projectRef:'project-b'})]),
    response(scope,[record(scope,{currency:'EUR'})]),
    response(scope,[record(scope,{attemptId:'attempt-b'})]),
    response(scope,[record(scope,{reservationId:'reservation-b'})]),
  ]) {
    setRead(async()=>reply);
    assert.deepEqual(await reconcile(),{status:'held',reason:'conflicting-evidence',chargeMicros:null});
    assertHeld(ledger);
  }
  assert.equal(calls.length,7);
  assertHeld(ledger,'account-b',0,0);
  reader.binding={projectRef:'project-a',accountRef:'account-b'};
  assert.equal((await reconcile()).reason,'reader-binding-changed');
  assert.equal(calls.length,7);
});

test('a reader that changes its authenticated binding during the read cannot settle',async t=>{
  const {ledger,scope,reader,reconcile,setRead}=setup(t);
  setRead(async()=>{
    reader.binding={projectRef:scope.projectRef,accountRef:'account-b'};
    return response(scope);
  });
  assert.equal((await reconcile()).reason,'reader-binding-changed');
  assertHeld(ledger);
});

test('first settlement requires the project recorded at dispatch on a shared billing account',async t=>{
  const {ledger,scope}=setup(t);
  const wrongScope={...scope,projectRef:'project-b'};
  let reads=0;
  const reader={binding:{projectRef:wrongScope.projectRef,accountRef:wrongScope.accountRef},
    async readCharges(){reads++;return response(wrongScope);}};
  const reconcile=createGeminiChargeReconciler({ledger,reader,approved:wrongScope});
  assert.deepEqual(await reconcile(),{status:'held',reason:'dispatch-binding-mismatch',chargeMicros:null});
  assert.equal(reads,0);
  assertHeld(ledger);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM ledger_charge_events').get().n,0);
});

test('absent, failed or changed dispatch binding holds the reservation',async t=>{
  const legacy=setup(t,{bind:false});
  assert.deepEqual(await legacy.reconcile(),{status:'held',reason:'dispatch-binding-unverified',chargeMicros:null});
  assert.equal(legacy.calls.length,0);
  assertHeld(legacy.ledger);
  const {ledger,scope,reconcile,calls,setRead}=setup(t);
  const fail=t.mock.method(ledger,'readDispatchBinding',()=>{throw Error('private dispatch lookup failure');});
  assert.deepEqual(await reconcile(),{status:'held',reason:'dispatch-binding-unverified',chargeMicros:null});
  fail.mock.restore();
  assert.equal(calls.length,0);
  setRead(async()=>{
    ledger.db.prepare('UPDATE ledger_dispatch_projects SET project_ref=? WHERE reservation_id=?')
      .run('project-b',scope.reservationId);
    return response(scope);
  });
  assert.equal((await reconcile()).reason,'dispatch-binding-mismatch');
  assert.equal(calls.length,1);
  assertHeld(ledger);
});

test('malformed record arrays cannot hide conflicts or execute accessors',async t=>{
  const {ledger,scope,reconcile,setRead}=setup(t);
  const first=record(scope);
  const conflict=record(scope,{amount:'0.000043'});
  let invoked=0;
  const overridden=[first,conflict];
  Object.defineProperty(overridden,Symbol.iterator,{value:function*(){invoked++;yield first;}});
  const accessor=[first,conflict];
  Object.defineProperty(accessor,'1',{enumerable:true,get(){invoked++;return first;}});
  const sparse=[first,,conflict];
  const proxy=new Proxy([first,conflict],{ownKeys(){invoked++;return ['0','length'];}});
  const hiddenField=Object.defineProperty({...first},'amount',{enumerable:true,get(){
    invoked++;return first.amount;
  }});
  const nonEnumerable=Object.defineProperty({...first},'amount',{enumerable:false});
  const nonPlain=Object.assign(Object.create({unused:true}),first);
  const proxiedRecord=new Proxy(first,{getPrototypeOf(){invoked++;return Object.prototype;}});
  for(const entries of [overridden,accessor,sparse,proxy,[hiddenField],[nonEnumerable],
    [nonPlain],[proxiedRecord]]) {
    setRead(async()=>response(scope,entries));
    assert.deepEqual(await reconcile(),{status:'held',reason:'invalid-evidence',chargeMicros:null});
    assertHeld(ledger);
  }
  assert.equal(invoked,0);
  setRead(async()=>response(scope,[first,conflict]));
  assert.equal((await reconcile()).reason,'conflicting-evidence');
  setRead(async()=>response(scope,[Object.assign(Object.create(null),first)]));
  assert.equal((await reconcile()).status,'settled');
});

test('incomplete, conflicting, malformed and oversized observed evidence is rejected',async t=>{
  const {ledger,scope,reconcile,setRead}=setup(t);
  const good=record(scope);
  const cases=[
    [response(scope,[good],{complete:false}),'incomplete-evidence'],
    [response(scope,[good,record(scope,{amount:'0.000043'})]),'conflicting-evidence'],
    [response(scope,[good,record(scope,{chargeRef:'charge-2'})]),'conflicting-evidence'],
    [response(scope,[good,record(scope,{status:'pending'})]),'conflicting-evidence'],
    [response(scope,[good,record(scope,{accountRef:'account-b'})],{complete:false}),'conflicting-evidence'],
    [response(scope,[record(scope,{status:'settled',amount:null})]),'invalid-evidence'],
    [response(scope,[record(scope,{chargeRef:null})]),'invalid-evidence'],
    [response(scope,[record(scope,{amount:'0.0000001'})]),'invalid-evidence'],
    [response(scope,[record(scope,{amount:0})]),'invalid-evidence'],
    [response(scope,[record(scope,{chargeRef:'x'.repeat(121)})]),'invalid-evidence'],
    [response(scope,[{...good,untrustedExtra:'ignored?'}]),'invalid-evidence'],
    [response(scope,Array.from({length:129},()=>good)),'invalid-evidence'],
    [response(scope,[good],{complete:'yes'}),'invalid-evidence'],
  ];
  for(const [reply,reason] of cases) {
    setRead(async()=>reply);
    assert.deepEqual(await reconcile(),{status:'held',reason,chargeMicros:null});
    assertHeld(ledger);
  }
  setRead(async()=>response(scope,Array.from({length:128},()=>record(scope))));
  assert.equal((await reconcile()).chargeMicros,42);
  assertHeld(ledger,'account-a',0,42);
});

test('identical facts replay once, while changed amounts and projects conflict',async t=>{
  const {db,ledger,scope,reader,reconcile,setRead}=setup(t);
  setRead(async()=>response(scope,[record(scope,{amount:'0.00004'})]));
  assert.equal((await reconcile()).duplicate,false);
  setRead(async()=>response(scope,[record(scope,{amount:'0.000040'})]));
  assert.equal((await reconcile()).duplicate,true);
  const reopened=createGeminiChargeReconciler({ledger:new UsageLedger(db),reader,approved:scope});
  assert.equal((await reopened()).duplicate,true);
  setRead(async()=>response(scope,[record(scope,{amount:'0.000041'})]));
  assert.equal((await reconcile()).reason,'ledger-rejected');
  assertHeld(ledger,'account-a',0,40);

  const changedProject={...scope,projectRef:'project-b'};
  const otherReader={binding:{projectRef:'project-b',accountRef:'account-a'},
    async readCharges() {return response(changedProject,[record(changedProject,{amount:'0.00004'})]);}};
  const differentProject=createGeminiChargeReconciler({ledger,reader:otherReader,approved:changedProject});
  assert.equal((await differentProject()).reason,'dispatch-binding-mismatch');
  assertHeld(ledger,'account-a',0,40);
});

test('a charge reference cannot settle a different reservation on the same account',async t=>{
  const {ledger,scope,reconcile}=setup(t);
  assert.equal((await reconcile()).status,'settled');
  const other={...scope,attemptId:'attempt-b',reservationId:'reservation-b'};
  reserve(ledger,other,60);
  const reader={binding:{projectRef:other.projectRef,accountRef:other.accountRef},
    async readCharges() {return response(other);}};
  const otherReconcile=createGeminiChargeReconciler({ledger,reader,approved:other});
  assert.equal((await otherReconcile()).reason,'ledger-rejected');
  assertHeld(ledger,'account-a',60,42);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM ledger_charge_events').get().n,1);
});

test('the same reference is independently scoped to each approved billing account',async t=>{
  const {ledger,scope,reconcile}=setup(t);
  assert.equal((await reconcile()).status,'settled');
  const other={...scope,accountRef:'account-b',attemptId:'attempt-b',reservationId:'reservation-b'};
  reserve(ledger,other,60);
  const reader={binding:{projectRef:other.projectRef,accountRef:other.accountRef},
    async readCharges() {return response(other);}};
  const otherReconcile=createGeminiChargeReconciler({ledger,reader,approved:other});
  assert.equal((await otherReconcile()).status,'settled');
  assertHeld(ledger,'account-a',0,42);
  assertHeld(ledger,'account-b',0,42);
});

test('an actual charge beyond the reservation is recorded and can exceed the budget',async t=>{
  const {ledger,scope,reconcile,setRead}=setup(t);
  setRead(async()=>response(scope,[record(scope,{amount:'0.0012'})]));
  assert.equal((await reconcile()).chargeMicros,1200);
  const budget=ledger.getBudget('account-a');
  assert.equal(budget.reservedMicros,0);
  assert.equal(budget.spentMicros,1200);
  assert.equal(budget.availableMicros,0);
  assert.equal(budget.exceeded,true);
  assert.throws(()=>reserve(ledger,{...scope,attemptId:'next',reservationId:'next'},1),/budget/i);
});

test('a rejected ledger write rolls back both charge records and keeps the reservation held',async t=>{
  const {db,ledger,reconcile}=setup(t);
  db.exec(`CREATE TRIGGER synthetic_reject_charge BEFORE UPDATE OF state ON ledger_reservations
    WHEN NEW.state='settled' BEGIN SELECT RAISE(ABORT, 'synthetic rejection'); END;`);
  assert.deepEqual(await reconcile(),{status:'held',reason:'ledger-rejected',chargeMicros:null});
  assertHeld(ledger);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger_charge_events').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger_account_charges').get().n,0);
  assert.deepEqual({...db.prepare('SELECT state,charge FROM ledger_reservations WHERE id=?')
    .get('reservation-a')},{state:'dispatching',charge:null});
  db.exec('DROP TRIGGER synthetic_reject_charge');
  assert.equal((await reconcile()).status,'settled');
  assertHeld(ledger,'account-a',0,42);
});
