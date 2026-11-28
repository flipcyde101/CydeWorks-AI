import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateTestReadiness, DEFAULT_MAX_AGE_MS} from './test-readiness-gate.mjs';

const NOW=Date.parse('2026-11-28T12:00:00.000Z');
const clock=()=>NOW;
const REV='a'.repeat(40);
const DIGEST='sha256:'+'b'.repeat(64);

const focused={commandId:'focused-unit',requires:{git:false,network:false,fixtures:[]}};
const broad={commandId:'broad-integration',requires:{git:true,network:false,fixtures:['pstack-sample'],diskBytes:1000}};
const plan=(checks=[focused,broad])=>({runnerId:'runner-1',repoRevision:REV,checkSetDigest:DIGEST,checks});
const observation=(capabilities,extra={})=>({
  source:'trusted-host',runnerId:'runner-1',repoRevision:REV,checkSetDigest:DIGEST,
  observedAt:NOW-1000,capabilities,...extra
});
const run=(p,o,options={})=>evaluateTestReadiness({plan:p,observation:o,now:clock,...options});
const byId=(report,id)=>report.checks.find(check=>check.commandId===id);
const codes=check=>check.reasons.map(reason=>reason.code);

test('Pstack-like case: focused checks fit while broader ones need Git and a fixture',()=>{
  const report=run(plan(),observation({git:false,fixtures:[],network:false,diskHeadroomBytes:5000}));
  assert.equal(report.status,'partial');
  assert.equal(byId(report,'focused-unit').status,'ready');
  const blocked=byId(report,'broad-integration');
  assert.equal(blocked.status,'unavailable');
  assert.deepEqual(codes(blocked),['git_unavailable','fixture_missing']);
  assert.deepEqual(blocked.reasons[1].fixtures,['pstack-sample']);
  assert.deepEqual(report.readyCommandIds,['focused-unit']);
  assert.deepEqual(report.summary,{ready:1,unavailable:1,unknown:0,stale:0});
});

test('everything is ready when every declared requirement is observed',()=>{
  const report=run(plan(),observation({git:true,fixtures:['pstack-sample','other'],network:false,diskHeadroomBytes:1000}));
  assert.equal(report.status,'ready');
  assert.deepEqual(report.readyCommandIds,['focused-unit','broad-integration']);
  assert.deepEqual(byId(report,'broad-integration').needs,['git','fixtures','disk']);
  assert.deepEqual(byId(report,'broad-integration').reasons,[]);
  assert.equal(report.observation.state,'fresh');
  assert.equal(report.observation.ageMs,1000);
});

test('network is required only when declared, and a false network is unavailable, never enabled',()=>{
  const net={commandId:'needs-net',requires:{git:false,network:true,fixtures:[]}};
  const p=plan([focused,net]);
  const off=run(p,observation({network:false}));
  assert.equal(byId(off,'needs-net').status,'unavailable');
  assert.deepEqual(codes(byId(off,'needs-net')),['network_unavailable']);
  assert.equal(byId(off,'focused-unit').status,'ready');
  assert.equal(run(p,observation({network:true})).status,'ready');
});

test('a missing observation is unknown for every check, not unavailable',()=>{
  for(const missing of [undefined,null]){
    const report=run(plan(),missing);
    assert.equal(report.status,'not_ready');
    assert.equal(report.observation.state,'missing');
    assert.deepEqual(report.checks.map(check=>check.status),['unknown','unknown']);
    assert.deepEqual(codes(report.checks[0]),['observation_missing']);
    assert.deepEqual(report.readyCommandIds,[]);
  }
});

test('an unreported capability is unknown while checks that do not need it stay ready',()=>{
  const report=run(plan(),observation({fixtures:['pstack-sample'],diskHeadroomBytes:1000}));
  assert.equal(byId(report,'focused-unit').status,'ready');
  const broadCheck=byId(report,'broad-integration');
  assert.equal(broadCheck.status,'unknown');
  assert.deepEqual(codes(broadCheck),['git_unreported']);
  const noCapabilities=run(plan(),observation(undefined));
  assert.equal(byId(noCapabilities,'focused-unit').status,'ready');
  assert.equal(byId(noCapabilities,'broad-integration').status,'unknown');
});

