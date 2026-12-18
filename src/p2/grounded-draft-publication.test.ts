import test from 'node:test';
import assert from 'node:assert/strict';
import { groundedMixedPublication, groundedCatalogPublication } from './grounded-draft-publication';
import { obligationIdentity } from './configured-result-envelope';
import { buildPack } from '../experimental/grounded-draft/pack';
import { runGroundedDraft } from '../experimental/grounded-draft/pipeline';
import type { KnowledgeTask } from './knowledge-lifecycle';
import type { MixedAuthority } from './mixed-reference-authority';
import type { RequirementInventory } from './mixed-requirement-inventory';
import type { GroundedInput, AuditWire } from '../experimental/grounded-draft/types';
const question='How much does Video Consultation cost, and can you confirm whether this specific service is available remotely?';
const docText='can you confirm whether this specific service is available remotely?';
const revision='a'.repeat(64), catalogRevision='b'.repeat(64);
const task={scope:{businessId:3,channel:'telegram',conversationId:'0f8fad5b-d9cb-469f-a165-70867728950e',providerAccount:'test'},turnId:'turn',eventId:'event',sequence:1,input:{question,language:'en',history:[]}} as unknown as KnowledgeTask;
const pin={businessId:3,serviceId:'video',scope:'current_tenant_catalog',attribute:'price',value:300,currency:'SEK',revision,catalogRevision} as const;
const plan={generation:1,catalogRevision,facts:[pin],configuredIdentities:[obligationIdentity({subject:'video',attribute:'price',scope:pin.scope,qualifiers:['currency'],authority:'configured'})],regions:[docText],serviceName:'Video Consultation'} as unknown as MixedAuthority;
const inventory={meaning:{requirements:[{kind:'price',serviceId:'video',text:question.slice(0,question.indexOf(','))},{kind:'documentary',serviceId:null,text:docText}]}} as unknown as RequirementInventory;
const input:GroundedInput={businessId:3,question,history:[],language:'en',sources:[{id:'doc',businessId:3,title:'General',type:'text',status:'ready',updatedAt:'',revision,content:'The business offers digital services in general.'}],catalog:{businessId:3,services:[{name:'Video Consultation',active:true,price:300,currency:'SEK'}]}};
const pack=buildPack(input).pack!;
const refs=pack.corpus.evidence.passages.map(p=>p.ref);
const base:AuditWire={needs:[{id:'A1',label:'price',material:['S1'],availability:'available',coveredBy:[1],verdict:'complete',missing:[],dependsOn:[]},{id:'A2',label:'remote availability',material:[],availability:'absent',coveredBy:[2],verdict:'absent_disclosed',missing:[],dependsOn:[]}],sentenceVerdicts:'OO',calculationVerdicts:'',problems:[],misleadingAsWhole:false,reviewedSentences:2,reviewedNeeds:2};
async function execute(audit: AuditWire=base, reply='Video Consultation costs 300 SEK. ⟦N1|S1⟧ I cannot confirm remote availability. ⟦N2|⟧', stale=false, language:GroundedInput['language']='en') {
  let candidate:ReturnType<typeof groundedMixedPublication>=null;
  const result=await runGroundedDraft({...input, language},{provider:async r=>({status:'completed',text:JSON.stringify(r.role==='compose'?{reply,needs:[{id:'N1',status:'answered'},{id:'N2',status:'absent'}],calculations:[]}:audit)}),revalidate:async()=>new Map([['doc',revision]]),currentSourceIds:async()=>['doc'],catalogRevision:async()=>stale?'changed':pack.catalogRevision,
    reviewPublication:(p,a,d)=>{candidate=groundedMixedPublication(task,plan,inventory,[{id:'doc',revision}],p,a,d);return candidate!==null;}});
  return {result,candidate:candidate as ReturnType<typeof groundedMixedPublication>};
}
test('publishes the known price and honest remote limitation in the existing mixed result envelope',async()=>{const {result,candidate}=await execute();assert.equal(result.outcome,'complete_relative_to_sources');assert.ok(candidate);assert.equal(candidate.completeRequiredFacts,false);assert.deepEqual(candidate.coverage.map(r=>r.state),['verified','unresolved']);assert.match(candidate.text,/300 SEK/);});
test('indexed mixed publication shares localized numeric citation checks with the draft gate', async () => {
  const reply = 'تبلغ تكلفة Video Consultation ٣٠٠٫٠٠ SEK. ⟦N1|S1⟧ لا أستطيع تأكيد إمكانية تقديم الخدمة عن بعد. ⟦N2|⟧';
  const verified = await execute(base, reply, false, 'ar');
  assert.match(verified.candidate!.text, /٣٠٠٫٠٠ SEK/u);
  const mismatch = await execute(base, reply.replace('٣٠٠٫٠٠', '٣٠٠٫٠١'), false, 'ar');
  assert.equal(mismatch.candidate, null);
});
test('refuses an audit that omits an authenticated requirement',async()=>{const {result}=await execute({...base,needs:[base.needs[0]],reviewedNeeds:1});assert.equal(result.text,null);});
test('refuses when documentary scope cites configured price or shares the price sentence',async()=>{const {result}=await execute({...base,needs:[base.needs[0],{...base.needs[1],coveredBy:[1,2]}]});assert.equal(result.text,null);});
test('refuses a stale catalog even after the publication witness',async()=>{const {result}=await execute(base,undefined,true);assert.equal(result.text,null);});
test('refuses documentary references for the configured price',async()=>{const {result}=await execute({...base,needs:[{...base.needs[0],material:[refs[0]]},base.needs[1]]},`Video Consultation costs 300 SEK. ⟦N1|${refs[0]}⟧ I cannot confirm remote availability. ⟦N2|⟧`);assert.equal(result.text,null);});

