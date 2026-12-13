import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  META_APP_ID: '789', META_WHATSAPP_APP_ID: '789', META_APP_SECRET: 'synthetic-only',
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
    boundary.reset();
  });

  const account = (id: number, channel: Channel) => String((channel === 'telegram' ? 123450 : 10000) + id);
  const token = (id: number, channel: Channel) => channel === 'telegram' ? account(id, channel) + ':synthetic-catalog' : 'synthetic-wa-' + id;
  const config = (id: typeof tenant | typeof neighbor) => ({
    id, businessId: id, businessName: businessNames[id], language: 'en', timezone: 'Europe/Stockholm',
    services: [{ name: 'Cached stale catalog', price: 91, currency: 'USD' }],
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
    id: 'synthetic-gate-pdf', businessId: tenant, type: 'document', title: 'gate.pdf', status: 'ready',
    content: extracted.content, metadata: extracted.metadata, createdAt: '2026-12-01', updatedAt: '2026-12-01',
  };
  pg.sql(`CREATE TABLE synthetic_catalog_sources(business_id bigint, source jsonb);
    INSERT INTO synthetic_catalog_sources VALUES (${tenant}, ${pgJson(source)}), (${neighbor},
      ${pgJson({ ...source, businessId: neighbor, content: 'A different tenant uses Gate 99.' })});`);
  const sources = { list: async (id: number) => JSON.parse(pg.sql(`SELECT coalesce(jsonb_agg(source),'[]')
    FROM synthetic_catalog_sources WHERE business_id=${id};`)) as KnowledgeSource[] };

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
        let value: string;
        if (stage === 'routing') {
          const message = JSON.parse(body.input).message;
          value = JSON.stringify({
            primaryIntent: routeIntent, secondaryIntents: [], confidence: 0.99, requestsMutation: routeIntent === 'new_booking',
            asksInformation: routeIntent === 'business_information', confirmation: 'none', continuesActiveBooking: false,
            language: currentLanguage, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
            evidence: [{ quote: message, intent: routeIntent }], mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
            bookingRequest: { serviceMention: '', affirmative: routeIntent === 'new_booking' }, clarificationCandidates: [],
            informationRequest: { serviceMention: '', attributes: [], otherNeeds: false, premise: null },
          });
          afterRouting?.();
        } else {
          const request: ProviderRequest = {
            role: stage === 'extraction' ? 'answer' : 'verifier', instructions: body.instructions, input: body.input,
            schemaName: name, schema: body.text.format.schema, maxOutputTokens: body.max_output_tokens, signal: requestOptions.signal,
          };
          if (stage === 'extraction') {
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
    controls: () => ({ admission: true, processing: true, delivery: true, publicationV2: true, executionMs: 40000, extendedExecutionMs: 75000 }),
    brainV2Tenant: () => true,
    connections: async (id, channel) => channels.includes(channel as Channel) ? connection(id, channel as Channel) : null,
    diagnostic: event => execution.push({ phase: event.stage, fields: event }),
    execute: async (task, context, current) => {
      execution.push({ phase: 'executor', fields: task.scope });
      assert.equal(referenceEngineSelected(task, referenceEngineConfig({
        ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(tenant),
        ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: [...referenceScopes].join(','),
      })), true);
      const result = await executeReferenceKnowledgeTask(task, context, current, {
        ...wiring.referenceBinding!, listSources: sources.list, diagnostic: event => execution.push({ phase: 'reference', fields: event }),
      });
      assert.equal(result.admitted, true, JSON.stringify(result));
      return result.admitted ? result.result : null;
    },
  });
  t.after(() => runtime.stop());

  let serial = 100;
  const metaScopes: string[] = [];
  const routingScope = (id: number, channel: Channel, to: string) =>
    readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(id),
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${id}:${channel}:${to}`, ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '8000' });
  const prepare = async (id: number, channel: Channel, to: string) => {
    const scope = await runtime.bindings.ensure(id, channel, account(id, channel), to);
    if (id === tenant) referenceScopes.add(`${id}:${channel}:${scope.conversationId}`);
    if (channel === 'whatsapp') {
      const tuple = `${id}:${channel}:${account(id, channel)}:${to}:${scope.conversationId}`;
      if (!metaScopes.includes(tuple)) metaScopes.push(tuple);
      process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS = metaScopes.join(',');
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
  await t.test('independent verified PDF extraction, coverage and publication', async () => {
    const [persistedSource] = await sources.list(tenant);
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
      assert.ok(result?.result?.sources.some(pin => pin.id === source.id && pin.revision === knowledgeSourceRevision(persistedSource)),
        JSON.stringify(result?.result?.sources));
      assert.deepEqual(result?.result?.protocol, 'evidence-first-v2');
      assert.equal(result?.modelAttempts, 2);
      const { deliverKnowledge } = await import('../p2/knowledge-runner');
      const delivered = await deliverKnowledge(runtime.repository, runtime.transport, { businessId: tenant, channel,
        providerAccount: account(tenant, channel), conversationId: task.conversation_id }, task.id, ran.id, 'catalog-control-worker');
      assert.equal(delivered?.outcome.kind, 'API_ACCEPTED');
      assert.deepEqual(sent.filter(item => item.recipient === event.to).map(item => item.text), [answer]);
      assert.deepEqual(stages(event.key), ['routing:settled', 'extraction:settled', 'verification:settled']);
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