test('a known shortfall wins over an unreported capability in the same check',()=>{
  const report=run(plan(),observation({git:false}));
  const blocked=byId(report,'broad-integration');
  assert.equal(blocked.status,'unavailable');
  assert.deepEqual(codes(blocked),['git_unavailable','fixtures_unreported','disk_headroom_unreported']);
});

test('malformed capability values are unreported, not coerced to yes or no',()=>{
  const report=run(plan(),observation({git:'true',fixtures:'pstack-sample',network:0,diskHeadroomBytes:'9999'}));
  const blocked=byId(report,'broad-integration');
  assert.equal(blocked.status,'unknown');
  assert.deepEqual(codes(blocked),['git_unreported','fixtures_unreported','disk_headroom_unreported']);
  const net=run(plan([{commandId:'n',requires:{git:false,network:true,fixtures:[]}}]),observation({network:'no'}));
  assert.equal(net.checks[0].status,'unknown');
});

test('disk headroom is optional, boundary-inclusive and unknown when required but unreported',()=>{
  const needsDisk=plan([{commandId:'disk',requires:{git:false,network:false,fixtures:[],diskBytes:500}}]);
  assert.equal(run(needsDisk,observation({diskHeadroomBytes:500})).status,'ready');
  const short=run(needsDisk,observation({diskHeadroomBytes:499}));
  assert.equal(short.checks[0].status,'unavailable');
  assert.deepEqual(short.checks[0].reasons,[{code:'disk_headroom_insufficient',requiredBytes:500,observedBytes:499}]);
  assert.equal(run(needsDisk,observation({})).checks[0].status,'unknown');
  assert.equal(run(plan([focused]),observation({})).status,'ready');
});

test('a stale observation makes every check stale, with the age boundary inclusive',()=>{
  const capabilities={git:true,fixtures:['pstack-sample'],diskHeadroomBytes:5000};
  const edge=run(plan(),observation(capabilities,{observedAt:NOW-DEFAULT_MAX_AGE_MS}));
  assert.equal(edge.status,'ready');
  const stale=run(plan(),observation(capabilities,{observedAt:NOW-DEFAULT_MAX_AGE_MS-1}));
  assert.equal(stale.status,'not_ready');
  assert.equal(stale.observation.state,'stale');
  assert.deepEqual(stale.checks.map(check=>check.status),['stale','stale']);
  assert.deepEqual(stale.checks[0].reasons,[{code:'observation_stale',maxAgeMs:DEFAULT_MAX_AGE_MS}]);
  const custom=run(plan(),observation(capabilities,{observedAt:NOW-2000}),{maxAgeMs:1000});
  assert.equal(custom.observation.state,'stale');
});

test('observation time uses the injected clock, accepts ISO text and rejects future or bad times',()=>{
  const capabilities={git:true,fixtures:['pstack-sample'],diskHeadroomBytes:5000};
  const iso=run(plan(),observation(capabilities,{observedAt:'2026-11-28T11:59:30.000Z'}));
  assert.equal(iso.status,'ready');
  assert.equal(iso.observation.ageMs,30000);
  const later=evaluateTestReadiness({plan:plan(),observation:observation(capabilities),now:()=>NOW+DEFAULT_MAX_AGE_MS+5000});
  assert.equal(later.observation.state,'stale');
  const future=run(plan(),observation(capabilities,{observedAt:NOW+1}));
  assert.equal(future.observation.state,'invalid');
  assert.deepEqual(codes(future.checks[0]),['observation_from_future']);
  for(const bad of [undefined,'not a time',Number.NaN,{}]){
    const report=run(plan(),observation(capabilities,{observedAt:bad}));
    assert.deepEqual(codes(report.checks[0]),['observation_time_invalid']);
    assert.equal(report.checks[0].status,'unknown');
  }
});

test('an observation of another runner, revision or check set says nothing about this plan',()=>{
  const capabilities={git:true,fixtures:['pstack-sample'],diskHeadroomBytes:5000};
  const cases=[
    [{runnerId:'runner-2'},['runner_mismatch']],
    [{repoRevision:'c'.repeat(40)},['revision_mismatch']],
    [{checkSetDigest:'sha256:'+'d'.repeat(64)},['check_set_mismatch']],
    [{runnerId:undefined,repoRevision:undefined},['runner_mismatch','revision_mismatch']]
  ];
  for(const [override,expected] of cases){
    const report=run(plan(),observation(capabilities,override));
    assert.equal(report.observation.state,'mismatched');
    assert.deepEqual(report.checks.map(check=>check.status),['unknown','unknown']);
    assert.deepEqual(codes(report.checks[0]),expected);
    assert.deepEqual(report.readyCommandIds,[]);
  }
});

