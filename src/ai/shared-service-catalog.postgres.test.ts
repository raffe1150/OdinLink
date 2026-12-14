import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';
import { renderedPassages, approvingVerifier, answerToWire, scriptedProvider } from '../experimental/knowledge-reference/eval/scripted';
import type { ProviderRequest } from '../experimental/knowledge-reference/types';
import { extractDocument } from '../knowledge/documents/extract';
import { pdfFixture } from '../knowledge/documents/fixtures.test-support';
import { documentChunks } from '../knowledge/documents/service';
import { configureDurablePublicationScope } from '../p2/durable-publication-scope';
import { validateConfiguredSemantic } from './configured-service-semantics';
import { metaRolloutConfiguration, runMetaOwnerDurable } from './meta-owner-canary';
import { mixedReferenceSelected } from '../p2/mixed-reference-authority';
import { safeUnavailableKnowledge } from '../p2/knowledge-lifecycle';
import { setTimeout as pause } from 'node:timers/promises';
import { configuredInputRevision, configuredResultBytes, envelopeDigest } from '../p2/configured-result-envelope';
import { knowledgeExecutionDeadline } from '../p2/knowledge-operation';
import { questionSegments } from './mixed-requirement-partition';
import { deliverKnowledge, KnowledgeRunner } from '../p2/knowledge-runner';
import type { AnswerUnit, Language } from '../experimental/knowledge-reference/types';
import { NativeKnowledgeRuntime } from '../p2/native-knowledge-runtime';
import { executeReferenceKnowledgeTask, referenceEngineConfig, referenceEngineSelected } from '../p2/reference-knowledge-executor';
import { brainV2ProductionWiring, MANAGED_OPENAI_BASE_URL } from './brain-v2-production-wiring';
import { installConfiguredKnowledgeBudgetOwner, type AiMoneyDatabase } from './durable-knowledge-budget-owner';
import { configureCanonicalMessageSpend, configureKnowledgeBudgetOwner, configureRoutingTurnAllowance,
  inboundMessageSpendKey, knowledgeReferenceMoneyAuthority, knowledgeRoutingMoneyAuthority, KNOWLEDGE_SOL_RATES } from './knowledge-model-policy';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './understanding/routing/runtime';

