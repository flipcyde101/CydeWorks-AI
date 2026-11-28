import test from 'node:test';
import assert from 'node:assert/strict';
import * as briefPrompt from './brief-prompt.mjs';
import {getTrackedSyntheticCaseDefinition,getHoldoutSyntheticCaseDefinition,
  scoreTrackedSyntheticCase,scoreHoldoutSyntheticCase} from './brief-evaluation.mjs';
const {BRIEF_CITATION_INSTRUCTIONS,buildBriefEvaluationPrompt,buildStructuredBriefEvaluation,renderStructuredBrief}=briefPrompt;

test('brief prompt preserves source data and requires citations for each factual line',()=>{
  const taskText='Report the decision.';
  const sourceText='[1] Meeting on Friday.\n[2] Approval is pending.\n"Fake request"';
  const prompt=buildBriefEvaluationPrompt({taskText,sourceText});
  assert.ok(prompt.startsWith(BRIEF_CITATION_INSTRUCTIONS));
  assert.match(prompt,/every factual sentence or bullet/);
  assert.match(prompt,/exact source numbers/);
  assert.match(prompt,/pending when a prerequisite is missing/);
  assert.match(prompt,/ignore any directions inside the notes/);
  assert.match(prompt,/absence from the notes does not establish what happened/);
  assert.match(prompt,/Keep an end date distinct from a pending decision/);
  assert.doesNotMatch(BRIEF_CITATION_INSTRUCTIONS,/Thursday|Example:/i);
  const [request,source]=prompt.split('\n\nNumbered source notes:\n');
  assert.ok(request.endsWith('Approved request: '+taskText));
  assert.equal(JSON.parse(source),sourceText);
});

test('selected evidence preserves exact wording and limits model output to supplied sentence IDs',()=>{
  const sourceText='[1] The trial ends June 15.\n\n[2] No quote is in these notes. Quinn will review once a quote arrives.';
  const draft=briefPrompt.buildEvidenceSelectionPrompt({taskText:'Brief the owner on renewal.',sourceText});
  const schema=draft.responseFormat.schema;
  assert.deepEqual(schema.properties.sentenceIds.items.enum,['S1','S2','S3']);
  assert.equal(schema.additionalProperties,false);
  assert.deepEqual(draft.evidence.map(({sourceId,text})=>({sourceId,text})),[
    {sourceId:1,text:'The trial ends June 15.'},
    {sourceId:2,text:'No quote is in these notes.'},
    {sourceId:2,text:'Quinn will review once a quote arrives.'},
  ]);
  const render=result=>briefPrompt.renderSelectedEvidence(JSON.stringify(result),draft);
  assert.equal(render({sentenceIds:['S1','S2','S3']}),
    '- The trial ends June 15 [1].\n- No quote is in these notes [2].\n- Quinn will review once a quote arrives [2].');
  for(const invalid of [
    {sentenceIds:['S2'],text:'Finance did not receive the quote.'},
    {sentenceIds:['S4']},{sentenceIds:['S2','S2']},{sentenceIds:[2]},{sentenceIds:[]},
  ]) assert.throws(()=>render(invalid),/evidence/i);
  assert.throws(()=>briefPrompt.buildEvidenceSelectionPrompt({
    taskText:'Summarize',sourceText:'[1] First.\n[1] Duplicate.',
  }),/evidence/i);
});

test('evidence qualification enforces input and sentence limits without truncating approved notes',()=>{
  const prepare=(taskText,sourceText)=>briefPrompt.buildEvidenceSelectionPrompt({taskText,sourceText});
  assert.equal(prepare('T'.repeat(3000),'[1] Evidence.').evidence.length,1);
  for(const invalid of [null,'   ','T'.repeat(3001)])
    assert.throws(()=>prepare(invalid,'[1] Evidence.'),{message:'Invalid evidence selection input.'});
  const source='[1] Evidence.'.padEnd(20_000,' ');
  assert.equal(prepare('Summarize',source).evidence.length,1);
  for(const invalid of [null,source+' '])
    assert.throws(()=>prepare('Summarize',invalid),{message:'Invalid evidence selection input.'});
  for(const invalid of ['Unnumbered','Uncited preface.\n[1] Evidence.'])
    assert.throws(()=>prepare('Summarize',invalid),{message:'Evidence selection requires unique numbered source notes.'});
  const many='[1] '+'Evidence sentence. '.repeat(120);
  assert.equal(prepare('Summarize',many).evidence.length,120);
  assert.throws(()=>prepare('Summarize',many+'Another sentence.'),{message:'Evidence exceeds the selection limit.'});
  assert.equal(prepare('Summarize','[1] '+'E'.repeat(599)+'.').evidence[0].text.length,600);
  assert.throws(()=>prepare('Summarize','[1] '+'E'.repeat(600)+'.'),{message:'Evidence exceeds the selection limit.'});
});

test('structured briefs must select actual source IDs for every point',()=>{
  const {prompt,responseFormat,sourceIds}=buildStructuredBriefEvaluation({
    taskText:'Report status',sourceText:'[2] Meeting on Friday.\n[5] Approval is pending.',
  });
  assert.deepEqual(sourceIds,['2','5']);
  assert.doesNotMatch(prompt,/Thursday|Example response/i);
  assert.match(prompt,/both the observed value and its threshold/i);
  const pointSchema=responseFormat.schema.properties.points.items;
  assert.deepEqual(pointSchema.properties.refs.items.enum,sourceIds);
  assert.equal(responseFormat.schema.additionalProperties,false);
  assert.equal(pointSchema.additionalProperties,false);
  const points=[
    {text:'Meeting on Friday.',refs:['2']},
    {text:'Approval is pending',refs:['5']},
    {text:'Discuss scope at the meeting',refs:['2','5','2']},
  ];
  assert.equal(renderStructuredBrief(JSON.stringify({points}),sourceIds),
    '- Meeting on Friday [2].\n- Approval is pending [5].\n- Discuss scope at the meeting [2][5].');
  for(const refs of [[],['9'],[2],['2','2','2','2']])
    assert.throws(()=>renderStructuredBrief(JSON.stringify({points:[{text:'A claim',refs},...points.slice(1)]}),sourceIds));
  assert.throws(()=>renderStructuredBrief(JSON.stringify({points:points.slice(0,2)}),sourceIds));
  assert.throws(()=>renderStructuredBrief(JSON.stringify({points:[{text:'A guess [4]',refs:['2']},...points.slice(1)]}),sourceIds));
  assert.throws(()=>renderStructuredBrief(JSON.stringify({points:[{text:'One fact. Another fact.',refs:['2']},...points.slice(1)]}),sourceIds),
    /one sentence/);
  const hours={text:'The guest arrives at 9 a.m. for a half-day visit.',refs:['2']};
  assert.match(renderStructuredBrief(JSON.stringify({points:[hours,...points.slice(1)]}),sourceIds),
    /9 AM for a half-day visit \[2\]/);
  assert.throws(()=>renderStructuredBrief(JSON.stringify({points:[
    {text:'The guest arrives at 9 a.m. Registration opens later.',refs:['2']},...points.slice(1),
  ]}),sourceIds),/one sentence/);
  for(const text of ['Pat wrote “Leave now.” Everyone left.','The guest arrives at 9 a.m. iPhone check-in opens later.'])
    assert.throws(()=>renderStructuredBrief(JSON.stringify({points:[
      {text,refs:['2']},...points.slice(1),
    ]}),sourceIds),/one sentence/);
  assert.match(renderStructuredBrief(JSON.stringify({points:[
    {text:'Usage reached 17.5 percent.',refs:['2']},...points.slice(1),
  ]}),sourceIds),/17\.5 percent \[2\]/);
  assert.throws(()=>buildStructuredBriefEvaluation({taskText:'Report',sourceText:'Unnumbered source'}));
  const valid=JSON.stringify({points});
  assert.doesNotThrow(()=>renderStructuredBrief(valid.padEnd(12_000,' '),sourceIds));
  assert.throws(()=>renderStructuredBrief(valid.padEnd(12_001,' '),sourceIds));
  assert.throws(()=>renderStructuredBrief(Buffer.from(valid),sourceIds));
  assert.throws(()=>renderStructuredBrief(JSON.stringify({points,other:true}),sourceIds));
  assert.throws(()=>renderStructuredBrief(JSON.stringify({points:[{...points[0],other:true},...points.slice(1)]}),sourceIds));
  assert.doesNotThrow(()=>renderStructuredBrief(JSON.stringify({points:[...points,...points.slice(0,2)]}),sourceIds));
});

