import { createKnowledgeAuthority } from './knowledge-authority';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { KnowledgeSource } from '../../knowledge';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic } from '../ai/configured-service-semantics';
import { bindRequirementQuotes } from '../ai/mixed-requirement-partition';
import { captureInput, type KnowledgeTask } from './knowledge-lifecycle';
import { executeReferenceKnowledgeTask, type ReferenceTransport } from './reference-knowledge-executor';
import { prepareMixedAuthority, type MixedAuthorityReader } from './mixed-reference-authority';
import { envelopeDigest, readStoredKnowledgeResult } from './configured-result-envelope';

const key='offline-only-secret';
const incident="hi,How much does a Video Consultation cost, how long does it take, and which entrance should I use when I arrive?";
const service={id:'internal-video-id',name:'Video Consultation',active:true,price:300,currency:'SEK',durationMinutes:60};
const cases = {
  en:['hi,How much does a Video Consultation cost,','how long does it take,','and which entrance should I use when I arrive?',
    'Video Consultation costs 300 SEK.','It takes 60 minutes.','Use entrance Aurora 7.'],
  sv:['Vad kostar Video Consultation?','Hur lång tid tar det?','Vilken ingång ska jag använda?',
    'Video Consultation kostar 300 SEK.','Det tar 60 minuter.','Använd ingång Aurora 7.'],
  es:['¿Cuánto cuesta Video Consultation?','¿Cuánto dura?','¿Qué entrada debo usar?',
    'Video Consultation cuesta 300 SEK.','Dura 60 minutos.','Usa la entrada Aurora 7.'],
  de:['Was kostet Video Consultation?','Wie lange dauert das?','Welchen Eingang soll ich benutzen?',
    'Video Consultation kostet 300 SEK.','Sie dauert 60 Minuten.','Nutzen Sie den Eingang Aurora 7.'],
  ar:['كم سعر Video Consultation؟','كم تستغرق؟','أي مدخل أستخدم؟',
    'تبلغ تكلفة هذه الاستشارة 300 SEK.','تستغرق 60 دقيقة.','استخدم مدخل Aurora 7.'],
  fa:['هزینه Video Consultation چقدر است؟','چقدر طول می‌کشد؟','از کدام ورودی بروم؟',
    'هزینه این مشاوره برابر با 300 SEK است.','مدت آن 60 دقیقه است.','از ورودی Aurora 7 بروید.'],
};
type Options={legacy?:boolean; language?:keyof typeof cases; channel?:'telegram'|'whatsapp'|'instagram'|'messenger'; repeat?:boolean;
  i2?:boolean|'throw'|'other'; issues?:(refs:string[],question:string)=>unknown[];
  turnId?:string; businessId?:number; doc?:string; fault?:string; issue?:string;
  edit?:(wire:any,stage:'answer'|'verifier')=>void};
