import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBriefEvaluationPrompt, buildEvidenceBackedAnswerPrompt, buildEvidenceSelectionPrompt, buildStructuredBriefEvaluation,
  renderEvidenceBackedAnswer, renderSelectedEvidence, renderStructuredBrief } from './brief-prompt.mjs';
import {
  BRIEF_EVALUATION_LIMITS,
  getHoldoutSyntheticCaseDefinition,
  getTrackedSyntheticCaseDefinition,
  listSyntheticSuites,
  runTwentyPlusFiveEvaluation,
  scoreHoldoutSyntheticCase,
  scoreTrackedSyntheticCase,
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

export function briefEvidencePrompts() {
  const { tracked, holdout } = briefQualificationInputs();
  const prepare = inputs => inputs.map(input => input.sourceText.trim()
    ? { caseId:input.caseId,status:'ready',...buildEvidenceSelectionPrompt(input) }
    : { caseId:input.caseId,status:'no-source' });
  return { tracked:prepare(tracked),holdout:prepare(holdout) };
}

export function briefEvidenceBackedPrompts() {
  const { tracked, holdout } = briefQualificationInputs();
  const prepare = inputs => inputs.map(input => {
    if(!input.sourceText.trim())return {caseId:input.caseId,status:'no-source'};
    const {prompt,responseFormat,sourceEvidence}=buildEvidenceBackedAnswerPrompt(input);
    return {caseId:input.caseId,status:'ready',prompt,responseFormat,sourceEvidence};
  });
  return {tracked:prepare(tracked),holdout:prepare(holdout)};
}

function readQualificationResponse(input) {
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
  return { caseId, response, definition };
}

export function renderQualifiedStructuredBrief(input) {
  const { caseId, response, definition } = readQualificationResponse(input);
  const { sourceIds } = buildStructuredBriefEvaluation(definition);
  const briefText = renderStructuredBrief(response, sourceIds, definition.sourceText);
  return { caseId, briefText };
}

export function renderQualifiedSelectedEvidence(input) {
  const { caseId, response, definition } = readQualificationResponse(input);
  const selection = buildEvidenceSelectionPrompt(definition);
  return { caseId, briefText: renderSelectedEvidence(response, selection) };
}

export function renderQualifiedEvidenceBackedAnswer(input) {
  const {caseId,response,definition}=readQualificationResponse(input);
  const result=renderEvidenceBackedAnswer(response,buildEvidenceBackedAnswerPrompt(definition));
  return {caseId,...result};
}

export function scoreQualifiedEvidenceBackedAnswer(input) {
  const {caseId,response,definition}=readQualificationResponse(input);
  const draft=buildEvidenceBackedAnswerPrompt(definition);
  const score=caseId.startsWith('H')?scoreHoldoutSyntheticCase:scoreTrackedSyntheticCase;
  const source=score(caseId,{briefText:draft.sourceEvidence});
  const result={
    caseId,
    answerState:'invalid',
    proposedAnswer:null,
    answerScore:null,
    sourceEvidence:draft.sourceEvidence,
    sourceDiagnostics:{detectedPatternCount:source.detectedPatternScan.detectedPatternHitCount},
    requiresHumanSemanticReview:true,
  };
  let proposedAnswer;
  try {
    ({proposedAnswer}=renderEvidenceBackedAnswer(response,draft));
  } catch {
    return result;
  }
  if(proposedAnswer===null)return {...result,answerState:'held'};
  const evaluated=score(caseId,{briefText:'- '+proposedAnswer});
  return {
    ...result,
    answerState:'proposed',
    proposedAnswer,
    answerScore:{
      claimCount:evaluated.claims.length,
      citedClaimCount:evaluated.claims.filter(claim=>claim.citedNoteIds.length>0).length,
      unsupportedClaimCount:evaluated.unsupportedClaims.length,
      detectedPatternCount:evaluated.detectedPatternScan.detectedPatternHitCount,
      materialIssueCount:evaluated.materialErrors.length,
      factsProven:evaluated.factsProven,
    },
  };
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
  if (extra.length || !['inputs', 'prompts', 'evidence-prompts', 'answer-prompts', 'render-answer', 'score-answer', 'render-structured', 'render-evidence', 'score'].includes(command)) {
    process.stderr.write('Usage: node brief-qualification.mjs inputs|prompts|evidence-prompts|answer-prompts|render-answer|score-answer|render-structured|render-evidence|score\n');
    process.exitCode = 2;
    return;
  }
  try {
    let output;
    if (command === 'inputs') output = briefQualificationInputs();
    else if (command === 'prompts') output = briefQualificationPrompts();
    else if (command === 'evidence-prompts') output = briefEvidencePrompts();
    else if (command === 'render-structured') output = renderQualifiedStructuredBrief(await readOutputs(process.stdin));
    else if (command === 'render-evidence') output = renderQualifiedSelectedEvidence(await readOutputs(process.stdin));
    else if (command === 'answer-prompts') output = briefEvidenceBackedPrompts();
    else if (command === 'render-answer') output = renderQualifiedEvidenceBackedAnswer(await readOutputs(process.stdin));
    else if (command === 'score-answer') output = scoreQualifiedEvidenceBackedAnswer(await readOutputs(process.stdin));
    else output = scoreBriefQualification(await readOutputs(process.stdin));
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } catch {
    process.stderr.write(command.startsWith('render-') || command === 'score-answer'
      ? 'Brief rendering failed. Supply one complete response for a registered case.\n'
      : 'Brief qualification failed. Supply one explicit brief for every registered case.\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
