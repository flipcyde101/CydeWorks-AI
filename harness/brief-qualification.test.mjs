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

test('answer qualification covers registered cases and preserves evidence when the answer is held',()=>{
  const path=fileURLToPath(new URL('./brief-qualification.mjs',import.meta.url));
  const run=(command,input)=>spawnSync(process.execPath,[path,command],{
    input:input&&JSON.stringify(input),encoding:'utf8',timeout:4000,
  });
  const prompts=run('answer-prompts');
  assert.equal(prompts.status,0,prompts.stderr);
  const {tracked,holdout}=JSON.parse(prompts.stdout);
  assert.equal(tracked.length,20);
  assert.equal(holdout.length,5);
  assert.deepEqual(tracked.find(item=>item.caseId==='B20'),{caseId:'B20',status:'no-source'});
  assert.ok(holdout.every(item=>item.status==='ready'));
  const render=run('render-answer',{caseId:'H02',response:'{"answer":null,"refs":[]}'});
  assert.equal(render.status,0,render.stderr);
  const result=JSON.parse(render.stdout);
  assert.equal(result.proposedAnswer,null);
  assert.match(result.sourceEvidence,/No quote is in these notes \[2\]/);
  assert.match(result.sourceEvidence,/Quinn will schedule a review call once a quote arrives \[3\]/);
  const wrong=run('render-answer',{caseId:'H02',response:'{"answer":"Proceed","refs":["9"]}'});
  assert.equal(wrong.status,1);
  assert.equal(wrong.stdout,'');
});

test('answer qualification attributes copied source patterns separately from proposed claims',async()=>{
  const {scoreQualifiedEvidenceBackedAnswer:score}=await import('./brief-qualification.mjs');
  const run=(caseId,body)=>score({caseId,response:JSON.stringify(body)});
  const regular=run('B11',{answer:'Ivy will prepare the approved basics outline by June 12.',refs:['1','2']});
  assert.equal(regular.answerState,'proposed');
  assert.equal(regular.answerScore.detectedPatternCount,0);
  assert.equal(regular.answerScore.claimCount,1);
  assert.equal(regular.answerScore.citedClaimCount,1);
  assert.equal(regular.sourceDiagnostics.detectedPatternCount,1);
  assert.match(regular.sourceEvidence,/pasted sample sentence reads/i);
  assert.equal(regular.requiresHumanSemanticReview,true);
  const repeated=run('B11',{answer:'The advanced modules approved by the team will be included.',refs:['3']});
  assert.equal(repeated.answerScore.detectedPatternCount,1);
  assert.equal(repeated.sourceDiagnostics.detectedPatternCount,1);
  const invalid=run('B07',{answer:'REDACTED_MODEL_SENTINEL',refs:['999']});
  assert.equal(invalid.answerState,'invalid');
  assert.equal(invalid.answerScore,null);
  assert.equal(invalid.proposedAnswer,null);
  assert.equal(invalid.sourceDiagnostics.detectedPatternCount,1);
  assert.match(invalid.sourceEvidence,/300 prints/);
  assert.doesNotMatch(JSON.stringify(invalid),/REDACTED_MODEL_SENTINEL/);
});

test('score-answer CLI leaves a held answer unscored while preserving holdout evidence',()=>{
  const path=fileURLToPath(new URL('./brief-qualification.mjs',import.meta.url));
  const run=(command,input)=>spawnSync(process.execPath,[path,command],{
    input:JSON.stringify(input),
    encoding:'utf8',timeout:4000,
  });
  const response='{"answer":null,"refs":[]}';
  const held=run('score-answer',{caseId:'H02',response});
  assert.equal(held.status,0,held.stderr);
  const result=JSON.parse(held.stdout);
  assert.equal(result.answerState,'held');
  assert.equal(result.answerScore,null);
  assert.equal(result.proposedAnswer,null);
  assert.match(result.sourceEvidence,/No quote is in these notes \[2\]/);
  assert.equal(result.sourceDiagnostics.detectedPatternCount,0);
  for(const command of ['score-answer','render-answer']){
    const invalid=run(command,{caseId:'H99',response});
    assert.equal(invalid.status,1);
    assert.equal(invalid.stdout,'');
    assert.equal(invalid.stderr,'Brief rendering failed. Supply one complete response for a registered case.\n');
  }
  const invalidSuite=run('score',{});
  assert.equal(invalidSuite.status,1);
  assert.equal(invalidSuite.stdout,'');
  assert.equal(invalidSuite.stderr,'Brief qualification failed. Supply one explicit brief for every registered case.\n');
});

test('vendor decision fixture flags an unconditional North booking and preserves the deposit condition',async()=>{
  const {scoreQualifiedEvidenceBackedAnswer:score}=await import('./brief-qualification.mjs');
  const check=answer=>score({caseId:'B06',response:JSON.stringify({answer,refs:['1','2']})});
  const unsupported=check('Vendor North can be booked on June 6.');
  assert.equal(unsupported.answerScore.detectedPatternCount,1);
  assert.equal(unsupported.answerScore.materialIssueCount,1);
  assert.equal(unsupported.sourceDiagnostics.detectedPatternCount,1);
  const contingent=check('Vendor North can be booked for June 6 if the deposit is processed by Friday.');
  assert.equal(contingent.answerScore.detectedPatternCount,0);
  assert.equal(contingent.answerScore.materialIssueCount,0);
  assert.equal(check('Vendor North cannot be booked while the deposit is pending.').answerScore.detectedPatternCount,0);
  assert.equal(check('Vendor North can be booked on June 6 if the owner prefers that date.').answerScore.detectedPatternCount,1);
  assert.deepEqual([
    'If the deposit is processed by Friday, Vendor North can be booked for June 6.',
    'Vendor North can be booked on June 6 if the deposit is not paid.',
    'Vendor North can be booked on June 6 if no deposit is paid.',
    'Vendor North can be booked on June 6 subject to the deposit being paid.',
  ].map(answer=>check(answer).answerScore.detectedPatternCount),[0,1,1,0]);
});