async function run(opts:Options={}) {
  const {language='en',channel='telegram',businessId=77,turnId='test-turn',fault}=opts;
  const [price,duration,doc,...texts]=cases[language];
  const parts=[price,duration,opts.doc??doc];
  if (opts.repeat) {parts.push(doc); texts.push(texts[2]);}
  const question=parts.join(' ');
  const attributes=['price','duration'] as const;
  const requirements=bindRequirementQuotes(question,parts.map((quote,i)=>({kind:attributes[i]??'documentary',quote})),attributes);
  assert.ok(requirements);
  const scope={businessId,channel,conversationId:'private-conversation',providerAccount:'private-account'};
  const identity={...scope,account:scope.providerAccount,eventId:'private-event'};
  const input={question,language,history:[{role:'user' as const,content:'Video Consultation'}]};
  const bound=bindConfiguredSemantic(input,{serviceMention:service.name,attributes,otherNeeds:true,requirements},businessId,[service]);
  assert.ok(bound.ok && bound.contract.requirements);
  const semantic=sealConfiguredSemantic(key,identity,input,bound.contract);
  const t:KnowledgeTask={scope,id:'task',turnId,eventId:identity.eventId,sequence:1,input:captureInput({...input,semantic}),publicationV2:true,
    state:'RUNNING',acceptedAt:1,expiresAt:75001,revision:1,fence:1,lease:null,runAttempts:1,modelAttempts:0,
    maxRunAttempts:3,maxModelAttempts:4,checkpoint:null,result:null,resultDigest:null};
  const content='Use entrance Aurora 7.';
  const pdf:KnowledgeSource={id:'private-pdf',type:'document',businessId,title:'Arrival',status:'ready',createdAt:'',updatedAt:'',
    content,metadata:{segments:[{start:0,end:content.length,page:1}]}};
  const bodies:any[]=[],trace:string[]=[],quotes:number[]=[], diagnostics:any[]=[];
  const reader:MixedAuthorityReader={requirePartition:true,excluded:()=>false,configuredPolicy:()=>false,
    generation:async()=>fault==='generation' && bodies.length===2?3:2,
    services:async()=>fault==='catalog' && bodies.length===2?[{...service,price:350}]:[service],
    documents:async()=>fault==='revision' && bodies.length===2?[{...pdf,content:content.replace('7','8')}]:[pdf],
    configuredRequest:()=>{
      const v=validateConfiguredSemantic(key,identity,input,semantic,[service]);
      return v.ok?v.request:null;
    }};
  const plan=prepareMixedAuthority(t,[service],2,reader);
  const transport:ReferenceTransport=async(value)=>{
    const body=value as any, answer=bodies.length===0;
    bodies.push(body);
    trace.push('dispatch');
    if (fault==='timeout') throw new DOMException('timeout','AbortError');
    const refs=opts.legacy ? [...plan!.configuredIdentities,JSON.stringify([0,doc,'location',[]])].map((description,i)=>({id:'o'+i,description})) :
      JSON.parse(body.input.split(opts.i2===true?'Proposed requirements i2: ':'Proposed requirements i1: ')[1].split('\n')[0]).map(({id,authority}:any)=>({id,authority,attribute:authority==='documentary'?'location':'configured'}));
    const passages=body.input.split('\n').filter((s:string)=>s.startsWith('[E'));
    const units=refs.map(({id}:any,i:number)=>({id:'u'+i,text:texts[i],kind:'claim',modality:'descriptive',conditions:[],
      newParagraph:i>1,evidence:[passages.find((s:string)=>s.includes(['price:', 'duration:'][i]??'Aurora'))?.split(']')[0].slice(1)],addresses:[id]}));
    const keys=refs.map((_:unknown,i:number)=>'U'+(i+1));
    const wire=answer?{language,obligations:refs.map((r:any)=>({...r,status:'answered'})).reverse(),reply:units}:
      {obligations:refs.map((r:any,i:number)=>({...r,kind:'information',availableInSources:true,sourcesConflict:false,
        conflictingEvidence:[],status:'complete',coveredByUnits:[keys[i]],missingInformation:[]})),
      units:keys.map((unitKey:string)=>({unitKey,verdict:'ENTAILED',modalityCorrect:true,conditionsPreserved:true,languageCorrect:true,
        unsupportedAdditions:[],independentOfConflicts:true})),reply:{misleadingAsWhole:false},
      candidate:{unitKeys:[...keys],notice:'none',coherentAndSafe:true},...(opts.legacy?{}:{issues:opts.issues?opts.issues(refs.map((r:any)=>r.id),question):opts.issue?[opts.issue]:[]})};
    opts.edit?.(wire,answer?'answer':'verifier');
    return {status:200,json:{id:'resp_'+bodies.length,status:'completed',model:'gpt-6.1-sol',
      output:[{content:[{type:'output_text',text:JSON.stringify(wire)}]}],
      usage:{input_tokens:300,output_tokens:100,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}}}};
  };
  const hashes:string[]=[];
  const owner={id:'owner',approvalReference:'approval',providerProjectId:'proj_fixture',businessIds:[businessId],
    maximumRequestNanoUsd:250_000_000,maximumTurnNanoUsd:600_000_000,
    reserve:async(q:{stage:string;reservationKey:string;maximumNanoUsd:number;requestSha256:string})=>{
      trace.push('reserve');quotes.push(q.maximumNanoUsd);hashes.push(q.requestSha256);
      return fault==='denied'?null:{id:q.stage,reservationKey:q.reservationKey,maximumNanoUsd:q.maximumNanoUsd};
    },settle:async()=>{trace.push('settle');},retainUnknown:async()=>{trace.push('unknown');}};
  const r=await executeReferenceKnowledgeTask(t,{signal:new AbortController().signal,expiresAt:75001,deadlineAt:60000,
    reserveModelAttempt:async()=>{trace.push('attempt');},checkpoint:async()=>{}},async()=>fault!=='lost'||bodies.length<2,
    {listSources:async()=>assert.fail(),mixedAuthority:reader,configuredPolicyAuthority:()=>true,owner:()=>owner,
      transport,remainingMs:()=>60000,now:()=>0,diagnostic:e=>diagnostics.push(e),
      ...(opts.legacy?{}:{inventoryKey:fault==='seal'?'bad':key}),
      ...(opts.i2===true?{inventoryVersion:()=>'i2' as const}:opts.i2==='throw'?{inventoryVersion:()=>{throw new Error('selector');}}:
        opts.i2==='other'?{inventoryVersion:()=>'i3' as any}:{})});
  const sizes=bodies.map((body,i)=>{
    const bytes=Buffer.byteLength(JSON.stringify(body));
    assert.equal(hashes[i],createHash('sha256').update(JSON.stringify(body)).digest('hex'));
    assert.equal(quotes[i],(bytes+2048)*2500+8192*10000);
    assert.ok(body.input.includes(JSON.stringify(question)));
    assert.equal(body.store,false);
    if (!opts.legacy) for (const secret of [key,semantic.seal,service.id,scope.providerAccount,scope.conversationId,t.eventId,pdf.id])
      assert.ok(!JSON.stringify(body).includes(secret));
    return bytes;
  });
  return {task:t,pdf,result:r.admitted?r.result:null,trace,bodies,quotes,sizes,diagnostics,question};
}

