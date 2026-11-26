import test from 'node:test';
import assert from 'node:assert/strict';
import { briefQualificationInputs, scoreBriefQualification } from './brief-qualification.mjs';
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
