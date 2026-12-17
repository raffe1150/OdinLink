import test from 'node:test';
import assert from 'node:assert/strict';
import { groundedMixedPublication } from './grounded-draft-publication';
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
async function execute(audit: AuditWire=base, reply='Video Consultation costs 300 SEK. ⟦N1|S1⟧ I cannot confirm remote availability. ⟦N2|⟧', stale=false) {
  let candidate:ReturnType<typeof groundedMixedPublication>=null;
  const result=await runGroundedDraft(input,{provider:async r=>({status:'completed',text:JSON.stringify(r.role==='compose'?{reply,needs:[{id:'N1',status:'answered'},{id:'N2',status:'absent'}],calculations:[]}:audit)}),revalidate:async()=>new Map([['doc',revision]]),currentSourceIds:async()=>['doc'],catalogRevision:async()=>stale?'changed':pack.catalogRevision,
    reviewPublication:(p,a,d)=>{candidate=groundedMixedPublication(task,plan,inventory,[{id:'doc',revision}],p,a,d);return candidate!==null;}});
  return {result,candidate:candidate as ReturnType<typeof groundedMixedPublication>};
}
test('publishes the known price and honest remote limitation in the existing mixed result envelope',async()=>{const {result,candidate}=await execute();assert.equal(result.outcome,'complete_relative_to_sources');assert.ok(candidate);assert.equal(candidate.completeRequiredFacts,false);assert.deepEqual(candidate.coverage.map(r=>r.state),['verified','unresolved']);assert.match(candidate.text,/300 SEK/);});
test('refuses an audit that omits an authenticated requirement',async()=>{const {result}=await execute({...base,needs:[base.needs[0]],reviewedNeeds:1});assert.equal(result.text,null);});
test('refuses when documentary scope cites configured price or shares the price sentence',async()=>{const {result}=await execute({...base,needs:[base.needs[0],{...base.needs[1],coveredBy:[1,2]}]});assert.equal(result.text,null);});
test('refuses a stale catalog even after the publication witness',async()=>{const {result}=await execute(base,undefined,true);assert.equal(result.text,null);});
test('refuses documentary references for the configured price',async()=>{const {result}=await execute({...base,needs:[{...base.needs[0],material:[refs[0]]},base.needs[1]]},`Video Consultation costs 300 SEK. ⟦N1|${refs[0]}⟧ I cannot confirm remote availability. ⟦N2|⟧`);assert.equal(result.text,null);});