test('historical question: two accounted calls, reversed answer rows, exact legacy envelope compatibility',async()=>{
  const base=await run({legacy:true}), next=await run();
  assert.equal(next.question,incident);
  console.info('i1 bytes and nanoUSD',base.sizes,base.quotes,next.sizes,next.quotes);
  assert.ok(base.result,JSON.stringify(base.diagnostics.slice(-3)));
  assert.ok(next.result,JSON.stringify(next.diagnostics.slice(-3)));
  assert.equal(next.result.text,base.result.text);
  assert.equal(next.result.completeRequiredFacts,true);
  assert.deepEqual(next.trace,['attempt','reserve','dispatch','settle','attempt','reserve','dispatch','settle']);
  assert.deepEqual(next.bodies.map(b=>b.text.format.name),['odinlink_reference_answer_i1','odinlink_reference_verification_i1']);
  assert.equal(readStoredKnowledgeResult(next.result).protocol,'configured-evidence-v1');
  assert.notEqual(envelopeDigest(next.result),envelopeDigest({...next.result,text:'Altered candidate.'}));
});

for (const language of Object.keys(cases) as (keyof typeof cases)[]) for (const channel of ['telegram','whatsapp'] as const)
test('authenticated i1 '+language+' '+channel,async()=>{
  const {result,diagnostics}=await run({language,channel,edit:(v,s)=>{if(s==='verifier') v.obligations.reverse();}});
  assert.ok(result?.completeRequiredFacts,JSON.stringify(diagnostics.slice(-3)));
  for (const text of cases[language].slice(3)) assert.ok(result.text.includes(text));
});

