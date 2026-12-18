import { cancellationPolicySnapshot, cancellationPolicySourceId } from '../ai/configured-cancellation-evidence';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTHORITY_GENERATION_PIN_ID, BUSINESS_PROMPT_PIN_ID, businessPromptRevision, CORPUS_PIN_ID, snapshotRevision } from './reference-snapshot';
import { createKnowledgeAuthority } from './knowledge-authority';
import { configuredServiceEvidence } from '../ai/configured-service-evidence';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';
import { resultDigest, type KnowledgeTask, type VerifiedKnowledge } from './knowledge-lifecycle';
const source: KnowledgeSource = { id: 'doc', businessId: 77, type: 'document', title: 'Synthetic', status: 'ready',
  content: 'Parking nearby.', createdAt: 'synthetic', updatedAt: 'synthetic', metadata: { segments: [{ text: 'Parking nearby.' }] } };
const service = { id: 'consultation', name: 'Consultation', price: 1200, currency: 'SEK',
  duration_minutes: 60, description: 'Synthetic consultation.', active: true };
const cancellationRow = { id: 77, allow_cancellation: true, cancellation_deadline_minutes: 120,
  cancellation_fee_enabled: true, cancellation_fee_amount: 270, cancellation_fee_currency: 'SEK' };
function fixture(duringEligibility?:()=>void) {
  let row: any = { conversation_key: 'canonical', knowledge_channel: 'whatsapp', knowledge_account: 'account', knowledge_sequence: 1 };
  let current = structuredClone(source); let eligible = true;
  let catalog: { id: number; services: unknown } | null = { id: 77, services: [service] };
  let policy = { ...cancellationRow };
  let prompt = { id: 77, custom_system_prompt: 'An assessment includes a written summary.' };
  let catalogError: Error | null = null;
  let generation = 8;
  let catalogReads = 0, documentReads = 0;
  const result = { protocol: 'evidence-first-v2' as const, independentlyVerified: true as const, completeRequiredFacts: true as const,
    text: 'Parking nearby.', sources: [{ id: 'doc', revision: knowledgeSourceRevision(source) }] };
  const task: KnowledgeTask = { id: 'task', turnId: 'turn', eventId: 'event', acceptedAt: Date.now(), expiresAt: Date.now() + 40000,
    input: { question: 'Parking?', language: 'en', history: [] }, state: 'VERIFIED', revision: 1, fence: 1, lease: null,
    runAttempts: 1, maxRunAttempts: 3, modelAttempts: 2, maxModelAttempts: 4, checkpoint: 'extraction', scope: { businessId: 77, conversationId: 'conversation', channel: 'whatsapp', providerAccount: 'account' },
    sequence: 1, result, resultDigest: resultDigest(result) };
  const db = { rpc: async (name: string, args: unknown) => {
    assert.equal(name, 'odin_mixed_authority_generation_v1');
    assert.deepEqual(args, { p_business: 77 });
    return { data: generation, error: null };
  }, from: (table: string) => {
    assert.ok(['odin_conversations','businesses'].includes(table));
    let policyRead = false, promptRead = false;
    const query = {
      select: (columns: string) => {
        if (table === 'businesses') {
          policyRead = columns.startsWith('id,allow_cancellation,');
          promptRead = columns === 'id,custom_system_prompt';
          if (!policyRead && !promptRead) assert.equal(columns, 'id,services');
        }
        return query;
      },
      eq: (name: string, value: unknown) => {
        if (table==='businesses') assert.deepEqual([name,value],['id',77]);
        return query;
      },
      maybeSingle: async () => {
        if (policyRead) return { data: policy, error: null };
        if (promptRead) return { data: prompt, error: null };
        if (table==='businesses') {
          catalogReads++;
          return { data: catalog, error: catalogError };
        }
        return { data: row, error: null };
      },
    };
    return query;
  } };
  const authority = createKnowledgeAuthority(db, { list: async id => { assert.equal(id, 77); documentReads++; return [current]; } },
    { canonicalConversationKey: async () => 'canonical', eligible: async () => {duringEligibility?.();return eligible;} });
  return { task, authority, setPrompt: (next: typeof prompt) => { prompt = next; }, setPolicy: (next: typeof policy) => { policy = next; }, advanceGeneration: () => { generation++; }, catalog: (entry: typeof catalog) => { catalog = entry; },
    failCatalog: () => { catalogError = Error('synthetic unavailable'); },
    reads: () => ({ catalogReads,documentReads }),
    change: (patch: Partial<KnowledgeSource>) => { current = { ...current, ...patch }; },
    revoke: () => { eligible = false; }, supersede: () => { row.knowledge_sequence++; }, rebind: () => { row.knowledge_account = 'other'; } };
}
test('stored verification flags require current exact source revision and provider/turn authority', async () => {
  const f = fixture(); assert.equal(await f.authority(f.task, 'finalize'), true); assert.equal(await f.authority(f.task, 'send'), true);
  f.change({ content: 'Changed evidence.' }); assert.equal(await f.authority(f.task, 'finalize'), false);
});
for (const patch of [{ status: 'disabled' as const }, { businessId: 88 }, { id: 'foreign' }]) test(`revoked/foreign source ${JSON.stringify(patch)} rejects publication`, async () => {
  const f = fixture(); f.change(patch); assert.equal(await f.authority(f.task, 'send'), false);
});
test('newer turn and rebound provider account reject stored verified result', async () => {
  const f = fixture(); f.supersede(); assert.equal(await f.authority(f.task, 'finalize'), false);
  const g = fixture(); g.rebind(); assert.equal(await g.authority(g.task, 'send'), false);
});
test('provider eligibility is checked anew for delivery, not taken from artifact flags', async () => {
  const f = fixture(); assert.equal(await f.authority(f.task, 'finalize'), true); f.revoke(); assert.equal(await f.authority(f.task, 'send'), false);
});
test('modified stored text with unchanged digest is rejected without source access granting authority', async () => {
  const f = fixture(); const modified = { ...f.task, result: { ...f.task.result!, text: 'Unsupported replacement' } };
  assert.equal(await f.authority(modified, 'send'), false);
});
test('revoked provider eligibility also prevents creation of a final outbound entry', async () => {
  const f = fixture(); f.revoke(); assert.equal(await f.authority(f.task, 'finalize'), false);
});

