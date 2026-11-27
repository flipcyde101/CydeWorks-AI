import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createInferenceBroker} from '../../harness/inference-broker.mjs';
import {callBroker, validateProposal} from './pilot.mjs';
import {isLauncherModelRoute} from './owned-model-connection.mjs';
import {primaryTwoFileModel,requireTwoFileModel} from '../../harness/two-file-models.mjs';

export const modelName = primaryTwoFileModel.id;
export const fileNames = Object.freeze(['limits.py', 'measurement.py']);
const requestText = 'Revise both Python files. clamp(value) bounds an integer to the inclusive range 0 to 100. normalize(raw) converts with int(raw), returns 0 on TypeError or ValueError, and otherwise calls clamp. Keep the import and signatures. Use only basic Python functions, if, comparisons, min, max, int, return, try and except. Return only a JSON object with keys limits.py and measurement.py containing the full updated Python source strings. No markdown. /no_think';
const sha = value => createHash('sha256').update(value).digest('hex');

export function approvedTwoFileScope() {
  const original = {};
  const fileDigests = {};
  const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  for (const name of fileNames) {
    const bytes = readFileSync(new URL('./fixtures/' + name, import.meta.url));
    original[name] = decoder.decode(bytes);
    fileDigests[name] = sha(bytes);
  }
  const prompt = requestText + '\n' + JSON.stringify(original);
  return Object.freeze({original:Object.freeze(original), fileDigests:Object.freeze(fileDigests),
    request:requestText, prompt, promptDigest:sha(prompt)});
}

export function ownedModelPayload(model, prompt) {
  return {model, stream:false, temperature:0, chat_template_kwargs:{enable_thinking:false},
    response_format:{type:'json_object'}, messages:[{role:'user', content:prompt}]};
}

export function readOwnedModelReply(rawBody, model, receipt) {
  const record = receipt.records[0];
  if (receipt.state !== 'settled' || receipt.completed !== 1 || receipt.dispatched !== 1 ||
      record?.format !== 'json' || record.responseComplete !== true)
    throw Error('The local model response did not settle exactly once as complete JSON.');
  let body;
  try { body = JSON.parse(rawBody); }
  catch { throw Error('Local model returned invalid response JSON.'); }
  const choices = body?.choices;
  const choice = choices?.[0];
  const message = choice?.message;
  const text = message?.content;
  const tools = message?.tool_calls;
  if (body?.model !== model || !Array.isArray(choices) || choices.length !== 1 ||
      choice?.finish_reason !== 'stop' || typeof text !== 'string' || Buffer.byteLength(text) > 2400 ||
      message?.function_call != null || (tools != null && (!Array.isArray(tools) || tools.length > 0)))
    throw Error('Local model returned an incomplete two-file response.');
  const usage = {};
  for (const key of ['prompt_tokens','completion_tokens','total_tokens']) {
    const amount = body.usage?.[key];
    if (Number.isSafeInteger(amount) && amount >= 0) usage[key] = amount;
  }
  return {text,usage};
}

export async function requestLocalProposal({host, identity, route, scope, signal, claim}) {
  if (!isLauncherModelRoute(route)) throw Error('A launcher-issued model connection is required.');
  const model=requireTwoFileModel(route.identity.modelSha256).id;
  const expect = async type => {
    let value;
    try {value=await host.readModelMessage(identity,25000);}
    catch(error) {
      signal.throwIfAborted();
      throw Error('OpenCode relay ended while waiting for '+type+'.',{cause:error});
    }
    if (value?.type !== type) throw Error('Unexpected message from the owned worker, expected ' + type + '.');
    return value;
  };
  await expect('ready');
  host.sendModelMessage(identity, {type:'scope', request:scope.request, fileDigests:scope.fileDigests});
  const request = await expect('model-request');
  if (request.promptDigest !== scope.promptDigest) throw Error('OpenCode requested a different scope.');
  signal.throwIfAborted();
  const broker = await createInferenceBroker(route.endpoint, {signal, model,
    connectUpstream:route.connectUpstream, maxRequests:1});
  try {
    // The journal records intent before any outbound bytes. The receiver,
    // model and user message are chosen from the approved host scope.
    claim.beginModelIntent(request.promptDigest);
    const reply = await callBroker(broker, ownedModelPayload(model,scope.prompt), signal, 512);
    if (reply.status !== 200) {
      const settlement=broker.settlement();
      const record=settlement.records[0];
      const peer=route.peerEvidence();
      claim.append({state:'model-transport-failed',httpStatus:reply.status,upstreamStatus:record?.statusCode??null,
        brokerEvidence:record?.evidence??settlement.evidence,peer});
      throw Error('Local model request returned HTTP '+reply.status+' ('+
        (peer.reason??peer.stage)+', '+settlement.evidence+').');
    }
    await broker.close();
    signal.throwIfAborted();
    const receipt = broker.settlement();
    const {text,usage} = readOwnedModelReply(reply.body,model,receipt);
    const candidate = validateProposal(text, scope.original);
    host.sendModelMessage(identity, {type:'completion', text, finish:'stop', usage});
    const proposal = await expect('proposal');
    if (proposal.text !== text) throw Error('The OpenCode result differed from the local model response.');
    host.sendModelMessage(identity, {type:'apply',files:candidate});
    const written = await expect('written');
    signal.throwIfAborted();
    if (!written.fileDigests || Object.keys(written.fileDigests).length !== fileNames.length ||
        fileNames.some(name => written.fileDigests[name] !== sha(candidate[name])))
      throw Error('The isolated workspace did not reproduce the approved candidate.');
    claim.append({state:'proposal', fileDigests:written.fileDigests, usage});
    return {candidate, fileDigests:written.fileDigests, usage, receipt};
  } finally { await broker.close(); }
}