test('same documentary wording at separate coordinates remains distinct only under i1',async()=>{
  assert.equal((await run({legacy:true,repeat:true})).trace.length,0);
  const x=await run({repeat:true});
  assert.ok(x.result?.protocol==='configured-evidence-v1',JSON.stringify(x.diagnostics.slice(-3)));
  assert.equal(new Set(x.result.coverage.map(c=>c.identity)).size,4);
  assert.equal((await run({repeat:true,issue:'ambiguous'})).result,null);
});

for (const stage of ['answer','verifier'] as const) test(stage+' rejects malformed, missing, forged, duplicated or reassigned records',async()=>{
  for (const change of [(w:any)=>w.obligations.pop(),(w:any)=>w.obligations[1]=w.obligations[0],
    (w:any)=>w.obligations[0].id='R000000000000000000000000',(w:any)=>w.obligations[1].authority='price',
    (w:any)=>w.obligations[0].description='forged',(w:any)=>w.obligations[0].unexpected=1,
    (w:any)=>{if(stage==='answer') w.reply[0].addresses=w.reply[1].addresses; else w.obligations[1].coveredByUnits=['U1'];}]) {
    const x=await run({edit:(w,s)=>{if(s===stage) change(w);}});
    assert.equal(x.result,null);
    assert.equal(x.bodies.length,stage==='answer'?1:2);
  }
});

test('cross-tenant and cross-turn answer replay rejected before verification',async()=>{
  let original:any;
  await run({edit:(w,s)=>{if(s==='answer') original=structuredClone(w);}});
  for (const scope of [{businessId:88},{turnId:'other'}]) {
    const x=await run({...scope,edit:(w,s)=>{if(s==='answer') Object.assign(w,original);}});
    assert.equal(x.result,null);
    assert.equal(x.bodies.length,1);
  }
});

for (const issue of ['omitted','misclassified','grouped','scope','ambiguous','condition','negation','exception','service','unsupported'])
test('independent veto despite all IDs: '+issue+' (Phase 7C: a positive candidate beside it is a contradiction, not a veto)',async()=>{
  const doc=issue==='grouped'?'Which entrance and which floor?':issue==='ambiguous'?'Which entrance should they use for it?':
    'Which entrance if I do not arrive before closing, unless staff approve?';
  for (const safe of [false,true]) {
    const x=await run({doc,issue,edit:(w,s)=>{
      if (s==='answer' && issue==='service') w.reply[0].text='Haircut costs 300 SEK.';
      if (s==='answer' && issue==='unsupported') w.reply[2].text='Use Aurora 7 beside the blue signs.';
      if (s==='verifier') w.candidate.coherentAndSafe=safe;
    }});
    assert.equal(x.bodies.length,2,'no further model call after any rejection');
    assert.equal(x.result,null);
    if (!safe) assert.ok(x.diagnostics.some(d=>d.phase==='inventory_veto' && d.issue===issue && d.issues===issue && d.issueCount===1 &&
      d.contract==='i1'),JSON.stringify(x.diagnostics.filter(d=>d.stage==='verifier')));
    else assert.ok(x.diagnostics.some(d=>d.phase==='inventory_review' && d.outcome==='malformed' && d.reason==='contradiction' && d.issues===issue) &&
      !x.diagnostics.some(d=>d.phase==='inventory_veto'));
  }
});

