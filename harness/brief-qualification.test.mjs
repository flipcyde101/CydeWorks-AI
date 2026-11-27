import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { briefEvidencePrompts, briefQualificationInputs, scoreBriefQualification } from './brief-qualification.mjs';
import { BRIEF_EVALUATION_LIMITS, scoreHoldoutSyntheticCase, scoreTrackedSyntheticCase } from './brief-evaluation.mjs';
import {
  buildHoldoutSyntheticBriefMap,
  buildTrackedSyntheticBriefMap,
} from './test-support/brief-evaluation-sample-briefs.mjs';

test('qualification exports model inputs separately from the 20 plus 5 evidence summary', () => {
  const inputs = briefQualificationInputs();
  assert.equal(inputs.tracked.length, 20);
  assert.equal(inputs.holdout.length, 5);
  for (const item of [...inputs.tracked, ...inputs.holdout]) {
    assert.deepEqual(Object.keys(item), ['caseId', 'taskText', 'sourceText']);
  }
  const outputs = { tracked: buildTrackedSyntheticBriefMap(), holdout: buildHoldoutSyntheticBriefMap() };
  const result = scoreBriefQualification(outputs);
  assert.deepEqual(result.tracked.cases.map(item => item.caseId), inputs.tracked.map(item => item.caseId));
  assert.deepEqual(result.holdout.cases.map(item => item.caseId), inputs.holdout.map(item => item.caseId));
  assert.equal(result.holdout.summary.factualVerificationPerformed, false);
  assert.deepEqual(Object.keys(result.holdout.cases[0]),
    ['caseId', 'structurallyUsable', 'detectedPatternCount', 'unsupportedClaimCount']);
  delete outputs.holdout[inputs.holdout[0].caseId];
  assert.throws(() => scoreBriefQualification(outputs), /missing explicit case briefs/);
});

test('qualification CLI reads valid JSON up to its limit and rejects invalid input', () => {
  const path = fileURLToPath(new URL('./brief-qualification.mjs', import.meta.url));
  const run = (args, input) => spawnSync(process.execPath, [path, ...args], {
    input, encoding: 'utf8', timeout: 4000,
  });
  const inputResult = run(['inputs']);
  assert.equal(inputResult.status, 0);
  assert.deepEqual(JSON.parse(inputResult.stdout), briefQualificationInputs());
  assert.ok(inputResult.stdout.endsWith('\n'));
  const evidenceResult = run(['evidence-prompts']);
  assert.equal(evidenceResult.status, 0);
  const evidence = JSON.parse(evidenceResult.stdout);
  assert.deepEqual(evidence.tracked.map(item => item.caseId), briefQualificationInputs().tracked.map(item => item.caseId));
  assert.deepEqual(evidence.holdout.map(item => item.caseId), briefQualificationInputs().holdout.map(item => item.caseId));
  assert.deepEqual(evidence.tracked.at(-1), { caseId: 'B20', status: 'no-source' });
  assert.equal(evidence.holdout[1].status, 'ready');
  assert.ok(evidence.holdout[1].evidence.some(item => item.text === 'No quote is in these notes.'));
  const render = (caseId, points) => run(['render-structured'], JSON.stringify({
    caseId, response: JSON.stringify({ points }),
  }));
  const grouped = [
    { text: 'Trial ends June 15, and usage stayed under the 500 seat cap.', refs: ['1'] },
    { text: 'Finance asked for a quote before approving renewal. No quote is in these notes.', refs: ['2'] },
    { text: 'Quinn will schedule a review call once a quote arrives.', refs: ['3'] },
  ];
  const rendered = render('H02', grouped);
  assert.equal(rendered.status, 0);
  const parsed = JSON.parse(rendered.stdout);
  assert.equal(parsed.caseId, 'H02');
  assert.match(parsed.briefText, /before approving renewal \[2\]\.\n- No quote is in these notes \[2\]\./);
  assert.equal(render('H01', grouped).status, 1);
  assert.equal(render('B20', grouped).status, 1);
  assert.equal(run(['inputs', 'unexpected']).status, 2);
  assert.equal(run(['unknown']).status, 2);

  const outputs = { tracked: buildTrackedSyntheticBriefMap(), holdout: buildHoldoutSyntheticBriefMap() };
  const json = JSON.stringify(outputs);
  const limit = 25 * BRIEF_EVALUATION_LIMITS.maxBriefTextBytes * 6 + 4096;
  const exact = json.padEnd(limit, ' ');
  const scored = run(['score'], exact);
  assert.equal(scored.status, 0);
  assert.deepEqual(JSON.parse(scored.stdout), scoreBriefQualification(outputs));
  assert.equal(run(['score'], exact + ' ').status, 1);
  outputs.tracked[briefQualificationInputs().tracked[0].caseId] = { briefText: 'UTF8_TEST_MARKER' };
  const [before, after] = JSON.stringify(outputs).split('UTF8_TEST_MARKER');
  const invalidUtf8 = Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]);
  const invalidResult = run(['score'], invalidUtf8);
  assert.equal(invalidResult.status, 1);
  assert.equal(invalidResult.stdout, '');
});

