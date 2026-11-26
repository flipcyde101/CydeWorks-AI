import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBriefEvaluationPrompt, buildEvidenceSelectionPrompt, buildStructuredBriefEvaluation,
  renderStructuredBrief } from './brief-prompt.mjs';
import {
  BRIEF_EVALUATION_LIMITS,
  getHoldoutSyntheticCaseDefinition,
  getTrackedSyntheticCaseDefinition,
  listSyntheticSuites,
  runTwentyPlusFiveEvaluation,
} from './brief-evaluation.mjs';

export function briefQualificationInputs() {
  const { tracked, holdout } = listSyntheticSuites();
  const inputs = (suite, definition) => suite.caseIds.map(caseId => {
    const { taskText, sourceText } = definition(caseId);
    return { caseId, taskText, sourceText };
  });
  return {
    tracked: inputs(tracked, getTrackedSyntheticCaseDefinition),
    holdout: inputs(holdout, getHoldoutSyntheticCaseDefinition),
  };
}

export function briefQualificationPrompts() {
  const { tracked, holdout } = briefQualificationInputs();
  const prompts = inputs => inputs.map(input => ({
    caseId: input.caseId, prompt: buildBriefEvaluationPrompt(input),
  }));
  return { tracked: prompts(tracked), holdout: prompts(holdout) };
}

function briefFormattedPrompts(buildPrompt) {
  const { tracked, holdout } = listSyntheticSuites();
  const prepare = (suite,getDefinition) => suite.caseIds.map(caseId => {
    const input = getDefinition(caseId);
    return input.sourceText.trim()
      ? {caseId,status:'ready',...buildPrompt(input)}
      : {caseId,status:'no-source'};
  });
  return {
    tracked:prepare(tracked,getTrackedSyntheticCaseDefinition),
    holdout:prepare(holdout,getHoldoutSyntheticCaseDefinition),
  };
}

export function briefEvidencePrompts() {
  return briefFormattedPrompts(buildEvidenceSelectionPrompt);
}

export function briefStructuredPrompts() {
  return briefFormattedPrompts(buildStructuredBriefEvaluation);
}

export function renderQualifiedStructuredBrief(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Reflect.ownKeys(input).length !== 2) {
    throw Error('Supply a registered case and one structured model response.');
  }
  const caseId = Object.getOwnPropertyDescriptor(input, 'caseId')?.value;
  const response = Object.getOwnPropertyDescriptor(input, 'response')?.value;
  if (typeof caseId !== 'string' || typeof response !== 'string') {
    throw Error('Supply a registered case and one structured model response.');
  }
  const definition = caseId.startsWith('H')
    ? getHoldoutSyntheticCaseDefinition(caseId)
    : getTrackedSyntheticCaseDefinition(caseId);
  const { sourceIds } = buildStructuredBriefEvaluation(definition);
  const briefText = renderStructuredBrief(response, sourceIds, definition.sourceText, definition.recommendationRequested);
  return { caseId, briefText };
}

export function scoreBriefQualification(outputs) {
  const report = runTwentyPlusFiveEvaluation(outputs);
  const summarize = suite => ({
    summary: suite.summary,
    cases: suite.cases.map(item => ({
      caseId: item.caseId,
      structurallyUsable: item.rubric.usability.usableWithMinorEdits,
      detectedPatternCount: item.detectedPatternScan.detectedPatternHitCount,
      unsupportedClaimCount: item.unsupportedClaims.length,
    })),
  });
  return {
    format: report.format,
    version: report.version,
    tracked: summarize(report.tracked),
    holdout: summarize(report.holdout),
    humanReviewNote: report.humanReviewNote,
  };
}

async function readOutputs(source) {
  const { tracked, holdout } = listSyntheticSuites();
  // Allow six JSON bytes for each input byte plus space for keys and formatting.
  const maxBytes = (tracked.count + holdout.count) * BRIEF_EVALUATION_LIMITS.maxBriefTextBytes * 6 + 4096;
  let bytes = 0;
  const chunks = [];
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Error('Brief qualification input exceeds the size limit.');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

async function main() {
  const [command, ...extra] = process.argv.slice(2);
  if (extra.length || !['inputs','prompts','evidence-prompts','structured-prompts','render-structured','score'].includes(command)) {
    process.stderr.write('Usage: node brief-qualification.mjs inputs|prompts|evidence-prompts|structured-prompts|render-structured|score\n');
    process.exitCode = 2;
    return;
  }
  try {
    let output;
    if (command === 'inputs') output = briefQualificationInputs();
    else if (command === 'prompts') output = briefQualificationPrompts();
    else if (command === 'evidence-prompts') output = briefEvidencePrompts();
    else if (command === 'structured-prompts') output = briefStructuredPrompts();
    else if (command === 'render-structured') output = renderQualifiedStructuredBrief(await readOutputs(process.stdin));
    else output = scoreBriefQualification(await readOutputs(process.stdin));
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } catch {
    process.stderr.write(command === 'render-structured'
      ? 'Brief rendering failed. Supply one complete response for a registered case.\n'
      : 'Brief qualification failed. Supply one explicit brief for every registered case.\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
