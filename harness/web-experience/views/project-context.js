import {h} from '../core/dom.js';
import {button,chip,confirmDialog,kv,notice,openDialog} from '../ui/primitives.js';
import {contextRouteEligible,matchesContextReview} from '../logic/approval.js';
import {readSourceFile} from '../logic/parity.js';

const statuses={'pending-approval':'Needs approval',approved:'Approved',revoked:'Revoked',expired:'Expired'};

function editEntry(actions,opener,entry=null) {
  let fileRead=0,fromFile=false,readingFile=false;
  const entryId=entry?.entryId??'context-'+crypto.randomUUID();
  const name=h('input',{type:'text',value:entry?.purposeLabel??'',maxlength:'120',required:true});
  const kind=h('select',null,h('option',{value:'memory'},'Memory'),h('option',{value:'skill'},'Skill'));
  const version=h('input',{type:'text',value:entry?'':'1.0.0',maxlength:'64',required:true});
  const content=h('textarea',{rows:'7',required:true,oninput(){
    fileRead++;fromFile=false;readingFile=false;
  }},entry?.content??'');
  const feedback=h('p',{role:'status',class:'muted'});
  const file=h('input',{type:'file',accept:'text/*,.md,.txt,.json,.yml,.yaml',async onchange(event){
    const current=++fileRead;
    readingFile=!!event.target.files?.[0];
    if(!readingFile)return;
    feedback.textContent='Reading the selected file.';
    try {
      const result=await readSourceFile(event.target.files?.[0]);
      if(!api.dialog.open||current!==fileRead||!result)return;
      content.value=result.source;fromFile=true;
      feedback.textContent='Text loaded. Review it before saving.';
    } catch(error) {
      if(api.dialog.open&&current===fileRead)feedback.textContent=error.message;
    } finally {
      if(current===fileRead)readingFile=false;
    }
  }});
  const field=(label,element)=>h('label',{class:'field'},h('span',null,label),element);
  const api=openDialog({title:entry?'Revise project context':'Add project context',opener,
    body:h('div',{class:'stack'},field('Name',name),entry?null:field('Kind',kind),
      field('Version',version),field('Paste or edit context text',content),field('Or choose a small text file',file),feedback),
    actions:dialog=>[
      button('Cancel',{onClick:dialog.close}),
      button('Save for review',{kind:'primary',onClick:async()=>{
        if(readingFile){feedback.textContent='Wait for the selected file to finish reading.';return;}
        if(!name.value.trim()||!version.value.trim()||!content.value.trim()){
          feedback.textContent='Enter a name, version and context text.';
          if(!name.value.trim())name.focus();else if(!version.value.trim())version.focus();else content.focus();
          return;
        }
        fileRead++;
        const body={entryId,purposeLabel:name.value.trim(),content:content.value,
          provenance:{selectionMode:'explicit',sourceKind:fromFile?'owner-selected-file':'owner-authored',
            sourceRef:fromFile?'selected-text-file':'owner-context',version:version.value.trim()}};
        if(!entry)body.kind=kind.value;
        else body.expectedRevisionId=entry.revisionId;
        dialog.setBusy(true);
        try {
          await actions.saveProjectContext(entry?'revise':'register',body,()=>{
            dialog.setBusy(false);dialog.close();
          });
          if(dialog.dialog.open)feedback.textContent='This entry still needs confirmation. Check the workspace message, then refresh the library before retrying.';
        } finally {
          if(dialog.dialog.open)dialog.setBusy(false);
        }
      }}),
    ]});
}

