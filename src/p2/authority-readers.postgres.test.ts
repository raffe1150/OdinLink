import { messengerPageToken } from '../../tests/fixtures/messenger-page-token';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { readStoredKnowledgeResult, envelopeDigest, configuredInputRevision, configuredResultBytes, configuredResultProtocol, inventoryRevision, obligationIdentity, pinKey, type ConfiguredPin, type ConfiguredResult } from './configured-result-envelope';
import { coverageRow } from '../../tests/architecture/configured-result-envelope';
import { captureVerified, type KnowledgeScope, type KnowledgeTask, resultDigest, safeUnavailableKnowledge } from './knowledge-lifecycle';
import { NativeKnowledgeRuntime } from './native-knowledge-runtime';
import { createKnowledgeAuthority } from './knowledge-authority';
import { configuredServiceEvidence } from '../ai/configured-service-evidence';
import { deliverKnowledge, KnowledgeRunner } from './knowledge-runner';
import { configureDurablePublicationScope } from './durable-publication-scope';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';

const file = (path: string) => readFileSync(path, 'utf8');
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const json = (value: unknown) => literal(JSON.stringify(value)) + '::jsonb';
const migrations = 'supabase/migrations/';
const finalizationPackage = 'docs/designs/verified-finalization-outcome-v1/';
const candidate = file(migrations + '20261202191534_odin_authority_readers.sql');
const baseline = file('tests/security/production-shaped-fixture.sql')
  .replace(/^CREATE TABLE public\.(?:knowledge_sources|knowledge_chunks|channel_connections|channel_authorization_sessions)\s*\(.*;$/gmu, '');
const service = { id: 'consultation', name: 'Video Consultation', active: true, aliases: ['Online Visit'],
  currency: 'SEK', price: 700, durationMinutes: 45 };
const actor = '22222222-2222-4222-8222-222222222222';
const moneyFingerprint = "SELECT md5(prosrc) FROM pg_proc WHERE oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure;";

function setup() {
  const pg = new DisposableNativeKnowledgeDatabase(baseline);
  try {
    pg.sql(`CREATE SCHEMA storage; CREATE SCHEMA extensions;
      CREATE TABLE storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
      ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
      GRANT USAGE ON SCHEMA storage TO anon,authenticated,service_role;
      GRANT USAGE ON SCHEMA extensions TO service_role;
      GRANT ALL ON storage.objects TO service_role;
      UPDATE public.businesses SET services=${json([service])} WHERE id=3;`);
    for (const name of [
      '20261005095355_harden_business_membership_integrity.sql',
      '20261005111029_prepare_businesses_backend_only_rls.sql',
      '20260922160109_create_channel_connections.sql',
      '20260908212500_create_tenant_safe_knowledge_sources.sql','20260908220200_harden_knowledge_sources_grants.sql',
      '20260926111502_create_tenant_safe_knowledge_chunks.sql','20260926111832_harden_knowledge_chunks_performance.sql',
      '20260926112328_improve_knowledge_search_relevance.sql','20260926112616_improve_knowledge_search_language_relevance.sql',
      '20260926224355_add_semantic_knowledge_embeddings.sql','20260926225209_extend_replace_knowledge_chunks_for_embeddings.sql',
      '20260927000939_add_guarded_knowledge_embedding_backfill.sql','20261013082149_business_knowledge_documents.sql',
      '20261024145329_durable_knowledge_source_index_coordination.sql','20261024161901_persistent_knowledge_search_snapshot.sql',
      '20261105202430_durable_hierarchical_knowledge_index_v1.sql','20261111231315_create_owner_answer_approvals.sql',
    ]) pg.sql(file(migrations + name));
    // Bare initdb lacks Supabase's base service_role grants. Reproduce the
    // privileges required by the existing invoker RPCs and table writer.
    pg.sql(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.knowledge_sources, public.knowledge_chunks TO service_role;`);
    pg.sql(file('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql'));
    for (const path of [
      migrations+'20261029070636_durable_ai_monetary_owner.sql',migrations+'20261029082649_controlled_knowledge_trial_safeguards.sql',
      migrations+'20261112123601_knowledge_re_extraction_stage.sql',
      'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql',
      'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql',
      'docs/designs/publication-v2-tenant-general-migration-package/publication-v2-tenant-general-v1.sql',
    ]) {
      pg.sql(file(path));
    }
    assert.equal(pg.sql(moneyFingerprint), '0a3fdc69c18452b1795ac68b80393141');
    return pg;
  } catch (error) {
    pg.close();
    throw error;
  }
}
function revisions(pg: DisposableNativeKnowledgeDatabase, id = 3) {
  return JSON.parse(pg.sql(`SELECT row_to_json(r) FROM odin_authority.tenant_revision r WHERE business_id=${id};`)) as
    { catalog_generation: number; document_generation: number; authority_epoch: number; active: boolean };
}
const asService = 'SET ROLE service_role; ';
const catalog = (price: number, version: number) => asService + `SELECT CASE
  WHEN public.odin_save_service_catalog_v1(3,${version},${json({services:[{...service,price}]})}) THEN ${version+1} END;`;
const gate = (open: boolean) => `UPDATE odin_authority.service_catalog_gate SET writes_open=${open} WHERE singleton;`;
async function blocked(pg: DisposableNativeKnowledgeDatabase, name: string) {
  for (let i=0;i<60;i++) {
    if (pg.sql(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE application_name=${literal(name)} AND cardinality(pg_blocking_pids(pid))>0);`)==='t') return;
    await pause(15);
  }
  assert.fail('Expected a two-session PostgreSQL lock wait: '+name);
}
function command(task: KnowledgeTask, action: string, args: object={}, role=asService) {
  const s=task.scope;
  return role+`SELECT public.odin_transition_knowledge_v2(${s.businessId},${literal(s.conversationId)},${literal(task.id)},
    ${literal(s.channel)},${literal(s.providerAccount)},${literal(action)},${json(args)});`;
}
function replyReceipt(task: KnowledgeTask, phase: string) {
  const s=task.scope;
  return { allowed:true, businessId:s.businessId, conversationId:s.conversationId, channel:s.channel, account:s.providerAccount,
    taskId:task.id, turnId:task.turnId, sequence:task.sequence, resultDigest:task.resultDigest, phase, checkedAt:new Date().toISOString() };
}

