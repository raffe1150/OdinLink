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
import { deliverKnowledge } from './knowledge-runner';
import { configureDurablePublicationScope } from './durable-publication-scope';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';

const file = (path: string) => readFileSync(path, 'utf8');
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const json = (value: unknown) => literal(JSON.stringify(value)) + '::jsonb';
const migrations = 'supabase/migrations/';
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
  const mixedDelivery=await repo.finalize(fresh.task.scope,fresh.token);
  assert.equal(mixedDelivery?.text,mixed.text);
  assert.ok(mixedDelivery);
  const claimedMixed=await repo.claimDelivery(fresh.task.scope,mixedDelivery.id,'sender',15000);
  assert.ok(claimedMixed);
  const mixedSend={deliveryId:mixedDelivery.id,owner:'sender',fence:claimedMixed.fence};
  assert.equal(await repo.consumeConfiguredDispatch(fresh.task.scope,mixedSend,fresh.task.id,envelopeDigest(mixed)),true);
  assert.equal(await repo.consumeConfiguredDispatch(fresh.task.scope,mixedSend,fresh.task.id,envelopeDigest(mixed)),false);
  assert.equal(await repo.settleDelivery(fresh.task.scope,mixedSend,{kind:'API_ACCEPTED',providerMessageId:'mixed-fixture'}),true);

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