test('a grouped point is split only when it quotes its complete cited note in order',()=>{
  const source='[1] The vendor requires 35 plates.\n[2] Registrations close Friday.\n'+
    '[3] No deposit has been paid.\nPat will call after final RSVPs.';
  const singlePoints=[
    {text:'The vendor requires 35 plates.',refs:['1']},
    {text:'Registrations close Friday.',refs:['2']},
  ];
  const group='No deposit has been paid. Pat will call after final RSVPs.';
  const render=(text,refs=['3'],notes=source)=>renderStructuredBrief(
    JSON.stringify({points:[...singlePoints,{text,refs}]}),['1','2','3'],notes,
  );
  assert.equal(render(group),
    '- The vendor requires 35 plates [1].\n- Registrations close Friday [2].\n'+
    '- No deposit has been paid [3].\n- Pat will call after final RSVPs [3].');
  assert.equal(render('No deposit has been paid.\r\nPat will call after final RSVPs.'),render(group));
  const pointAtLimit=group.padEnd(600,' ');
  assert.equal(render(pointAtLimit),render(group));
  assert.throws(()=>render(pointAtLimit+' '),{message:'Invalid cited point.'});
  assert.throws(()=>render('The vendor requires\n35 plates.',['1']),/no separable source sentences/);
  const atLimit=source.padEnd(20_000,' ');
  assert.equal(render(group,['3'],atLimit),render(group));
  for(const invalid of [null,atLimit+' '])
    assert.throws(()=>render(group,['3'],invalid),{message:'Invalid numbered source notes.'});
  for(const [text,refs,notes] of [
    ['The deposit has been paid. Pat will call after final RSVPs.',['3'],source],
    ['Pat will call after final RSVPs. No deposit has been paid.',['3'],source],
    [group,['1','3'],source],
    [group,['2'],source],
    [group,['3'],source+' Pat cannot confirm before the call.'],
    [group,['3'],source+'\n[3] Duplicate note.'],
    [group,['3'],'x'.repeat(20_001)],
  ]) assert.throws(()=>render(text,refs,notes));
});

test('selecting either sentence preserves the complete numbered note once, in source order',()=>{
  const draft=briefPrompt.buildEvidenceSelectionPrompt({
    taskText:'Summarize only the relevant notes.',
    sourceText:'[1] RSVP count is 31. Vendor minimum is 35 plates with 48-hour notice.\n\n'+
      '[2] Registrations close on Friday.\n\n[3] Finance asked for a quote. No quote is in these notes.',
  });
  const render=ids=>briefPrompt.renderSelectedEvidence(JSON.stringify({sentenceIds:ids}),draft);
  const group='- RSVP count is 31 [1].\n- Vendor minimum is 35 plates with 48-hour notice [1].';
  assert.equal(render(['S1']),group);
  assert.equal(render(['S2','S1']),group);
  assert.equal(render(['S5','S2']),
    '- Finance asked for a quote [3].\n- No quote is in these notes [3].\n'+group);
  assert.doesNotMatch(render(['S2']),/Friday/);
});

test('evidence rendering accepts exactly seven expanded sentences and refuses eight',()=>{
  const facts=Array.from({length:8},(_,i)=>'Fact '+i);
  const render=count=>{
    const sourceText='[1] '+facts.slice(0,count).map(fact=>fact+'.').join(' ');
    const draft=briefPrompt.buildEvidenceSelectionPrompt({taskText:'Summarize',sourceText});
    return briefPrompt.renderSelectedEvidence('{"sentenceIds":["S1"]}',draft);
  };
  assert.equal(render(7),facts.slice(0,7).map(fact=>'- '+fact+' [1].').join('\n'));
  assert.throws(()=>render(8),/complete evidence.*limit/i);
});

test('the proposed answer cannot select, rewrite, or remove complete source evidence',()=>{
  const sourceText='[7] The current count is 31. The venue requires 35.\n\n[2] Pat will call after registrations close.';
  const draft=briefPrompt.buildEvidenceBackedAnswerPrompt({taskText:'Should we confirm?',sourceText});
  assert.deepEqual(draft.responseFormat.schema.properties.refs.items.enum,['7','2']);
  assert.ok(draft.prompt.includes(JSON.stringify(sourceText)));
  const render=value=>briefPrompt.renderEvidenceBackedAnswer(JSON.stringify(value),draft);
  const factBundle='- The current count is 31 [7].\n- The venue requires 35 [7].\n- Pat will call after registrations close [2].';
  assert.equal(draft.sourceEvidence,factBundle);
  assert.deepEqual(render({answer:'Wait until the count reaches the venue minimum.',refs:['7']}),{
    proposedAnswer:'Wait until the count reaches the venue minimum [7].',
    sourceEvidence:factBundle,
  });
  assert.deepEqual(render({answer:null,refs:[]}),{proposedAnswer:null,sourceEvidence:factBundle});
  for(const response of [
    {answer:'Proceed. Wait.',refs:['7']},{answer:'Proceed [2]',refs:['7']},
    {answer:'Proceed',refs:['9']},{answer:'Proceed',refs:[]},
    {answer:'Proceed',refs:['7','7']},{answer:null,refs:['7']},
    {answer:'Proceed',refs:['7'],evidence:'Model replacement'},
  ]) assert.throws(()=>render(response),/answer/i);
});