test('reader-first migration over the actual checked-in lifecycle, Knowledge and money SQL', async t=>{
  const pg=setup();
  t.after(()=>{pg.close();configureDurablePublicationScope();});
  pg.sql(`INSERT INTO ai_money.operators(account_id,owner_id,approval_ref,provider_account_ref,rates_version,billing_profile,
    valid_until,monthly_nano_usd,emergency_nano_usd,request_nano_usd,turn_nano_usd,warning_bps)
    VALUES('fixture-account','fixture-owner','fixture-approval','proj_fixture_authority','openai-sol-standard-30m-2026-10-28',
      'openai-standard-nonregional-30m-v1',now()+interval '1 day',1000000,10000,100,200,8000);
    INSERT INTO ai_money.periods VALUES('fixture-account','local-period',now()-interval '1 day',now()+interval '1 day');
    INSERT INTO ai_money.reservations(account_id,business_id,period_id,request_key,turn_id,stage,reservation_key,request_sha,
      model,quote,entitlement_snapshot,maximum_nano_usd,state)
    VALUES('fixture-account',3,'local-period','historical-request','historical-turn','verification','old-key','old-sha',
      'gpt-6.1-sol','{}','{}',100,'unknown');`);
  const priorMoney=pg.sql('SELECT md5(coalesce(string_agg(r::text,\'|\' ORDER BY r::text),\'\')) FROM ai_money.reservations r;');
  const pendingOld=await pg.holdTransaction(asService+"UPDATE public.businesses SET services=services WHERE id=3;",'COMMIT');
  const installing=pg.sqlAsync(candidate,'odin_cutover_install');
  try { await blocked(pg,'odin_cutover_install'); } finally { await pendingOld(); }
  await installing;
  const legacyWrite=asService+`UPDATE public.businesses SET services=${json([{name:service.name,price:825}])},
    industry='must remain atomic' WHERE id=3;`;
  assert.throws(()=>pg.sql(legacyWrite),/temporarily paused/u);
  assert.throws(()=>pg.sql(catalog(755,1)),/temporarily paused/u);
  assert.equal(pg.sql(asService+"UPDATE public.businesses SET industry='unrelated',services=services WHERE id=3 RETURNING industry;"),'unrelated');
  assert.equal(pg.sql("SELECT has_function_privilege('authenticated','public.odin_save_service_catalog_v1(bigint,bigint,jsonb)','execute');"),'f');
  assert.equal(pg.sql("SELECT has_table_privilege('service_role','public.knowledge_sources','TRUNCATE');"),'f');
  assert.throws(()=>pg.sql(asService+'TRUNCATE public.knowledge_sources CASCADE;'),/permission denied/u);
  // A failed deploy leaves the gate closed independently of the app.
  assert.throws(()=>pg.sql(legacyWrite),/temporarily paused/u);
  pg.sql(gate(true));
  assert.throws(()=>pg.sql(legacyWrite),/require the current settings API/u);
  assert.deepEqual(revisions(pg),{business_id:3,catalog_generation:1,document_generation:1,authority_epoch:1,active:true});
  assert.equal(pg.sql(moneyFingerprint),'0a3fdc69c18452b1795ac68b80393141');
  assert.equal(pg.sql("SELECT has_schema_privilege('authenticated','odin_authority','USAGE'),has_table_privilege('service_role','odin_authority.tenant_revision','UPDATE'),has_function_privilege('anon','public.odin_configured_result_current_v1(bigint,uuid,uuid,text,text,text,boolean)','EXECUTE');"),'f|f|f');
  assert.equal(pg.sql(asService+"UPDATE public.businesses SET industry='fixture' WHERE id=3 RETURNING authority_catalog_generation;"),'1');
  const release=await pg.holdTransaction(catalog(755,1),'COMMIT');
  const pending=pg.sqlAsync(catalog(789,1),'odin_readers_settings_waiter');
  try { await blocked(pg,'odin_readers_settings_waiter'); } finally { await release(); }
  assert.equal(await pending,'');
  assert.equal(revisions(pg).authority_epoch,2);
  assert.equal(pg.sql(catalog(700,2)),'3');
  const inFlight=await pg.holdTransaction(catalog(756,3),'COMMIT');
  const closing=pg.sqlAsync(gate(false),'odin_cutover_pause');
  try { await blocked(pg,'odin_cutover_pause'); } finally { await inFlight(); }
  await closing;
  assert.equal(revisions(pg).catalog_generation,4);
  assert.throws(()=>pg.sql(catalog(700,4)),/temporarily paused/u);
  pg.sql(gate(true));
  assert.equal(pg.sql(catalog(700,4)),'5');
  assert.equal(pg.sql("SELECT services->0->>'id',services->0->'aliases' FROM public.businesses WHERE id=3;"),'consultation|["Online Visit"]');

  const sourceId=randomUUID();
  pg.sql(asService+`SELECT public.create_knowledge_document(3,${literal(sourceId)},'parking.txt','text/plain','txt',19,repeat('a',64),${literal(actor)});`);
  const created=revisions(pg);
  pg.sql(asService+`SELECT public.transition_knowledge_document(3,${literal(sourceId)},'uploaded');`);
  assert.equal(revisions(pg).authority_epoch,created.authority_epoch);
  const leased=JSON.parse(pg.sql(asService+`SELECT public.transition_knowledge_document(3,${literal(sourceId)},'claim');`)).lease_token;
  pg.sql(asService+`SELECT public.transition_knowledge_document(3,${literal(sourceId)},'finish',${literal(leased)},'Parking is nearby.',
    '[{"chunk_index":0,"content":"Parking is nearby."}]','{}');`);
  assert.equal(revisions(pg).document_generation,created.document_generation+2);
  const sourceSql=`SELECT jsonb_build_object('id',id,'businessId',business_id,'title',title,'type',type,'status',status,'content',content,
    'createdAt',created_at,'updatedAt',updated_at,'metadata',metadata) FROM public.knowledge_sources WHERE id=${literal(sourceId)};`;
  const source:KnowledgeSource=JSON.parse(pg.sql(sourceSql));
  const pin={id:sourceId,revision:knowledgeSourceRevision(source)};
  const key=(scope:KnowledgeScope)=>'synthetic-'+scope.conversationId;
  const authority=createKnowledgeAuthority(pg.db,{list:async()=>[JSON.parse(pg.sql(sourceSql))]},
    {canonicalConversationKey:async task=>key(task.scope),eligible:async()=>true});
  const repo=new SupabaseOrderedKnowledgeRepository(pg.db,async scope=>key(scope),authority,true);
  let increment=0;
  async function running(scope?: KnowledgeScope) {
    const s=scope??{ businessId:3,channel:'telegram',conversationId:randomUUID(),providerAccount:'123' };
    if (!scope) pg.sql(`INSERT INTO public.odin_conversations(id,business_id,conversation_key) values(${literal(s.conversationId)},3,${literal(key(s))});`);
    const order={atMs:Math.floor((Date.now()-4000)/1000)*1000,sequence:++increment}, owner=randomUUID(), event=randomUUID();
    await repo.intake(s,event,order,'begin',owner,'price and parking',undefined,75000,4);
    await repo.intake(s,event,order,'prepare',owner,'',{question:'How much does Video Consultation cost? Where can I park?',language:'en',history:[]});
    const attached=await repo.intake(s,event,order,'reconcile',owner);
    const task=await repo.claim(s,attached.result.acceptance!.task!.id,'worker',15000);
    assert.ok(task);
    return { task, token:{taskId:task.id,owner:'worker',fence:task.fence}, order, admission:attached.result };
  }
  function storedResult(task:KnowledgeTask) {
    const result={ protocol:configuredResultProtocol,text:'Video Consultation costs 700 SEK. Parking is nearby.',
      independentlyVerified:true,completeRequiredFacts:true,binding:{scope:task.scope,eventId:task.eventId,turnId:task.turnId,sequence:task.sequence},
      configured:{businessId:3,serviceId:service.id,scope:'current_tenant_catalog',attribute:'price',value:700,currency:'SEK',
        revision:'a'.repeat(64),catalogRevision:'b'.repeat(64)}, sources:[pin],
      inventory:{revision:inventoryRevision([pin]),catalogRevision:'b'.repeat(64),generation:revisions(pg).authority_epoch},
      coverage:[coverageRow({subject:service.id,attribute:'price',scope:'current_tenant_catalog',qualifiers:['currency'],authority:'configured'},[service.id]),
        coverageRow({subject:'parking',attribute:'location',scope:'studio visit',qualifiers:[],authority:'documentary'},[pin.id])] };
    return readStoredKnowledgeResult(result);
  }
  async function insertFixture(task:KnowledgeTask) {
    const result=storedResult(task);
    const digest=envelopeDigest(result);
    // Test-only fixture injection by the cluster owner. The deployed verified
    // RPC and TypeScript writer still refuse to create typed rows.
    pg.sql(`UPDATE public.odin_tasks SET knowledge_result=${json(result)},knowledge_result_digest=${literal(digest)},
       knowledge_state='VERIFIED' WHERE id=${literal(task.id)};`);
    const read=await repo.get(task.scope,task.id);
    assert.ok(read);
    assert.deepEqual(read.result,result);
    return read;
  }

  const legacy=await running();
  const unavailable=safeUnavailableKnowledge('en');
  assert.equal(await repo.verified(legacy.task.scope,legacy.token,unavailable),true);
  assert.equal((await repo.get(legacy.task.scope,legacy.task.id))?.resultDigest,resultDigest(unavailable));
  assert.ok(await repo.finalize(legacy.task.scope,legacy.token));

  const catalogEvidence = configuredServiceEvidence(3, [service]);
  assert.ok(catalogEvidence);
  const verifiedPrice = captureVerified({
    protocol: 'evidence-first-v2',
    text: 'Video Consultation costs 700 SEK.',
    independentlyVerified: true,
    completeRequiredFacts: true,
    sources: [{ id: catalogEvidence.sourceId, revision: catalogEvidence.version }],
  });
  const providerTexts: string[] = [];
  const transport: Parameters<typeof deliverKnowledge>[1] = {
    authorize: authority,
    resolve: async task => ({ ...task.scope, taskId: task.id, recipient: 'local-recipient' }),
    eligible: async () => true,
    send: async (_target, reply) => {
      providerTexts.push(reply);
      return { kind: 'API_ACCEPTED', providerMessageId: randomUUID() };
    },
  };
  const currentPrice = await running();
  assert.equal(await repo.verified(currentPrice.task.scope, currentPrice.token, verifiedPrice), true);
  const currentDelivery = await repo.finalize(currentPrice.task.scope, currentPrice.token);
  assert.ok(currentDelivery);
  assert.equal(currentDelivery.text, verifiedPrice.text);
  assert.equal((await repo.get(currentPrice.task.scope, currentPrice.task.id))?.resultDigest, resultDigest(verifiedPrice));
  assert.equal((await deliverKnowledge(repo, transport, currentPrice.task.scope, currentPrice.task.id, currentDelivery.id, 'sender'))?.settled, true);
  assert.equal(await deliverKnowledge(repo, transport, currentPrice.task.scope, currentPrice.task.id, currentDelivery.id, 'duplicate'), null);
  assert.deepEqual(providerTexts, [verifiedPrice.text]);

  const racedPrice = await running();
  assert.equal(await repo.verified(racedPrice.task.scope, racedPrice.token, verifiedPrice), true);
  const releasePriceWrite = await pg.holdTransaction(catalog(709, revisions(pg).catalog_generation), 'COMMIT');
  let committedPriceWrite: Promise<void> | undefined;
  const commitPriceWrite = () => committedPriceWrite ??= releasePriceWrite();
  const racingRepo = new SupabaseOrderedKnowledgeRepository(pg.db, async scope => key(scope), async (task, phase) => {
    const allowed = await authority(task, phase);
    if (task.id === racedPrice.task.id && phase === 'finalize' && task.result?.protocol === 'evidence-first-v2') {
      await commitPriceWrite();
      assert.equal(allowed, true);
    }
    return allowed;
  }, true);
  let racedDelivery;
  try {
    racedDelivery = await racingRepo.finalize(racedPrice.task.scope, racedPrice.token);
  } finally {
    await commitPriceWrite();
  }
  // The legacy receipt is not an atomic catalog check. Delivery must recheck.
  assert.ok(racedDelivery);
  assert.equal(racedDelivery.text, verifiedPrice.text);
  const stalePrice = await running();
  assert.equal(await repo.verified(stalePrice.task.scope, stalePrice.token, verifiedPrice), true);
  assert.equal((await repo.finalize(stalePrice.task.scope, stalePrice.token))?.text, unavailable.text);
  assert.equal((await deliverKnowledge(repo, transport, racedPrice.task.scope, racedPrice.task.id, racedDelivery.id, 'sender'))?.settled, true);
  assert.deepEqual(providerTexts, [verifiedPrice.text, unavailable.text]);
  assert.deepEqual(JSON.parse(pg.sql(`SELECT knowledge_withdrawn_result FROM public.odin_tasks WHERE id=${literal(racedPrice.task.id)};`)),
    {result:verifiedPrice,digest:resultDigest(verifiedPrice)});
  pg.sql(catalog(700, revisions(pg).catalog_generation));
  assert.equal((await repo.get(racedPrice.task.scope, racedPrice.task.id))?.resultDigest, resultDigest(unavailable));
  assert.equal(await deliverKnowledge(repo, transport, racedPrice.task.scope, racedPrice.task.id, racedDelivery.id, 'duplicate'), null);

  const typed=await running();
  await assert.rejects(repo.verified(typed.task.scope,typed.token,storedResult(typed.task) as never),/knowledge_unverified_result/u);
  assert.throws(()=>pg.sql(command(typed.task,'verified',{...typed.token,result:storedResult(typed.task),resultReaderVersion:1})),/knowledge_result_fields/u);
  const old=await insertFixture(typed.task);
  assert.throws(()=>captureVerified(old.result as never),/knowledge_unverified_result/u);
  assert.equal(pg.sql(command(old,'finalize',{...typed.token,authority:replyReceipt(old,'finalize')})),'');
  const final=await repo.finalize(old.scope,typed.token); assert.ok(final);
  assert.equal(final.text,old.result!.text);
  assert.equal(JSON.parse(pg.sql(asService+"SELECT public.odin_discover_knowledge_v2('delivery',100);"))
    .some((row:{deliveryId:string})=>row.deliveryId===final.id),false);
  assert.equal((await repo.discoverDeliveries()).some(row=>row.deliveryId===final.id),true);

  const rawClaim={owner:'sender',leaseMs:15000,deliveryId:final.id,resultReaderVersion:1,authority:replyReceipt(old,'send')};
  const sourceLock=await pg.holdTransaction(asService+
    `UPDATE public.knowledge_sources SET content='Parking changed.' WHERE id=${literal(sourceId)};
      SET CONSTRAINTS public.z_odin_document_revision IMMEDIATE;`,'COMMIT');
  // The actual lifecycle RPC has a 50 ms lock timeout. Keep the writer
  // transaction open until the refusal, independent of host scheduling.
  try {
    await assert.rejects(pg.sqlAsync(command(old,'claim_delivery',rawClaim),'odin_readers_claim_waiter'),/lock timeout/u);
  } finally { await sourceLock(); }
  assert.equal(pg.sql(command(old,'claim_delivery',rawClaim)),'');
  assert.equal(await repo.claimDelivery(old.scope,final.id,'sender',15000),null);
  const withdrawn=await repo.withdrawFinal(old.scope,old.id,final.id); assert.ok(withdrawn);
  assert.equal(withdrawn.result?.text,unavailable.text);
  assert.equal(pg.sql(`SELECT artifact->>'text' FROM public.odin_outbox WHERE id=${literal(final.id)};`),unavailable.text);
  assert.deepEqual(JSON.parse(pg.sql(`SELECT knowledge_withdrawn_result FROM public.odin_tasks WHERE id=${literal(old.id)};`)),
    {result:old.result,digest:old.resultDigest});
  pg.sql(asService+`UPDATE public.knowledge_sources SET content='Parking is nearby.' WHERE id=${literal(sourceId)};`);

  const staleFinal=await running();
  const stale=await insertFixture(staleFinal.task);
  const held=await pg.holdTransaction(catalog(760,revisions(pg).catalog_generation),'COMMIT');
  const staleFinish=command(stale,'finalize',{...staleFinal.token,resultReaderVersion:1,authority:replyReceipt(stale,'finalize')});
  try {
    await assert.rejects(pg.sqlAsync(staleFinish,'odin_readers_finalize_waiter'),/lock timeout/u);
  } finally { await held(); }
  assert.equal(pg.sql(staleFinish),'');
  assert.equal(pg.sql(catalog(700,revisions(pg).catalog_generation)),String(revisions(pg).catalog_generation));
  const recovered=await repo.finalize(stale.scope,staleFinal.token); assert.ok(recovered);
  assert.equal(recovered.text,unavailable.text,'an edit and restore remains stale');

  const native=await running();
  const ready=await insertFixture(native.task);
  const outgoing=await repo.finalize(ready.scope,native.token); assert.ok(outgoing);
  assert.equal(outgoing.text,ready.result!.text);
  const claim={...rawClaim,deliveryId:outgoing.id,authority:replyReceipt(ready,'send')};
  const holder=await pg.holdTransaction(command(ready,'claim_delivery',claim),'COMMIT');
  const second=command(ready,'claim_delivery',{...claim,owner:'second'});
  try {
    await assert.rejects(pg.sqlAsync(second,'odin_readers_second_claim'),/lock timeout/u);
  } finally { await holder(); }
  assert.equal(pg.sql(second),'');
  const sendToken={deliveryId:outgoing.id,owner:'sender',fence:1};
  assert.equal(await repo.consumeConfiguredDispatch({...ready.scope,businessId:2},sendToken,ready.id,ready.resultDigest!),false);
  assert.equal(await repo.settleDelivery(ready.scope,sendToken,{kind:'API_ACCEPTED',providerMessageId:'not-dispatched'}),false);
  assert.equal(await repo.consumeConfiguredDispatch(ready.scope,sendToken,ready.id,ready.resultDigest!),true);
  assert.equal(await repo.consumeConfiguredDispatch(ready.scope,sendToken,ready.id,ready.resultDigest!),false);
  assert.throws(()=>pg.sql(asService+`UPDATE public.odin_outbox SET knowledge_configured_dispatch_fence=NULL
    WHERE id=${literal(outgoing.id)};`),/odin_configured_dispatch_fence_immutable/u);
  pg.sql(catalog(805,revisions(pg).catalog_generation));
  assert.equal(await repo.settleDelivery(ready.scope,sendToken,{kind:'AMBIGUOUS'}),true);
  assert.equal(await repo.claimDelivery(ready.scope,outgoing.id,'sender',15000),null);
  assert.equal(await repo.settleDelivery(ready.scope,{...sendToken,owner:'other'},{kind:'API_ACCEPTED',providerMessageId:'late'}),false);
  assert.equal(await repo.settleDelivery(ready.scope,sendToken,{kind:'API_ACCEPTED',providerMessageId:'late'}),true);
  assert.equal(await repo.settleDelivery(ready.scope,sendToken,{kind:'API_ACCEPTED',providerMessageId:'late'}),true);
  assert.equal(pg.sql(`SELECT attempt_count FROM public.odin_outbox WHERE id=${literal(outgoing.id)};`),'1');
  assert.equal(pg.sql('SELECT md5(coalesce(string_agg(r::text,\'|\' ORDER BY r::text),\'\')) FROM ai_money.reservations r;'),priorMoney);
  assert.equal(pg.sql("SELECT state FROM ai_money.reservations WHERE reservation_key='old-key';"),'unknown');

  // Use the real native history reader. Its constructor starts no worker and
  // a fetcher assertion prevents any accidental call.
  pg.sql(catalog(700,revisions(pg).catalog_generation));
  const history=await running();
  const prior=await insertFixture(history.task);
  const sent=await repo.finalize(prior.scope,history.token); assert.ok(sent);
  const claimHistory=await repo.claimDelivery(prior.scope,sent.id,'history-sender',15000); assert.ok(claimHistory);
  const historyToken={deliveryId:sent.id,owner:'history-sender',fence:claimHistory.fence};
  assert.ok(await repo.consumeConfiguredDispatch(prior.scope,historyToken,prior.id,prior.resultDigest!));
  assert.ok(await repo.settleDelivery(prior.scope,historyToken,{kind:'API_ACCEPTED',providerMessageId:'history-receipt'}));
  const next=await running(prior.scope);
  const runtime=new NativeKnowledgeRuntime({db:pg.db,secret:'synthetic-local-authority-secret-2026',
    controls:()=>({admission:false,processing:false,delivery:false,executionMs:20000}),
    execute:async()=>assert.fail('no model execution'),fetcher:async()=>assert.fail('no native request')});
  const nativeAdmission={scope:next.task.scope,eventId:next.task.eventId,order:next.order,result:next.admission};
  assert.deepEqual(await runtime.history(nativeAdmission,[]),[
    {role:'user',content:prior.input.question},{role:'assistant',content:prior.result!.text},
  ]);
  pg.sql(catalog(899,revisions(pg).catalog_generation));
  assert.deepEqual(await runtime.history(nativeAdmission,[{role:'assistant',content:prior.result!.text}]),[]);

  const first=randomUUID(), secondSource=randomUUID();
  pg.sql(asService+`INSERT INTO public.knowledge_sources(id,business_id,type,title,status,content)
    VALUES(${literal(first)},2,'text','First source','ready','First'),
      (${literal(secondSource)},3,'text','Second source','ready','Second');`);
  const two=revisions(pg,2), three=revisions(pg,3);
  assert.throws(()=>pg.sql(asService+`UPDATE public.knowledge_sources SET business_id=3
    WHERE business_id=2 AND id=${literal(first)};`),/foreign key constraint/u);
  assert.deepEqual(revisions(pg,2),two);
  assert.deepEqual(revisions(pg,3),three);
  // This owner-only maintenance fixture clears the dependent synthetic hint
  // row first. The ordinary service API still cannot move an indexed source.
  const ownerMove=(source:string,from:number,to:number)=>`
    SELECT id FROM public.knowledge_sources WHERE business_id=${from} AND id=${literal(source)} FOR UPDATE;
    DELETE FROM public.knowledge_hint_source_epochs WHERE business_id=${from} AND source_id=${literal(source)};
    UPDATE public.knowledge_sources SET business_id=${to} WHERE business_id=${from} AND id=${literal(source)}
      RETURNING business_id;`;
  const move=await pg.holdTransaction(ownerMove(first,2,3)+'SET CONSTRAINTS public.z_odin_document_revision IMMEDIATE;','COMMIT');
  const opposite=pg.sqlAsync('BEGIN; '+ownerMove(secondSource,3,2)+'COMMIT;','odin_readers_move_waiter');
  try { await blocked(pg,'odin_readers_move_waiter'); } finally { await move(); }
  assert.equal((await opposite).split('\n').at(-1),'2');
  assert.equal(revisions(pg,2).document_generation,two.document_generation+2);
  assert.equal(revisions(pg,3).document_generation,three.document_generation+2);
  assert.equal(pg.sql('SELECT deadlocks FROM pg_stat_database WHERE datname=current_database();'),'0');

  const newTenant=998, removable=randomUUID();
  pg.sql(asService+`INSERT INTO public.businesses(id,business_name,authority_catalog_generation)
    VALUES(${newTenant},'Synthetic revision tenant',99);`);
  assert.equal(revisions(pg,newTenant).catalog_generation,1);
  pg.sql(asService+`INSERT INTO public.knowledge_sources(id,business_id,type,title,status,content)
    VALUES(${literal(removable)},${newTenant},'text','Removable source','ready','Text');`);
  assert.equal(revisions(pg,newTenant).document_generation,2);
  pg.sql(asService+`DELETE FROM public.knowledge_sources WHERE business_id=${newTenant} AND id=${literal(removable)};`);
  assert.equal(revisions(pg,newTenant).document_generation,3);
  pg.sql(asService+`SELECT public.delete_business_with_memberships(${newTenant});`);
  const tombstone=revisions(pg,newTenant);
  assert.equal(tombstone.active,false);
  pg.sql(asService+`INSERT INTO public.businesses(id,business_name) VALUES(${newTenant},'Synthetic replacement');`);
  const recreated=revisions(pg,newTenant);
  assert.ok(recreated.authority_epoch>tombstone.authority_epoch);
  assert.equal(recreated.catalog_generation,2);
  // Exercise the new migrated acceptance path using the same real repository,
  // tasks and money schema. All rows and the candidate reply are synthetic.
  const producer = file(migrations+'20261203090000_odin_mixed_reference_producer.sql');
  pg.sql(producer);
  assert.equal(pg.sql("SELECT has_function_privilege('authenticated','public.odin_mixed_authority_generation_v1(bigint)','execute');"),'f');
  assert.equal(pg.sql(asService+'SELECT public.odin_mixed_authority_generation_v1(3);'),String(revisions(pg).authority_epoch));
  assert.equal(pg.sql('BEGIN; ALTER TABLE public.knowledge_sources DISABLE TRIGGER z_odin_document_revision; '+
    asService+'SELECT public.odin_mixed_authority_generation_v1(3); ROLLBACK;'),'');

  pg.sql(asService+`DELETE FROM public.knowledge_sources WHERE business_id=3 AND id<>${literal(sourceId)};`);
  pg.sql(catalog(700,revisions(pg).catalog_generation));
  const livePin = {id:sourceId,revision:knowledgeSourceRevision(JSON.parse(pg.sql(sourceSql)))};
  async function forAcceptance() {
    const row = await running();
    assert.equal(await repo.reserveModelAttempt(row.task.scope,row.token),true);
    assert.equal(await repo.reserveModelAttempt(row.task.scope,row.token),true);
    return row;
  }
  function mixedResult(task:KnowledgeTask): ConfiguredResult & {configured: readonly ConfiguredPin[]} {
    const shared = {businessId:3,serviceId:service.id,scope:'current_tenant_catalog' as const,
      revision:'a'.repeat(64),catalogRevision:'b'.repeat(64)};
    return {protocol:configuredResultProtocol,text:'Video Consultation costs 700 SEK, and lasts 45 minutes. Parking is nearby.',
      independentlyVerified:true,completeRequiredFacts:true,binding:{
        scope:task.scope,eventId:task.eventId,turnId:task.turnId,sequence:task.sequence,inputRevision:configuredInputRevision(task.input),
      },
      configured:[{...shared,attribute:'price',value:700,currency:'SEK'},{...shared,attribute:'duration',value:service.durationMinutes,unit:'minutes'}],
      sources:[livePin],inventory:{revision:inventoryRevision([livePin]),catalogRevision:shared.catalogRevision,generation:revisions(pg).authority_epoch},
      coverage:[
        {identity:obligationIdentity({subject:service.id,attribute:'price',scope:shared.scope,qualifiers:['currency'],authority:'configured'}),
         pins:[pinKey(service.id+':price','configured')],state:'verified',reason:'none'},
        {identity:obligationIdentity({subject:service.id,attribute:'duration',scope:shared.scope,qualifiers:['minutes'],authority:'configured'}),
         pins:[pinKey(service.id+':duration','configured')],state:'verified',reason:'none'},
        {identity:obligationIdentity({subject:'Parking',attribute:'location',scope:'visit',qualifiers:[],authority:'documentary'}),
         pins:[pinKey(livePin.id,'documentary')],state:'verified',reason:'none'},
      ]};
  }
  const fingerprintQuery = file(finalizationPackage+'capture-fingerprints.sql');
  const fingerprintSelect = fingerprintQuery.slice(fingerprintQuery.indexOf('with expected('), fingerprintQuery.lastIndexOf('rollback;')).trim().replace(/;$/u,'');
  const fingerprints = () => JSON.parse(pg.sql(`SELECT jsonb_agg(q ORDER BY q.signature) FROM (${fingerprintSelect}) q;`));
  const baselineFunctions = fingerprints();
  pg.sql(file(finalizationPackage+'forward.sql'));
  const publishedFunctions = fingerprints();
  const functionMetadata = (rows: ReturnType<typeof fingerprints>) =>
    rows.map(({definition, definition_sha256, body_sha256, ...metadata}: Record<string, unknown>)=>metadata);
  assert.deepEqual(functionMetadata(publishedFunctions),functionMetadata(baselineFunctions));
  assert.ok(publishedFunctions.every((row: {service_role_execute:boolean; anon_execute:boolean; authenticated_execute:boolean})=>
    row.service_role_execute && !row.anon_execute && !row.authenticated_execute));
  const fresh = await forAcceptance();
  const mixed = mixedResult(fresh.task);
  const bytes = configuredResultBytes(mixed);
  const accept = (r:ConfiguredResult, payload = configuredResultBytes(r))=>command(fresh.task,'verified',{
    ...fresh.token,result:r,configuredResultBytes:payload,resultReaderVersion:1,
  });
  assert.equal(pg.sql(accept(mixed,bytes.replace('700 SEK','701 SEK'))),'');
  assert.equal(pg.sql(accept({...mixed,binding:{...mixed.binding,inputRevision:'0'.repeat(64)}})),'');
  assert.equal(pg.sql(accept({...mixed,binding:{...mixed.binding,eventId:'other-event'}})),'');
  const duration = mixed.configured[1];
  assert.equal(pg.sql(accept({...mixed,configured:[mixed.configured[0],{...duration,value:55}]})),'');
  assert.equal(await repo.verified(fresh.task.scope,fresh.token,mixed),true);
  assert.equal(await repo.verified(fresh.task.scope,fresh.token,mixed),false);
  assert.equal((await repo.get(fresh.task.scope,fresh.task.id))?.resultDigest,envelopeDigest(mixed));
  const configuredTask=(await repo.get(fresh.task.scope,fresh.task.id))!;
  const finalizeCommand=(task:KnowledgeTask,token:typeof fresh.token, action:string,allowed=true)=>
    command(task,action,{...token,resultReaderVersion:1,
      authority:{...replyReceipt(task,'finalize'),conversationKey:key(task.scope),allowed}});
  const holdParent=()=>pg.holdTransaction('SELECT id FROM public.businesses WHERE id=3 FOR UPDATE;');
  const transitionSignature='public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)';
  const configuredRows=()=>JSON.parse(pg.sql(`SELECT jsonb_build_object(
    'task',(SELECT to_jsonb(t) FROM odin_tasks t WHERE t.id=${literal(configuredTask.id)}),
    'outbox',(SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id),'[]'::jsonb) FROM odin_outbox o
      WHERE o.knowledge_task_id=${literal(configuredTask.id)}));`));
  const unchanged=configuredRows();
  for (const action of ['finalize','finalize_outcome_v1']) {
    await t.test(action+' takes the configured parent lock before conversation and task',async t=>{
      // Widen the observation window only. Exercise the installed 50ms setting separately below.
      pg.sql('ALTER FUNCTION '+transitionSignature+" SET lock_timeout='2s';");
      try {
        const releaseParent=await holdParent();
        const waiter='configured_order_'+action;
        const pending=pg.sqlAsync(finalizeCommand(configuredTask,fresh.token,action,false),waiter);
        const drained=pending.catch(()=>undefined);
        try {
          await blocked(pg,waiter);
          const probe=pg.sql(`BEGIN;
            SELECT id FROM public.odin_conversations WHERE id=${literal(configuredTask.scope.conversationId)} FOR UPDATE NOWAIT;
            SELECT id FROM public.odin_tasks WHERE id=${literal(configuredTask.id)} FOR UPDATE NOWAIT;
            ROLLBACK;`);
          assert.deepEqual(probe.split('\n'),[configuredTask.scope.conversationId,configuredTask.id]);
          t.diagnostic('Both child rows were immediately lockable while the finalizer waited on the business row');
        } finally {
          await releaseParent();
          await drained;
        }
        const result=await pending;
        if (action==='finalize') assert.equal(result,'');
        else assert.equal(JSON.parse(result).reason,'SCOPE_OR_BINDING_REFUSED');
      } finally {
        pg.sql('ALTER FUNCTION '+transitionSignature+" SET lock_timeout='50ms';");
      }
    });
  }
  await t.test('configured lock timeout leaves the sealed result and outbox unchanged',async()=>{
    assert.deepEqual(fingerprints(),publishedFunctions);
    for(const action of ['finalize','finalize_outcome_v1']) {
      const releaseParent=await holdParent();
      try {
        await assert.rejects(pg.sqlAsync(finalizeCommand(configuredTask,fresh.token,action),'configured_timeout_'+action),
          /lock timeout/u);
      } finally { await releaseParent(); }
      assert.deepEqual(configuredRows(),unchanged);
    }
  });
  const mixedOutcome=await repo.finalizeWithOutcome(fresh.task.scope,fresh.token);
  assert.equal(mixedOutcome.kind,'COMMITTED');
  const mixedDelivery=mixedOutcome.kind==='COMMITTED' ? mixedOutcome.delivery : null;
  assert.equal(mixedDelivery?.text,mixed.text);
  assert.ok(mixedDelivery);
  const claimedMixed=await repo.claimDelivery(fresh.task.scope,mixedDelivery.id,'sender',15000);
  assert.ok(claimedMixed);
  const mixedSend={deliveryId:mixedDelivery.id,owner:'sender',fence:claimedMixed.fence};
  assert.equal(await repo.consumeConfiguredDispatch(fresh.task.scope,mixedSend,fresh.task.id,envelopeDigest(mixed)),true);
  assert.equal(await repo.consumeConfiguredDispatch(fresh.task.scope,mixedSend,fresh.task.id,envelopeDigest(mixed)),false);
  assert.equal(await repo.settleDelivery(fresh.task.scope,mixedSend,{kind:'API_ACCEPTED',providerMessageId:'mixed-fixture'}),true);

  await t.test('concurrent configured finalizers commit one exact artifact and reconcile it',async()=>{
    const fixture=await forAcceptance();
    const result=mixedResult(fixture.task);
    assert.ok(await repo.verified(fixture.task.scope,fixture.token,result));
    const task=(await repo.get(fixture.task.scope,fixture.task.id))!;
    const contenders=await Promise.all(['configured_final_a','configured_final_b'].map(async name=>
      JSON.parse(await pg.sqlAsync(finalizeCommand(task,fixture.token,'finalize_outcome_v1'),name))));
    assert.deepEqual(contenders.map(outcome=>outcome.kind).sort(),['ALREADY_COMMITTED','COMMITTED']);
    const commit=contenders.find(outcome=>outcome.kind==='COMMITTED');
    const persisted=JSON.parse(pg.sql(`SELECT jsonb_agg(jsonb_build_object('id',id,'artifact',artifact))
      FROM odin_outbox WHERE knowledge_task_id=${literal(task.id)} AND knowledge_kind='final';`));
    assert.deepEqual(persisted,[{id:commit.delivery.id,artifact:{text:result.text,requiresLiveAuthorization:true}}]);
    assert.deepEqual(await repo.finalizeWithOutcome(task.scope,fixture.token),{kind:'ALREADY_COMMITTED'});
    assert.deepEqual((await repo.get(task.scope,task.id))?.result,result);
  });
  const expiredGeneration=await forAcceptance();
  assert.ok(await repo.verified(expiredGeneration.task.scope,expiredGeneration.token,mixedResult(expiredGeneration.task)));
  const beforeWriter=(await repo.get(expiredGeneration.task.scope,expiredGeneration.task.id))!;
  pg.sql(catalog(709,revisions(pg).catalog_generation));
  const rejected=JSON.parse(pg.sql(command(beforeWriter,'finalize_outcome_v1',{
    ...expiredGeneration.token,resultReaderVersion:1,authority:{...replyReceipt(beforeWriter,'finalize'),conversationKey:key(beforeWriter.scope)},
  })));
  assert.equal(rejected.reason,'CONFIGURED_AUTHORITY_MISMATCH');
  assert.equal((await repo.get(beforeWriter.scope,beforeWriter.id))?.resultDigest,beforeWriter.resultDigest);
  pg.sql(catalog(700,revisions(pg).catalog_generation));
  pg.sql(file(finalizationPackage+'rollback.sql'));
  assert.deepEqual(fingerprints(),baselineFunctions);
  assert.equal((await repo.get(fresh.task.scope,fresh.task.id))?.resultDigest,envelopeDigest(mixed));
  const changed=await forAcceptance(), staleTyped=mixedResult(changed.task);
  const catalogWriter=await pg.holdTransaction(catalog(710,revisions(pg).catalog_generation),'COMMIT');
  const competingAccept=command(changed.task,'verified',{...changed.token,result:staleTyped,
    configuredResultBytes:configuredResultBytes(staleTyped),resultReaderVersion:1});
  try { await assert.rejects(pg.sqlAsync(competingAccept,'odin_mixed_accept_waiter'),/lock timeout/u); }
  finally { await catalogWriter(); }
  pg.sql(catalog(700,revisions(pg).catalog_generation));
  assert.equal(await repo.verified(changed.task.scope,changed.token,staleTyped),false);
  assert.equal(await repo.verified(changed.task.scope,changed.token,unavailable),true);
  assert.equal((await repo.get(changed.task.scope,changed.task.id))?.resultDigest,resultDigest(unavailable));
  assert.equal(pg.sql('SELECT md5(coalesce(string_agg(r::text,\'|\' ORDER BY r::text),\'\')) FROM ai_money.reservations r;'),priorMoney);

});