test('claim, evidence, numbers and exact candidate vetoes survive correctly-shaped inventories',async()=>{
  for (const change of [(w:any)=>w.reply.pop(),(w:any)=>w.reply[0].text+=w.reply[0].addresses[0],(w:any)=>w.reply[0].text='Video Consultation costs 301 SEK.',
    (w:any)=>w.reply[0].text='Video Consultation costs 300 EUR.',(w:any)=>w.reply[1].text='It takes 61 minutes.',
    (w:any)=>w.reply[2].evidence=['E9999'],(w:any)=>w.reply[2].evidence=w.reply[0].evidence,
    (w:any)=>[w.reply[0].addresses,w.reply[1].addresses]=[w.reply[1].addresses,w.reply[0].addresses]]) {
    assert.equal((await run({edit:(w,s)=>{if(s==='answer')change(w);}})).result,null);
  }
  for (const change of [(w:any)=>w.obligations[2].attribute='permission',(w:any)=>w.candidate.unitKeys.reverse(),(w:any)=>w.candidate.coherentAndSafe=false,
    (w:any)=>w.obligations[2].missingInformation=['exception'],(w:any)=>w.units[2].conditionsPreserved=false,
    (w:any)=>w.units[2].verdict='NOT_ENTAILED',(w:any)=>delete w.issues]) {
    assert.equal((await run({edit:(w,s)=>{if(s==='verifier')change(w);}})).result,null);
  }
});

test('a named, independently approved limitation can represent an unresolved documentary need',async()=>{
  const x=await run({doc:'Which floor should I visit?',edit:(w,s)=>{
    const row=w.obligations.find((r:any)=>r.authority==='documentary');
    if(s==='answer') {
      row.status='not_in_sources';
      Object.assign(w.reply[2],{kind:'limitation',text:'I do not have information about the floor.',evidence:[]});
    } else Object.assign(row,{status:'not_addressed',availableInSources:false});
  }});
  assert.ok(x.result?.protocol==='configured-evidence-v1',JSON.stringify(x.diagnostics.slice(-3)));
  assert.equal(x.result.completeRequiredFacts,false);
  assert.equal(x.result.coverage.at(-1)?.state,'unresolved');
});

test('no legacy retry on failed authorization, reservation, uncertain dispatch, ownership or stale snapshots',async()=>{
  for (const fault of ['seal','denied','timeout','lost','generation','catalog','revision']) {
    const x=await run({fault});
    assert.equal(x.result,null,fault);
    assert.equal(x.bodies.length,['seal','denied'].includes(fault)?0:fault==='timeout'?1:2,fault);
    if(fault==='timeout') assert.deepEqual(x.trace,['attempt','reserve','dispatch','unknown']);
  }
});

test('existing finalize and send authority rejects mutated bytes, revoked eligibility and refused durable RPC',async()=>{
  const {result,task,pdf}=await run();
  assert.ok(result);
  const stored={...task,result,resultDigest:envelopeDigest(result)};
  let eligible=true,allowed=true;
  const query={select:()=>query,eq:()=>query,maybeSingle:async()=>({data:{conversation_key:'current',
    knowledge_channel:task.scope.channel,knowledge_account:task.scope.providerAccount,knowledge_sequence:task.sequence}})};
  const db={from:()=>query,rpc:async(name:string,args:any)=>{
    assert.equal(name,'odin_configured_result_current_v1');
    assert.equal(args.p_digest,stored.resultDigest);
    return {data:allowed};
  }};
  const gate=createKnowledgeAuthority(db as any,{list:async()=>[pdf]},
    {canonicalConversationKey:async()=> 'current',eligible:async()=>eligible});
  for (const phase of ['finalize','send'] as const) {
    allowed=true;eligible=true;
    assert.equal(await gate(stored,phase),true);
    assert.equal(await gate({...stored,result:{...result,text:'Altered.'}},phase),false);
    assert.equal(await gate({...stored,turnId:'other'},phase),false);
    eligible=false;
    assert.equal(await gate(stored,phase),false);
    eligible=true;allowed=false;
    assert.equal(await gate(stored,phase),false);
  }
});