test('a mismatched observation is reported as mismatched even when it is also old',()=>{
  const report=run(plan(),observation({git:true},{runnerId:'runner-2',observedAt:NOW-DEFAULT_MAX_AGE_MS*2}));
  assert.equal(report.observation.state,'mismatched');
  assert.equal(report.checks[0].status,'unknown');
});

test('an observation that is not from the trusted host or not an object is unknown',()=>{
  const capabilities={git:true,fixtures:['pstack-sample'],diskHeadroomBytes:5000};
  const untrusted=run(plan(),observation(capabilities,{source:'runner-self-report'}));
  assert.equal(untrusted.observation.state,'invalid');
  assert.deepEqual(codes(untrusted.checks[0]),['observation_untrusted_source']);
  assert.equal(untrusted.status,'not_ready');
  for(const junk of ['ready',42,[],true]){
    const report=run(plan(),junk);
    assert.equal(report.observation.state,'invalid');
    assert.deepEqual(codes(report.checks[0]),['observation_malformed']);
  }
});

test('requirements are never inferred: undeclared or partial declarations are unknown',()=>{
  const checks=[
    {commandId:'git-integration'},
    {commandId:'network-smoke',requires:{git:false,fixtures:[]}},
    {commandId:'bad-fixtures',requires:{git:false,network:false,fixtures:'x'}},
    {commandId:'bad-disk',requires:{git:false,network:false,fixtures:[],diskBytes:-1}},
    focused
  ];
  const report=run(plan(checks),observation({git:true,network:true,fixtures:['x'],diskHeadroomBytes:9e9}));
  assert.deepEqual(report.checks.map(check=>check.status),['unknown','unknown','unknown','unknown','ready']);
  for(const check of report.checks.slice(0,4)) assert.deepEqual(codes(check),['requirements_undeclared']);
  assert.equal(report.status,'partial');
});

test('the requirement keys are closed: a prerequisite this evaluator cannot assess is unknown',()=>{
  const gpu={commandId:'gpu',requires:{git:false,network:false,fixtures:[],gpu:true}};
  const report=run(plan([focused,gpu]),observation({git:true,network:true,gpu:true}));
  assert.equal(byId(report,'gpu').status,'unknown');
  assert.deepEqual(byId(report,'gpu').reasons,[{code:'requirements_unsupported'}]);
  assert.equal(byId(report,'focused-unit').status,'ready');
});

test('fixture lists must be dense arrays of bounded IDs on both sides',()=>{
  const sparseNeed=[]; sparseNeed[1]='pstack-sample';
  const p=plan([{commandId:'sparse',requires:{git:false,network:false,fixtures:sparseNeed}}]);
  assert.deepEqual(codes(run(p,observation({fixtures:['pstack-sample']})).checks[0]),['requirements_undeclared']);
  const need=plan([{commandId:'c',requires:{git:false,network:false,fixtures:['pstack-sample']}}]);
  const sparseSeen=[]; sparseSeen[1]='pstack-sample';
  assert.deepEqual(codes(run(need,observation({fixtures:sparseSeen})).checks[0]),['fixtures_unreported']);
  assert.deepEqual(codes(run(need,observation({fixtures:['pstack-sample',undefined]})).checks[0]),['fixtures_unreported']);
  assert.deepEqual(codes(run(need,observation({fixtures:['x'.repeat(129)]})).checks[0]),['fixtures_unreported']);
  const tooMany=Array.from({length:257},(_,i)=>`f${i}`);
  assert.deepEqual(codes(run(need,observation({fixtures:tooMany})).checks[0]),['fixtures_unreported']);
});