test('versioned finalization reliability on disposable PostgreSQL 17', async t=>{
  const pg=setup();
  t.after(()=>pg.close());
  pg.sql(candidate);
  pg.sql(file(migrations+'20261203090000_odin_mixed_reference_producer.sql'));
  const rpcSignature='public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)';
  const snapshotSideEffects=()=>pg.sql(`SELECT jsonb_build_array(
    (SELECT count(*) FROM ai_money.reservations),(SELECT count(*) FROM appointments),
    (SELECT count(*) FROM booking_slot_reservations),(SELECT count(*) FROM booking_result_outbox));`);
  const sideEffects=snapshotSideEffects();
  const key=(scope:KnowledgeScope)=>'finalization-fixture-'+scope.conversationId;
  const complete=captureVerified({
    protocol:'evidence-first-v2', independentlyVerified:true,completeRequiredFacts:true,
    text:'Parking is in the courtyard. — موقف السيارات في الفناء.',sources:[{id:'offline-doc',revision:'r1'}],
  });
  const partial=captureVerified({
    ...complete,protocol:'evidence-first-partial-v1',independentlyVerified:true,completeRequiredFacts:false,
    text:'Parking is in the courtyard. I can’t verify whether it is free.',
  });
  const unavailable=safeUnavailableKnowledge('ar');
  let scopeDelay=0, transitDelay=0, authorityFinished=false, sawFault=false;
  let infrastructureFault:'commit'|'no-commit'|'rollback'|null=null;
  let repositoryCallsAfterAuthority:string[]=[];
  let applicationReceiptAge=0;
  let afterReceipt: (()=>void) | undefined;
  let inFlightRpc: Promise<unknown> | undefined;
  let currentSourceRevision='r1';
  const createRepo=(database=pg.db)=>new SupabaseOrderedKnowledgeRepository(database,async scope=>{
    if (authorityFinished) {
      repositoryCallsAfterAuthority.push('canonicalKey');
      await pause(scopeDelay);
    }
    return key(scope);
  },async task=>{
    if (task.result?.sources.some(pin=>pin.revision!==currentSourceRevision)) return false;
    authorityFinished=true;
    return true;
  },true);
  const wrappedDb={
    from:(table:string)=>{
      if (authorityFinished) repositoryCallsAfterAuthority.push('from:'+table);
      return pg.db.from(table);
    },
    rpc:(name:string,args:Record<string,unknown>)=>{
      const operation=Promise.resolve().then(async()=>{
        const payload=args.p_args as {authority?:{checkedAt:string}};
        if (args.p_command!=='finalize_outcome_v1' && args.p_command!=='finalize') return pg.db.rpc(name,args);
        repositoryCallsAfterAuthority.push('finalize dispatch');
        applicationReceiptAge=Date.now()-Date.parse(payload.authority!.checkedAt);
        authorityFinished=false;
        afterReceipt?.();
        if (transitDelay) await pause(transitDelay);
        if (infrastructureFault==='no-commit') return {data:null,error:new Error('opaque connection failure')};
        if (infrastructureFault==='rollback') return {data:null,error:{code:'55P03'}};
        const response=await pg.db.rpc(name,args);
        if (infrastructureFault==='commit' && args.p_command==='finalize_outcome_v1') {
          assert.equal(response.data.kind,'COMMITTED');
          sawFault=true;
          return {data:null,error:new Error('opaque lost response')};
        }
        return response;
      });
      if (args.p_command==='finalize_outcome_v1') inFlightRpc=operation;
      return operation;
    },
  };
  const repo=createRepo(wrappedDb);
  const ordinaryRepo=new SupabaseOrderedKnowledgeRepository(pg.db,async scope=>key(scope),async()=>true,true);
  let serial=0;
  async function running(channel:KnowledgeScope['channel']='telegram',result:ReturnType<typeof captureVerified>=complete,legacy=false,provided?:KnowledgeScope) {
    authorityFinished=false;
    const scope:KnowledgeScope=provided??{businessId:3,channel,conversationId:randomUUID(),providerAccount:'123456'};
    if (!provided) pg.sql(`INSERT INTO public.odin_conversations(id,business_id,conversation_key)
      VALUES(${literal(scope.conversationId)},3,${literal(key(scope))});`);
    const order={atMs:Math.floor((Date.now()-3000)/1000)*1000,sequence:channel==='telegram'?++serial:null};
    const owner=randomUUID(), event=randomUUID();
    await ordinaryRepo.intake(scope,event,order,'begin',owner,'synthetic',undefined,75000,legacy?undefined:4);
    await ordinaryRepo.intake(scope,event,order,'prepare',owner,'',{question:'Where is parking?',language:'ar',history:[]});
    const accepted=await ordinaryRepo.intake(scope,event,order,'reconcile',owner);
    const task=await ordinaryRepo.claim(scope,accepted.result.acceptance!.task!.id,'worker',15000);
    assert.ok(task);
    const token={taskId:task.id,owner:'worker',fence:task.fence};
    assert.ok(await ordinaryRepo.verified(scope,token,result));
    return { task:(await ordinaryRepo.get(scope,task.id))!, token, cap:task.finalizationOutcomeV1 };
  }
  const outboxCount=(task:KnowledgeTask)=>pg.sql(`SELECT count(*) FROM odin_outbox WHERE knowledge_task_id=${literal(task.id)} AND knowledge_kind='final';`);
  const state=(task:KnowledgeTask)=>ordinaryRepo.get(task.scope,task.id);
  const failIfExecuted=async()=>{assert.fail('Sealed fixture must never execute a model');};
  const run=(task:KnowledgeTask)=>new KnowledgeRunner(repo,failIfExecuted,'worker').run(task.scope,task.id);
  const release=(task:KnowledgeTask)=>pg.sql(`UPDATE public.odin_tasks SET knowledge_lease_until=clock_timestamp()-interval '1 second'
    WHERE id=${literal(task.id)};`);
  const receipt=(task:KnowledgeTask)=>({...replyReceipt(task,'finalize'),conversationKey:key(task.scope)});
  type Fixture=Awaited<ReturnType<typeof running>>;
  const reply=(f:Fixture,patch:Record<string,unknown>={},token:Record<string,unknown>={})=>
    JSON.parse(pg.sql(command(f.task,'finalize_outcome_v1',{
      ...f.token,...token,resultReaderVersion:1,authority:{...receipt(f.task),...patch},
    })));
  const refused=(reason:string)=>({finalizationOutcomeVersion:1,kind:'REFUSED',reason});

  await t.test('legacy baseline delay reaches null, FAILED and no final outbox',async t=>{
    const f=await running();
    assert.equal(f.cap,undefined);
    release(f.task);
    scopeDelay=1400;
    repositoryCallsAfterAuthority=[];
    assert.equal(await run(f.task),null);
    assert.equal((await state(f.task))?.state,'FAILED');
    assert.equal((await state(f.task))?.resultDigest,f.task.resultDigest);
    assert.equal(outboxCount(f.task),'0');
    assert.deepEqual(repositoryCallsAfterAuthority,['from:odin_conversations','canonicalKey','finalize dispatch']);
    assert.ok(applicationReceiptAge>=1400);
    t.diagnostic('Baseline receipt age at RPC dispatch: '+applicationReceiptAge+' ms');
  });
  await t.test('migration pins definitions and service role ACL',()=>{
    pg.sql('GRANT EXECUTE ON FUNCTION '+rpcSignature+' TO authenticated;');
    assert.throws(()=>pg.sql(file(finalizationPackage+'forward.sql')),/odin_finalization_outcome_fingerprint/u);
    pg.sql('REVOKE EXECUTE ON FUNCTION '+rpcSignature+' FROM authenticated;');
    pg.sql(file(finalizationPackage+'forward.sql'));
    assert.equal(pg.sql("SELECT has_function_privilege('anon',"+literal(rpcSignature)+",'EXECUTE'),has_function_privilege('authenticated',"+literal(rpcSignature)+",'EXECUTE'),has_function_privilege('service_role',"+literal(rpcSignature)+",'EXECUTE');"),'f|f|t');
  });
  await t.test('corrected path skips the expensive re-read before dispatch across four channels, partial and legacy',async t=>{
    for (const [channel,result,legacy,wait] of [
      ['telegram',complete,false,0],['whatsapp',partial,false,360],
      ['instagram',unavailable,false,900],['messenger',complete,true,0],
    ] as const) {
      const fixture=await running(channel,result,legacy);
      assert.equal(fixture.cap,true);
      release(fixture.task);
      scopeDelay=1400;
      transitDelay=wait;
      repositoryCallsAfterAuthority=[];
      const final=await run(fixture.task);
      assert.equal(final?.text,result.text);
      assert.equal((await state(fixture.task))?.resultDigest,fixture.task.resultDigest);
      assert.equal(outboxCount(fixture.task),'1');
      assert.deepEqual(repositoryCallsAfterAuthority,['finalize dispatch']);
      assert.ok(applicationReceiptAge<100);
      t.diagnostic(channel+' receipt age at RPC dispatch: '+applicationReceiptAge+' ms; injected transit: '+wait+' ms');
    }
    transitDelay=0;
  });
  await t.test('real post-receipt delay refuses and persists exact verified result',async t=>{
    for (const delay of [1000,1400,1550]) {
      const f=await running();
      transitDelay=delay;
      const start=performance.now();
      assert.deepEqual(await repo.finalizeWithOutcome(f.task.scope,f.token),
        {kind:'REFUSED',reason:'AUTHORITY_RECEIPT_EXPIRED'});
      t.diagnostic(delay+' ms injected, repository round trip '+Math.round(performance.now()-start)+' ms');
      assert.equal(outboxCount(f.task),'0');
      assert.deepEqual((await state(f.task))?.result,complete);
    }
    transitDelay=0;
  });
  await t.test('operation timeout remains ambiguous even if SQL refuses later',async t=>{
    const f=await running();
    transitDelay=3050;
    const start=performance.now();
    assert.deepEqual(await repo.finalizeWithOutcome(f.task.scope,f.token),{kind:'INFRASTRUCTURE_AMBIGUOUS'});
    const response=await inFlightRpc as {data:{reason:string}};
    assert.equal(response.data.reason,'AUTHORITY_RECEIPT_EXPIRED');
    t.diagnostic('3050 ms injected transit, including offline reconciliation and late SQL refusal: '+Math.round(performance.now()-start)+' ms');
    transitDelay=0;
    assert.equal(outboxCount(f.task),'0');
    assert.deepEqual((await state(f.task))?.result,complete);
  });
  await t.test('freshness classification on both sides of the database clock',async t=>{
    for (const [offset,expected] of [[-1400,'AUTHORITY_RECEIPT_EXPIRED'],[500,'AUTHORITY_RECEIPT_FUTURE'],[-100,'COMMITTED'],[25,'COMMITTED']] as const) {
      const f=await running();
      // This SQL statement bounds the guard time using PostgreSQL's own clock.
      // For the +25 ms case allow 30 ms of transit so the receipt is valid.
      const args={...f.token,resultReaderVersion:1,authority:receipt(f.task)};
      const call=command(f.task,'finalize_outcome_v1').split('SELECT ')[1].replace(/,'\{\}'::jsonb\);$/u,',payload.args)');
      const measured=JSON.parse(pg.sql(asService+`WITH issued AS MATERIALIZED (SELECT clock_timestamp() AS n),
        payload AS MATERIALIZED (SELECT n+interval '${offset} milliseconds' AS stamp,
          jsonb_set(${json(args)},'{authority,checkedAt}',to_jsonb(n+interval '${offset} milliseconds')) AS args,
          pg_sleep(${offset>0 && expected==='COMMITTED'?0.04:0}) FROM issued),
        before_call AS MATERIALIZED (SELECT payload.*,clock_timestamp() AS before FROM payload),
        result AS MATERIALIZED (SELECT payload.*, ${call} AS outcome FROM before_call payload)
        SELECT jsonb_build_object('beforeMs',1000*extract(epoch from before-stamp),
            'afterMs',1000*extract(epoch from clock_timestamp()-stamp),'result',outcome) FROM result;`));
      assert.equal(measured.result.reason??measured.result.kind,expected);
      t.diagnostic('Database clock bracket with '+offset+' ms offset: '+Number(measured.beforeMs).toFixed(3)+' to '+Number(measured.afterMs).toFixed(3)+' ms');
    }
  });
  await t.test('commit-path expiry rolls back transactional writes',async t=>{
    const f=await running();
    pg.sql(`CREATE FUNCTION public.test_slow_final_insert() RETURNS trigger LANGUAGE plpgsql AS $func$
      BEGIN IF NEW.knowledge_task_id=${literal(f.task.id)} THEN PERFORM pg_sleep(1.05); END IF; RETURN NEW; END $func$;
      CREATE TRIGGER test_slow_final_insert BEFORE INSERT ON odin_outbox FOR EACH ROW EXECUTE FUNCTION public.test_slow_final_insert();`);
    const start=performance.now();
    assert.deepEqual(reply(f),refused('AUTHORITY_RECEIPT_EXPIRED'));
    t.diagnostic('Guard passed before 1050 ms insert trigger; refusal after '+Math.round(performance.now()-start)+' ms');
    assert.equal(outboxCount(f.task),'0');
    assert.equal((await state(f.task))?.state,'VERIFIED');
    assert.deepEqual((await state(f.task))?.result,complete);
  });
  await t.test('scope, recipient, digest, fencing, supersession, deadline and authority withdrawal fail closed',async()=>{
    const f=await running();
    for (const patch of [{businessId:88},{channel:'messenger'},{account:'elsewhere'},{conversationKey:'wrong-recipient'},
      {phase:'send'},{checkedAt:'bad time'}]) {
      assert.deepEqual(reply(f,patch),refused('SCOPE_OR_BINDING_REFUSED'));
    }
    for (const altered of [{businessId:88},{channel:'messenger' as const},{providerAccount:'elsewhere'}])
      assert.deepEqual(reply({...f,task:{...f.task,scope:{...f.task.scope,...altered}}}),refused('SCOPE_OR_BINDING_REFUSED'));
    const rebound=await running();
    afterReceipt=()=>pg.sql(`UPDATE odin_conversations SET conversation_key='different-recipient-fixture'
      WHERE id=${literal(rebound.task.scope.conversationId)};`);
    assert.deepEqual(await repo.finalizeWithOutcome(rebound.task.scope,rebound.token),
      {kind:'REFUSED',reason:'SCOPE_OR_BINDING_REFUSED'});
    afterReceipt=undefined;
    assert.equal(outboxCount(rebound.task),'0');
    assert.deepEqual(reply(f,{resultDigest:'wrong'}),refused('RESULT_OR_DIGEST_MISMATCH'));
    assert.deepEqual(reply(f,{}, {owner:'other'}),refused('INVALID_LEASE'));
    assert.deepEqual(reply(f,{}, {fence:f.token.fence+1}),refused('STALE_FENCE'));
    assert.equal(outboxCount(f.task),'0');
    const due=await running();
    pg.sql(`ALTER TABLE odin_tasks DISABLE TRIGGER USER;
      UPDATE odin_tasks SET knowledge_accepted_at=clock_timestamp()-interval '2 seconds',
      knowledge_expires_at=clock_timestamp()-interval '1 second' WHERE id=${literal(due.task.id)};
      ALTER TABLE odin_tasks ENABLE TRIGGER USER;`);
    assert.deepEqual(reply(due),refused('HARD_DEADLINE_EXPIRED'));
    const expired=await running();
    release(expired.task);
    assert.deepEqual(reply(expired),refused('INVALID_LEASE'));
    await running('telegram',complete,false,f.task.scope);
    assert.deepEqual(reply(f),refused('CONVERSATION_SUPERSEDED'));
    const changed=await running();
    currentSourceRevision='r2';
    scopeDelay=0;
    const withdrawn=await repo.finalizeWithOutcome(changed.task.scope,changed.token);
    assert.equal(withdrawn.kind,'COMMITTED');
    if (withdrawn.kind==='COMMITTED') assert.equal(withdrawn.delivery.text,unavailable.text);
    assert.equal(pg.sql(`SELECT knowledge_withdrawn_result->>'digest' FROM odin_tasks WHERE id=${literal(changed.task.id)}`),changed.task.resultDigest);
    const denied=await running();
    const nobody=new SupabaseOrderedKnowledgeRepository(pg.db,async scope=>key(scope),async()=>false,true);
    assert.deepEqual(await nobody.finalizeWithOutcome(denied.task.scope,denied.token),{kind:'REFUSED',reason:'LIVE_AUTHORITY_UNAVAILABLE'});
    assert.equal(outboxCount(denied.task),'0');
    currentSourceRevision='r1';
  });
  await t.test('concurrent commit, already committed and response-loss reconciliation',async()=>{
    const f=await running();
    const sql=command(f.task,'finalize_outcome_v1',{...f.token,resultReaderVersion:1,authority:receipt(f.task)});
    const concurrent=await Promise.all([pg.sqlAsync(sql,'finalize_a'),pg.sqlAsync(sql,'finalize_b')]);
    assert.deepEqual(concurrent.map(row=>JSON.parse(row).kind).sort(),['ALREADY_COMMITTED','COMMITTED']);
    assert.equal(outboxCount(f.task),'1');
    assert.equal(reply(f).kind,'ALREADY_COMMITTED');
    assert.equal(await ordinaryRepo.finalize(f.task.scope,f.token),null);
    const anomalous=await running();
    pg.sql(`INSERT INTO odin_outbox(business_id,conversation_id,schema_version,channel,recipient_key,delivery_key,artifact,status,attempt_count,
      knowledge_task_id,knowledge_kind,knowledge_state)
      VALUES(3,${literal(anomalous.task.scope.conversationId)},1,'telegram',${literal(key(anomalous.task.scope))},
        ${literal('knowledge:v1:'+anomalous.task.turnId+':final')},${json({text:complete.text,requiresLiveAuthorization:true})},
        'pending',0,${literal(anomalous.task.id)},'final','PENDING');`);
    assert.deepEqual(reply(anomalous),refused('RESULT_OR_DIGEST_MISMATCH'));
    assert.equal((await state(anomalous.task))?.state,'VERIFIED');
    assert.equal(outboxCount(anomalous.task),'1');
    const legacyWire=await running();
    assert.equal((await ordinaryRepo.finalize(legacyWire.task.scope,legacyWire.token))?.text,complete.text);


    const ackLost=await running();
    release(ackLost.task);
    infrastructureFault='commit';
    assert.equal(await run(ackLost.task),null);
    assert.ok(sawFault);
    assert.equal(outboxCount(ackLost.task),'1');
    assert.equal((await state(ackLost.task))?.state,'FINALIZED');
    infrastructureFault='no-commit';
    const missing=await running();
    assert.deepEqual(await repo.finalizeWithOutcome(missing.task.scope,missing.token),{kind:'INFRASTRUCTURE_AMBIGUOUS'});
    infrastructureFault='rollback';
    assert.deepEqual(await repo.finalizeWithOutcome(missing.task.scope,missing.token),{kind:'INFRASTRUCTURE_ROLLED_BACK'});
    infrastructureFault=null;
    assert.equal(outboxCount(missing.task),'0');
    assert.deepEqual((await state(missing.task))?.result,complete);
    const workerUnknown=await running();
    release(workerUnknown.task);
    infrastructureFault='no-commit';
    assert.equal(await run(workerUnknown.task),null);
    infrastructureFault=null;
    assert.equal(outboxCount(workerUnknown.task),'0');
    assert.equal((await state(workerUnknown.task))?.state,'FAILED');
    assert.deepEqual((await state(workerUnknown.task))?.result,complete);
    // Existing controlled relinquishment remains available to the scheduler.
    assert.equal(await ordinaryRepo.interrupt(missing.task.scope,missing.token),true);
    assert.deepEqual((await state(missing.task))?.result,complete);
  });
  await t.test('rollback restores legacy wire behavior and preserves sealed data',async()=>{
    const f=await running();
    assert.equal(f.cap,true);
    pg.sql(file(finalizationPackage+'rollback.sql'));
    assert.equal((await state(f.task))?.resultDigest,f.task.resultDigest);
    assert.equal((await ordinaryRepo.finalize(f.task.scope,f.token))?.text,complete.text);
    assert.equal((await running()).cap,undefined);
    assert.equal(snapshotSideEffects(),sideEffects);
    assert.ok(pg.calls.every(name=>['odin_native_intake_v1','odin_native_intake_v2','odin_transition_knowledge_v2'].includes(name)));
  });
});