incidentFlags();
Object.assign(process.env, {
  ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true', ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4',
  ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  P2_CONVERSATION_KEY_SECRET: 'offline-catalog-signed-binding-0123456789', META_APP_ID: '789', META_WHATSAPP_APP_ID: '789', META_APP_SECRET: 'synthetic-only',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const channels = ['telegram', 'whatsapp'] as const;
type Channel = typeof channels[number];

const tenant = 77;
const neighbor = 88;
const businessNames = { 77: 'AdMotion Studio', 88: 'Synthetic Neighbor' };
const incident = "Hi! I'm interested in your services. Could you tell me what AdMotion Studio offers?";
const answer = 'Use the customer entrance gate marked Aurora 7.';
const gateQuestion = 'Which customer entrance gate should I use?';
const requests = [
  ['en', 'Could you list your services?', 'Our bookable services are:', '60 minutes', 'We have more'],
  ['sv', 'Vilka tjänster erbjuder ni?', 'Våra bokningsbara tjänster är:', '60 minuter', 'Vi har fler'],
  ['de', 'Welche Dienstleistungen bieten Sie an?', 'Unsere buchbaren Dienstleistungen sind:', '60 Minuten', 'Wir haben noch weitere'],
  ['es', '¿Qué servicios ofrecen?', 'Nuestros servicios disponibles para reservar son:', '60 minutos', 'También tenemos más'],
  ['fa', 'چه خدماتی ارائه می‌دهید؟', 'خدمات قابل رزرو ما عبارت‌اند از:', '60 min', 'خدمات بیشتری'],
  ['ar', 'ما هي الخدمات التي تقدمونها؟', 'خدماتنا المتاحة للحجز هي:', '60 min', 'لدينا خدمات أخرى'],
] as const;
const mixedService = { id: 'consultation', name: 'Video Consultation', aliases: ['Online Visit'], active: true,
  durationMinutes: 60, price: 300, currency: 'SEK' };
const mixedCases = [
  ['en', 'Video Consultation', 'How much does a Video Consultation cost', 'how long does it take', 'and which entrance should I use when I arrive?',
    'Video Consultation costs 300 SEK.', 'It lasts 60 minutes.', 'Use the gate marked Aurora 7.'],
  ['sv', 'Video Consultation', 'Vad kostar Video Consultation', 'hur länge tar den', 'och vilken ingång ska jag använda?',
    'Video Consultation kostar 300 SEK.', 'Den tar 60 minuter.', 'Använd porten märkt Aurora 7.'],
  ['de', 'Video Consultation', 'Was kostet die Video Consultation', 'wie lange dauert sie', 'und welchen Eingang soll ich benutzen?',
    'Die Video Consultation kostet 300 SEK.', 'Sie dauert 60 Minuten.', 'Benutzen Sie das Tor Aurora 7.'],
  ['es', 'Online Visit', '¿Cuánto cuesta Online Visit', 'cuánto dura', 'y por qué entrada debo pasar?',
    'La consulta cuesta 300 SEK.', 'Dura 60 minutos.', 'Use la puerta Aurora 7.'],
  ['fa', 'Video Consultation', 'هزینه Video Consultation چقدر است', 'چقدر طول می‌کشد', 'و از کدام ورودی وارد شوم؟',
    'هزینه این خدمت ۳۰۰ SEK است.', 'مدت آن ۶۰ دقیقه است.', 'از دروازه Aurora 7 وارد شوید.'],
  ['ar', 'Video Consultation', 'كم سعر Video Consultation', 'وكم تستغرق', 'وأي مدخل أستخدم عند الوصول؟',
    'سعر الاستشارة ٣٠٠ SEK.', 'تستغرق ٦٠ دقيقة.', 'استخدم البوابة Aurora 7.'],
] as const;
const catalog = [
  { name: 'Film & Foto', active: true, durationMinutes: 60, price: 325, currency: 'SEK' },
  { name: 'Inactive', active: false, price: 8 },
  { name: 'Unbookable', bookable: false, price: 9 },
  { name: 'Post-production', duration_minutes: 25, price: 0, currency: 'EUR' },
  { name: 'Audio Mix' }, { name: 'Studio Tour' }, { name: 'Portrait' }, { name: 'Overflow' },
];
const pgText = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const pgJson = (value: unknown) => pgText(JSON.stringify(value)) + '::jsonb';
const read = (file: string) => readFileSync(file, 'utf8');

test('catalog and documentary control through both owned native text adapters', async t => {
  const bootstrap = read('tests/security/production-shaped-fixture.sql')
    .replace(/^CREATE TABLE public\.knowledge_sources\b.*;$/mu, '');
  const pg = new DisposableNativeKnowledgeDatabase(bootstrap);
  t.after(() => pg.close());
  pg.sql(`INSERT INTO public.businesses (id,business_name,services) VALUES (${tenant},'Synthetic studio',${pgJson(catalog)}),
    (${neighbor},'Synthetic neighbor',${pgJson([{ name: 'Film & Foto', durationMinutes: 90, price: 41, currency: 'EUR' }])});`);
  for (const file of [
    'supabase/migrations/20260908212500_create_tenant_safe_knowledge_sources.sql',
    'supabase/migrations/20260908220200_harden_knowledge_sources_grants.sql',
    'docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql',
    'supabase/migrations/20261202191534_odin_authority_readers.sql',
    'supabase/migrations/20261029070636_durable_ai_monetary_owner.sql',
    'supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql',
    'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql',
    'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql',
    'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql',
    'docs/designs/publication-v2-tenant-general-migration-package/publication-v2-tenant-general-v1.sql',
  ]) pg.sql(read(file));
  pg.sql(read('supabase/migrations/20261203090000_odin_mixed_reference_producer.sql'));
  pg.sql(read('docs/designs/configured-semantic-carriage-package/forward.sql'));
  // The document contract is shared with uploads. This fixture needs only its source-table type extension.
  pg.sql(`ALTER TABLE public.knowledge_sources DROP CONSTRAINT knowledge_sources_type_valid,
    ADD CONSTRAINT knowledge_sources_type_valid CHECK(type IN ('faq','text','pdf','website','document'));
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.knowledge_sources TO service_role;
    REVOKE TRUNCATE ON public.knowledge_sources, public.businesses FROM service_role;`);
  pg.sql('UPDATE odin_authority.service_catalog_gate SET writes_open=true WHERE singleton;');

  const owner = 'SYNTHETIC_CATALOG_TEST', approval = 'OFFLINE_ONLY', project = 'proj_catalog_fixture';
  pg.sql(`INSERT INTO ai_money.operators(account_id,owner_id,approval_ref,provider_account_ref,rates_version,billing_profile,input_bound_approved,enabled,
    valid_until,monthly_nano_usd,emergency_nano_usd,request_nano_usd,turn_nano_usd,warning_bps)
    VALUES ('${owner}','catalog-test','${approval}','${project}','${KNOWLEDGE_SOL_RATES.version}','openai-standard-nonregional-30m-v1',true,true,
    now()+interval '20 days',100000000000,200000000000,300000000,900000000,8000);
    INSERT INTO ai_money.periods VALUES ('${owner}','fixture',now()-interval '2 days',now()+interval '2 days');`);
  for (const id of [tenant, neighbor]) pg.sql(`INSERT INTO ai_money.entitlements VALUES
    ('${owner}',${id},'fixture','synthetic-${id}','r1','OFFLINE_ONLY','active',now()-interval '1 day',now()+interval '1 day',null,null,15000000000);`);
  const moneyDb: AiMoneyDatabase = { rpc(name, args: any) {
    assert.equal(name, 'odin_ai_money_v1');
    const run = Promise.resolve().then(() => ({
      data: JSON.parse(pg.sql(`SET ROLE service_role; SELECT public.odin_ai_money_v1(
        ${[args.p_account, args.p_approval, args.p_command].map(pgText).join(',')}, ${pgJson(args.p_payload)});`)),
      error: null,
    })).catch(error => ({ data: null, error }));
    return Object.assign(run, { abortSignal: () => run });
  } };
  assert.equal(await installConfiguredKnowledgeBudgetOwner(moneyDb, {
    ODINLINK_AI_MONEY_ACCOUNT: owner, ODINLINK_AI_MONEY_APPROVAL: approval,
  }), true);
  configureRoutingTurnAllowance(100_000_000);
  configureCanonicalMessageSpend({ legacyTenant: tenant, allTenantsFromMs: 1 });
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: () => true });
  t.after(() => {
    configureDurablePublicationScope();
    configureKnowledgeBudgetOwner();
    configureRoutingTurnAllowance(0);
    configureCanonicalMessageSpend(null);
    delete process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS;
    for (const key of phaseMetaEnvironment) delete process.env[key];
    delete process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
    boundary.reset();
  });

  const account = (id: number, channel: Channel) => String((channel === 'telegram' ? 123450 : 10000) + id);
  const token = (id: number, channel: Channel) => channel === 'telegram' ? account(id, channel) + ':synthetic-catalog' : 'synthetic-wa-' + id;
  const config = (id: typeof tenant | typeof neighbor) => ({
    id, businessId: id, businessName: businessNames[id], language: 'en', timezone: 'Europe/Stockholm',
    services: mixedCase ? [serviceNow, { id: 'portrait', name: 'Portrait', active: true, price: 450, currency: 'EUR', durationMinutes: 30 }]
      : [{ name: 'Cached stale catalog', price: 91, currency: 'USD' }],
    telegramToken: token(id, 'telegram'), telegramBusinessResolved: true, channelConnectionId: 'offline-' + id + ':telegram',
    whatsappPhoneNumberId: account(id, 'whatsapp'), whatsappAccessToken: token(id, 'whatsapp'),
    calendarProvider: 'custom',
  });
  const revoked = new Set<string>();
  const bindingReads: string[] = [];
  const connection = (id: number, channel: Channel): ResolvedChannelConnection | null => {
    const key = id + ':' + channel;
    bindingReads.push(key);
    if (revoked.has(key)) return null;
    return {
      id: 'offline-' + key, businessId: id, provider: channel, providerAccountId: account(id, channel),
      providerConnectionId: channel === 'whatsapp' ? String(90000 + id) : null,
      tokenExpiresAt: null, grantedScopes: ['whatsapp_business_messaging', 'whatsapp_business_management'],
      status: 'connected', connectedAt: null, lastVerifiedAt: null, reconnectRequired: false, displayName: null,
      source: 'self_service', credential: { accessToken: token(id, channel) }, metadata: {},
    };
  };

  const extracted = documentChunks(await extractDocument(pdfFixture(answer), 'pdf'), 'gate.pdf');
  const source: KnowledgeSource = {
    id: randomUUID(), businessId: tenant, type: 'document', title: 'gate.pdf', status: 'ready',
    content: extracted.content, metadata: extracted.metadata, createdAt: '2026-12-01', updatedAt: '2026-12-01',
  };
  const archived = 'Historical brochure price for Video Consultation was 200 SEK.';
  const txt = documentChunks(await extractDocument(Buffer.from(answer + ' ' + archived), 'txt'), 'gate.txt');
  const txtSource: KnowledgeSource = { ...source, id: randomUUID(), title: 'gate.txt', content: txt.content, metadata: txt.metadata };
  const overseas: KnowledgeSource = { ...source, id: randomUUID(), businessId: neighbor, type: 'text', metadata: {},
    content: 'A different tenant uses Gate 99.' };
  const putSource = (row: KnowledgeSource) => pg.sql(`SET ROLE service_role;
    INSERT INTO public.knowledge_sources(id,business_id,type,title,status,content,metadata) VALUES
    (${pgText(row.id)},${row.businessId},${pgText(row.type)},${pgText(row.title)},'ready',${pgText(row.content)},${pgJson(row.metadata)});`);
  putSource(source);
  putSource(overseas);
  const sources = { list: async (id: number) => JSON.parse(pg.sql(`SET ROLE service_role;
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'businessId',business_id,'title',title,'type',type,'status',status,
    'content',content,'metadata',metadata,'createdAt',created_at,'updatedAt',updated_at) ORDER BY id),'[]')
    FROM public.knowledge_sources WHERE business_id=${id};`)) as KnowledgeSource[] };



  type MixedCase = readonly [Language, string, string, string, string, string, string, string];
  const controls = ['ODINLINK_SEMANTIC_ROUTING_ADAPTIVE_OWNER_CONVERSATION',
    'ODINLINK_SEMANTIC_ROUTING_INDEXED_V1_OWNER_CONVERSATION','ODINLINK_KNOWLEDGE_INVENTORY_I1_OWNER_CONVERSATION'];
  let coordinated = false, delayed = false, uncertain = false;
  const dispatches: { name:string; bytes:number; sha:string; timeout:number; delay:number }[] = [];
  let serviceNow = mixedService;
  let mixedCase: MixedCase | undefined;
  let mixedLayout: 'original' | 'document-first' = 'original';
  let missingDocument = false;
  let wrongPrice = false;
  let unsafeCandidate = false;
  let conflictingEntrance = false;
  const alternativeEntrance = 'Use the customer entrance gate marked Boreal 8.';
  let reservationRefusal = false;
  let beforeVerifierReceipt: (() => void) | undefined;
  const baseline = process.env.ODIN_OFFLINE_PHASE1_BASELINE === '1';
  let currentLanguage = 'en';
  let routeIntent: 'business_information' | 'general_conversation' | 'new_booking' | 'clarification' = 'business_information';
  const paid: string[] = [];
  const execution: Array<{ phase: string; fields?: unknown }> = [];
  const unexpected: string[] = [];
  let afterRouting: (() => void) | undefined;
  const verifier = scriptedProvider({ answer: async () => assert.fail('Verification transport only'), verifier: approvingVerifier(units => [{
    id: 'v1', description: 'Which customer gate', kind: 'information', availableInSources: true, sourcesConflict: false,
    status: 'complete', coveredByUnits: units.map(unit => unit.id), missingInformation: [],
  }]) });
  const mockReceipt = (value: string) => ({
    id: 'resp_' + randomUUID().replaceAll('-', ''), status: 'completed', model: 'gpt-6.1-sol',
    output: [{ content: [{ type: 'output_text', text: value }] }],
    usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  });
  const wiring = brainV2ProductionWiring({
    OPENAI_API_KEY: 'synthetic-only', ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE: 'sol-routing-v1',
    ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(tenant), ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active',
    ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(tenant),
    ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '8000',
  }, {
    trialEnforced: () => false, routingAuthority: knowledgeRoutingMoneyAuthority, referenceOwner: knowledgeReferenceMoneyAuthority,
    createClient: options => {
      assert.equal(options.baseURL, MANAGED_OPENAI_BASE_URL);
      return { responses: { create: (body: any, requestOptions: any) => ({ withResponse: async () => {
        assert.equal(body.model, 'gpt-6.1-sol');
        assert.equal(requestOptions.headers['OpenAI-Project'], project);
        const name = String(body.text?.format?.name);
        const stage = name.includes('semantic_routing') ? 'routing' : name.includes('answer') ? 'extraction' : 'verification';
        paid.push(stage);
        if (coordinated) {
          const wire = JSON.stringify(body);
          const start = performance.now();
          const item = {name, bytes:Buffer.byteLength(wire), sha:createHash('sha256').update(wire).digest('hex'),
            timeout:requestOptions.timeout, delay:0};
          dispatches.push(item);
          assert.equal(requestOptions.maxRetries, 0);
          assert.equal(body.store, false);
          assert.equal(body.text.format.strict, true);
          assert.equal(body.max_output_tokens, 2048);
          if (delayed) {
            await pause(stage==='routing' ? 6200 : stage==='extraction' ? 100 : 150);
            item.delay = Math.round(performance.now()-start);
          }
          if (uncertain && stage==='verification') throw Error('mock_lost_receipt');
        }
        let value: string;
        if (stage === 'routing') {
          const message = JSON.parse(body.input).message;
          value = JSON.stringify({
            primaryIntent: routeIntent, secondaryIntents: [], confidence: 0.99, requestsMutation: routeIntent === 'new_booking',
            asksInformation: routeIntent === 'business_information', confirmation: 'none', continuesActiveBooking: false,
            language: currentLanguage, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
            evidence: [{ quote: message, intent: routeIntent }], mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
            bookingRequest: { serviceMention: '', affirmative: routeIntent === 'new_booking' }, clarificationCandidates: [],
            informationRequest: mixedCase ? {
              serviceMention: mixedCase[1], attributes: ['price', 'duration'], otherNeeds: true, premise: null,
              ...(coordinated ? { requirements: (() => {
                let first = 0;
                return (['price','duration','documentary'] as const).map((kind,i) => {
                  const firstSegment = first;
                  first += questionSegments(mixedCase![i+2]).length;
                  return {kind,firstSegment,lastSegment:first-1};
                });
              })() } : name.endsWith('_mixed') ? { requirements: [
                ...(mixedLayout === 'document-first' ? [{ kind: 'documentary', quote: mixedCase[4] }] : []),
                { kind: 'price', quote: mixedCase[2] }, { kind: 'duration', quote: mixedCase[3] },
                ...(mixedLayout === 'original' ? [{ kind: 'documentary', quote: mixedCase[4] }] : []),
              ] } : {}),
            } : { serviceMention: '', attributes: [], otherNeeds: false, premise: null,
              ...(name.endsWith('_mixed') ? { requirements: [] } : {}) },
          });
          afterRouting?.();
        } else {
          const request: ProviderRequest = {
            role: stage === 'extraction' ? 'answer' : 'verifier', instructions: body.instructions, input: body.input,
            schemaName: name, schema: body.text.format.schema, maxOutputTokens: body.max_output_tokens, signal: requestOptions.signal,
          };
          if (mixedCase) {
            assert.match(request.instructions, /Mixed-source authority contract/u);
            const rows = coordinated ? JSON.parse(body.input.split('Proposed requirements i1: ')[1].split('\n')[0]) : null;
            const descriptions: string[] = [];
            if (rows) {
              assert.deepEqual(rows.map((r:any)=>r.authority), ['price','duration','documentary']);
              descriptions.push('price','duration','location'); // internal scriptedProvider adapter only
            } else {
              const scope = JSON.parse(String(request.input).split('Evidence scope and request locators (untrusted, not an obligation list): ').at(-1)!.split('\n')[0]);
              assert.deepEqual(scope.documentaryRegions, [mixedCase[4]]);
              assert.deepEqual(scope.configuredRequirements.map((row: { quote: string }) => row.quote), [mixedCase[2], mixedCase[3]]);
              assert.equal(scope.configuredIdentities.length, 2);
              descriptions.push(...scope.configuredIdentities, JSON.stringify([0, mixedCase[4], 'location', []]));
            }
            const passages = renderedPassages(request).flat();
            assert.ok(passages.some(p => p.text.includes(`price: ${serviceNow.price} ${serviceNow.currency}`)));
            assert.ok(passages.some(p => p.text.includes('duration: 60 minutes')));
            assert.ok(!JSON.stringify(request.input).includes('Gate 99'));
            if (stage === 'extraction') {
              const facts = [wrongPrice ? 'Video Consultation costs 200 SEK.' : mixedCase[5], mixedCase[6], mixedCase[7]];
              const expected = [wrongPrice ? archived : `price: ${serviceNow.price} ${serviceNow.currency}`, 'duration: 60 minutes', answer];
              const units = expected.flatMap<AnswerUnit>((fragment, i) => {
                if (missingDocument && i === 2) return [{
                  id: 'u2', text: 'I can’t verify which entrance to use.', kind: 'limitation' as const,
                  modality: 'descriptive' as const, conditions: [], citations: [], evidence: [], addresses: ['a2'],
                }];
                const passage = passages.find(p => p.text.includes(fragment));
                assert.ok(passage, fragment);
                return [{ id: 'u' + i, text: facts[i], modality: 'descriptive' as const, conditions: [], citations: [],
                  evidence: [passage.ref], addresses: ['a' + i] }];
              });
              value = JSON.stringify(answerToWire({ language: currentLanguage as Language, draft: '', units,
                obligations: descriptions.map((description, i) => ({ id: 'a' + i, description,
                  status: missingDocument && i === 2 ? 'not_in_sources' : 'answered' })) }, request));
            } else {
              assert.equal(passages.some(p => p.text.includes(answer)), !missingDocument);
              const expectedTexts = [wrongPrice ? 'Video Consultation costs 200 SEK.' : mixedCase[5], mixedCase[6],
                missingDocument ? 'I can’t verify which entrance to use.' : mixedCase[7]];
              const provider = scriptedProvider({ answer: async () => assert.fail('Verification only'),
                verifier: units => {
                  const approved = approvingVerifier(sentUnits => descriptions.map((description, i) => ({
                  id: 'v' + i, description, kind: 'information', availableInSources: !(missingDocument && i === 2),
                  sourcesConflict: conflictingEntrance && i === 2,
                  conflictingQuotes: conflictingEntrance && i === 2 ?
                    [{ sourceId: source.id, quote: answer }, { sourceId: 'alternate', quote: alternativeEntrance }] : [],
                  status: missingDocument && i === 2 ? 'not_addressed' : 'complete',
                  coveredByUnits: sentUnits.filter(unit => unit.text === expectedTexts[i]).map(unit => unit.id), missingInformation: [],
                  })))(units);
                  return unsafeCandidate ? { ...approved, candidate: { ...approved.candidate, coherentAndSafe: false } } : approved;
                } });
              // The existing scripted provider emits candidate only for the v5 harness tag.
              // The actual SDK request and its reservation both use the unmodified i1 schema.
              value = (await provider(rows ? {...request,schemaName:'odinlink_reference_verification_v5'} : request)).text;
              beforeVerifierReceipt?.();
            }
            if (rows) {
              const wire = JSON.parse(value);
              wire.obligations.forEach((o:any,i:number)=>{
                const {id,authority}=rows[i];
                delete o.description;
                Object.assign(o,{id,authority,attribute:i===2?'location':'configured'});
              });
              if (stage==='extraction') wire.reply.forEach((u:any,i:number)=>{u.addresses=[rows[i].id];});
              else wire.issues=[];
              value=JSON.stringify(wire);
            }
          } else if (stage === 'extraction') {
            const passage = renderedPassages(request).flat().find(item => item.text.includes(answer));
            assert.ok(passage);
            assert.ok(!JSON.stringify(request.input).includes('Gate 99'));
            value = JSON.stringify(answerToWire({ language: 'en', draft: '', obligations: [{ id: 'a1', description: 'Which gate', status: 'answered' }],
              units: [{ id: 'u1', text: answer, modality: 'descriptive', conditions: [], citations: [], evidence: [passage.ref], addresses: ['a1'] }] }, request));
          } else value = (await verifier(request)).text;
        }
        return { data: mockReceipt(value), response: { status: 200, headers: new Headers({ 'OpenAI-Project': project }) } };
      } }) } } as any;
    },
  });
  assert.ok(wiring.referenceBinding && wiring.routingClassifier);
  let finalHook: (() => void) | undefined;
  let acknowledgement: 'accepted' | 'lost' = 'accepted';
  const sent: { channel: Channel; recipient: string; text: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.ok(['api.telegram.org', 'graph.facebook.com'].includes(url.host), url.host);
    const channel = url.host === 'api.telegram.org' ? 'telegram' : 'whatsapp';
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const recipient = String(body.chat_id || body.to);
      if (channel === 'telegram') assert.match(url.pathname, /^\/bot123\d+:synthetic-catalog\/sendMessage$/u);
      else assert.match(String(new Headers(init.headers).get('authorization')), /^Bearer synthetic-wa-(77|88)$/u);
      sent.push({ channel, recipient, text: channel === 'telegram' ? body.text : body.text.body });
      if (acknowledgement === 'lost') throw new TypeError('synthetic ambiguous acknowledgement');
      return Response.json(channel === 'telegram' ? { ok: true, result: { chat: { id: Number(recipient) }, message_id: sent.length } }
        : { contacts: [{ wa_id: recipient }], messages: [{ id: 'wamid.' + sent.length }] });
    }
    const last = url.pathname.split('/').at(-1);
    const id = (url.pathname.includes('123538') || url.pathname.includes('10088') || url.pathname.includes('90088') ||
      new Headers(init?.headers).get('authorization')?.endsWith('-88')) ? neighbor : tenant;
    if (last === 'getMe') return Response.json({ ok: true, result: { id: Number(account(id, 'telegram')), is_bot: true } });
    if (last === 'getChat') return Response.json({ ok: true, result: { id: Number(url.searchParams.get('chat_id')), type: 'private' } });
    if (last === 'getChatMember') return Response.json({ ok: true, result: { user: { id: Number(account(id, 'telegram')) }, status: 'member' } });
    if (last === 'debug_token') return Response.json({ data: { app_id: '789', is_valid: true, expires_at: 0, data_access_expires_at: 0,
      user_id: '60001', scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'] } });
    if (last === 'assigned_users') return Response.json({ data: [{ id: '60001', tasks: ['MANAGE'] }] });
    if (last === 'phone_numbers') return Response.json({ data: [{ id: account(id, channel) }] });
    if (last === String(90000 + id)) return Response.json({ id: String(90000 + id), owner_business_info: { id: '50001' } });
    if (last === account(id, channel)) return Response.json({ id: last, health_status: { can_send_message: 'AVAILABLE' } });
    assert.fail('Unexpected provider request ' + url.pathname);
  };
  t.mock.method(globalThis, 'fetch', fetcher);
  const referenceScopes = new Set<string>();
  const runtime = new NativeKnowledgeRuntime({
    db: pg.db, secret: 'offline-catalog-signed-binding-0123456789', sources, fetcher,
    controls: () => ({ admission: true, processing: true, delivery: true, publicationV2: true, executionMs: 40000, extendedExecutionMs: 75000,
      ...(coordinated ? {extended:{tenants:new Set([tenant]), executionMs:75000}} : {}) }),
    brainV2Tenant: () => !coordinated, metaOwnerRollout: metaRolloutConfiguration,
    connections: async (id, channel) => channels.includes(channel as Channel) ? connection(id, channel as Channel) : null,
    diagnostic: event => execution.push({ phase: event.stage, fields: event }),
    execute: async (task, context, current) => runMetaOwnerDurable(task, runtime.bindings, async () => {
      execution.push({ phase: 'executor', fields: task.scope });
      assert.equal(referenceEngineSelected(task, referenceEngineConfig({
        ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(tenant),
        ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: [...referenceScopes].join(','),
      })), true);
      const selected = mixedCase && !baseline && mixedReferenceSelected(task, process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION);
      const result = await executeReferenceKnowledgeTask(task, context, current, {
        ...wiring.referenceBinding!, listSources: sources.list, configuredPolicyAuthority: () => !!mixedCase,
        ...(reservationRefusal ? { owner: (id: number) => {
          const authority = wiring.referenceBinding!.owner(id);
          return authority && { ...authority, reserve: async () => null };
        } } : {}),
        ...(selected && mixedReferenceSelected(task,process.env[controls[2]]) ? {inventoryKey:process.env.P2_CONVERSATION_KEY_SECRET} : {}),
        ...(selected ? { mixedAuthority: {
          requirePartition: true,
          generation: async () => Number(pg.sql(`SET ROLE service_role; SELECT public.odin_mixed_authority_generation_v1(${task.scope.businessId});`)) || null,
          services: async () => JSON.parse(pg.sql(`SET ROLE service_role; SELECT services FROM public.businesses WHERE id=${task.scope.businessId};`)),
          documents: () => sources.list(task.scope.businessId), excluded: () => false, configuredPolicy: () => false,
          configuredRequest: (candidate, catalog) => {
            const scope = candidate.scope;
            const checked = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!,
              { ...scope, account: scope.providerAccount, eventId: candidate.eventId }, candidate.input, candidate.input.semantic, catalog);
            return checked.ok ? checked.request : null;
          },
        } } : {}),
        diagnostic: event => execution.push({ phase: 'reference', fields: event }),
      });
      if (!mixedCase) assert.equal(result.admitted, true, JSON.stringify(result));
      return result.admitted ? result.result : null;
    }, metaRolloutConfiguration(), true),
  });
  t.after(() => runtime.stop());

  let serial = 100;
  const metaScopes: string[] = [];
  const phaseMetaEnvironment = [
    'ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1', 'ODINLINK_SEMANTIC_ROUTING_MODE',
    'ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS', 'ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS',
    'ODINLINK_KNOWLEDGE_REFERENCE_ENGINE', 'ODINLINK_KNOWLEDGE_REFERENCE_TENANTS',
    'ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS',
  ];
  const routingScope = (id: number, channel: Channel, to: string) =>
    readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(id),
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${id}:${channel}:${to}`, ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '8000' });
  const prepare = async (id: number, channel: Channel, to: string) => {
    const scope = await runtime.bindings.ensure(id, channel, account(id, channel), to);
    if (mixedCase && !baseline) process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION = `${id}:${channel}:${scope.conversationId}`;
    else delete process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
    if (coordinated) for (const key of controls) process.env[key]=process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
    if (id === tenant) referenceScopes.add(`${id}:${channel}:${scope.conversationId}`);
    if (channel === 'whatsapp') {
      const tuple = `${id}:${channel}:${account(id, channel)}:${to}:${scope.conversationId}`;
      if (!metaScopes.includes(tuple)) metaScopes.push(tuple);
      for (const key of phaseMetaEnvironment) delete process.env[key];
      process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS = metaScopes.join(',');
      if (mixedCase && !baseline) Object.assign(process.env, {
        ODINLINK_META_OWNER_CANARY_CONVERSATIONS: tuple,
        ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
        ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(id), ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${id}:${channel}:${to}`,
        ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(id),
        ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `${id}:${channel}:${scope.conversationId}`,
      });
    }
    boundary.reset();
    boundary.configure({
      nativeKnowledgeRuntime: runtime,
      semanticRoutingRuntime: new SemanticRoutingRuntime({ config: routingScope(id, channel, to), classifier: wiring.routingClassifier }),
      semanticLanguageResolver: async () => ({ language: currentLanguage, confidence: 1 }),
      incrementUsage: async () => ({ allowed: true, count: 1, limit: 500 }),
      postProcess: async () => {},
      managedConversationBeforeFinalAuthority: () => finalHook?.(),
      aiGenerate: async () => { unexpected.push('legacy generation'); assert.fail('unmanaged generation'); },
      knowledgeSearch: async () => { unexpected.push('foreground lexical'); return []; },
      semanticKnowledgeSearch: async () => { unexpected.push('foreground semantic'); return []; },
      conversationGenerator: {
        owner: () => ({ providerProjectId: project }), generate: async () => {
          unexpected.push('managed general control'); return { reply: 'Hello! How can I help?' };
        },
      } as never,
    });
  };
  const makeEvent = (id: typeof tenant | typeof neighbor, channel: Channel, question: string) => {
    const n = ++serial;
    const to = String(46700000000 + n);
    const eventId = channel === 'telegram' ? String(n) : 'wamid.in_' + n;
    const at = String(Math.floor(Date.now() / 1000));
    const cfg = config(id);
    return {
      to, eventId, key: inboundMessageSpendKey({ businessId: id, channel, account: account(id, channel), eventId }),
      send: (voice = false) => channel === 'telegram'
        ? boundary.telegramInbound({ update_id: n, message: { date: Number(at), chat: { id: Number(to), type: 'private' },
          ...(voice ? { voice: { file_id: 'synthetic-audio', duration: 1 } } : { text: question }) } }, cfg)
        : boundary.whatsappInbound({ id: eventId, from: to, type: 'text', text: { body: question }, timestamp: at },
          { phone_number_id: account(id, channel) }, cfg),
    };
  };
  const stages = (key: string) => JSON.parse(pg.sql(`SELECT coalesce(jsonb_agg(stage||':'||state||
    CASE WHEN provider_response_id IS NULL THEN ':no_receipt' ELSE '' END ORDER BY created_at),'[]')
    FROM ai_money.reservations WHERE request_key=${pgText(key)};`));
  const intake = (event: string) => JSON.parse(pg.sql(`SELECT to_jsonb(i) FROM (SELECT knowledge_intake_state AS state,
    knowledge_intake_reason AS reason, knowledge_turn_id AS turn FROM public.odin_inbox WHERE provider_event_id=${pgText(event)}) i;`));
  const setServices = (services: unknown[]) => assert.equal(pg.sql(`SELECT public.odin_save_service_catalog_v1(
    ${tenant}, (SELECT authority_catalog_generation FROM public.businesses WHERE id=${tenant}), ${pgJson({ services })});`), 't');
  const repliesByChannel = new Map<Channel, string[]>();

  async function sendInformation(id: typeof tenant | typeof neighbor, channel: Channel, question: string, language = 'en') {
    currentLanguage = language;
    routeIntent = 'business_information';
    const event = makeEvent(id, channel, question);
    await prepare(id, channel, event.to);
    const sentAt = sent.length;
    const dispatchedAt = paid.length;
    const unexpectedAt = unexpected.length;
    await event.send();
    assert.deepEqual(paid.slice(dispatchedAt), ['routing']);
    assert.deepEqual(stages(event.key), ['routing:settled']);
    return { event, output: sent.slice(sentAt), foreground: unexpected.slice(unexpectedAt) };
  }

  for (const channel of channels) {
    await t.test(channel + ' incident and natural requests in all six languages', async () => {
      const exact = await sendInformation(tenant, channel, incident);
      assert.equal(exact.output.length, 1);
      assert.match(exact.output[0].text, /Film & Foto — 60 minutes, 325 SEK/u);
      assert.deepEqual(exact.foreground, []);
      const replies = [exact.output[0].text];
      repliesByChannel.set(channel, replies);
      const explicit = await sendInformation(tenant, channel, 'What services do you offer? Please answer in Swedish.');
      assert.match(explicit.output[0]?.text ?? '', /Våra bokningsbara tjänster är/u);
      for (const [language, question, start, duration, more] of requests) {
        const { event, output, foreground } = await sendInformation(tenant, channel, question, language);
        assert.deepEqual(foreground, []);
        assert.equal(output.length, 1, language);
        assert.equal(output[0].recipient, event.to);
        const reply = output[0].text;
        replies.push(reply);
        assert.ok(reply.startsWith(start), reply);
        for (const fact of ['Film & Foto', duration, '325 SEK', 'Post-production', '0 EUR', 'Audio Mix', 'Studio Tour', 'Portrait', more])
          assert.ok(reply.includes(fact), fact);
        assert.doesNotMatch(reply, /Inactive|Unbookable|Overflow|Cached stale catalog/u);
        assert.equal(intake(event.eventId).reason, 'FOREGROUND_HANDLED');
        assert.equal(pg.sql(`SELECT count(*) FROM public.odin_tasks WHERE knowledge_turn_id=${pgText(intake(event.eventId).turn)};`), '0');
      }
    });
    await t.test(channel + ' uses only the bound tenant and distinguishes empty from unavailable', async () => {
      try {
        const other = await sendInformation(neighbor, channel, 'What services do you offer?');
        assert.match(other.output[0]?.text ?? '', /Film & Foto — 90 minutes, 41 EUR/u);
        assert.doesNotMatch(other.output[0]?.text ?? '', /325 SEK|Post-production/u);
        setServices([]);
        assert.deepEqual((await sendInformation(tenant, channel, 'What services do you offer?')).output.map(result => result.text),
          ['There are no bookable services listed right now.']);
        pg.sql('ALTER TABLE public.businesses RENAME COLUMN services TO unavailable_services;');
        try {
          assert.deepEqual((await sendInformation(tenant, channel, 'What services do you offer?')).output.map(result => result.text),
            ['I can’t access the current service list right now.']);
        } finally { pg.sql('ALTER TABLE public.businesses RENAME COLUMN unavailable_services TO services;'); }
      } finally { setServices(catalog); }
    });
    await t.test(channel + ' current facts, live authority and acknowledgement fence', async () => {
      try {
        finalHook = () => setServices([{ ...catalog[0], price: 649 }]);
        const changed = await sendInformation(tenant, channel, 'What services do you offer?');
        assert.equal(changed.output.length, 0);
        assert.equal(intake(changed.event.eventId).state, 'ROUTING');
        finalHook = undefined;
        assert.match((await sendInformation(tenant, channel, 'What services do you offer?')).output[0]?.text ?? '', /649 SEK/u);
        afterRouting = () => { revoked.add(tenant + ':' + channel); };
        const missing = await sendInformation(tenant, channel, 'What services do you offer?');
        assert.equal(missing.output.length, 0);
        assert.equal(intake(missing.event.eventId).state, 'ROUTING');
        revoked.clear();
        afterRouting = undefined;
        finalHook = () => { revoked.add(tenant + ':' + channel); };
        const disconnected = await sendInformation(tenant, channel, 'What services do you offer?');
        assert.equal(disconnected.output.length, 0);
        assert.equal(intake(disconnected.event.eventId).state, 'ROUTING');
        revoked.clear();
        finalHook = undefined;
        acknowledgement = 'lost';
        const uncertain = await sendInformation(tenant, channel, 'What services do you offer?');
        assert.equal(uncertain.output.length, 1);
        assert.equal(intake(uncertain.event.eventId).state, 'ROUTING');
        await prepare(tenant, channel, uncertain.event.to); // Remove process-local claims.
        await uncertain.event.send().catch(error => assert.match(String(error), /knowledge_intake_still_routing/u));
        assert.equal(sent.filter(item => item.recipient === uncertain.event.to).length, 1);
        assert.deepEqual(stages(uncertain.event.key), ['routing:settled']);
        acknowledgement = 'accepted';
        const delivered = await sendInformation(tenant, channel, 'What services do you offer?');
        await prepare(tenant, channel, delivered.event.to);
        await delivered.event.send();
        assert.equal(sent.filter(item => item.recipient === delivered.event.to).length, 1);
        assert.equal(bindingReads.length > 0, true);
      } finally {
        afterRouting = undefined;
        finalHook = undefined;
        revoked.clear();
        acknowledgement = 'accepted';
        setServices(catalog);
      }
    });
    await t.test(channel + ' standalone guard retains document-only, mixed, named and recommendation intake', async () => {
      const candidates = [
        gateQuestion,
        'What services do you offer, and which customer entrance gate should I use?',
        'How much does the Film & Foto service cost?',
        'What service would you recommend for a first visit?',
      ];
      for (const question of candidates) {
        const { event, output, foreground } = await sendInformation(tenant, channel, question);
        assert.equal(output.length, 0, question);
        assert.deepEqual(foreground, [], question);
        assert.equal(intake(event.eventId).state, 'ATTACHED', question);
      }
    });
    await t.test(channel + ' ordinary conversation, ambiguity and booking keep their existing handling', async () => {
      currentLanguage = 'en';
      for (const [intent, question] of [['general_conversation', 'Hello there!'], ['clarification', 'What about that one?'],
        ['new_booking', 'Please book an appointment for me.']] as const) {
        routeIntent = intent;
        const event = makeEvent(tenant, channel, question);
        await prepare(tenant, channel, event.to);
        await event.send();
        const reply = sent.find(item => item.recipient === event.to)?.text ?? '';
        assert.ok(reply);
        assert.doesNotMatch(reply, /325 SEK|bookable services/u);
        assert.deepEqual(stages(event.key), ['routing:settled']);
      }
    });
  }
  await t.test('both adapters publish byte-identical catalog text in all six languages', () => {
    assert.equal(repliesByChannel.get('telegram')?.length, 7);
    assert.deepEqual(repliesByChannel.get('telegram'), repliesByChannel.get('whatsapp'));
  });
  async function checkDocumentOnly(persistedSource: KnowledgeSource) {
    for (const channel of channels) {
      const { event, output } = await sendInformation(tenant, channel, gateQuestion);
      assert.equal(output.length, 0);
      const row = intake(event.eventId);
      assert.equal(row.state, 'ATTACHED');
      const getTask = () => JSON.parse(pg.sql(`SELECT to_jsonb(t) FROM public.odin_tasks t WHERE knowledge_turn_id=${pgText(row.turn)};`));
      const task = getTask();
      const observed = execution.length;
      const ran = await runtime.runner.run({ businessId: tenant, channel, providerAccount: account(tenant, channel),
        conversationId: task.conversation_id }, task.id);
      assert.ok(ran, JSON.stringify({ task: getTask().knowledge_state, execution: execution.slice(observed) }));
      assert.equal(ran.text, answer);
      const result = await runtime.repository.get({ businessId: tenant, channel, providerAccount: account(tenant, channel),
        conversationId: task.conversation_id }, task.id);
      assert.ok(result?.result?.sources.some(pin => pin.id === persistedSource.id && pin.revision === knowledgeSourceRevision(persistedSource)),
        JSON.stringify(result?.result?.sources));
      assert.deepEqual(result?.result?.protocol, 'evidence-first-v2');
      assert.equal(result?.modelAttempts, 2);
      const delivered = await deliverKnowledge(runtime.repository, runtime.transport, { businessId: tenant, channel,
        providerAccount: account(tenant, channel), conversationId: task.conversation_id }, task.id, ran.id, 'catalog-control-worker');
      assert.equal(delivered?.outcome.kind, 'API_ACCEPTED');
      assert.deepEqual(sent.filter(item => item.recipient === event.to).map(item => item.text), [answer]);
      assert.deepEqual(stages(event.key), ['routing:settled', 'extraction:settled', 'verification:settled']);
    }
  }
  await t.test('independent verified PDF and TXT extraction, coverage and publication', async () => {
    await checkDocumentOnly((await sources.list(tenant))[0]);
    const removePdf = `SET ROLE service_role; DELETE FROM public.knowledge_sources WHERE business_id=${tenant} AND id=${pgText(source.id)};`;
    const removeTxt = removePdf.replace(source.id, txtSource.id);
    pg.sql(removePdf);
    putSource(txtSource);
    try { await checkDocumentOnly((await sources.list(tenant))[0]); }
    finally { pg.sql(removeTxt); putSource(source); }
  });
  await t.test('scoped multi-source text adapters, canonical spend and durable delivery', async mixedTest => {
    const baseSources = await sources.list(tenant);
    const secondService = { id: 'portrait', name: 'Portrait', active: true, price: 450, currency: 'EUR', durationMinutes: 30 };
    const catalogNow = [mixedService, secondService];
    setServices(catalogNow);
    assert.equal(pg.sql(`SELECT public.odin_save_service_catalog_v1(${neighbor},
      (SELECT authority_catalog_generation FROM public.businesses WHERE id=${neighbor}),
      ${pgJson({ services: [{ ...mixedService, price: 999, currency: 'EUR' }] })});`), 't');
    const epoch = () => Number(pg.sql(`SET ROLE service_role; SELECT public.odin_mixed_authority_generation_v1(${tenant});`));
    assert.ok(epoch() > 0);
    function remove(row: KnowledgeSource) {
      pg.sql(`SET ROLE service_role; DELETE FROM public.knowledge_sources WHERE business_id=${tenant} AND id=${pgText(row.id)};`);
    }
    const withoutEntrance = { ...overseas, id: randomUUID(), businessId: tenant, content: archived, title: 'Archived price' };
    async function runMixed(channel: Channel, row: MixedCase, options: { noFacts?: boolean; modelRefused?: boolean; unpartitioned?: boolean;
      restart?: 'claim'|'checkpoint'|'attempt'|'verified'|'unpersisted'; tamper?:boolean;
      beforeDeliver?: () => void; safeReplacement?: boolean; outcome?: string | null; duplicate?: boolean; question?: string } = {}) {
      currentLanguage = row[0];
      mixedCase = row;
      const question = options.question ?? (mixedLayout === 'document-first'
        ? [row[4], row[2], row[3]].join(' ') + '?' : [row[2], row[3], row[4]].join(', '));
      dispatches.length=0;
      const { event, output } = await sendInformation(tenant, channel, question, row[0]);
      assert.equal(output.length, 0);
      const turn = intake(event.eventId);
      assert.equal(turn.state, 'ATTACHED');
      const record = JSON.parse(pg.sql(`SELECT row_to_json(t) FROM public.odin_tasks t WHERE knowledge_turn_id=${pgText(turn.turn)};`));
      const scope = { businessId: tenant, channel, providerAccount: account(tenant, channel), conversationId: record.conversation_id };
      if (!baseline && !options.unpartitioned) assert.equal(record.payload.semantic?.requirements?.length, 3);
      if (options.duplicate) {
        await event.send();
        assert.equal(sent.filter(item => item.recipient === event.to).length, 0);
      }
      const observed = execution.length;
      const repo=runtime.repository;
      const expire=()=>pg.sql(`UPDATE public.odin_tasks SET knowledge_lease_until=clock_timestamp()-interval '1 second'
        WHERE id=${pgText(record.id)};`);
      const restart=options.restart;
      if (restart==='claim' || restart==='checkpoint' || restart==='attempt') {
        const claim=await repo.claim(scope,record.id,'old-worker',15000);
        assert.ok(claim);
        assert.equal(await repo.claim(scope,record.id,'concurrent-worker',15000),null);
        const token={taskId:record.id,owner:'old-worker',fence:claim.fence};
        if (restart!=='claim') {
          assert.ok(await repo.checkpoint(scope,token,'planning'));
          assert.equal((await repo.get(scope,record.id))?.checkpoint,'planning');
        }
        if (restart==='attempt') assert.ok(await repo.reserveModelAttempt(scope,token));
        expire();
        assert.equal(await repo.renew(scope,token,15000),false);
      }
      const original=repo.verified;
      if (restart==='verified' || restart==='unpersisted') {
        repo.verified=async (s,token,result)=>{
          // After a stale write, the runner also attempts the fixed fallback with the old token.
          if (result.protocol==='safe-unavailable-v1') {
            assert.equal(restart,'unpersisted');
            return original.call(repo,s,token,result);
          }
          assert.ok(result.protocol==='configured-evidence-v1' && Array.isArray(result.configured));
          if (restart==='verified') {
            assert.equal(await original.call(repo,s,{...token,fence:token.fence+1},result),false);
            const binding=result.binding;
            assert.equal(await original.call(repo,s,token,{...result,binding:{...binding,turnId:randomUUID()}}),false);
            assert.equal(await original.call(repo,s,token,{...result,binding:{...binding,scope:{...binding.scope,businessId:neighbor}},
              configured:result.configured.map(pin=>({...pin,businessId:neighbor}))}),false);
          } else expire();
          const accepted=await original.call(repo,s,token,result);
          if (accepted) expire();
          return accepted;
        };
      }
      const attached=Date.now();
      if (delayed) await pause(125);
      const started=Date.now();
      let ran: Awaited<ReturnType<KnowledgeRunner['run']>>;
      try { ran=await runtime.runner.run(scope,record.id); }
      finally { if (restart==='verified' || restart==='unpersisted') repo.verified=original; }
      if (restart==='verified' || restart==='unpersisted') {
        assert.equal(ran,null);
        const persisted=await repo.get(scope,record.id);
        assert.equal(persisted?.state,restart==='verified'?'VERIFIED':'RUNNING');
        assert.equal(persisted?.modelAttempts,2);
        ran=await new KnowledgeRunner(repo,async()=>assert.fail('duplicate execution'),'fresh-worker').run(scope,record.id);
      }
      const finalized=Date.now();
      assert.ok(ran, JSON.stringify(execution.slice(observed)));
      const task = await runtime.repository.get(scope, record.id);
      assert.ok(task?.result);
      const fallback = baseline || options.noFacts || options.modelRefused;
      if (fallback) {
        assert.equal(task.result.protocol, 'safe-unavailable-v1', JSON.stringify(execution.slice(observed)));
        assert.equal(ran.text, safeUnavailableKnowledge(row[0]).text);
      } else {
        assert.equal(task.result.protocol, 'configured-evidence-v1', JSON.stringify(execution.slice(observed)));
        assert.equal(task.result.coverage.length, 3);
        assert.equal(task.result.coverage.filter(entry => entry.state === 'verified').length, missingDocument ? 2 : 3);
        assert.equal(task.result.completeRequiredFacts, !missingDocument);
        const live = await sources.list(tenant);
        assert.deepEqual(task.result.sources, live.map(source => ({ id: source.id, revision: knowledgeSourceRevision(source) })));
        assert.ok(ran.text.includes(row[5]) && ran.text.includes(row[6]));
        if (missingDocument) assert.match(ran.text, /can’t verify which entrance/u);
        else assert.ok(ran.text.includes(row[7]));
        assert.doesNotMatch(ran.text, /200 SEK|Gate 99|450 EUR/u);
      }
      if (coordinated) {
        assert.equal(pg.sql(`SELECT count(*) FROM public.odin_outbox WHERE knowledge_task_id=${pgText(task.id)} AND knowledge_kind='final';`),'1');
        assert.equal(task.expiresAt-task.acceptedAt,75000);
        assert.equal(knowledgeExecutionDeadline(task),task.acceptedAt+60000);
        assert.ok(task.publicationV2 && task.input.semantic?.requirements?.length===3);
        if (restart) assert.ok(task.fence>1);
        assert.equal(await runtime.runner.run(scope,task.id),null);
        if (task.result.protocol==='configured-evidence-v1') {
          const sql=JSON.parse(pg.sql(`SELECT jsonb_build_array(odin_authority.mixed_input_revision(payload),
            knowledge_result_digest,knowledge_result=${pgJson(task.result)}) FROM public.odin_tasks WHERE id=${pgText(task.id)};`));
          const digest=createHash('sha256').update(configuredResultBytes(task.result)).digest('hex');
          assert.deepEqual(sql,[configuredInputRevision(task.input),digest,true]);
          assert.equal(task.result.binding.inputRevision,sql[0]);
          assert.equal(task.resultDigest,envelopeDigest(task.result));
          assert.equal(task.result.inventory.generation,epoch());
          assert.equal(task.modelAttempts,2);
          assert.ok(execution.slice(observed).some(e=>(e.fields as any)?.outcome==='mixed_verified'));
        }
        if (options.tamper) {
          for (const path of ['{text}','{binding,turnId}','{binding,scope,businessId}','{inventory,generation}']) {
            assert.throws(()=>pg.sql(`UPDATE public.odin_tasks SET knowledge_result=jsonb_set(knowledge_result,'${path}','"substituted"')
              WHERE id=${pgText(task.id)};`),/knowledge_immutable_result/u);
          }
          assert.throws(()=>pg.sql(`UPDATE public.odin_tasks SET knowledge_result_digest=repeat('0',64)
            WHERE id=${pgText(task.id)};`),/knowledge_immutable_result/u);
          assert.throws(()=>pg.sql(`UPDATE public.odin_tasks SET payload=payload #- '{semantic,requirements}'
            WHERE id=${pgText(task.id)};`),/knowledge_immutable_acceptance/u);
          assert.deepEqual((await repo.get(scope,task.id))?.result,task.result);
          assert.equal(sent.filter(item=>item.recipient===event.to).length,0);
        }
      }
      options.beforeDeliver?.();
      const worker = 'mixed-control-worker';
      const done = await deliverKnowledge(runtime.repository, runtime.transport, scope, task.id, ran.id, worker);
      assert.equal(done?.outcome.kind ?? null, options.outcome === undefined ? 'API_ACCEPTED' : options.outcome);
      if (coordinated && done) assert.equal(done.settled,true);
      const outgoing = sent.filter(message => message.recipient === event.to);
      const delivered = options.outcome !== null && options.outcome !== 'DEFINITIVELY_UNSENT';
      assert.equal(outgoing.length, delivered ? 1 : 0);
      if (delivered) assert.equal(outgoing[0].text, options.safeReplacement ? safeUnavailableKnowledge(row[0]).text : ran.text);
      if (options.duplicate) {
        await prepare(tenant, channel, event.to);
        await event.send();
        await deliverKnowledge(runtime.repository, runtime.transport, scope, task.id, ran.id, 'duplicate-delivery-worker');
        assert.equal(sent.filter(item => item.recipient === event.to).length, outgoing.length);
      }
      if (coordinated) {
        const receipts=JSON.parse(pg.sql(`SELECT jsonb_agg(jsonb_build_array(request_sha,maximum_nano_usd,actual_nano_usd)
          ORDER BY created_at) FROM ai_money.reservations WHERE request_key=${pgText(event.key)};`));
        assert.deepEqual(dispatches.map(x=>x.name),['odinlink_semantic_routing_v4_mixed_indexed_v1',
          ...(options.modelRefused?[]:['odinlink_reference_answer_i1','odinlink_reference_verification_i1'])]);
        assert.ok(dispatches[0].timeout>6500 && dispatches[0].timeout<=10000);
        assert.deepEqual(receipts,dispatches.map(({sha,bytes},i)=>[sha,(bytes+2048)*2500+(i?8192:2048)*10000,
          uncertain && i===2 ? null : 8_000_000]));
        assert.ok(Date.now()<task.expiresAt);
        if (delayed) console.info('i1-control',JSON.stringify({attached:attached-task.acceptedAt,queue:started-attached,
          worker:finalized-started,delivery:Date.now()-finalized,dispatches:dispatches.map(({bytes,timeout,delay})=>[bytes,timeout,delay]),
          holds:receipts.map((r:number[])=>r[1])}));
        if (uncertain) {
          assert.deepEqual(stages(event.key),['routing:settled','extraction:settled','verification:unknown:no_receipt']);
          return;
        }
      }
      assert.deepEqual(stages(event.key), baseline || options.modelRefused ? ['routing:settled'] :
        ['routing:settled', 'extraction:settled', 'verification:settled']);
    }
    try {
      assert.equal(baseSources.length, 1);
      const english = mixedCases[0];
      if (!baseline) await mixedTest.test('coordinated indexed i1 durable publication and recovery',async()=>{
        const historical:MixedCase=[english[0],english[1],'hi,'+english[2],english[3],english[4],english[5],english[6],english[7]];
        const previous=controls.map(key=>process.env[key]);
        coordinated=true;
        try {
          delayed=true;
          await runMixed('telegram',historical,{duplicate:true});
          delayed=false;
          await runMixed('whatsapp',historical);
          await runMixed('whatsapp',historical,{beforeDeliver:()=>{delete process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS;},outcome:null});
          await runMixed('telegram',historical,{beforeDeliver:()=>{acknowledgement='lost';},outcome:'AMBIGUOUS',duplicate:true});
          acknowledgement='accepted';
          for (const row of mixedCases.slice(1)) await runMixed('telegram',row);
          unsafeCandidate=true;
          for (const row of mixedCases) await runMixed('telegram',row,{noFacts:true});
          unsafeCandidate=false;
          for (const restart of ['claim','checkpoint','attempt','verified','unpersisted'] as const)
            await runMixed('telegram',historical,{restart,modelRefused:restart==='attempt',noFacts:restart==='unpersisted'});
          await runMixed('telegram',historical,{tamper:true});
          for (const change of [{price:301},{durationMinutes:61}]) {
            await runMixed('telegram',historical,{beforeDeliver:()=>setServices([{...mixedService,...change},secondService]),safeReplacement:true});
            setServices(catalogNow);
          }
          for (const replacement of [null,source,{...source,id:randomUUID()},{...source,content:alternativeEntrance}]) {
            await runMixed('telegram',historical,{beforeDeliver:()=>{remove(source);if(replacement)putSource(replacement);},safeReplacement:true});
            if(replacement) remove(replacement);
            putSource(source);
          }
          await runMixed('telegram',historical,{beforeDeliver:()=>{revoked.add(tenant+':telegram');},outcome:null});
          revoked.clear();
          remove(source);putSource(withoutEntrance);missingDocument=true;
          await runMixed('telegram',historical);
          remove(withoutEntrance);putSource(source);missingDocument=false;
          uncertain=true;
          await runMixed('telegram',historical,{noFacts:true,duplicate:true});
        } finally {
          coordinated=delayed=uncertain=unsafeCandidate=false;
          acknowledgement='accepted';
          controls.forEach((key,i)=>{if(previous[i]===undefined)delete process.env[key];else process.env[key]=previous[i];});
        }
      });
      for (const channel of channels) {
        await runMixed(channel, english, { duplicate: true });
        if (baseline) continue;
        mixedLayout = 'document-first';
        for (const row of mixedCases.slice(1)) await runMixed(channel, row);
        mixedLayout = 'original';
        await runMixed(channel, english, { question: english.slice(2, 5).join(', ') + ' and is Portrait available?',
          noFacts: true, modelRefused: true, unpartitioned: true });
      }
      if (!baseline) {
        remove(source);
        putSource(txtSource);
        for (const channel of channels) await runMixed(channel, english);
        wrongPrice = true;
        await runMixed('telegram', english, { noFacts: true });
        wrongPrice = false;
        serviceNow = { ...mixedService, price: 312.5, currency: 'EUR' };
        setServices([serviceNow, secondService]);
        const german = mixedCases[2];
        await runMixed('whatsapp', [german[0], german[1], german[2], german[3], german[4],
          'Die Video Consultation kostet 312,50 EUR.', german[6], german[7]]);
        serviceNow = mixedService;
        setServices(catalogNow);
        unsafeCandidate = true;
        await runMixed('whatsapp', english, { noFacts: true });
        unsafeCandidate = false;
        remove(txtSource);
        await runMixed('telegram', english, { modelRefused: true, noFacts: true });
        putSource(withoutEntrance);
        missingDocument = true;
        for (const channel of channels) await runMixed(channel, english);
        missingDocument = false;
        remove(withoutEntrance);
        putSource(source);
        const competing = { ...withoutEntrance, id: randomUUID(), title: 'Second directions', content: alternativeEntrance };
        putSource(competing);
        conflictingEntrance = true;
        await runMixed('whatsapp', english, { noFacts: true });
        conflictingEntrance = false;
        remove(competing);
        reservationRefusal = true;
        await runMixed('whatsapp', english, { modelRefused: true });
        reservationRefusal = false;
        beforeVerifierReceipt = () => setServices([{ ...mixedService, price: 412 }, secondService]);
        await runMixed('telegram', english, { noFacts: true });
        beforeVerifierReceipt = undefined;
        setServices(catalogNow);
        await runMixed('whatsapp', english, { beforeDeliver: () => { revoked.add(tenant + ':whatsapp'); }, outcome: null });
        revoked.clear();
        await runMixed('telegram', english, { beforeDeliver: () => { remove(source); }, safeReplacement: true });
        putSource(source);
        await runMixed('whatsapp', english, { beforeDeliver: () => { remove(source); putSource(source); }, safeReplacement: true });
        await runMixed('telegram', english, { beforeDeliver: () => { acknowledgement = 'lost'; }, outcome: 'AMBIGUOUS', duplicate: true });
      }
    } finally {
      mixedCase = undefined;
      acknowledgement = 'accepted';
      revoked.clear();
      setServices(catalog);
    }
  });
  await t.test('prior Telegram owner voice recovery still uses the unpaid exact reply', async () => {
    const event = makeEvent(tenant, 'telegram', '');
    await prepare(tenant, 'telegram', event.to);
    const count = paid.length;
    await event.send(true);
    assert.match(sent.find(item => item.recipient === event.to)?.text ?? '', /Could you please type your question/u);
    assert.equal(paid.length, count);
    assert.equal(intake(event.eventId).reason, 'FOREGROUND_HANDLED');
  });
  assert.ok(!unexpected.includes('legacy generation'), JSON.stringify(unexpected));
});