test('byte and clock boundaries accept only non-negative safe integers and strict ISO text',()=>{
  const disk=plan([{commandId:'d',requires:{git:false,network:false,fixtures:[],diskBytes:1}}]);
  assert.equal(run(disk,observation({diskHeadroomBytes:1})).status,'ready');
  assert.equal(run(disk,observation({diskHeadroomBytes:0})).checks[0].status,'unavailable');
  for(const bad of [1.5,-1,Infinity,Number.MAX_SAFE_INTEGER+1]){
    assert.equal(run(disk,observation({diskHeadroomBytes:bad})).checks[0].status,'unknown');
  }
  const badDisk=plan([{commandId:'d',requires:{git:false,network:false,fixtures:[],diskBytes:0.5}}]);
  assert.deepEqual(codes(run(badDisk,observation({})).checks[0]),['requirements_undeclared']);
  const caps={git:true,fixtures:['pstack-sample'],diskHeadroomBytes:5000};
  for(const bad of ['2026-11-28','Nov 28 2026 11:59:00','2026-11-28T11:59:00',NOW-0.5,-1]){
    assert.deepEqual(codes(run(plan(),observation(caps,{observedAt:bad})).checks[0]),['observation_time_invalid']);
  }
  assert.equal(run(plan(),observation(caps,{observedAt:'2026-11-28T11:59:00+00:00'})).status,'ready');
  assert.equal(run(plan(),observation(caps,{observedAt:NOW})).observation.ageMs,0);
  assert.throws(()=>evaluateTestReadiness({plan:plan(),observation:observation(caps),now:()=>NOW+0.5}),TypeError);
  assert.throws(()=>run(plan(),observation(caps),{maxAgeMs:1.5}),RangeError);
});

test('an invalid plan yields no per-check claims',()=>{
  const cases=[
    [undefined,['plan_malformed']],
    [{...plan(),checks:[]},['plan_checks_missing']],
    [{...plan(),repoRevision:''},['plan_field_invalid']],
    [{...plan(),repoRevision:'a'.repeat(39)},['plan_field_invalid']],
    [{...plan(),repoRevision:'A'.repeat(40)},['plan_field_invalid']],
    [{...plan(),checkSetDigest:'sha256:'+'b'.repeat(63)},['plan_field_invalid']],
    [{...plan(),checkSetDigest:'md5:'+'b'.repeat(64)},['plan_field_invalid']],
    [{...plan(),runnerId:'x'.repeat(129)},['plan_field_invalid']],
    [{...plan(),runnerId:'has space'},['plan_field_invalid']],
    [plan([{commandId:'bad\nid',requires:focused.requires}]),['plan_check_malformed']],
    [plan([focused,{...focused}]),['plan_check_duplicate']],
    [plan([focused,{requires:{}}]),['plan_check_malformed']]
  ];
  for(const [bad,expected] of cases){
    const report=run(bad,observation({git:true}));
    assert.equal(report.plan.valid,false);
    assert.equal(report.status,'not_ready');
    assert.deepEqual(report.checks,[]);
    assert.deepEqual(report.plan.reasons.map(reason=>reason.code),expected);
  }
});

test('the evaluator is pure: inputs are not changed and output does not alias them',()=>{
  const freeze=value=>{
    if(value&&typeof value==='object'){ Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
  };
  const p=freeze(plan());
  const o=freeze(observation({git:false,fixtures:[],network:false,diskHeadroomBytes:1}));
  const first=run(p,o);
  assert.deepEqual(run(p,o),first);
  first.checks[1].reasons[1].fixtures.push('tampered');
  assert.deepEqual(p.checks[1].requires.fixtures,['pstack-sample']);
});

test('fixture reasons are sorted and de-duplicated',()=>{
  const p=plan([{commandId:'c',requires:{git:false,network:false,fixtures:['zeta','alpha','zeta','mid']}}]);
  const report=run(p,observation({fixtures:['mid']}));
  assert.deepEqual(report.checks[0].reasons,[{code:'fixture_missing',fixtures:['alpha','zeta']}]);
});

test('the clock and freshness window must be supplied correctly',()=>{
  assert.throws(()=>evaluateTestReadiness({plan:plan(),observation:observation({})}),TypeError);
  assert.throws(()=>evaluateTestReadiness({plan:plan(),observation:observation({}),now:()=>Number.NaN}),TypeError);
  assert.throws(()=>run(plan(),observation({}),{maxAgeMs:-1}),RangeError);
  assert.equal(run(plan(),observation({}),{maxAgeMs:0,}).observation.state,'stale');
});