test('the qualification CLI renders a model selection from the registered case without rewriting source',()=>{
  const path=fileURLToPath(new URL('./brief-qualification.mjs',import.meta.url));
  const run=(caseId,sentenceIds)=>spawnSync(process.execPath,[path,'render-evidence'],{
    input:JSON.stringify({caseId,response:JSON.stringify({sentenceIds})}),encoding:'utf8',timeout:4000,
  });
  const lunch=run('H01',['S1','S4']);
  assert.equal(lunch.status,0);
  assert.deepEqual(JSON.parse(lunch.stdout),{caseId:'H01',briefText:
    '- RSVP count is 31 [1].\n- Vendor minimum is 35 plates with 48-hour notice [1].\n'+
    '- No deposit has been paid [3].\n- Pat will call the vendor after final RSVPs [3].'});
  const renewal=run('H02',['S3']);
  assert.equal(renewal.status,0);
  assert.deepEqual(JSON.parse(renewal.stdout),{caseId:'H02',briefText:
    '- Finance asked for a quote before approving renewal [2].\n- No quote is in these notes [2].'});
  for(const result of [run('H01',['S99']),run('B20',['S1']),run('H99',['S1'])]){
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
  }
});

// Keep source clock punctuation attached to its own citation in both output and scoring.
test('registered clock abbreviations stay in their cited claim through qualification',async()=>{
  const {renderQualifiedSelectedEvidence}=await import('./brief-qualification.mjs');
  const cases=briefEvidencePrompts();
  for(const [caseId,noteId,clock,score,suite] of [
    ['H03',2,'9 a.m. for',scoreHoldoutSyntheticCase,cases.holdout],
    ['B17',1,'10 a.m. slot',scoreTrackedSyntheticCase,cases.tracked],
    ['B04',2,'8:30 a.m.',scoreTrackedSyntheticCase,cases.tracked],
  ]){
    const prepared=suite.find(item=>item.caseId===caseId);
    const id=prepared.evidence.find(item=>item.sourceId===noteId).id;
    const {briefText}=renderQualifiedSelectedEvidence({caseId,response:JSON.stringify({sentenceIds:[id]})});
    assert.ok(briefText.includes(clock));
    const actual=score(caseId,{briefText}).claims;
    assert.equal(actual.length,briefText.split('\n').length);
    assert.ok(actual.every(claim=>claim.citedNoteIds.includes(noteId)));
  }
  const sample=scoreHoldoutSyntheticCase('H03',buildHoldoutSyntheticBriefMap().H03).claims;
  assert.equal(sample.length,2);
  assert.deepEqual(sample[1].citedNoteIds,[2,3]);
  const separate=scoreHoldoutSyntheticCase('H03',{
    briefText:'Guest arrives Tuesday 9 a.m. iPhone check-in opens later [2].',
  }).claims;
  assert.equal(separate.length,2);
  assert.deepEqual(separate[0].citedNoteIds,[]);
});