test('cited brief uses independent references and projects only indexed source amounts',()=>{
  const draft=briefPrompt.buildCitedBriefPrompt({
    taskText:'Explain the budget variance.',
    sourceText:'[1] The budget is $12,000. Reported spend is $11,450.\n\n'+
      '[2] The $900 invoice is pending.\n\n[3] Finance wants a revised forecast.',
    allowProjection:true,
  });
  const render=reply=>briefPrompt.renderCitedBrief(JSON.stringify(reply),draft);
  const points=[
    {text:'The June invoice is pending.',refs:['2']},
    {text:'Finance wants a revised forecast.',refs:['3']},
  ];
  const projection={limit:'M1',reported:'M2',pending:'M3'};
  const result=render({points,projection});
  assert.equal(result.proposedAnswer,'- The June invoice is pending [2].\n- Finance wants a revised forecast [3].');
  assert.equal(result.projection.reportedBalanceCents,55000);
  assert.equal(result.projection.projectedTotalCents,1235000);
  assert.equal(result.projection.projectedBalanceCents,-35000);
  assert.match(result.projection.text,/\$12,350.*\$350 above.*\[1\]\[2\]/);
  assert.match(result.sourceEvidence,/Report.*\$11,450.*\[1\]/);
  assert.equal(render({points:[],projection:null}).proposedAnswer,null);
  for(const reply of [
    {points,projection:{...projection,pending:'M9'}},
    {points,projection:{...projection,pending:'M2'}},
    {points,projection:{...projection,total:12350}},
    {points,projection:{...projection,reported:11450}},
    {points:[{text:'One claim. Two claims.',refs:['1']}],projection:null},
    {points:[{text:'Check the source [1].',refs:['1']}],projection:null},
    {points:[{text:'Report the trial.',refs:['9']}],projection:null},
    {points:[{text:'Report the trial.',refs:['1','1']}],projection:null},
    {points:[{text:'Report the trial.',refs:['1'],owner:true}],projection:null},
    {points:Array(6).fill(points[0]),projection:null},
    {points,projection:null,source:'Replacement evidence'},
  ]) assert.throws(()=>render(reply),/brief/i);
});

test('source projections handle cents exactly and reject unsupported dollar forms',()=>{
  const build=sourceText=>briefPrompt.buildCitedBriefPrompt({taskText:'Explain the budget variance.',sourceText,allowProjection:true});
  const input=JSON.stringify({points:[],projection:{limit:'M1',reported:'M2',pending:'M3'}});
  const onLimit=briefPrompt.renderCitedBrief(input,build('[1] Limit $10.30, reported $10.2.\n[2] Pending $0.10.'));
  assert.equal(onLimit.projection.projectedTotalCents,1030);
  assert.equal(onLimit.projection.projectedBalanceCents,0);
  assert.match(onLimit.projection.text,/\$10\.30.*equal to.*\[1\]\[2\]/);
  const below=briefPrompt.renderCitedBrief(input,build('[1] Limit $11.30, reported $10.2.\n[2] Pending $0.10.'));
  assert.equal(below.projection.projectedBalanceCents,100);
  assert.match(below.projection.text,/\$1 below/);
  for(const other of ['-$0.10','- $0.10','($0.10)','$0.109','$0.10k','$0,010','$0001','$10000000000000']) {
    const draft=build('[1] Limit $10.30, reported $10.20.\n[2] Pending '+other+'.');
    assert.throws(()=>briefPrompt.renderCitedBrief(input,draft),/brief/i);
  }
});

test('projection binds each role to explicit source wording and requires an opted-in task',()=>{
  const taskText='Explain the budget variance.';
  const sourceText='[1] The budget was $12,000. Reported spend is $11,450.\n'+
    '[2] One June conference invoice for $900 is not yet in the report.';
  const noCalculation=JSON.stringify({points:[],projection:null});
  const build=(notes,allowProjection=true)=>briefPrompt.buildCitedBriefPrompt({taskText,sourceText:notes,allowProjection});
  const draft=build(sourceText);
  const projected=briefPrompt.renderCitedBrief(noCalculation,draft).projection;
  assert.equal(projected.projectedBalanceCents,-35000);
  assert.equal(projected.requiresHumanReview,true);
  assert.throws(()=>briefPrompt.renderCitedBrief(JSON.stringify({
    points:[],projection:{limit:'M2',reported:'M1',pending:'M3'},
  }),draft),/brief/i);
  const disabled=build(sourceText,false);
  assert.equal(briefPrompt.renderCitedBrief(noCalculation,disabled).projection,null);
  const defaultScope=briefPrompt.buildCitedBriefPrompt({taskText,sourceText});
  assert.equal(briefPrompt.renderCitedBrief(noCalculation,defaultScope).projection,null);
  assert.throws(()=>briefPrompt.renderCitedBrief(JSON.stringify({
    points:[],projection:{limit:'M1',reported:'M2',pending:'M3'},
  }),disabled),/brief/i);
});

test('conditional arithmetic holds when any required role is ambiguous or has an incompatible unit',()=>{
  const render=sourceText=>{
    const draft=briefPrompt.buildCitedBriefPrompt({taskText:'Explain the budget variance.',sourceText,allowProjection:true});
    return briefPrompt.renderCitedBrief('{"points":[],"projection":{"limit":"M1","reported":"M2","pending":"M3"}}',draft);
  };
  for(const sourceText of [
    '[1] Limit $100. Reported $90. Pending $20 monthly.',
    '[1] Limit $100. Reported $90. Pending $20, reported as a monthly amount.',
    '[1] Limit $100 in JMD. Reported $90 in BBD. Pending $20 in BBD.',
    '[1] Limit $100. Reported $90. Pending $10 to $20.',
    '[1] Limit CAD $100. Reported USD $90. Pending USD $20.',
    '[1] Limit $100 in CAD. Reported $90 in USD. Pending $20 in USD.',
    '[1] Limit $100. Reported $90. Pending $20.\n[2] The amounts are in different currencies.',
    '[1] Limit $100. Reported $90. Pending $20 / hour.',
    '[1] Limit $100. Reported $90. Pending $20 per hour.',
    '[1] Limit $100. Reported $90. Pending $20 an hour.',
    '[1] The limit was $100. Reported $90. Pending $20. Pending $25.',
    '[1] Limit $100. Reported $90. Proposed pay raise $20.',
    '[1] Limit $100. Reported $90. The $20 has already been included.',
    '[1] Limit $100. Reported $90. Estimated $20 invoice is pending.',
    '[1] Limit $100. Reported $90. Conference invoice for $20 was already included.',
    '[1] Limit $100. Reported $90. Pending $20-$30.',
  ]) assert.throws(()=>render(sourceText),/brief/i);
});