test('WhatsApp LIMITED durable replies use current publication and send authority', async t => {
  const pg = setup();
  t.after(() => pg.close());
  pg.sql(candidate);
  pg.sql(file(migrations + '20261203090000_odin_mixed_reference_producer.sql'));
  pg.sql(file(finalizationPackage + 'forward.sql'));

  const account = '10001', waba = '20001', business = '50001', app = '789';
  const token = 'synthetic-whatsapp-token';
  t.mock.method(console, 'info', () => {});
  const oldApp = process.env.META_WHATSAPP_APP_ID;
  process.env.META_WHATSAPP_APP_ID = app;
  t.after(() => {
    if (oldApp === undefined) delete process.env.META_WHATSAPP_APP_ID;
    else process.env.META_WHATSAPP_APP_ID = oldApp;
  });
  const limited = {
    can_send_message: 'LIMITED',
    entities: [
      { entity_type: 'PHONE_NUMBER', id: account, can_send_message: 'LIMITED', can_receive_call_sip: 'BLOCKED',
        additional_info: ['Your display name has not been approved yet. Your message limit will increase after the display name is approved.'],
        errors: [{ error_code: 138024 }] },
      { entity_type: 'WABA', id: waba, can_send_message: 'AVAILABLE' },
      { entity_type: 'BUSINESS', id: business, can_send_message: 'LIMITED', errors: [{ error_code: 141010 }] },
      { entity_type: 'APP', id: app, can_send_message: 'AVAILABLE', can_receive_call_sip: 'BLOCKED', errors: [{ error_code: 138025 }] },
    ],
  };
  const blocked = {
    ...limited, can_send_message: 'BLOCKED',
    entities: limited.entities.map(entity => entity.entity_type === 'WABA'
      ? { ...entity, can_send_message: 'BLOCKED', errors: [{ error_code: 141006 }] } : entity),
  };
  const source: KnowledgeSource = {
    id: 'offline-doc', businessId: 3, type: 'text', status: 'ready', title: 'Parking',
    content: 'Parking is in the courtyard.', createdAt: 'synthetic', updatedAt: 'synthetic', metadata: {},
  };
  const answer = captureVerified({
    protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true,
    text: source.content, sources: [{ id: source.id, revision: knowledgeSourceRevision(source) }],
  });
  let recipient = '';
  let health = limited;
  let executeCalls = 0;
  let onExecute: (() => void) | undefined;
  let onSendClaim: (() => void) | undefined;
  const posts: unknown[] = [];
  const runtime = new NativeKnowledgeRuntime({
    db: pg.db, secret: 'offline-whatsapp-binding-secret-long-enough',
    controls: () => ({ admission: true, processing: true, delivery: true, publicationV2: true, executionMs: 40000 }),
    waiting: () => ({ enabled: false, delayMs: 5000 }),
    connections: async (id, channel) => id === 3 && channel === 'whatsapp' ? {
      id: 'synthetic-wa-connection', businessId: 3, provider: 'whatsapp', providerAccountId: account,
      providerConnectionId: waba, tokenExpiresAt: null, grantedScopes: ['whatsapp_business_messaging'],
      status: 'connected', connectedAt: null, lastVerifiedAt: null, reconnectRequired: false,
      displayName: null, source: 'self_service', credential: { accessToken: token }, metadata: {},
    } : null,
    sources: { list: async id => id === 3 ? [source] : [] },
    execute: async (_task, _context, current) => {
      executeCalls++;
      assert.equal(await current(), true);
      onExecute?.();
      return answer;
    },
    diagnostic: event => { if (event.stage === 'send_claimed') onSendClaim?.(); },
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://graph.facebook.com');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + token);
      if (init?.method === 'POST') {
        posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        return Response.json({ contacts: [{ wa_id: recipient }], messages: [{ id: 'wamid.synthetic-reply' }] });
      }
      assert.equal(init?.method, 'GET');
      switch (url.pathname) {
        case '/v25.0/debug_token': return Response.json({
          data: { app_id: app, user_id: '60001', is_valid: true, expires_at: 0, data_access_expires_at: 0,
            scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'] },
        });
        case '/v25.0/' + waba: return Response.json({ id: waba, owner_business_info: { id: business } });
        case '/v25.0/' + waba + '/assigned_users': return Response.json({ data: [{ id: '60001', tasks: ['MANAGE'] }] });
        case '/v25.0/' + waba + '/phone_numbers': return Response.json({ data: [{ id: account }] });
        case '/v25.0/' + account: return Response.json({ id: account, health_status: health });
        default: assert.fail('Unexpected provider GET ' + url.pathname);
      }
    },
  });
  t.after(() => runtime.stop());

  let serial = 0;
  for (const scenario of ['eligible', 'blocked at preflight', 'blocked at final send', 'window expires during execution'] as const) {
    await t.test(scenario, async subtest => {
      posts.length = executeCalls = 0;
      health = scenario === 'blocked at preflight' ? blocked : limited;
      const at = Math.floor((Date.now() - 86400000 + 10000) / 1000) * 1000;
      onExecute = scenario === 'window expires during execution'
        ? () => { subtest.mock.method(Date, 'now', () => at + 86400000 + 1); } : undefined;
      let reachedSendClaim = false;
      onSendClaim = () => {
        reachedSendClaim = true;
        if (scenario === 'blocked at final send') health = blocked;
      };
      recipient = String(46780000000 + ++serial);
      const question = 'Where can I park?';
      const started = await runtime.beginIntake({
        businessId: 3, channel: 'whatsapp', account, recipient, eventId: 'offline-wa-' + serial,
        order: { atMs: at, sequence: null },
      }, question);
      assert.ok(started?.run);
      const attached = await runtime.attach(started.admission, { question, language: 'en', history: [] });
      const task = attached?.acceptance?.task;
      assert.ok(task?.publicationV2);
      assert.equal(posts.length, 0, 'admission must not send');

      const report = await runtime.tick();
      assert.equal(executeCalls, scenario === 'blocked at preflight' ? 0 : 1);
      assert.equal(reachedSendClaim, scenario === 'eligible' || scenario === 'blocked at final send');
      if (scenario === 'eligible') {
        assert.deepEqual(posts, [{ path: '/v25.0/' + account + '/messages', body: {
          messaging_product: 'whatsapp', recipient_type: 'individual', to: recipient, type: 'text',
          text: { preview_url: false, body: source.content },
        } }]);
        assert.equal(report.deliveries[0]?.result.outcome.kind, 'API_ACCEPTED');
        assert.equal(report.deliveries[0]?.result.settled, true);
        await runtime.tick();
        assert.equal(posts.length, 1, 'accepted reply must not be sent again');
      } else {
        assert.deepEqual(posts, []);
        if (scenario === 'blocked at final send') {
          assert.equal(report.deliveries[0]?.result.outcome.kind, 'DEFINITIVELY_UNSENT');
        }
      }
    });
  }
});