test('revocation while provider eligibility is pending is detected by a fresh source read',async()=>{
  const f=fixture(()=>f.change({status:'disabled'}));
  assert.equal(await f.authority(f.task,'send'),false);
});

const projected = configuredServiceEvidence(77, [service])!;
const catalogPin = {id:projected.sourceId,revision:projected.version};
function verifiedCatalog(task: KnowledgeTask, text: string, pins: readonly {id:string;revision:string}[] = [catalogPin]): KnowledgeTask {
  const result: VerifiedKnowledge = {protocol:'evidence-first-v2',independentlyVerified:true,completeRequiredFacts:true,text,sources:pins};
  return {...task,result,resultDigest:resultDigest(result)};
}

test('configured price, currency, duration and combined attributes validate unchanged catalog at both boundaries',async()=>{
  for (const [language,text] of [
    ['en','Consultation costs 1200 SEK.'], ['sv','En konsultation tar 60 minuter.'],
    ['de','Der Preis ist in SEK angegeben.'], ['es','La consulta cuesta 1200 SEK y dura 60 minutos.'],
    ['fa','هزینه مشاوره ۱۲۰۰ کرون است.'], ['ar','مدة الاستشارة ٦٠ دقيقة.'],
  ]) {
    const f=fixture();
    const t=verifiedCatalog({...f.task,input:{...f.task.input,language}},text);
    assert.equal(await f.authority(t,'finalize'),true);
    assert.equal(await f.authority(t,'send'),true);
    assert.deepEqual(f.reads(),{catalogReads:2,documentReads:0});
  }
});

test('both authenticated boundaries reject changed or missing configured evidence',async()=>{
  for (const entry of [
    {id:77,services:[{...service,price:1210}]},
    {id:77,services:[{...service,duration_minutes:30}]},
    {id:77,services:[{...service,currency:'EUR'}]},
    {id:77,services:[{...service,active:false}]},
    {id:77,services:[]},
    {id:77,services:null},
    {id:88,services:[service]},
    null,
  ]) {
    const f=fixture(), t=verifiedCatalog(f.task,'Consultation costs 1200 SEK.');
    f.catalog(entry);
    assert.equal(await f.authority(t,'finalize'),false);
    assert.equal(await f.authority(t,'send'),false);
  }
  const f=fixture();
  f.failCatalog();
  assert.equal(await f.authority(verifiedCatalog(f.task,'Consultation costs 1200 SEK.'),'send'),false);
});

test('catalog pins reject forged revisions, cross-tenant IDs and unsupported namespaces',async()=>{
  for (const id of ['configured-services:88','configured-services:077','configured-services:77:other','unknown:77']) {
    const f=fixture();
    assert.equal(await f.authority(verifiedCatalog(f.task,'Consultation costs 1200 SEK.',[{...catalogPin,id}]),'finalize'),false);
    assert.deepEqual(f.reads(),{catalogReads:0,documentReads:0});
  }
  for (const revision of ['', 'not-a-hash','0'.repeat(64)]) {
    const f=fixture(), result={...verifiedCatalog(f.task,'Consultation costs 1200 SEK.').result!,sources:[{...catalogPin,revision}]};
    // An empty revision is rejected by the persisted codec before any lookup.
    const resultDigestForTest = revision ? resultDigest(result as VerifiedKnowledge) : f.task.resultDigest;
    assert.equal(await f.authority({...f.task,result,resultDigest:resultDigestForTest},'send'),false);
  }
});