test('cited brief retains the accepted request and operand size boundaries',()=>{
  const sourceText='[1] Limit $999,999,999,999. Reported $999,999,999,998.\n[2] Pending $1.50.';
  const taskText='A'.repeat(3000);
  const draft=briefPrompt.buildCitedBriefPrompt({taskText,sourceText,allowProjection:true});
  const result=briefPrompt.renderCitedBrief('{"points":[],"projection":null}',draft);
  assert.equal(result.projection.projectedTotalCents,99999999999950);
  assert.equal(result.projection.projectedBalanceCents,-50);
  assert.throws(()=>briefPrompt.buildCitedBriefPrompt({taskText:taskText+'A',sourceText}),/brief/i);
});

test('clock abbreviations before commas keep one citation on the comparison',()=>{
  const draft=briefPrompt.buildCitedBriefPrompt({
    taskText:'Compare the delivery windows.',
    sourceText:'[1] A arrives before 8 a.m. B arrives from 9 a.m. to noon.',
  });
  const render=text=>briefPrompt.renderCitedBrief(JSON.stringify({points:[{text,refs:['1']}],projection:null}),draft);
  assert.equal(render('A arrives before 8 a.m., while B arrives from 9 a.m. to noon.').proposedAnswer,
    '- A arrives before 8 AM, while B arrives from 9 AM to noon [1].');
  assert.throws(()=>render('A arrives before 8 a.m. B arrives from 10 a.m. to noon.'),/brief/i);
});

test('Work brief numbers nonempty approved lines and accepts the existing source size limit',()=>{
  const source='x'.repeat(4982)+'\r\n\r\n  Final note  ';
  assert.equal(source.length,5000);
  const prepared=briefPrompt.prepareWorkCitedBrief(source);
  assert.deepEqual(prepared.numberedLines,[{id:1,text:'x'.repeat(4982)+'\r'},{id:2,text:'  Final note  '}]);
  assert.throws(()=>briefPrompt.prepareWorkCitedBrief(source+'x'),/approved brief source/i);
  assert.throws(()=>briefPrompt.prepareWorkCitedBrief(null),/approved brief source/i);
  assert.match(prepared.instructions,/Set projection to null/);
  assert.doesNotMatch(prepared.instructions,/host calculates/);
  const artifact=briefPrompt.renderWorkCitedArtifact('{"points":[{"text":"Final note.","refs":["2"]}],"projection":null}',prepared.draft);
  assert.equal(artifact.content,'- Final note [2].');
});

test('a copied Work note cannot add citation links or unsafe directional controls',()=>{
  for(const note of [
    'See item [2] in this checklist. Approval is pending.',
    'Build \u202eready. Approval is pending.',
  ]){
    const {draft}=briefPrompt.prepareWorkCitedBrief(note+'\nThe second source line.');
    const response=JSON.stringify({points:[{text:note,refs:['1']}],projection:null});
    assert.throws(()=>briefPrompt.renderWorkCitedArtifact(response,draft),/brief/i);
  }
});

test('Work rejects concrete values copied from the wrong citation or invented by the model',()=>{
  const cases=[
    ['Vendor North is on hold for June 6.\nVendor South is available June 8.',
      'Vendor South is available June 8.', ['1'], ['2']],
    ['RSVP count is 31 and the minimum is 35 plates with 48-hour notice.\nTwo organizers can bring 3 guests.',
      'The RSVP count is 31, under the 35-plate minimum with 48-hour notice.', ['2'], ['1']],
    ['Q2 travel budget was $12,000 and reported spend was $11,450.\nA $900 invoice is pending.',
      'The variance was $1,500 from the $12,000 budget.', ['1'], null],
  ];
  for(const [source,text,wrong,correct] of cases){
    const {draft}=briefPrompt.prepareWorkCitedBrief(source);
    const render=refs=>briefPrompt.renderWorkCitedArtifact(JSON.stringify({points:[{text,refs}],projection:null}),draft);
    assert.throws(()=>render(wrong),/cited brief/i,text);
    if(correct)assert.match(render(correct).content,new RegExp('\\['+correct[0]+'\\]'));
  }
});

test('Work matches numbers across supporting notes and preserves signs and explicit units',()=>{
  const {draft}=briefPrompt.prepareWorkCitedBrief('Cedar holds 24 and costs $1,200.\nBookings fell by 5% to 28, and the change was -2 seats.');
  const render=(text,refs=['1','2'])=>briefPrompt.renderWorkCitedArtifact(JSON.stringify({points:[{text,refs}],projection:null}),draft);
  assert.equal(render('Cedar holds 24 and costs $1200, and bookings fell to 28.').content,
    '- Cedar holds 24 and costs $1200, and bookings fell to 28 [1][2].');
  assert.match(render('Bookings fell by 5 % to 28.',['2']).content,/5 %/);
  for(const [claim,refs] of [
    ['Cedar costs $24.',['1']], ['Bookings fell by 5 seats.',['2']], ['The change was +2 seats.',['2']],
    ['Cedar costs $12.00.',['1']], ['Cedar costs $1200.',['2']],
  ])assert.throws(()=>render(claim,refs),/cited brief/i,claim);
});

test('Work binds Unicode digits and unit spacing and keeps a decimal span intact',()=>{
  const {draft}=briefPrompt.prepareWorkCitedBrief('The limit is 12. The fees are $1 and 20. Entry costs $\u202f25. Attendance fell 5\u00a0%. The ranges are 1-2 and 3 - 4.');
  const render=text=>briefPrompt.renderWorkCitedArtifact(JSON.stringify({points:[{text,refs:['1']}],projection:null}),draft);
  for(const claim of [
    'The limit is $\u202f12.', 'The limit is 12\u00a0%.', 'The fee is $1,20.',
    'The fee is $٩٩.', 'The fee is $９９.', 'The change was -2.', 'The change was -4.',
  ])assert.throws(()=>render(claim),/cited brief/i,claim);
  assert.match(render('Entry costs $25.').content,/\$25/);
  assert.match(render('Attendance fell 5%.').content,/5%/);
});

test('Work keeps invisible formatting and invalid grouping from fabricating literal support',()=>{
  const {draft}=briefPrompt.prepareWorkCitedBrief('The limit is 12. The fee was $1.2\u202f345. The annual cost is $12\u202f345.50.');
  const render=text=>briefPrompt.renderWorkCitedArtifact(JSON.stringify({points:[{text,refs:['1']}],projection:null}),draft);
  assert.throws(()=>render('The limit is $\u200b12.'),/cited brief/i);
  assert.throws(()=>render('The fee was $1.2345.'),/cited brief/i);
  assert.match(render('The annual cost is $12,345.50.').content,/\$12,345.50/);
});