test('Messenger introspection protects current durable reply authority through the final POST', async t => {
  const pg = setup();
  t.after(() => pg.close());
  pg.sql(candidate);
  pg.sql(file(migrations + '20261203090000_odin_mixed_reference_producer.sql'));
  pg.sql(file(finalizationPackage + 'forward.sql'));
  t.mock.method(console, 'info', () => {});
  const app = '90001', secret = 'synthetic-messenger-app', account = '91001', token = 'synthetic-page-token';
  for (const [key, value] of Object.entries({ META_APP_ID: app, META_APP_SECRET: secret })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const source: KnowledgeSource = {
    id: 'offline-doc', businessId: 3, type: 'text', status: 'ready', title: 'Parking',
    content: 'Parking is in the courtyard.', createdAt: 'synthetic', updatedAt: 'synthetic', metadata: {},
  };
  const answer = captureVerified({
    protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true,
    text: source.content, sources: [{ id: source.id, revision: knowledgeSourceRevision(source) }],
  });
  const posts: unknown[] = [];
  let recipient = '', pageToken = token, tenant = 3;
  let proof = messengerPageToken(account, app);
  let onExecute: (() => void) | undefined, onSendClaim: (() => void) | undefined;
  let onConversationRead: (() => void) | undefined;
  let executeCalls = 0;
  let sendClaimed = false;
  const runtime = new NativeKnowledgeRuntime({
    db: pg.db, secret: 'offline-messenger-binding-secret-long-enough',
    controls: () => ({ admission: true, processing: true, delivery: true, publicationV2: true, executionMs: 40000 }),
    waiting: () => ({ enabled: false, delayMs: 5000 }),
    connections: async (id, channel) => id === 3 && channel === 'messenger' ? {
      id: 'synthetic-page-connection', businessId: tenant, provider: 'messenger', providerAccountId: account,
      providerConnectionId: null, tokenExpiresAt: null, grantedScopes: ['pages_messaging'],
      status: 'connected', connectedAt: null, lastVerifiedAt: null, reconnectRequired: false,
      displayName: null, source: 'self_service', credential: { accessToken: pageToken }, metadata: {},
    } : null,
    sources: { list: async id => id === 3 ? [source] : [] },
    execute: async (_task, _context, current) => {
      executeCalls++;
      assert.equal(await current(), true);
      onExecute?.();
      return answer;
    },
    diagnostic: event => { if (event.stage === 'send_claimed') { sendClaimed = true; onSendClaim?.(); } },
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://graph.facebook.com');
      const auth = new Headers(init?.headers).get('authorization');
      if (init?.method === 'POST') {
        posts.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        assert.equal(auth, 'Bearer ' + token);
        return Response.json({ recipient_id: recipient, message_id: 'mid.synthetic-reply' });
      }
      assert.equal(init?.method, 'GET');
      if (url.pathname === '/v25.0/me' || url.pathname === '/v25.0/' + account)
        return Response.json({ error: { code: 100 } }, { status: 400 });
      if (url.pathname === '/v25.0/debug_token') {
        assert.equal(auth, `Bearer ${app}|${secret}`);
        assert.equal(url.searchParams.get('input_token'), token);
        return Response.json({ data: proof });
      }
      assert.equal(url.pathname, '/v25.0/' + account + '/conversations');
      assert.equal(auth, 'Bearer ' + token);
      assert.equal(url.searchParams.get('user_id'), recipient);
      onConversationRead?.();
      return Response.json({ data: [{ id: 'thread-synthetic', can_reply: true,
        participants: { data: [{ id: account }, { id: recipient }] } }] });
    },
  });
  t.after(() => runtime.stop());

  let serial = 0;
  for (const scenario of ['eligible', 'denied at preflight', 'denied at final send', 'tenant changes',
    'credential changes during final send check', 'binding changes during final send check', 'window expires during execution'] as const) {
    await t.test(scenario, async st => {
      posts.length = executeCalls = 0;
      pageToken = token;
      tenant = 3;
      proof = messengerPageToken(account, app);
      sendClaimed = false;
      onExecute = onSendClaim = onConversationRead = undefined;
      const at = Date.now() - 86_390_000;
      recipient = String(46790000000 + ++serial);
      const question = 'Where can I park?';
      const started = await runtime.beginIntake({ businessId: 3, channel: 'messenger', account, recipient,
        eventId: 'offline-messenger-' + serial, order: { atMs: at, sequence: null } }, question);
      assert.ok(started?.run);
      const accepted = await runtime.attach(started.admission, { question, language: 'en', history: [] });
      const task = accepted?.acceptance?.task;
      assert.ok(task?.publicationV2);

      if (scenario === 'denied at preflight') proof.profile_id = '99999';
      if (scenario === 'tenant changes') tenant = 88;
      if (scenario === 'window expires during execution') {
        onExecute = () => { st.mock.method(Date, 'now', () => at + 86_400_001); };
      }
      onSendClaim = () => {
        if (scenario === 'denied at final send') proof.is_valid = false;
        if (scenario === 'credential changes during final send check') onConversationRead = () => { pageToken = 'synthetic-rotated-token'; };
        if (scenario === 'binding changes during final send check') onConversationRead = () => {
          pg.sql(`UPDATE public.odin_conversations SET aggregate_meta=jsonb_set(aggregate_meta,'{knowledge_native_recipient_v1,recipient}','"999"')
            WHERE id=${literal(task.scope.conversationId)};`);
        };
      };

      const report = await runtime.tick();
      assert.equal(executeCalls, scenario === 'denied at preflight' || scenario === 'tenant changes' ? 0 : 1);
      if (scenario === 'eligible') {
        assert.deepEqual(posts, [{ path: '/v25.0/' + account + '/messages', body: {
          recipient: { id: recipient }, messaging_type: 'RESPONSE', message: { text: source.content },
        } }]);
        assert.equal(report.deliveries[0]?.result.outcome.kind, 'API_ACCEPTED');
        assert.equal(report.deliveries[0]?.result.settled, true);
        await runtime.tick();
        assert.equal(posts.length, 1, 'accepted reply must not be sent again');
      } else {
        assert.deepEqual(posts, []);
        if (scenario === 'denied at final send' || scenario.includes('final send check')) {
          assert.equal(sendClaimed, true);
          assert.equal(report.deliveries[0]?.result.outcome.kind, 'DEFINITIVELY_UNSENT');
        }
      }
    });
  }
});
