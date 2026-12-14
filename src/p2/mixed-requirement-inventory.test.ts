import test from 'node:test';
import assert from 'node:assert/strict';
import type { KnowledgeSource } from '../../knowledge';
import { bindConfiguredSemantic, sealConfiguredSemantic } from '../ai/configured-service-semantics';
import { bindRequirementQuotes, bindRequirementRanges, type RequirementSpan } from '../ai/mixed-requirement-partition';
import { captureInput, type KnowledgeInput, type KnowledgeTask } from './knowledge-lifecycle';
import { buildRequirementInventory, INVENTORY_PROTOCOL, referencesMatchInventory, semanticRequirements,
  type InventoryInput, type RequirementInventory } from './mixed-requirement-inventory';

const key = 'synthetic-only-inventory-key';
const incident = 'hi,How much does a Video Consultation cost, how long does it take, and which entrance should I use when I arrive?';
const service = {id:'video',name:'Video Consultation',active:true,price:300,currency:'SEK',durationMinutes:60};
const incidentSpans = bindRequirementRanges(incident,[
  {kind:'price',firstSegment:0,lastSegment:7},{kind:'duration',firstSegment:8,lastSegment:12},
  {kind:'documentary',firstSegment:13,lastSegment:21},
],['price','duration'])!;
const content = 'Use the gate marked Aurora 7.';
const pdf: KnowledgeSource = {id:'gate',type:'document',businessId:77,title:'Arrival',status:'ready',content,
  createdAt:'',updatedAt:'',metadata:{segments:[{start:0,end:content.length,page:1}]}};
const text: KnowledgeSource = {...pdf,id:'hours',type:'text',content:'Open until 18:00.',metadata:{}};
const unavailable = async ():Promise<never> => assert.fail('No reads or dispatch');
const reader = {generation:unavailable,services:unavailable,documents:unavailable,excluded:()=>false,configuredPolicy:()=>false,
  configuredRequest:():never=>assert.fail('Only the authenticated service can be used')};

function fixture(opts:{ question?:string; language?:string; spans?:readonly RequirementSpan[]; row?:typeof service;
  businessId?:number; channel?:'telegram'|'whatsapp'; account?:string; conversationId?:string; turnId?:string;
  eventId?:string; sequence?:number; history?:KnowledgeInput['history'] }={}): InventoryInput {
  const { question=incident, language='en', spans=incidentSpans, row=service, businessId=77, channel='telegram',
    account='synthetic',conversationId='conversation',turnId='turn',eventId='event',sequence=1,history=[] }=opts;
  const scope={businessId,channel,providerAccount:account,conversationId};
  const input={question,language,history};
  const attributes=spans.flatMap(span=>span.kind==='documentary'?[]:[span.kind]);
  const bound=bindConfiguredSemantic(input,{serviceMention:row.name,attributes,otherNeeds:true,requirements:spans},businessId,[row]);
  assert.ok(bound.ok && bound.contract.requirements,language);
  const semantic=sealConfiguredSemantic(key,{businessId,account,channel,conversationId,eventId},input,bound.contract);
  const task:KnowledgeTask={scope,id:'task',turnId,eventId,sequence,input:captureInput({...input,semantic}),publicationV2:true,
    state:'RUNNING',acceptedAt:1,expiresAt:75001,revision:1,fence:1,lease:null,runAttempts:1,modelAttempts:0,
    maxRunAttempts:3,maxModelAttempts:4,checkpoint:null,result:null,resultDigest:null};
  return {protocol:INVENTORY_PROTOCOL,task,reader,catalog:[row],generationBefore:4,generationAfter:4,
    documents:[pdf,text].map(d=>structuredClone({...d,businessId})),
    limits:{remainingMs:45000,maximumRequestNanoUsd:300_000_000,maximumTurnNanoUsd:900_000_000}};
}
function build(host:InventoryInput) {
  const result=buildRequirementInventory(key,host);
  assert.ok(result);
  return result;
}
const ids=(x:RequirementInventory)=>x.meaning.requirements.map(r=>r.id);