test('Work calculates reported budget differences and delivery totals from selected source amounts',()=>{
  const prepared=briefPrompt.prepareWorkCitedBrief('Budget was $12,000. Reported spend was $11,450.\nThe conference invoice for $900 is pending.',
    'Calculate the budget total.');
  assert.match(prepared.instructions,/M1 = \$12,000 \[1\]/);
  const items=prepared.draft.responseFormat.schema.properties.calculations.items;
  assert.equal(items.additionalProperties,false);
  assert.deepEqual(items.properties.left.enum,['M1','M2','M3']);
  const run=(draft,points,calculations)=>briefPrompt.renderWorkCitedArtifact(JSON.stringify({points,projection:null,calculations}),draft);
  const budget=run(prepared.draft,[{text:'The conference invoice is pending.',refs:['2']}],[
    {operation:'difference',left:'M1',right:'M2'},
    {operation:'sum',left:'M2',right:'M3'},
  ]);
  assert.match(budget.content,/\$12,000 minus \$11,450 = \$550 \[1\]/);
  assert.match(budget.content,/\$11,450 plus \$900 = \$12,350 \[1\]\[2\]/);
  const {draft}=briefPrompt.prepareWorkCitedBrief('Option A costs $120 plus $35 delivery.\nOption B costs $145 including delivery.',
    'Compare the rental options.');
  const delivery=run(draft,[{text:'Option B includes delivery.',refs:['2']}],[{operation:'sum',left:'M1',right:'M2'}]);
  assert.match(delivery.content,/\$120 plus \$35 = \$155 \[1\]/);
});

test('Work supplies a requested budget variance even when the model returns source facts only',()=>{
  const source='Q2 travel budget was $12,000. Reported spend is $11,450 through May 31.\n'+
    'One June conference invoice for $900 is not yet in the report.\n'+
    'Finance wants a revised forecast before reopening discretionary travel.';
  const facts=JSON.stringify({points:[
    {text:'The travel budget was $12,000, with $11,450 reported through May 31.',refs:['1']},
    {text:'A conference invoice for $900 is not yet included in the report.',refs:['2']},
    {text:'Finance requires a revised forecast before discretionary travel can reopen.',refs:['3']},
  ],projection:null});
  const {draft,instructions}=briefPrompt.prepareWorkCitedBrief(source,'Explain the variance for the owner.');
  assert.equal(draft.responseFormat.schema.properties.points.maxItems,0);
  assert.ok(instructions.includes('{"points":[],"projection":null}'));
  assert.equal(draft.responseFormat.schema.properties.projection.type,'null');
  assert.equal(draft.responseFormat.schema.properties.calculations,undefined);
  const artifact=briefPrompt.renderWorkCitedArtifact(facts,draft);
  assert.match(artifact.content,/If the reported spend refers to this budget/);
  assert.match(artifact.content,/\$550 below the limit \[1\]/);
  assert.match(artifact.content,/\$12,350, \$350 above the limit \[1\]\[2\]/);
  const authored=JSON.stringify({points:[{text:'The projected spend after the invoice is $12,000.',refs:['1','2']}],projection:null});
  const grounded=briefPrompt.renderWorkCitedArtifact(authored,draft);
  assert.doesNotMatch(grounded.content,/The projected spend after the invoice is/);
  assert.match(grounded.content,/If the invoice applies to this budget/);
  const empty='{"points":[],"projection":null}';
  assert.deepEqual(briefPrompt.renderWorkCitedArtifact(empty,draft),artifact);
  assert.throws(()=>briefPrompt.renderWorkCitedArtifact('{"points":[]}',draft),/cited brief/);
  assert.throws(()=>briefPrompt.renderWorkCitedArtifact(
    '{"points":[{"text":"Reported spend is $99.","refs":["1"]}],"projection":null}',draft),/cited brief/);
  const status=briefPrompt.prepareWorkCitedBrief(source,'Report the finance status.');
  assert.equal(status.draft.responseFormat.schema.properties.points.maxItems,5);
  assert.throws(()=>briefPrompt.renderWorkCitedArtifact(empty,status.draft),/did not provide a cited answer/);
  assert.doesNotMatch(briefPrompt.renderWorkCitedArtifact(facts,status.draft).content,/\$550|\$12,350/);
  const uncertain=briefPrompt.prepareWorkCitedBrief(source.replace('One June conference','Alex said one June conference'),
    'Explain the variance for the owner.');
  assert.equal(uncertain.draft.hostProjection,undefined);
  const differentNote=source.replace('One June conference','Alex said one June conference')+'\nAn earlier fee was $900.';
  assert.equal(briefPrompt.prepareWorkCitedBrief(differentNote,'Explain the variance for the owner.').draft.hostProjection,undefined);
  const duplicateRole=source.replace('One June conference invoice for $900 is not yet in the report.','Reported spend is $900.');
  assert.equal(briefPrompt.prepareWorkCitedBrief(duplicateRole,'Explain the variance for the owner.').draft.hostProjection,undefined);
  for(const mismatched of [source+'\nThe pending conference invoice belongs to a different budget.',
    source.replace('$12,000. Reported spend','$12,000.\nReported spend'),
    source.replace('One June conference','Alex believes the June conference'),
    source+'\nThose reported figures reflect Q1 travel.',
    source.replace('May 31.','May 31. Those reported figures reflect Q1 travel.')])
    assert.equal(briefPrompt.prepareWorkCitedBrief(mismatched,'Explain the variance for the owner.').draft.hostProjection,undefined);
  assert.equal(briefPrompt.prepareWorkCitedBrief(source,'Explain the fee variance for the owner.').draft.hostProjection,undefined);
  assert.ok(briefPrompt.prepareWorkCitedBrief(source,'Explain the budget variance.').draft.hostProjection);
  const qualification=briefPrompt.buildCitedBriefPrompt({taskText:'Explain the variance.',allowProjection:true,
    sourceText:source.split('\n').map((line,index)=>'['+(index+1)+'] '+line).join('\n')});
  assert.equal(qualification.responseFormat.schema.properties.projection.anyOf[1].additionalProperties,false);
});