function entryDetail(entry,actions,locked,state) {
  const contextHolds=()=>state.projectContext?.detail?.approvalDigest===entry.approvalDigest &&
    state.projectContext?.detail?.entryId===entry.entryId;
  return h('section',{class:'stack','aria-labelledby':'context-entry-heading'},
    h('h4',{id:'context-entry-heading',tabindex:'-1'},entry.purposeLabel),
    kv([['Status',statuses[entry.status]??'Unavailable'],['Kind',entry.kind],['Version',entry.version],
      ['Source',entry.provenance?.sourceKind],['Declared capabilities',entry.requestedCapabilities?.join(', ')||'None'],
      ['Revision SHA-256',h('span',{class:'mono'},entry.revisionId)]]),
    h('pre',{tabindex:'0','aria-label':'Project context entry'},entry.content),
    h('div',{class:'row'},
      button('Close entry',{kind:'quiet',disabled:locked,onClick:actions.closeProjectContextEntry}),
      entry.status==='pending-approval'?button('Approve this revision',{disabled:locked,onClick:event=>confirmDialog({
        title:'Approve this context revision?',opener:event.currentTarget,confirmLabel:'Approve revision',holds:contextHolds,
        lines:['This revision can be selected for a task. Each run still needs your approval for its exact inputs.'],
        onConfirm:()=>actions.saveProjectContext('approve',{entryId:entry.entryId,version:entry.version,
          expectedDigest:entry.approvalDigest,expectedRevisionId:entry.revisionId,expectedApprovalId:entry.approval?.approvalId??null}),
      })}):null,
      entry.status!=='revoked'?button('Revise entry',{kind:'quiet',disabled:locked,onClick:event=>editEntry(actions,event.currentTarget,entry)}):null,
      entry.status!=='revoked'?button('Revoke entry',{kind:'danger',disabled:locked,onClick:event=>confirmDialog({
        title:'Revoke this context entry?',opener:event.currentTarget,confirmLabel:'Revoke entry',destructive:true,holds:contextHolds,
        lines:['Revocation takes this entry out of future task approvals. The workspace retains its earlier revisions.'],
        onConfirm:()=>actions.saveProjectContext('revoke',{entryId:entry.entryId}),
      })}):null));
}

export function projectContextPanel(ctx,locked) {
  if(ctx.demo)return null;
  const {state,actions}=ctx,context=state.projectContext,route=ctx.selectedRoute();
  const eligible=contextRouteEligible(route);
  const ready=matchesContextReview(context?.review,state.task,route,context?.entryIds);
  return h('section',{class:'stack','aria-labelledby':'project-context-heading'},
    h('div',{class:'row-between'},h('h3',{id:'project-context-heading'},'Project context'),
      button(context?'Refresh library':'Open library',{kind:'quiet',fid:'context-library',disabled:locked,onClick:actions.loadProjectContext})),
    context?[
      h('div',{class:'row'},button('Add context',{fid:'context-add',disabled:locked,onClick:event=>editEntry(actions,event.currentTarget)})),
      context.entries.length?h('fieldset',{class:'stack'},h('legend',null,'Include in this attempt'),
        context.entries.map(entry=>h('div',{class:'row-between'},
          h('label',{class:'check'},
            h('input',{type:'checkbox',checked:context.entryIds.includes(entry.entryId),dataset:{fid:'context-choice-'+entry.entryId},
              disabled:locked||(!context.entryIds.includes(entry.entryId)&&(!eligible||entry.status!=='approved')),
              onchange:event=>actions.toggleProjectContext(entry.entryId,event.target.checked)}),
            h('span',null,entry.purposeLabel,chip(statuses[entry.status]??'Unavailable',entry.status==='approved'?'ok':'neutral'))),
          button('View '+entry.purposeLabel,{kind:'quiet',fid:'context-entry-'+entry.entryId,disabled:locked,
            onClick:()=>actions.inspectProjectContext(entry.entryId)})))):h('p',{class:'muted'},'Add a memory or skill to start.'),
      context.detail?entryDetail(context.detail,actions,locked,state):null,
      context.entryIds.length?h('div',{class:'row'},
        button('Preview selected context',{fid:'context-preview',disabled:locked||!eligible,onClick:actions.previewProjectContext}),
        button('Clear selection',{kind:'quiet',fid:'context-clear',disabled:locked,onClick:actions.clearProjectContextSelection})):null,
      context.entryIds.length&&!ready?notice('warn',h('p',null,eligible?'Review the selected context before approving.':'Choose a local model route or clear your context selection.')):null,
      ready?h('section',{class:'stack','aria-labelledby':'project-context-preview'},
        h('h4',{id:'project-context-preview',tabindex:'-1'},'Exact context to send'),
        h('pre',{tabindex:'0','aria-label':'Exact selected project context'},context.review.promptText)):null,
    ]:null);
}