const contextualInput:GroundedInput={businessId:3,question:'And how long does that service take?',language:'en',
  history:[{role:'user',content:'How much does Video Consultation cost?'},{role:'assistant',content:'Video Consultation costs 300 SEK.'}],sources:[],
  catalog:{businessId:3,services:[{name:'Video Consultation',active:true,price:300,currency:'SEK',durationMinutes:60},{name:'Strategy Consultation',active:true,durationMinutes:60}]}};
const contextPack=buildPack(contextualInput,true).pack!;
const contextTask={scope:task.scope};
const catalogPin={sourceId:'configured-services:3',version:catalogRevision};
const contextualBound={serviceName:'Video Consultation',attributes:['duration'] as const};
const contextAudit:AuditWire={needs:[{id:'A1',label:'duration',material:['S2'],availability:'available',coveredBy:[1],verdict:'complete',missing:[],dependsOn:[]}],sentenceVerdicts:'O',calculationVerdicts:'',problems:[],misleadingAsWhole:false,reviewedSentences:1,reviewedNeeds:1};
async function contextual(reply='Video Consultation takes 60 minutes. ⟦N1|S2⟧',audit=contextAudit,stale=false) {
  let candidate:ReturnType<typeof groundedCatalogPublication>=null;
  const result=await runGroundedDraft(contextualInput,{catalogOnly:true,repair:false,provider:async r=>({status:'completed',text:JSON.stringify(r.role==='compose'?{reply,needs:[{id:'N1',status:'answered'}],calculations:[]}:audit)}),revalidate:async()=>new Map(),currentSourceIds:async()=>[],catalogRevision:async()=>stale?'changed':contextPack.catalogRevision,
    reviewPublication:(p,a,d)=>{candidate=groundedCatalogPublication(contextTask,contextualBound,catalogPin,p,a,d);return candidate!==null;}});
  return {result,candidate:candidate as ReturnType<typeof groundedCatalogPublication>};
}
test('contextual duration publishes under the existing catalog-only authority pin', async()=>{const {result,candidate}=await contextual();assert.equal(result.text,'Video Consultation takes 60 minutes.');assert.ok(candidate);assert.deepEqual(candidate.sources,[{id:catalogPin.sourceId,revision:catalogPin.version}]);});
test('contextual publication refuses a different service with the same duration',async()=>{const {result}=await contextual('Strategy Consultation takes 60 minutes. ⟦N1|S3⟧',{...contextAudit,needs:[{...contextAudit.needs[0],material:['S3']}]});assert.equal(result.text,null);});
test('contextual publication refuses wrong quantity even with a matching row ref',async()=>{assert.equal((await contextual('Video Consultation takes 90 minutes. ⟦N1|S2⟧')).result.text,null);});
test('contextual publication refuses an unresolved or absent request',async()=>{const audit:AuditWire={...contextAudit,needs:[{...contextAudit.needs[0],material:[],availability:'absent',verdict:'absent_disclosed'}]};assert.equal((await contextual('I cannot confirm the duration. ⟦N1|⟧',audit)).result.text,null);});
test('contextual publication refuses a stale catalog',async()=>{assert.equal((await contextual(undefined,undefined,true)).result.text,null);});
test('empty documentary pack stays refused unless explicitly catalog-only',()=>{assert.equal(buildPack(contextualInput).pack,undefined);assert.ok(buildPack(contextualInput,true).pack);assert.equal(buildPack(input,true).pack,undefined);});
test('contextual publication refuses a wrong service even with the expected row ref',async()=>{assert.equal((await contextual('Strategy Consultation takes 60 minutes. ⟦N1|S2⟧')).result.text,null);});