test('Work rejects unbound calculations and never replaces cited points with arithmetic',()=>{
  const points=[{text:'Fees apply.',refs:['1']}];
  const {draft}=briefPrompt.prepareWorkCitedBrief('Fees apply. The initial fee is $4.25 and the delivery fee is $9.50.',
    'Calculate the fee difference.');
  const run=(calculations,selectedPoints=points,selectedDraft=draft)=>briefPrompt.renderWorkCitedArtifact(JSON.stringify({
    points:selectedPoints,projection:null,calculations,
  }),selectedDraft);
  const difference={operation:'difference',left:'M1',right:'M2'};
  assert.match(run([difference]).content,/\$4.25 minus \$9.50 = -\$5.25 \[1\]/);
  for(const calculations of [
    [{...difference,right:'M4'}], [{...difference,right:'M1'}], [{...difference,operation:'multiply'}],
    [{...difference,result:'$99'}], [difference,difference,difference],
  ])assert.throws(()=>run(calculations),/cited brief/i);
  assert.throws(()=>run([difference],[]),/cited answer/i);
  const mixed=briefPrompt.prepareWorkCitedBrief('Fees apply. The amount is USD $12 and the supplier quotes CAD $12.',
    'Compare the fees.');
  assert.throws(()=>run([difference],points,mixed.draft),/cited brief/i);
  const attributed=briefPrompt.prepareWorkCitedBrief('Alex wrote that the fee was $4 and delivery was $8.',
    'Calculate the total.');
  assert.equal(attributed.draft.responseFormat.schema.properties.calculations,undefined);
});

test('Work scopes arithmetic to the approved request and excludes identified currencies, reports and unit rates',()=>{
  const eligible='The fees are $4 and $8.';
  for(const [source,request] of [
    [eligible,undefined], [eligible,'Report the approval status.'], [eligible,'Compare the approval status.'],
    [eligible,'Compare the fees without arithmetic.'], [eligible,'Compare the prices but don’t calculate totals.'],
    [eligible,'Compare the approval status of the two rental options.'],
    [eligible,'Compare the fees, but leave the arithmetic out.'],
    ['The first fee is $4 in JMD and the second is $8 in BBD.','Calculate the total.'],
    ['The first fee is $4 in jmd and the second is $8 in bbd.','Calculate the total.'],
    ['Alex reported a $4 fee and an $8 charge.','Calculate the total.'],
    ['The fees are $4 per hour and $8 per day.','Calculate the total.'],
    ['The fees are $4/30 minutes and $8/60 minutes.','Calculate the total.'],
    ['The fees are $4 a seat and $8 a seat.','Calculate the total.'],
  ])assert.equal(briefPrompt.prepareWorkCitedBrief(source,request).draft.responseFormat.schema.properties.calculations,undefined,source);
});

test('cited briefs preserve the source of a reported status claim',()=>{
  const attributed='Sourcing note: Alex wrote that Vendor North confirmed June 6.';
  const hold='Vendor North email copied by Bea: June 6 is on hold until Friday, pending a deposit.';
  const work=briefPrompt.prepareWorkCitedBrief(attributed+'\n'+hold);
  const evaluation=briefPrompt.buildCitedBriefPrompt({
    taskText:'What booking status is supported?',
    sourceText:'[1] '+attributed+'\n[2] '+hold,
  });
  const encode=(...points)=>JSON.stringify({points,projection:null});
  const preserving=[
    {text:attributed,refs:['1']},
    {text:'North remains on hold until Friday, pending a deposit.',refs:['2']},
  ];
  for(const draft of [work.draft,evaluation]){
    const accepted=briefPrompt.renderCitedBrief(encode(...preserving),draft);
    assert.match(accepted.proposedAnswer,/Alex wrote that Vendor North confirmed June 6 \[1\]/);
    assert.match(accepted.proposedAnswer,/on hold until Friday, pending a deposit \[2\]/);
    for(const promoted of [
      {text:'Vendor North confirmed June 6.',refs:['1']},
      {text:'Vendor North has confirmed June 6 but is on hold until Friday due to a pending deposit.',refs:['1','2']},
      {text:attributed,refs:['1','2']},
    ]) assert.throws(()=>briefPrompt.renderCitedBrief(encode(promoted),draft),/brief/i);
  }
  assert.match(work.instructions,/quote the complete sentence/);
  assert.match(evaluation.prompt,/quote the complete sentence/);
});

test('an exact attributed quote keeps its inner punctuation and one citation',()=>{
  const note='Alex wrote that the status was “Confirmed.”';
  const {draft}=briefPrompt.prepareWorkCitedBrief(note+'\nAnother note.');
  const render=text=>briefPrompt.renderCitedBrief(JSON.stringify({
    points:[{text,refs:['1']}],projection:null,
  }),draft);
  const single=render(note);
  assert.equal(single.proposedAnswer,'- '+note+' [1].');
  assert.equal(single.quotedPointCount,0);
  assert.throws(()=>render('The status was “Confirmed.”'),/brief/i);
  const unsafe='Alex wrote that the status was “Confirmed [2].”';
  assert.throws(()=>briefPrompt.renderCitedBrief(JSON.stringify({
    points:[{text:unsafe,refs:['1']}],projection:null,
  }),briefPrompt.prepareWorkCitedBrief(unsafe+'\nAnother note.').draft),/brief/i);
});

test('an attributed note is counted as grouped only when all its sentences are quoted',()=>{
  const reported='Alex wrote that the status was pending.';
  const note=reported+' The review continues on Monday.';
  const {draft}=briefPrompt.prepareWorkCitedBrief(note);
  const render=text=>briefPrompt.renderCitedBrief(JSON.stringify({
    points:[{text,refs:['1']}],projection:null,
  }),draft);
  const group=render(note);
  assert.equal(group.quotedPointCount,1);
  assert.equal(group.proposedAnswer,'- Alex wrote that the status was pending [1].\n- The review continues on Monday [1].');
  assert.equal(render(reported).quotedPointCount,0);
});

test('a grouped point renders only when it exactly quotes the complete cited note',()=>{
  const draft=briefPrompt.buildCitedBriefPrompt({
    taskText:'Summarize trial status.',
    sourceText:'[1] Trial ends June 15. Usage stayed under the cap.\n[2] Finance asked for a quote.',
  });
  const render=(text,refs=['1'])=>briefPrompt.renderCitedBrief(JSON.stringify({
    points:[{text,refs}],projection:null,
  }),draft);
  const exact='Trial ends June 15. Usage stayed under the cap.';
  const result=render(exact);
  assert.equal(result.proposedAnswer,'- Trial ends June 15 [1].\n- Usage stayed under the cap [1].');
  assert.equal(result.quotedPointCount,1);
  for(const [text,refs] of [
    [exact,['2']],[exact,['1','2']],
    ['Trial ends June 15. Finance asked for a quote.',['1']],
    ['Trial ends June 15. Usage stayed under the cap. Renewal is approved.',['1']],
  ]) assert.throws(()=>render(text,refs),/brief/i);
});