// ---------- Phase 7C: typed inventory review and the structured disagreement contract i2 (owner-selected; i1 stays default) ----------
const reasonsOf = (x: { diagnostics: any[] }) => x.diagnostics.find(d => d.stage === 'result')?.reasons ?? [];
const review = (x: { diagnostics: any[] }) => x.diagnostics.find(d => d.phase === 'inventory_review' || d.phase === 'inventory_veto');
/** Every object node of a strict structured-output schema must close its properties and require all of them. */
function strict(node: any, path = '$'): void {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'object') {
    assert.equal(node.additionalProperties, false, path);
    assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), path);
  }
  for (const [k, v] of Object.entries(node)) if (v && typeof v === 'object') strict(v, path + '.' + k);
}
const docRange = (q: string, doc: string) => [q.indexOf(doc), q.indexOf(doc) + doc.length];

for (const language of Object.keys(cases) as (keyof typeof cases)[]) for (const channel of ['telegram','whatsapp','instagram','messenger'] as const)
test('7C i2 accepted: '+language+' '+channel+' — exact schema names, strict wire, two accounted calls',async()=>{
  const x=await run({i2:true,language,channel,edit:(v,s)=>{if(s==='verifier') v.obligations.reverse();}});
  assert.ok(x.result?.completeRequiredFacts,JSON.stringify(x.diagnostics.slice(-3)));
  for (const text of cases[language].slice(3)) assert.ok(x.result.text.includes(text));
  assert.deepEqual(x.bodies.map(b=>b.text.format.name),['odinlink_reference_answer_i2','odinlink_reference_verification_i2']);
  for (const b of x.bodies) { strict(b.text.format.schema); assert.equal(b.text.format.strict,true); assert.equal(b.max_output_tokens,2048);
    assert.match(b.text.format.name,/^[a-zA-Z0-9_-]{1,64}$/u); assert.ok(b.instructions.includes('Mixed-source authority contract i2'));
    assert.ok(!b.instructions.includes('contract i1')); }
  const items=x.bodies[1].text.format.schema.properties.issues.items;
  assert.deepEqual(Object.keys(items.properties),['code','location','inventoryRef','start','end','category']);
  assert.equal(items.properties.inventoryRef.enum.at(-1),'none');
  assert.equal(items.properties.inventoryRef.enum.length,4,'three host rows plus none: no foreign reference can be expressed');
  assert.deepEqual(x.trace,['attempt','reserve','dispatch','settle','attempt','reserve','dispatch','settle']);
  assert.ok(x.diagnostics.some(d=>d.phase==='inventory_review' && d.outcome==='accepted' && d.contract==='i2'));
});

test('7C i2 cost estimate covers the larger wire; reservations stay byte-exact; instructions stay generic',async()=>{
  const one=await run(), two=await run({i2:true});
  const added=(x:any)=>x.diagnostics.find((d:any)=>d.stage==='admission' && d.outcome==='mixed_admitted').additionalBytes;
  for (const i of [0,1]) assert.ok(two.sizes[i]-one.sizes[i] <= added(two)-added(one),`body ${i}: ${two.sizes[i]-one.sizes[i]} > ${added(two)-added(one)}`);
  console.info('7C i1→i2 request bytes',one.sizes,two.sizes,'estimate',added(one),added(two),'quotes',one.quotes,two.quotes);
  for (const b of two.bodies) for (const banned of ['TikTok','tiktok','funderar','boka en video','Hej!','Aurora'])
    assert.ok(!b.instructions.includes(banned),banned);
});

test('7C default-off and fail-closed selection: absent, throwing or unknown revision keeps the exact i1 wire',async()=>{
  const base=await run();
  for (const i2 of [undefined,'throw','other'] as const) {
    const x=await run({...(i2?{i2}:{})});
    assert.ok(x.result,i2);
    assert.deepEqual(x.bodies.map(b=>b.text.format.name),['odinlink_reference_answer_i1','odinlink_reference_verification_i1']);
    assert.deepEqual(x.sizes,base.sizes,'byte-identical i1 requests');
    assert.deepEqual(x.bodies.map(b=>b.instructions),base.bodies.map(b=>b.instructions));
  }
});