test('historical partition: stable across indexed, verbatim and reordered source reads, immutable without caller aliases',()=>{
  const host=fixture(), initial=build(host);
  const quotes=bindRequirementQuotes(incident,incidentSpans.map(s=>({kind:s.kind,quote:incident.slice(s.start,s.end)})),['price','duration']);
  assert.ok(quotes);
  assert.deepEqual(initial,build(fixture({spans:quotes})));
  assert.deepEqual(initial,build({...host,documents:[...host.documents].reverse()}));
  assert.deepEqual(initial.meaning.requirements.map(r=>[r.kind,r.start,r.end]),[['price',0,43],['duration',44,66],['documentary',67,113]]);
  assert.deepEqual(initial.evidence.configured.map(r=>r.pin.value),[300,60]);
  assert.equal(initial.meaning.requirements[2].serviceId,null);
  for (const id of ids(initial)) assert.match(id,/^[a-f0-9]{64}$/u);
  const frozen=(x:unknown)=>{ if (x && typeof x==='object') {assert.ok(Object.isFrozen(x)); Object.values(x).forEach(frozen);} };
  frozen(initial);
  host.documents[0].id='changed';
  assert.equal(initial.evidence.documents[0].id,'gate');
  assert.ok(!JSON.stringify(initial).includes(host.task.input.semantic!.seal));
  assert.ok(!JSON.stringify(initial).includes(content));
});

test('scope, turn, sequence, event, service, exact wording and antecedent context bind every ID',()=>{
  const original=build(fixture());
  for (const opts of [{businessId:78},{channel:'whatsapp' as const},{account:'other'},{conversationId:'other'},
    {turnId:'other'},{eventId:'other'},{sequence:2},{row:{...service,id:'other'}},{question:incident.replace('hi','Hi')},
    {history:[{role:'user' as const,content:'Another time.'}]}]) {
    const changed=build(fixture(opts));
    assert.ok(ids(changed).every(id=>!ids(original).includes(id)));
    assert.equal(referencesMatchInventory(changed,changed.executionId,ids(original)),false);
  }
  const spans=incidentSpans.map(s=>({...s,kind:s.kind==='price'?'duration' as const:s.kind==='duration'?'price' as const:s.kind}));
  const swapped=semanticRequirements(key,fixture({spans}))!;
  assert.notEqual(swapped.requirements[0].id,ids(original)[0]);
  const shortened=semanticRequirements(key,fixture({spans:[{...incidentSpans[0],end:42},...incidentSpans.slice(1)]}))!;
  assert.notEqual(shortened.requirements[0].id,ids(original)[0]);
  assert.equal(shortened.requirements[1].id,ids(original)[1]);
});

test('identical phrases have distinct coordinates even where the existing mixed execution veto still applies',()=>{
  const question='Video Consultation price? Which gate? Which gate?';
  const spans=bindRequirementRanges(question,[{kind:'price',firstSegment:0,lastSegment:2},
    {kind:'documentary',firstSegment:3,lastSegment:4},{kind:'documentary',firstSegment:5,lastSegment:6}],['price'])!;
  const host=fixture({question,spans});
  const rows=semanticRequirements(key,host)!.requirements;
  assert.equal(rows[1].text,rows[2].text);
  assert.notEqual(rows[1].id,rows[2].id);
  assert.equal(buildRequirementInventory(key,host),null);
});

test('ordered references require host issuance, exact execution and current generation',()=>{
  const x=build(fixture()), [a,b,c]=ids(x);
  assert.ok(referencesMatchInventory(x,x.executionId,[a,b,c]));
  for (const refs of [[a,b],[a,b,c,c],[b,a,c],[a,a,c],[a,b,'0'.repeat(64)],null,{},new Array(3)])
    assert.equal(referencesMatchInventory(x,x.executionId,refs),false);
  assert.equal(referencesMatchInventory(structuredClone(x),x.executionId,ids(x)),false);
  assert.equal(referencesMatchInventory(x,'forged',ids(x)),false);

});