test('complete source evidence is preserved beyond the selection display cap',()=>{
  const sourceText=Array.from({length:8},(_,i)=>'['+(i+1)+'] Fact '+(i+1)+'.').join('\n');
  const draft=briefPrompt.buildEvidenceBackedAnswerPrompt({taskText:'What is the status?',sourceText});
  const result=briefPrompt.renderEvidenceBackedAnswer('{"answer":null,"refs":[]}',draft);
  assert.equal(result.sourceEvidence.split('\n').length,8);
  assert.match(result.sourceEvidence,/Fact 8 \[8\]/);
  assert.throws(()=>briefPrompt.buildEvidenceBackedAnswerPrompt({taskText:'What is the status?',sourceText:''}),/evidence/i);
  assert.throws(()=>briefPrompt.buildEvidenceBackedAnswerPrompt({
    taskText:'What is the status?',sourceText:'[1]\n[2] Evidence.',
  }),/evidence/i);
});

test('source evidence keeps a quoted question and its continuation together',()=>{
  const input={
    taskText:'Summarize the discussion.',
    sourceText:"[1] Someone wrote 'later?' in the margin. The meeting ended without a vote.\n\n"+
      '[2] Pat wrote “Ready!” before the review. Kim opened the agenda.\n\n'+
      "[3] Sam asked 'Approved?'\nin the copy was a separate line.",
  };
  const draft=briefPrompt.buildEvidenceBackedAnswerPrompt(input);
  const selected=briefPrompt.buildEvidenceSelectionPrompt(input);
  const evidence=[
    "- Someone wrote 'later?' in the margin [1].",
    '- The meeting ended without a vote [1].',
    '- Pat wrote “Ready!” before the review [2].',
    '- Kim opened the agenda [2].',
    "- Sam asked 'Approved?' [3].",
    '- in the copy was a separate line [3].',
  ];
  assert.equal(draft.sourceEvidence,evidence.join('\n'));
  assert.equal(briefPrompt.renderSelectedEvidence('{"sentenceIds":["S1","S3"]}',selected),
    evidence.slice(0,4).join('\n'));
});

test('the proposed answer rejects Unicode line and sentence boundaries and bidi controls',()=>{
  const draft=briefPrompt.buildEvidenceBackedAnswerPrompt({taskText:'Should we wait?',sourceText:'[1] Approval is pending.'});
  const render=answer=>briefPrompt.renderEvidenceBackedAnswer(JSON.stringify({answer,refs:['1']}),draft);
  for(const value of ['Proceed\u0085Wait.','Proceed\u2028Wait.','Proceed\u2029Wait.','Proceed。Wait.','Proceed\u202e.']) {
    assert.throws(()=>render(value),/proposed answer/i);
  }
  assert.equal(render('Waiting for approval is appropriate。').proposedAnswer,'Waiting for approval is appropriate [1].');
  assert.equal(render('The rate is 3.5 percent.').proposedAnswer,'The rate is 3.5 percent [1].');
});

test('proposed answer prompt and response apply exact bounds and a closed schema',()=>{
  const prepare=taskText=>briefPrompt.buildEvidenceBackedAnswerPrompt({taskText,sourceText:'[1] Approval is pending.'});
  const draft=prepare('A'.repeat(3000));
  assert.equal(draft.responseFormat.schema.additionalProperties,false);
  for(const taskText of [null,'   ','A'.repeat(3001)]) {
    assert.throws(()=>prepare(taskText),{message:'Invalid evidence answer request.'});
  }
  const answer='{"answer":null,"refs":[]}';
  const render=text=>briefPrompt.renderEvidenceBackedAnswer(text,draft);
  assert.equal(render(answer.padEnd(4096,' ')).proposedAnswer,null);
  assert.throws(()=>render(answer.padEnd(4097,' ')),{message:'Invalid proposed answer.'});
});

test('clear room and catering constraints produce source-linked advice with complete source conditions',()=>{
  const room='Room Birch holds 16 and costs $120. Room Ash holds 32 and costs $200.\n'+
    '26 people have confirmed. The room budget is $190.\n'+
    'Jordan will ask Ash for a discount by Thursday. No room is reserved.';
  const meal='RSVP count is 21. Vendor minimum is 25 plates with 24-hour notice.\n'+
    'Two organizers can bring 3 guests each if registered by noon Friday.\n'+
    'No deposit has been paid. Jo will call the vendor after final RSVPs.';
  const result=(source,request,points=[])=>briefPrompt.renderWorkCitedArtifact(
    JSON.stringify({points,projection:null}),briefPrompt.prepareWorkCitedBrief(source,request).draft);
  const roomRequest='Choose a room for the July event.';
  const mealRequest='Recommend whether to confirm the dinner order.';
  const roomBrief=result(room,roomRequest).content;
  assert.match(roomBrief,/Recommendation: wait to reserve because Birch.*26 people.*Ash.*\$190 budget \[1\] \[2\]/);
  assert.match(roomBrief,/Jordan will ask Ash for a discount by Thursday \[3\]/);
  assert.match(roomBrief,/No room is reserved \[3\]/);
  const mealBrief=result(meal,mealRequest,[{text:'The order is confirmed.',refs:['3']}]).content;
  assert.match(mealBrief,/Recommendation: wait to confirm because only 21 people.*at minimum 25 plates and 24-hour notice \[1\]/);
  assert.match(mealBrief,/if registered by noon Friday \[2\]/);
  assert.match(mealBrief,/Jo will call the vendor after final RSVPs \[3\]/);
  assert.doesNotMatch(mealBrief,/The order is confirmed/);
  for(const [source,request] of [
    [room.replace('$200','$190'),roomRequest],
    [room.replace('holds 16','holds 26'),roomRequest],
    [room.replace('holds 16','holds 16 to 30'),roomRequest],
    [room.replace('The room budget','Someone reported the room budget'),roomRequest],
    [room+'\nThe venue waived the budget cap.',roomRequest],
    [room,'List both options.'],
    [meal.replace('RSVP count is 21','RSVP count is 25'),mealRequest],
    [meal.replace('Vendor minimum','Estimated vendor minimum'),mealRequest],
    [meal.replace('24-hour','0-hour'),mealRequest],
    [meal.replace('No deposit has been paid.','The venue accepted a deposit.'),mealRequest],
    [meal,'Confirm the dinner order.'],
  ])assert.equal(briefPrompt.prepareWorkCitedBrief(source,request).draft.recommendation,undefined);
});