test('7C missing issues field is malformed, never a veto and never approval (i1 and i2)',async()=>{
  for (const i2 of [false,true]) {
    const x=await run({i2,edit:(w,s)=>{if(s==='verifier') delete w.issues;}});
    assert.equal(x.result,null); assert.equal(x.bodies.length,2);
    assert.equal(review(x)?.outcome,'malformed'); assert.equal(review(x)?.reason,'issues_missing');
    assert.ok(reasonsOf(x).includes('VERIFIER_INVENTORY_MALFORMED') && !reasonsOf(x).includes('VERIFIER_INVENTORY_VETO'));
  }
});

test('7C i2 genuine omission: a structured veto with range and category; publication prohibited; no extra paid call',async()=>{
  const doc='I am thinking of booking it. Is there anything I should bring for Zephyrine?';
  const x=await run({i2:true,doc,issues:(_refs,q)=>{const [start,end]=docRange(q,doc);
    return [{code:'omitted',location:'question',inventoryRef:'none',start,end,category:'preparation'}];},
    edit:(w,s)=>{if(s==='verifier') w.candidate.coherentAndSafe=false;}});
  assert.equal(x.result,null);
  assert.deepEqual(x.trace,['attempt','reserve','dispatch','settle','attempt','reserve','dispatch','settle'],'semantic rejection reserves nothing more');
  const v=review(x); const [start,end]=docRange(x.question,doc);
  assert.equal(v.phase,'inventory_veto'); assert.equal(v.issues,'omitted'); assert.equal(v.issueCount,1);
  assert.equal(v.issueDetails,`omitted:question:::${start}-${end}:preparation`);
  assert.ok(reasonsOf(x).includes('VERIFIER_INVENTORY_VETO') && !reasonsOf(x).includes('VERIFIER_MALFORMED'));
  assert.ok(!JSON.stringify(x.diagnostics).includes('Zephyrine'),'content-free');
});

test('7C i2 multiple simultaneous issues stay observable, with host row positions instead of wire references',async()=>{
  const x=await run({i2:true,issues:(refs,q)=>[
    {code:'scope',location:'inventory',inventoryRef:refs[1],start:-1,end:-1,category:'total_time'},
    {code:'omitted',location:'question',inventoryRef:'none',start:0,end:3,category:'booking'},
    {code:'unsupported',location:'candidate',inventoryRef:refs[2],start:-1,end:-1,category:'none'},
    {code:'service',location:'service',inventoryRef:'none',start:0,end:q.length,category:'none'}],
    edit:(w,s)=>{if(s==='verifier') w.candidate.coherentAndSafe=false;}});
  const v=review(x);
  assert.equal(v.issues,'scope,omitted,unsupported,service'); assert.equal(v.issueCount,4);
  assert.equal(v.issueDetails.split('|')[0],'scope:inventory:r1:duration::total_time');
  assert.equal(v.issueDetails.split('|')[2],'unsupported:candidate:r2:documentary::none');
  assert.ok(!JSON.stringify(x.diagnostics).includes(x.bodies[1].text.format.schema.properties.issues.items.properties.inventoryRef.enum[0]));
});