test('fresh evidence changes execution binding while preserving every semantic ID',()=>{
  const host=fixture(), original=build(host), changed={...service,price:350};
  assert.equal(buildRequirementInventory(key,{...host,catalog:[changed]}),null);
  for (const fresh of [fixture({row:changed}),{...host,documents:[{...pdf,content:content.replace('7','8')},text]},
    {...host,documents:[pdf]},{...host,generationBefore:5,generationAfter:5}]) {
    const current=build(fresh);
    assert.deepEqual(ids(current),ids(original));
    assert.notEqual(current.executionId,original.executionId);
    assert.equal(referencesMatchInventory(current,original.executionId,ids(original)),false);
  }
});

test('fail closed on invalid protocol, auth, mixed generation, incomplete, duplicate, foreign or colliding pins',()=>{
  const host=fixture(), {task}=host;
  assert.equal(buildRequirementInventory('wrong',host),null);
  assert.equal(buildRequirementInventory(key,{...host,protocol:'other' as typeof INVENTORY_PROTOCOL}),null);
  for (const change of [{limits:{...host.limits,remainingMs:NaN}},{generationBefore:5},{generationBefore:0,generationAfter:0},{documents:[]},{documents:[pdf,pdf]},
    {documents:[{...pdf,businessId:78}]},{documents:[{...pdf,metadata:{}}]},{documents:[{...pdf,id:'configured:price'}]},
    {documents:[pdf,{...text,status:'pending' as const}]},{task:{...task,eventId:'changed'}},
    {task:{...task,input:{...task.input,question:incident.replace('hi','Hi')}}},
    {task:{...task,input:{...task.input,semantic:undefined}}},
    {task:{...task,input:{...task.input,semantic:{...task.input.semantic!,requirements:[...incidentSpans].reverse()}}}}])
    assert.equal(buildRequirementInventory(key,{...host,...change}),null);
});

for (const [language,first,second] of [
  ['en','What does Video Consultation cost?', 'Which gate if I do not arrive by 8:00, unless it is closed?'],
  ['sv','Vad kostar Video Consultation?', 'Vilken ingång om jag inte kommer före 8?'],
  ['de','Was kostet Video Consultation?', 'Welcher Eingang, wenn ich nicht vor 8 komme?'],
  ['es','¿Cuánto cuesta Video Consultation?', '¿Qué entrada si no llego antes de las 8?'],
  ['fa','هزینه Video Consultation چقدر است؟','اگر قبل از ۸ نمی‌رسم از کدام ورودی بروم؟'],
  ['ar','كم سعر Video Consultation؟','أي مدخل إذا لم أصل قبل ٨؟'],
]) test('exact conditional text and missing material coverage — '+language,()=>{
  const question=first+'\u2003'+second;
  const spans=bindRequirementQuotes(question,[{kind:'price',quote:first},{kind:'documentary',quote:second}],['price'])!;
  const host=fixture({question,language,spans});
  const x=build(host);
  assert.equal(x.meaning.question,question);
  assert.equal(x.meaning.requirements[1].text,second);
  assert.equal(referencesMatchInventory(x,x.executionId,ids(x).slice(0,1)),false);
  const {task}=host;
  const shortened=[spans[0],{...spans[1],end:question.lastIndexOf(' ')}];
  const {seal: _seal,...unsigned}=task.input.semantic!;
  const semantic=sealConfiguredSemantic(key,{...task.scope,account:task.scope.providerAccount,eventId:task.eventId},
    task.input,{...unsigned,requirements:shortened});
  assert.equal(buildRequirementInventory(key,{...host,task:{...task,input:{...task.input,semantic}}}),null);
});

test('one structural reference can still group multiple needs and establishes no completeness verdict',()=>{
  const first='What does Video Consultation cost?', second='Which entrance and which floor if I arrive late?';
  const question=first+' '+second;
  const spans=bindRequirementQuotes(question,[{kind:'price',quote:first},{kind:'documentary',quote:second}],['price'])!;
  const original=build(fixture({question,spans}));
  assert.equal(original.meaning.requirements[1].text,second);
  assert.equal(original.meaning.requirements.length,2);
  assert.ok(referencesMatchInventory(build(fixture({question,spans})),original.executionId,ids(original)));
  assert.equal('independentlyVerified' in original,false);
});
