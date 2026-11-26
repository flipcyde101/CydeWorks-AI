import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { briefQualificationInputs, scoreBriefQualification } from './brief-qualification.mjs';
import { BRIEF_EVALUATION_LIMITS } from './brief-evaluation.mjs';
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