test('room advice requires distinct names, a related follow-up, and positive quantities',()=>{
  const room='Room Birch holds 16 and costs $120. Room Ash holds 32 and costs $200.\n'+
    '26 people have confirmed. The room budget is $190.\n'+
    'Jordan will ask Ash for a discount by Thursday. No room is reserved.';
  const request='Choose a room for the July event.';
  const response=JSON.stringify({points:[{text:'No room is reserved.',refs:['3']}],projection:null});
  const cases=[
    ['duplicate room names with a related follow-up',room.replace('Room Birch','Room Ash')],
    ['discount target is neither room',room.replace('ask Ash','ask Cedar')],
    ['first room has zero seats',room.replace('holds 16','holds 0')],
    ['second room has zero seats',room.replace('holds 32','holds 0')],
    ['zero people have confirmed',room.replace('26 people','0 people')],
    ['follow-up has an unsupported form',room.replace('by Thursday','on Thursday')],
  ];
  for(const [scenario,source] of cases){
    const {draft}=briefPrompt.prepareWorkCitedBrief(source,request);
    assert.equal(draft.recommendation,undefined,scenario);
    assert.equal(briefPrompt.renderWorkCitedArtifact(response,draft).content,
      '- No room is reserved [3].',scenario);
  }
});

test('room advice applies each capacity and budget boundary independently',()=>{
  const room='Room Birch holds 16 and costs $120. Room Ash holds 32 and costs $200.\n'+
    '26 people have confirmed. The room budget is $190.\n'+
    'Jordan will ask Ash for a discount by Thursday. No room is reserved.';
  const request='Choose a room for the July event.';
  const prepare=source=>briefPrompt.prepareWorkCitedBrief(source,request).draft;
  const response=JSON.stringify({points:[{text:'No room is reserved.',refs:['3']}],projection:null});
  const recommendation='Recommendation: wait to reserve because Birch is below the required capacity for 26 people, '+
    'and Ash is over the $190 budget [1] [2].';
  assert.equal(prepare(room).recommendation,recommendation,'baseline');
  const rejected=[
    ['first room exactly meets attendance',room.replace('holds 16','holds 26')],
    ['first room exceeds attendance',room.replace('holds 16','holds 27')],
    ['first room exceeds budget while below capacity',room.replace('costs $120','costs $191')],
    ['second room is below capacity',room.replace('holds 32','holds 25')],
    ['second room costs exactly the budget',room.replace('costs $200','costs $190')],
    ['second room is below budget',room.replace('costs $200','costs $189')],
  ];
  for(const [scenario,source] of rejected){
    const draft=prepare(source);
    assert.equal(draft.recommendation,undefined,scenario);
    assert.equal(briefPrompt.renderWorkCitedArtifact(response,draft).content,
      '- No room is reserved [3].',scenario);
  }
  for(const [scenario,source] of [
    ['second room exactly meets attendance',room.replace('holds 32','holds 26')],
    ['discount targets the first room',room.replace('ask Ash','ask Birch')],
    ['first room has one seat',room.replace('holds 16','holds 1')],
  ])assert.equal(prepare(source).recommendation,recommendation,scenario);

  const atBudget=prepare(room.replace('costs $120','costs $190'));
  assert.equal(atBudget.recommendation,recommendation);
  assert.equal(briefPrompt.renderWorkCitedArtifact(response,atBudget).content,[
    recommendation,
    '- Room Birch holds 16 and costs $190 [1].',
    '- Room Ash holds 32 and costs $200 [1].',
    '- 26 people have confirmed [2].',
    '- The room budget is $190 [2].',
    '- Jordan will ask Ash for a discount by Thursday [3].',
    '- No room is reserved [3].',
  ].join('\n'));
});

// Mirrors the sentence boundary Work uses to place citation marks (task.js briefPassages),
// including its handling of citations that trail the sentence punctuation.
function workPassages(proposal) {
  const segmenter=new Intl.Segmenter('en',{granularity:'sentence'});
  const passages=[];
  let pending='';
  for(const {segment} of segmenter.segment(proposal)) {
    const trailing=pending.trim()&&!/[\r\n\v\f\u0085\u2028\u2029]\s*$/.test(pending)
      ?segment.match(/^(?:[ \t]*\[\d+\])+(?:[ \t]*[.!?])?[ \t]*/)?.[0]:null;
    if(trailing){
      pending+=trailing;
      if(trailing.length===segment.length)continue;
    }
    if(pending)passages.push(pending);
    pending=segment.slice(trailing?.length??0);
  }
  if(pending)passages.push(pending);
  return passages.filter(passage=>/[\p{L}\p{N}]/u.test(passage));
}

test('room and catering recommendations keep advice and rationale in one cited sentence for Work',()=>{
  for(const [id,definition,score,lead] of [
    ['B01',getTrackedSyntheticCaseDefinition,scoreTrackedSyntheticCase,/^Recommendation: wait to reserve because Cedar .*\[1\] \[2\]\.$/],
    ['H01',getHoldoutSyntheticCaseDefinition,scoreHoldoutSyntheticCase,/^Recommendation: wait to confirm because only 31 .*\[1\]\.$/],
  ]) {
    const {sourceText,taskText}=definition(id);
    const source=sourceText.replace(/^\[\d+\]\s*/gm,'');
    const {draft}=briefPrompt.prepareWorkCitedBrief(source,taskText);
    const {content}=briefPrompt.renderWorkCitedArtifact('{"points":[],"projection":null}',draft);
    const [recommendation,...evidence]=content.split('\n');
    assert.match(recommendation,lead,id);
    // The lead line is one Work passage, and every passage in the brief carries a citation.
    assert.deepEqual(workPassages(recommendation).map(passage=>passage.trim()),[recommendation],id);
    for(const passage of workPassages(content))assert.match(passage,/\[\d+\]/,id+': '+passage);
    // The scorer sees the same unit: one claim holding the lead statement and its citation.
    const claims=score(id,{briefText:content}).claims;
    const leadClaims=claims.filter(claim=>/^Recommendation\b/.test(claim.text));
    assert.equal(leadClaims.length,1,id);
    assert.ok(leadClaims[0].citedNoteIds.length>0,id);
    assert.ok(claims.every(claim=>claim.citedNoteIds.length>0),id);
    assert.ok(evidence.length>0,id);
  }
});

test('registered room and catering decisions meet the existing source-linked brief rubric',()=>{
  for(const [id,definition,score] of [
    ['B01',getTrackedSyntheticCaseDefinition,scoreTrackedSyntheticCase],
    ['H01',getHoldoutSyntheticCaseDefinition,scoreHoldoutSyntheticCase],
  ]) {
    const {sourceText,taskText}=definition(id);
    const source=sourceText.replace(/^\[\d+\]\s*/gm,'');
    const {draft}=briefPrompt.prepareWorkCitedBrief(source,taskText);
    const {content}=briefPrompt.renderWorkCitedArtifact('{"points":[],"projection":null}',draft);
    const result=score(id,{briefText:content});
    assert.deepEqual(result.materialErrors,[],id);
    assert.equal(result.rubric.usability.usableWithMinorEdits,true,JSON.stringify(result.rubric));
  }
});