test('legacy catalog plus documentary evidence requires both authorities',async()=>{
  const f=fixture(), t=verifiedCatalog(f.task,'Consultation costs 1200 SEK. Parking nearby.',
    [catalogPin,{id:source.id,revision:knowledgeSourceRevision(source)}]);
  assert.equal(await f.authority(t,'finalize'),true);
  f.change({content:'Different parking policy.'});
  assert.equal(await f.authority(t,'send'),false);
});

test('a change during provider eligibility is detected by the new catalog read',async()=>{
  const f=fixture(()=>f.catalog({id:77,services:[{...service,price:1210}]}));
  assert.equal(await f.authority(verifiedCatalog(f.task,'Consultation costs 1200 SEK.'),'send'),false);
});

test('legacy catalog snapshot retains content semantics after edit and restore',async()=>{
  const f=fixture(), t=verifiedCatalog(f.task,'Consultation costs 1200 SEK.');
  f.catalog({id:77,services:[{...service,price:1210}]});
  assert.equal(await f.authority(t,'send'),false);
  f.catalog({id:77,services:[{...service}]});
  assert.equal(await f.authority(t,'send'),true);
});

test('unified results require the exact tenant corpus and generation both at finalization and send', async () => {
  const f = fixture();
  const task = verifiedCatalog(f.task, 'Consultation costs 1200 SEK.', [
    { id: CORPUS_PIN_ID, revision: snapshotRevision([{ id: source.id, revision: knowledgeSourceRevision(source) }]) },
    { id: AUTHORITY_GENERATION_PIN_ID, revision: '8' },
  ]);
  assert.equal(await f.authority(task, 'finalize'), true);
  assert.equal(await f.authority(task, 'send'), true);
  f.advanceGeneration();
  assert.equal(await f.authority(task, 'send'), false, 'a catalog edit and restore still changes generation');
  assert.equal(await f.authority(task, 'finalize'), false);

  const changed = fixture();
  changed.change({ status: 'processing' });
  assert.equal(await changed.authority(task, 'send'), false);
  assert.equal(await f.authority(verifiedCatalog(f.task, 'Unsupported.', [{ id: AUTHORITY_GENERATION_PIN_ID, revision: '9' }]), 'send'), false);
});

test('configured cancellation pins are tenant-bound and rechecked even when the catalog and corpus generation stays current', async () => {
  const baseline = cancellationPolicySnapshot(77, cancellationRow)!;
  const pins = [
    { id: CORPUS_PIN_ID, revision: snapshotRevision([{ id: source.id, revision: knowledgeSourceRevision(source) }]) },
    { id: AUTHORITY_GENERATION_PIN_ID, revision: '8' },
    { id: cancellationPolicySourceId(77), revision: baseline.revision },
  ];
  const f = fixture();
  const task = verifiedCatalog(f.task, 'The optional late cancellation fee is 270 SEK.', pins);
  assert.equal(await f.authority(task, 'finalize'), true);
  assert.equal(await f.authority(task, 'send'), true);
  f.setPolicy({ ...cancellationRow, cancellation_fee_amount: 340 });
  assert.equal(await f.authority(task, 'finalize'), false);
  assert.equal(await f.authority(task, 'send'), false);
  f.setPolicy({ ...cancellationRow, id: 91 });
  assert.equal(await f.authority(task, 'send'), false);
  const foreign = verifiedCatalog(f.task, 'Unsupported.', [...pins.slice(0, 2), { ...pins[2], id: cancellationPolicySourceId(91) }]);
  assert.equal(await f.authority(foreign, 'finalize'), false);
});

test('approved business facts require the exact tenant prompt revision through delivery', async () => {
  const f = fixture();
  const prompt = 'An assessment includes a written summary.';
  const pins = [
    { id: CORPUS_PIN_ID, revision: snapshotRevision([{ id: source.id, revision: knowledgeSourceRevision(source) }]) },
    { id: AUTHORITY_GENERATION_PIN_ID, revision: '8' },
    { id: BUSINESS_PROMPT_PIN_ID, revision: businessPromptRevision(prompt) },
  ];
  const task = verifiedCatalog(f.task, prompt, pins);
  assert.equal(await f.authority(task, 'finalize'), true);
  assert.equal(await f.authority(task, 'send'), true);
  f.setPrompt({ id: 91, custom_system_prompt: prompt });
  assert.equal(await f.authority(task, 'finalize'), false);
  f.setPrompt({ id: 77, custom_system_prompt: 'A written summary is optional.' });
  assert.equal(await f.authority(task, 'send'), false);
  const unbound = verifiedCatalog(f.task, prompt, pins.filter(pin => pin.id !== AUTHORITY_GENERATION_PIN_ID));
  assert.equal(await f.authority(unbound, 'finalize'), false);
});