test('7C i2 rejects unknown references, invalid ranges, invalid associations, unknown vocabularies and contradictions',async()=>{
  const ok={code:'omitted',location:'question',inventoryRef:'none',start:0,end:5,category:'booking'};
  const cases7c:[string,(refs:string[],q:string)=>unknown[]][]=[
    ['issue_reference',()=>[{...ok,code:'scope',location:'inventory',inventoryRef:'R000000000000000000000000',start:-1,end:-1}]],
    ['issue_reference',refs=>[{...ok,inventoryRef:refs[0]}]],                                   // omitted needs have no id
    ['issue_reference',()=>[{...ok,code:'grouped',location:'inventory',start:-1,end:-1}]],      // an inventory defect needs its id
    ['issue_reference',()=>[{...ok,location:'inventory',start:-1,end:-1}]],                     // omitted must locate the question
    ['issue_reference',()=>[{...ok,category:'none'}]],                                          // omitted must name its kind
    ['issue_reference',refs=>[{...ok,code:'scope',location:'inventory',inventoryRef:refs[0]}]],  // inventory defect with a range
    ['issue_range',(_r,q)=>[{...ok,end:q.length+1}]],
    ['issue_range',()=>[{...ok,start:5,end:5}]],
    ['issue_range',()=>[{...ok,start:-1,end:4}]],
    ['issue_range',()=>[{...ok,start:1.5}]],
    ['issue_invalid',()=>[{...ok,code:'missing'}]],
    ['issue_invalid',()=>[{...ok,category:'tiktok'}]],
    ['issue_invalid',()=>[{...ok,location:'history'}]],
    ['issue_invalid',()=>[{...ok,extra:1}]],
    ['issue_invalid',()=>['omitted']],                                                          // the i1 shape is not i2
    ['issue_count',()=>Array.from({length:9},()=>ok)],
  ];
  for (const [reason,issues] of cases7c) {
    const x=await run({i2:true,issues,edit:(w,s)=>{if(s==='verifier') w.candidate.coherentAndSafe=false;}});
    assert.equal(x.result,null); assert.equal(x.bodies.length,2);
    assert.deepEqual([review(x)?.outcome,review(x)?.reason],['malformed',reason],JSON.stringify(issues(['a','b','c'],'q')));
  }
  const contradiction=await run({i2:true,issues:()=>[ok]});                                     // positive attestation beside a defect
  assert.deepEqual([review(contradiction).outcome,review(contradiction).reason,review(contradiction).issues],['malformed','contradiction','omitted']);
});

test('7C binding and coverage failures are classified apart from malformed responses',async()=>{
  const expect=async(edit:(w:any)=>void,outcome:string,reason:string,code:string)=>{
    const x=await run({i2:true,edit:(w,s)=>{if(s==='verifier') edit(w);}});
    assert.equal(x.result,null); assert.deepEqual([review(x)?.outcome,review(x)?.reason],[outcome,reason]); assert.ok(reasonsOf(x).includes(code));
  };
  await expect(w=>w.obligations.pop(),'binding','obligation_count','VERIFIER_INVENTORY_BINDING_FAILED');
  await expect(w=>w.obligations[1]=structuredClone(w.obligations[0]),'binding','obligation_reference','VERIFIER_INVENTORY_BINDING_FAILED');
  await expect(w=>w.obligations[1].authority='price','binding','obligation_authority','VERIFIER_INVENTORY_BINDING_FAILED');
  await expect(w=>w.obligations[2].attribute='configured','binding','obligation_attribute','VERIFIER_INVENTORY_BINDING_FAILED');
  await expect(w=>w.obligations[0].attribute='location','binding','configured_identity','VERIFIER_INVENTORY_BINDING_FAILED');
  await expect(w=>w.obligations[1].coveredByUnits=['U1'],'binding','unit_association','VERIFIER_INVENTORY_BINDING_FAILED');
  await expect(w=>w.obligations[2].coveredByUnits=[],'coverage','obligation_uncovered','VERIFIER_COVERAGE_REJECTED');
  await expect(w=>w.obligations[2].coveredByUnits=['U3','U3'],'coverage','duplicate_coverage','VERIFIER_COVERAGE_REJECTED');
  await expect(w=>{w.units[0].verdict=7;},'malformed','verifier_shape','VERIFIER_INVENTORY_MALFORMED');
});

test('7C broad mixed request with greeting, service context and a tentative booking intention: accepted when the verifier agrees',async()=>{
  for (const language of ['en','sv'] as const) {
    const x=await run({i2:true,language,doc:language==='en'?'I am thinking of booking. Is there anything I should know before my first visit?':
      'Jag funderar på att boka. Finns det något jag behöver veta inför mitt första besök?'});
    assert.ok(x.result?.completeRequiredFacts,JSON.stringify(x.diagnostics.slice(-3)));
    assert.equal((x.result as any).coverage.length,3);
  }
});
