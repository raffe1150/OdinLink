import { messengerPageToken } from '../../tests/fixtures/messenger-page-token';
// AI Brain V2 multi-tenant END-TO-END on a LOCAL DISPOSABLE PostgreSQL (helper-owned cluster, no URL/credential) with MOCKED providers.
// MOCKED-INTEGRATION EVIDENCE, NOT production validation: scripted Sol outputs, scripted provider receipts, a fetch mock for the four
// channel APIs. Everything else is real: the knowledge schema + durable-publication-v2 + publication-v2-tenant-general-v1, the ai_money
// chain up to sol-routing-stage-v1 (md5 0a3fdc69…), DurableKnowledgeBudgetOwner + refresh, the Brain V2 wiring (managed dispatch), the
// SemanticRoutingRuntime, NativeKnowledgeRuntime (binding, ordered intake, provider eligibility, runner, authority, delivery), and the
// Reference executor. Tenants: 3 (pilot), 101 and 202 (entitled), 303 (not entitled until the test grants it).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { NativeKnowledgeRuntime, nativeAsyncControls } from './native-knowledge-runtime';
import { approvedWaitingText } from './smart-waiting-presentation';
import { deliverKnowledge } from './knowledge-runner';
import { knowledgeExecutionDeadline } from './knowledge-operation';
import { safeUnavailableKnowledge } from './knowledge-lifecycle';
import { configureDurablePublicationScope } from './durable-publication-scope';
import { executeReferenceKnowledgeTask, referenceEngineConfig, referenceEngineSelected, referenceWaitingSelected, referenceSharedBudgetSelected } from './reference-knowledge-executor';
import { brainV2ProductionWiring, MANAGED_OPENAI_BASE_URL } from '../ai/brain-v2-production-wiring';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from '../ai/understanding/routing/runtime';
import { canonicalInboundSpendKey, canonicalMessageSpendPossible, configureCanonicalMessageSpend, configureKnowledgeBudgetOwner,
  configureRoutingTurnAllowance, inboundMessageSpendKey, knowledgeReferenceMoneyAuthority, knowledgeRoutingMoneyAuthority, KNOWLEDGE_SOL_RATES } from '../ai/knowledge-model-policy';
import { installConfiguredKnowledgeBudgetOwner, refreshConfiguredKnowledgeBudgetOwner, type AiMoneyDatabase } from '../ai/durable-knowledge-budget-owner';
import { loadFixtureSources } from '../experimental/knowledge-reference/eval/dataset';
import { approvingVerifier, scriptedProvider, renderedPassages } from '../experimental/knowledge-reference/eval/scripted';
import type { AnswerOutput, ProviderRequest } from '../experimental/knowledge-reference/types';
import type { KnowledgeSource } from '../../knowledge';

const ACCOUNT = 'SHARED_OWNED_TEST_ACCOUNT', APPROVAL = 'SYNTHETIC_NOT_PRODUCTION_APPROVAL', PROJECT = 'proj_owned_test', WA_APP = '999001';
const CUTOVER = Date.parse('2026-11-01T00:00:00Z');
const ENV = { ODINLINK_AI_MONEY_ACCOUNT: ACCOUNT, ODINLINK_AI_MONEY_APPROVAL: APPROVAL } as NodeJS.ProcessEnv;
const BRAIN = { OPENAI_API_KEY: 'synthetic-offline', ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE: 'sol-routing-v1', ODINLINK_SEMANTIC_ROUTING_MODE: 'active',
  ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'ai-money-entitlements', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
  ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM: '2026-11-01T00:00:00Z', ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '8000' };
const ASYNC = { ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'true', ODINLINK_ASYNC_KNOWLEDGE_PROCESSING: 'true', ODINLINK_ASYNC_KNOWLEDGE_DELIVERY: 'true',
  ODINLINK_ASYNC_KNOWLEDGE_EXECUTION_MS: '40000', ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_EXECUTION_MS: '75000', ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
  // This end-to-end proof covers every channel's durable path, so Instagram durable admission is opted in explicitly (the
  // environment default excludes it while its production eligibility is unresolved).
  ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS: 'telegram,whatsapp,instagram,messenger' };
const CHANNELS = ['telegram', 'whatsapp', 'instagram', 'messenger'] as const;
type Channel = typeof CHANNELS[number];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const TEXT = 'Vid ditt första besök rekommenderas du att komma cirka 10 minuter före din bokade tid.';
const QUESTION = 'När ska jag komma till mitt första besök?';
let pg: DisposableNativeKnowledgeDatabase;

// ---------------------------------------------------------------- tenants, sources and channel connections (synthetic)
const fixture = loadFixtureSources();
const sourcesFor = (b: number): KnowledgeSource[] => fixture.map(r => ({ id: `t${b}-${r.id}`, businessId: b, type: r.type as any, title: r.title, status: r.status as any,
  content: r.content, createdAt: r.updatedAt, updatedAt: r.updatedAt, metadata: (r.type === 'document' ? { segments: [{ start: 0, end: r.content.length }] } : {}) as any }));
const listed: number[] = [];
const sources = { list: async (b: number) => { listed.push(b); return sourcesFor(b); } };
const account = (b: number, c: Channel) => String(({ telegram: 7_000_000, whatsapp: 100_000_000, instagram: 17_000_000, messenger: 61_000_000 })[c] + b);
const recipient = (b: number, c: Channel, n = 0) => String(c === 'whatsapp' ? 46_700_000_000 + b * 100 + n : 9_000_000 + b * 100 + n);
const waba = (b: number) => String(200_000 + b), waUser = (b: number) => String(555_000 + b);
const lifecycle = new Map<string, 'reconnect_required' | 'disconnected'>();
const connection = (b: number, c: Channel) => ({ id: `conn-${b}-${c}`, businessId: b, provider: c, providerAccountId: account(b, c),
  providerConnectionId: c === 'whatsapp' ? waba(b) : null, tokenExpiresAt: null, status: 'connected' as const, reconnectRequired: false,
  grantedScopes: c === 'whatsapp' ? ['whatsapp_business_messaging', 'whatsapp_business_management'] : c === 'instagram' ? ['instagram_business_manage_messages'] : ['pages_messaging'],
  connectedAt: null, lastVerifiedAt: null, displayName: null, source: 'self_service' as const, credential: { accessToken: `tok-${b}-${c}` }, metadata: {},
  ...(lifecycle.get(`${b}:${c}`) ? { status: lifecycle.get(`${b}:${c}`)!, reconnectRequired: true } : {}) });

// ---------------------------------------------------------------- mocked channel providers (the existing readiness checks run unchanged)
const sent: { b: number; channel: Channel; to: string; text: string }[] = [];
const tokenOwner = (token: string) => { const m = /^tok-(\d+)-(\w+)$/u.exec(token); return m ? { b: Number(m[1]), c: m[2] as Channel } : null; };
const fetchMock = (async (input: any, init: any) => {
  const url = new URL(String(input)), token = String(init?.headers?.Authorization ?? '').replace('Bearer ', '') ||
    (/\/bot(tok-[^/]+)\//u.exec(url.pathname)?.[1] ?? '');
  const who = tokenOwner(token === `${WA_APP}|synthetic-messenger-app` ? url.searchParams.get('input_token') || '' : token); const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (!who) return json({ error: { code: 190 } }, 401);
  const { b, c } = who, path = url.pathname;
  if (url.host === 'api.telegram.org') {
    if (path.endsWith('/getMe')) return json({ ok: true, result: { id: Number(account(b, 'telegram')), is_bot: true } });
    if (path.endsWith('/getChat')) return json({ ok: true, result: { id: Number(url.searchParams.get('chat_id')), type: 'private' } });
    if (path.endsWith('/getChatMember')) return json({ ok: true, result: { user: { id: Number(account(b, 'telegram')) }, status: 'member' } });
    if (path.endsWith('/sendMessage')) { const body = JSON.parse(init.body); sent.push({ b, channel: 'telegram', to: String(body.chat_id), text: body.text });
      return json({ ok: true, result: { message_id: sent.length, chat: { id: Number(body.chat_id) } } }); }
  }
  if (init?.method === 'POST') {
    const body = JSON.parse(init.body);
    if (c === 'whatsapp') { sent.push({ b, channel: c, to: body.to, text: body.text.body }); return json({ messages: [{ id: `wamid.${sent.length}` }], contacts: [{ wa_id: body.to }] }); }
    sent.push({ b, channel: c, to: body.recipient.id, text: body.message.text }); return json({ message_id: `mid.${sent.length}`, recipient_id: body.recipient.id });
  }
  if (c === 'messenger' && path.endsWith('/debug_token')) return json({ data: messengerPageToken(account(b, c), WA_APP) });
  if (path.endsWith('/debug_token')) return json({ data: { app_id: WA_APP, is_valid: true, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'],
    expires_at: 0, data_access_expires_at: 0, user_id: waUser(b) } });
  if (path.endsWith(`/${waba(b)}/assigned_users`)) return json({ data: [{ id: waUser(b), tasks: ['MANAGE'] }] });
  if (path.endsWith(`/${waba(b)}/phone_numbers`)) return json({ data: [{ id: account(b, 'whatsapp') }] });
  if (path.endsWith(`/${waba(b)}`)) return json({ id: waba(b), owner_business_info: { id: '777000' } });
  if (path.endsWith(`/${account(b, 'whatsapp')}`)) return json({ id: account(b, 'whatsapp'), health_status: { can_send_message: 'AVAILABLE' } });
  if (path.endsWith('/me')) return json(c === 'instagram' ? { user_id: account(b, c) } : { error: { code: 100 } }, c === 'instagram' ? 200 : 400);
  if (path.endsWith(`/${account(b, c)}/conversations`)) { const r = url.searchParams.get('user_id');
    return json({ data: [{ id: 'thread-synthetic', can_reply: true, participants: { data: [{ id: r }, { id: account(b, c) }] } }] }); }
  return json({ error: { code: 100 } }, 400);
}) as typeof fetch;

// ---------------------------------------------------------------- scripted Sol (routing + Reference answer + verifier), real managed dispatch
const dispatches: { b: number; kind: string }[] = [];
const routingProposal = (m: string) => ({ primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.95, requestsMutation: false, asksInformation: true,
  confirmation: 'none', continuesActiveBooking: false, language: 'sv', resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  evidence: [{ quote: m, intent: 'business_information' }], mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
  bookingRequest: { serviceMention: '', affirmative: false } });
const answer = (request: ProviderRequest): AnswerOutput => {
  const passage = renderedPassages(request).flat().find(p => p.text.includes('cirka 10 minuter'));
  if (!passage) throw new Error('the tenant corpus contains the arrival passage');
  return { language: 'sv', draft: '', obligations: [{ id: 'a1', description: 'ankomst', status: 'answered' }],
    units: [{ id: 'u1', text: TEXT, modality: 'recommended', conditions: [], citations: [], evidence: [passage.ref], addresses: ['a1'] }] };
};
const reference = scriptedProvider({ answer: (async (request: ProviderRequest) => ({ text: JSON.stringify((await import('../experimental/knowledge-reference/eval/scripted')).answerToWire(answer(request), request)),
  status: 'completed', model: 'scripted', usage: { inputTokens: 3000, cachedInputTokens: 0, outputTokens: 200, reasoningTokens: 0 }, requestSha256: '' })) as any,
  verifier: approvingVerifier(s => [{ id: 'v1', description: 'x', kind: 'information', availableInSources: true, sourcesConflict: false, status: 'complete',
    coveredByUnits: s.map(u => u.id), missingInformation: [] }]) });
const receipt = (text: string) => ({ id: `resp_${randomUUID().replaceAll('-', '')}`, status: 'completed', model: 'gpt-6.1-sol',
  output: [{ content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
const wiring = brainV2ProductionWiring(BRAIN, {
  trialEnforced: () => false,
  routingAuthority: b => knowledgeRoutingMoneyAuthority(b), referenceOwner: b => knowledgeReferenceMoneyAuthority(b),
  createClient: options => {
    assert.equal(options.baseURL, MANAGED_OPENAI_BASE_URL); assert.equal(options.maxRetries, 0);
    return { responses: { create: (body: any, requestOptions: any) => ({ withResponse: async () => {
      assert.equal(requestOptions.maxRetries, 0); assert.equal(requestOptions.headers['OpenAI-Project'], PROJECT);
      const name = String(body.text?.format?.name ?? '');
      let text: string;
      if (name === 'odinlink_semantic_routing_v2') { dispatches.push({ b: -1, kind: 'routing' }); text = JSON.stringify(routingProposal(JSON.parse(body.input).message)); }
      else { const role = name.includes('answer') ? 'answer' : 'verifier'; dispatches.push({ b: -1, kind: role });
        text = (await reference({ role, instructions: body.instructions, input: body.input, schemaName: name, schema: body.text.format.schema,
          maxOutputTokens: body.max_output_tokens, signal: requestOptions.signal } as ProviderRequest)).text; }
      return { data: receipt(text), response: { status: 200, headers: new Headers({ 'OpenAI-Project': PROJECT }) } };
    } }) } } as any;
  },
});

// ---------------------------------------------------------------- the production predicates and runtime
const routingRuntime = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig(BRAIN), classifier: wiring.routingClassifier,
  tenantAuthorized: b => knowledgeRoutingMoneyAuthority(b) !== undefined && canonicalMessageSpendPossible(b) });
const brainV2Tenant = (b: number) => knowledgeReferenceMoneyAuthority(b) !== undefined && canonicalMessageSpendPossible(b);
const legacyRuns: number[] = [];
const diagnostics: any[] = [];
const refConfig = referenceEngineConfig(BRAIN);
let runtime: NativeKnowledgeRuntime;
const moneyDb: AiMoneyDatabase = { rpc: (name, args: any) => {
  const run = Promise.resolve().then(() => ({ data: JSON.parse(pg.sql(`SET ROLE service_role; select public.odin_ai_money_v1(${[args.p_account, args.p_approval, args.p_command].map(v => `'${String(v).replaceAll("'", "''")}'`).join(',')},'${JSON.stringify(args.p_payload).replaceAll("'", "''")}'::jsonb);`) || 'null'), error: null }))
    .catch(error => ({ data: null, error }));
  assert.equal(name, 'odin_ai_money_v1'); return Object.assign(run, { abortSignal: () => run });
} };
const reservations = (b: number) => JSON.parse(pg.sql(`select coalesce(jsonb_agg(jsonb_build_array(stage,state,request_key) order by created_at),'[]') from ai_money.reservations where business_id=${b};`));
const entitle = (b: number, status = 'active') => pg.sql(`insert into ai_money.entitlements values('${ACCOUNT}',${b},'period-one','synthetic-sub-${b}','r1','OFFLINE_ONLY','${status}',now()-interval '5 days',now()+interval '10 days',null,null,15000000000)
  on conflict (account_id,business_id,period_id) do update set status=excluded.status;`);

before(async () => {
  Object.assign(process.env, { META_WHATSAPP_APP_ID: WA_APP, META_APP_ID: WA_APP, META_APP_SECRET: 'synthetic-messenger-app' });
  const baseline = readFileSync('tests/security/production-shaped-fixture.sql','utf8')
    .replace(/^CREATE TABLE public\.(?:knowledge_sources|channel_connections)\b.*;$/gmu, '');
  pg = new DisposableNativeKnowledgeDatabase(baseline);
  pg.sql("insert into public.businesses(id,business_name) values (101,'A'),(202,'B'),(303,'C');");
  for (const f of ['supabase/migrations/20260908212500_create_tenant_safe_knowledge_sources.sql',
    'supabase/migrations/20260908220200_harden_knowledge_sources_grants.sql']) pg.sql(readFileSync(f,'utf8'));
  pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
  pg.sql(`alter table public.businesses add column if not exists telegram_bot_token text;
    create table if not exists public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,reconnect_required boolean,token_expires_at timestamptz);`);
  for (const f of ['supabase/migrations/20261029070636_durable_ai_monetary_owner.sql', 'supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql',
    'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql', 'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql',
    'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql',
    'docs/designs/publication-v2-tenant-general-migration-package/publication-v2-tenant-general-v1.sql']) pg.sql(readFileSync(f, 'utf8'));
  assert.equal(pg.sql("SELECT md5(prosrc) FROM pg_proc WHERE oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure;"),
    '0a3fdc69c18452b1795ac68b80393141');
  for (const f of ['docs/designs/configured-semantic-carriage-package/forward.sql',
    'supabase/migrations/20261202191534_odin_authority_readers.sql',
    'supabase/migrations/20261203090000_odin_mixed_reference_producer.sql',
    'docs/designs/verified-finalization-outcome-v1/forward.sql']) pg.sql(readFileSync(f,'utf8'));
  pg.sql("SET odin.approved_knowledge_progress_safety_v1='yes';\n" + readFileSync('docs/designs/knowledge-progress-safety-v1/progress-safety-v1.sql.draft', 'utf8'));
  pg.sql(`insert into ai_money.operators(account_id,owner_id,approval_ref,provider_account_ref,rates_version,billing_profile,input_bound_approved,enabled,valid_until,
     monthly_nano_usd,emergency_nano_usd,request_nano_usd,turn_nano_usd,warning_bps)
   values('${ACCOUNT}','owned-durable-test','${APPROVAL}','${PROJECT}','${KNOWLEDGE_SOL_RATES.version}','openai-standard-nonregional-30m-v1',true,true,
     now()+interval '20 days',100000000000,200000000000,300000000,900000000,8000);
   insert into ai_money.periods values('${ACCOUNT}','period-one',now()-interval '2 days',now()+interval '2 days');`);
  for (const b of [3, 101, 202]) entitle(b);
  configureRoutingTurnAllowance(wiring.routingAllowanceNanoUsd);
  configureCanonicalMessageSpend(wiring.canonicalSpend);
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: b => knowledgeReferenceMoneyAuthority(b) !== undefined });
  assert.equal(await installConfiguredKnowledgeBudgetOwner(moneyDb, ENV), true);
  runtime = new NativeKnowledgeRuntime({ db: pg.db as any, secret: 'synthetic-binding-secret-0123456789abcdef', controls: () => nativeAsyncControls(ASYNC as any),
    connections: async (b, c) => connection(b, c) as any, sources: sources as any, fetcher: fetchMock, brainV2Tenant,
    waiting: () => ({ enabled: false }) as any,
    // The exact server.ts executor dispatch.
    execute: async (task, context, current) => {
      if (wiring.referenceBinding && referenceEngineSelected(task, refConfig, b => !!wiring.referenceBinding!.owner(b))) {
        const r = await executeReferenceKnowledgeTask(task, context, current, { ...wiring.referenceBinding, listSources: b => sources.list(b), diagnostic: e => diagnostics.push(e) });
        if (r.admitted) return r.result;
      }
      legacyRuns.push(task.scope.businessId); return null;
    } });
});
after(() => { configureDurablePublicationScope(); configureKnowledgeBudgetOwner(); configureRoutingTurnAllowance(0); configureCanonicalMessageSpend(null); pg?.close(); });

/** One authenticated inbound message through the whole path. Returns what happened. */
async function message(b: number, channel: Channel, n: number, eventId = `evt-${b}-${channel}-${n}-${randomUUID().slice(0, 8)}`,
  order: { atMs: number; sequence: number | null } = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: channel === 'telegram' ? Date.now() % 1e9 + n : null }) {
  const ingress = { businessId: b, channel, account: account(b, channel), recipient: recipient(b, channel, n), eventId, order };
  const intake = await runtime.beginIntake(ingress as any, QUESTION);
  if (!intake) throw new Error('durable intake refused');
  if (!intake.run) return { duplicate: true as const, eventId, order };
  const identity = intake.admission.result.acceptance!.identity;
  // Sol routing in ACTIVE mode with the canonical message key from the durable acceptance time (server.ts routingSpendKey).
  const spendKey = canonicalInboundSpendKey({ businessId: b, channel, account: account(b, channel), eventId, acceptedAt: identity.acceptedAt });
  const routed = await routingRuntime.route({ businessId: b, channel, conversationId: recipient(b, channel, n), turnKey: `native:${eventId}`,
    ...(spendKey ? { spendKey } : {}), message: QUESTION, context: { activeBooking: null }, legacy: { knowledgeAdmitted: true, explicitAction: false } });
  const attached = await runtime.attach(intake.admission, { question: QUESTION, language: 'sv', history: [] });
  await runtime.finishIntake(intake.admission, 'reconcile');
  const task = attached!.acceptance!.task!;
  const delivery = await runtime.runner.run(task.scope, task.id);
  const out = delivery ? await deliverKnowledge(runtime.repository, runtime.transport, task.scope, task.id, delivery.id, 'sender') : null;
  return { duplicate: false as const, eventId, order, ingress, task: (await runtime.repository.get(task.scope, task.id))!, routed, delivery, out, spendKey,
    key: inboundMessageSpendKey({ businessId: b, channel, account: account(b, channel), eventId }) };
}

test('two authorized tenants, every channel: routing → durable publication-v2 admission → Reference answer → verifier → settlement → delivery', async () => {
  for (const b of [101, 202]) for (const [n, channel] of CHANNELS.entries()) {
    const before = sent.length, r = await message(b, channel, n);
    assert.equal(r.duplicate, false);
    if (r.duplicate) continue;
    assert.equal(r.routed.outcome, 'ok', `${b} ${channel}: accounted Sol routing`); assert.equal(r.routed.applied?.lane, 'knowledge');
    assert.deepEqual([r.task.publicationV2, r.task.maxModelAttempts, r.task.expiresAt - r.task.acceptedAt], [true, 4, 75_000], 'publication v2, 75 s window');
    assert.equal(r.delivery?.text, TEXT, `${b} ${channel}: verified Reference answer ` + JSON.stringify(diagnostics.slice(-6)));
    assert.equal(r.out?.outcome.kind, 'API_ACCEPTED');
    assert.deepEqual(sent.slice(before), [{ b, channel, to: recipient(b, channel, n), text: TEXT }], 'exactly one send, to the authenticated recipient');
    assert.ok(r.task.result!.sources.every(s => s.id.startsWith(`t${b}-`) || s.id.includes(':')), 'only this tenant\'s sources are pinned');
    const mine = reservations(b).filter((x: any) => x[2] === r.key);
    assert.deepEqual(mine.map((x: any) => x[0] + ':' + x[1]), ['routing:settled', 'extraction:settled', 'verification:settled'], 'one canonical bucket, all settled');
    assert.equal(r.spendKey, r.key);
  }
  assert.equal(legacyRuns.length, 0);
  assert.ok(listed.every(b => b === 101 || b === 202), 'sources read only for the task tenant');
});

test('unauthorized tenant: legacy intake, no routing, no Reference, no money; dynamic authorization takes effect without restart', async () => {
  const r = await message(303, 'telegram', 0);
  if (r.duplicate) throw new Error('unexpected duplicate');
  assert.equal(r.routed.outcome, 'skipped', 'not eligible: no classification, no hold');
  assert.equal(r.task.publicationV2, undefined, 'no publication v2 for an unentitled tenant');
  assert.deepEqual(legacyRuns, [303], 'existing engine'); assert.deepEqual(reservations(303), []);
  entitle(303); await refreshConfiguredKnowledgeBudgetOwner(moneyDb, ENV);           // one database row + the periodic refresh
  const r2 = await message(303, 'messenger', 1);
  if (r2.duplicate) throw new Error('unexpected duplicate');
  assert.deepEqual([r2.routed.outcome, r2.task.publicationV2, r2.delivery?.text], ['ok', true, TEXT]);
  assert.equal(reservations(303).length, 3);
});

test('suspension and revocation stop new paid work at once (database) and new selection at the next refresh; nothing else changes', async () => {
  const before202 = reservations(202).length;
  entitle(202, 'suspended');                                                        // owner snapshot still lists 202 (stale)
  const stale = await message(202, 'instagram', 9);
  if (stale.duplicate) throw new Error('unexpected duplicate');
  assert.equal(stale.routed.outcome, 'unavailable', 'routing hold refused by the database: legacy routing, nothing dispatched');
  assert.notEqual(stale.delivery?.text, TEXT, 'no paid Reference answer');
  assert.ok(!stale.delivery || stale.delivery.text === safeUnavailableKnowledge('sv').text);
  assert.equal(reservations(202).length, before202, 'no new reservation row for the suspended tenant');
  await refreshConfiguredKnowledgeBudgetOwner(moneyDb, ENV);
  const after = await message(202, 'whatsapp', 10);
  if (after.duplicate) throw new Error('unexpected duplicate');
  assert.deepEqual([after.routed.outcome, after.task.publicationV2], ['skipped', undefined], 'deselected after refresh');
  assert.equal(reservations(202).length, before202);
  const pilot = await message(3, 'telegram', 11);                                   // other tenants unaffected
  if (pilot.duplicate) throw new Error('unexpected duplicate');
  assert.deepEqual([pilot.routed.outcome, pilot.task.publicationV2, pilot.delivery?.text], ['ok', true, TEXT], 'pilot behaviour preserved');
  entitle(202); await refreshConfiguredKnowledgeBudgetOwner(moneyDb, ENV);
});

test('duplicate provider event: no second intake, classification, reservation or send', async () => {
  const r = await message(101, 'whatsapp', 20);
  if (r.duplicate) throw new Error('unexpected duplicate');
  const rows = reservations(101).length, sends = sent.length, calls = dispatches.length;
  const dup = await message(101, 'whatsapp', 20, r.eventId, r.order);   // a provider redelivery carries the identical event and order
  assert.equal(dup.duplicate, true);
  assert.deepEqual([reservations(101).length, sent.length, dispatches.length], [rows, sends, calls]);
});

test('financial entitlement never replaces the channel lifecycle boundary: an entitled tenant with a non-connected channel gets nothing', async () => {
  lifecycle.set('101:instagram', 'reconnect_required');
  const rows = reservations(101).length, sends = sent.length, calls = dispatches.length;
  try {
    await assert.rejects(message(101, 'instagram', 30), /knowledge_native_binding_refused/u, 'durable binding refuses before routing or money');
    assert.deepEqual([reservations(101).length, sent.length, dispatches.length], [rows, sends, calls]);
  } finally { lifecycle.delete('101:instagram'); }
});

test('7A canary: only the owner-scoped task uses the single-read ownership witness; every other task keeps the existing reads', async () => {
  let counting = false, reads = 0;
  const db = pg.db as any;
  const counted = new Proxy(db, { get: (target, key) => {
    const value = target[key];
    if (key === 'from' || key === 'rpc') return (...args: unknown[]) => { if (counting) reads++; return value.apply(target, args); };
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const observed: { b: number; reads: number; current: boolean }[] = [];
  const shared = runtime;
  runtime = new NativeKnowledgeRuntime({ db: counted, secret: 'synthetic-binding-secret-0123456789abcdef', controls: () => nativeAsyncControls(ASYNC as any),
    connections: async (b, c) => connection(b, c) as any, sources: sources as any, fetcher: fetchMock, brainV2Tenant,
    waiting: () => ({ enabled: false }) as any, singleReadOwnership: task => task.scope.businessId === 101,
    execute: async (task, _context, current) => {
      counting = true; reads = 0;
      try { observed.push({ b: task.scope.businessId, current: await current(), reads }); } finally { counting = false; }
      return null;
    } });
  try {
    await message(101, 'telegram', 40);
    await message(202, 'telegram', 41);
  } finally { runtime = shared; }
  // Injected connections: the witness reads the conversation row once (canary) versus three times (existing path).
  assert.deepEqual(observed, [{ b: 101, current: true, reads: 1 }, { b: 202, current: true, reads: 3 }]);
});

test('7A.1 owner-scoped waiting on every native channel: one localized acknowledgement while processing, then the verified answer; PostgreSQL refuses late and duplicate progress', async () => {
  const shared = runtime; const waitingRuns: string[] = [];
  runtime = new NativeKnowledgeRuntime({ db: pg.db as any, secret: 'synthetic-binding-secret-0123456789abcdef', controls: () => nativeAsyncControls(ASYNC as any),
    connections: async (b, c) => connection(b, c) as any, sources: sources as any, fetcher: fetchMock, brainV2Tenant,
    // Global ODINLINK_SMART_WAITING stays OFF: only the owner-selected tenant 101 gets the anchored acknowledgement.
    waiting: () => ({ enabled: false, delayMs: 5000 }), waitingSelected: task => task.scope.businessId === 101, waitingConfigured: () => true,
    // The 15 s anchor is asserted in unit tests; here the anchored timer fires as soon as it is armed (as for a turn already past 15 s).
    waitingSchedule: run => { waitingRuns.push('armed'); run(); return () => {}; },
    execute: async (task, context, current) => {
      if (wiring.referenceBinding && referenceEngineSelected(task, refConfig, b => !!wiring.referenceBinding!.owner(b))) {
        const r = await executeReferenceKnowledgeTask(task, context, current, { ...wiring.referenceBinding, listSources: b => sources.list(b),
          progressReporting: t => t.scope.businessId === 101, diagnostic: e => diagnostics.push(e) });
        if (r.admitted) return r.result;
      }
      return null;
    } });
  try {
    for (const [n, channel] of CHANNELS.entries()) {
      const before = sent.length; const r = await message(101, channel, 50 + n);
      if (r.duplicate) throw new Error('unexpected duplicate');
      await new Promise(resolve => setTimeout(resolve, 50));
      const mine = sent.slice(before);
      assert.equal(mine.length, 2, `${channel}: one acknowledgement + one final ` + JSON.stringify(mine));
      assert.equal(approvedWaitingText('sv', mine[0].text), true, `${channel}: Swedish, reviewed, fact-free acknowledgement first`);
      assert.deepEqual(mine.map(m => m.to), [recipient(101, channel, 50 + n), recipient(101, channel, 50 + n)], 'only the authenticated recipient');
      assert.equal(mine[1].text, TEXT, `${channel}: the independently verified answer is unchanged`);
      assert.equal(r.task.state, 'FINALIZED');
      const progress = JSON.parse(pg.sql(`SET ROLE service_role; SELECT coalesce(jsonb_agg(jsonb_build_object('state',knowledge_state,'attempts',attempt_count)),'[]') FROM public.odin_outbox WHERE knowledge_task_id='${r.task.id}' AND knowledge_kind='progress';`).trim().split('\n').at(-1)!);
      assert.deepEqual(progress, [{ state: 'SENT', attempts: 1 }], `${channel}: exactly one durable progress row`);
      // Final-response race at the database: once the task is finalized, no progress claim can ever be granted again.
      const late = await (pg.db as any).rpc('odin_claim_knowledge_progress_v1', { p_business: 101, p_conversation: r.task.scope.conversationId, p_task: r.task.id,
        p_channel: channel, p_account: r.task.scope.providerAccount, p_key: 'any', p_owner: 'late-worker', p_task_fence: r.task.fence, p_text: mine[0].text,
        p_receipt: { purpose: 'knowledge-progress-v1' }, p_lease_ms: 3000 });
      assert.equal(late.data, null, `${channel}: late claim refused`);
    }
    // A non-selected tenant on the same runtime: no acknowledgement at all.
    const before = sent.length; const other = await message(202, 'telegram', 60);
    if (other.duplicate) throw new Error('unexpected duplicate');
    assert.deepEqual(sent.slice(before).map(m => m.text), [TEXT]);
  } finally { runtime = shared; }
  assert.ok(waitingRuns.length >= 4);
});

test('7B PostgreSQL admission is exact-owner only, original deadlines and paid-attempt fences survive rollback', async () => {
  const b = 101, channel = 'telegram', n = 75;
  const scope = await runtime.bindings.ensure(b,channel,account(b,channel),recipient(b,channel,n));
  const owner = [b,channel,scope.conversationId].join(':');
  const controls = { ...ASYNC, ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_OWNER_CONVERSATION: owner,
    ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_EXECUTION_MS: '120000' };
  const shared = runtime;
  const deadlines:number[]=[], events:string[]=[];
  const config=referenceEngineConfig({...BRAIN,ODINLINK_KNOWLEDGE_REFERENCE_WAITING_OWNER_CONVERSATION:owner,
    ODINLINK_KNOWLEDGE_REFERENCE_SHARED_BUDGET_OWNER_CONVERSATION:owner});
  const selectedWaiting=(task:Parameters<typeof referenceWaitingSelected>[0])=>referenceWaitingSelected(task,config);
  let delayEligibility=false;
  const beforeMessages=sent.length;
  runtime = new NativeKnowledgeRuntime({db:pg.db as any,secret:'synthetic-binding-secret-0123456789abcdef',
    controls:()=>nativeAsyncControls(controls),connections:async (b,c)=>connection(b,c) as any,
    sources:sources as any,brainV2Tenant,
    fetcher:async(input,init)=>{
      if(delayEligibility && String(input).endsWith('/getMe')){
        delayEligibility=false;
        await new Promise(resolve=>setTimeout(resolve,2100));
      }
      return fetchMock(input,init);
    },
    waiting:()=>({enabled:false,delayMs:5000}),waitingSelected:selectedWaiting,waitingConfigured:()=>true,
    waitingSchedule:run=>{run();return ()=>{};},
    singleReadOwnership:t=>referenceSharedBudgetSelected(t,config),
    diagnostic:e=>{events.push(e.stage);if(e.stage==='waiting_attempt')delayEligibility=true;},
    execute:async(task,context,current)=>{
      deadlines.push(context.deadlineAt!-task.acceptedAt);
      const binding=wiring.referenceBinding!;
      const r=await executeReferenceKnowledgeTask(task,context,current,{...binding,listSources:b=>sources.list(b),
        progressReporting:selectedWaiting,sharedBudget:t=>referenceSharedBudgetSelected(t,config),
        transport:async(...args)=>{
          if(selectedWaiting(task) && !events.includes('waiting_transport_result'))await new Promise(resolve=>setTimeout(resolve,3300));
          return binding.transport(...args);
        }});
      return r.admitted ? r.result : null;
    }});
  try {
    const other=await message(b,channel,n+1);
    if(other.duplicate)throw new Error('duplicate');
    assert.equal(other.task.expiresAt-other.task.acceptedAt,75_000);
    const selected=await message(b,channel,n);
    if(selected.duplicate)throw new Error('duplicate');
    assert.equal(selected.task.expiresAt-selected.task.acceptedAt,120_000);
    assert.deepEqual(deadlines,[60_000,87_000]);
    assert.equal(selected.task.result?.independentlyVerified,true);
    assert.equal(selected.task.modelAttempts,2);
    assert.equal(selected.task.maxModelAttempts,4);
    assert.deepEqual(sent.slice(beforeMessages).map(m=>m.text===TEXT?'final':approvedWaitingText('sv',m.text)?'waiting':'unexpected'),
      ['final','waiting','final']);
    for(const name of ['waiting_selected','waiting_timer_armed','waiting_due','waiting_attempt','waiting_claimed',
      'waiting_transport_result','waiting_settlement_result'])assert.equal(events.filter(e=>e===name).length,1,name);
    assert.equal(delayEligibility,false);
    const duplicate=await shared.beginIntake(selected.ingress,QUESTION);
    assert.equal(duplicate?.run,false);
    assert.equal(duplicate?.admission.result.acceptance?.identity.publicationV2,true);
    assert.equal(duplicate?.admission.result.acceptance?.identity.expiresAt,selected.task.expiresAt);
    const ingress={...selected.ingress,eventId:'recovery-'+randomUUID(),order:{atMs:selected.order.atMs+1000,sequence:selected.order.sequence!+1}};
    const intake=await runtime.beginIntake(ingress,QUESTION);
    assert.ok(intake?.run);
    const task=(await runtime.attach(intake.admission,{question:QUESTION,language:'sv',history:[]}))!.acceptance!.task!;
    await runtime.finishIntake(intake.admission,'reconcile');
    const claimed=await runtime.repository.claim(scope,task.id,'first-worker',15000);
    assert.ok(claimed);
    const token={taskId:task.id,owner:'first-worker',fence:claimed.fence};
    assert.ok(await runtime.repository.reserveModelAttempt(scope,token));
    assert.ok(await runtime.repository.interrupt!(scope,token));
    assert.equal(await shared.runner.run(scope,task.id),null,'respects the database interruption backoff');
    await new Promise(resolve=>setTimeout(resolve,1100));
    const before=dispatches.length;
    const delivery=await shared.runner.run(scope,task.id);
    assert.equal(delivery?.text,safeUnavailableKnowledge('sv').text);
    assert.equal(dispatches.length,before);
    const after=await shared.repository.get(scope,task.id);
    assert.equal(after?.expiresAt,task.acceptedAt+120_000);
    assert.equal(after?.modelAttempts,1);
  } finally { runtime=shared; }
});

test('7D PostgreSQL: the C = 93 s pool is selected by acceptedAt; rollback (UNTIL) reverts only later admissions; v1 tasks keep 87 s', async () => {
  const b = 202, channel = 'telegram', n = 90;
  const scope = await runtime.bindings.ensure(b,channel,account(b,channel),recipient(b,channel,n));
  const owner = [b,channel,scope.conversationId].join(':');
  const controls = { ...ASYNC, ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_OWNER_CONVERSATION: owner, ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_EXECUTION_MS: '120000' };
  const FROM = 'ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_FROM', UNTIL = 'ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_UNTIL';
  const saved = [process.env[FROM], process.env[UNTIL]];
  const shared = runtime;
  const deadlines: number[] = [], allocations: unknown[][] = [];
  runtime = new NativeKnowledgeRuntime({ db: pg.db as any, secret: 'synthetic-binding-secret-0123456789abcdef',
    controls: () => nativeAsyncControls(controls), connections: async (b, c) => connection(b, c) as any, sources: sources as any, brainV2Tenant,
    fetcher: fetchMock, waiting: () => ({ enabled: false, delayMs: 5000 }),
    execute: async (task, context, current) => {
      deadlines.push(context.deadlineAt! - task.acceptedAt);
      const binding = wiring.referenceBinding!;
      const r = await executeReferenceKnowledgeTask(task, context, current, { ...binding, listSources: b => sources.list(b),
        diagnostic: e => { if (e.phase === 'correctness_allocation') allocations.push([e.stage, e.policy]); } });
      return r.admitted ? r.result : null;
    } });
  try {
    // Deploy: FROM is a past instant here (in production: after the deploy completed). Every new 120 s admission is a pool task.
    process.env[FROM] = new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/u, 'Z'); delete process.env[UNTIL];
    const pool = await message(b, channel, n);
    if (pool.duplicate) throw new Error('duplicate');
    assert.equal(pool.task.expiresAt - pool.task.acceptedAt, 120_000);
    assert.equal(pool.delivery?.text, TEXT); assert.equal(pool.out?.outcome.kind, 'API_ACCEPTED');
    assert.equal(pool.task.result?.independentlyVerified, true);
    assert.deepEqual(deadlines, [93_000]);
    assert.deepEqual(allocations, [['answer', 'pool'], ['verifier', 'pool']]);
    // Rollback: UNTIL is set after the pool task's acceptance. A later admission is v1; the accepted pool task keeps its 93 s on recovery.
    process.env[UNTIL] = new Date(Date.now() + 1_000).toISOString().replace(/\.(\d)\d*Z$/u, '.$1Z');
    await new Promise(resolve => setTimeout(resolve, 1_200));
    const v1 = await message(b, channel, n);
    if (v1.duplicate) throw new Error('duplicate');
    assert.equal(v1.task.expiresAt - v1.task.acceptedAt, 120_000);
    assert.equal(v1.delivery?.text, TEXT);
    assert.deepEqual(deadlines, [93_000, 87_000]);
    assert.deepEqual(allocations.slice(2), [['answer', 'v1'], ['verifier', 'v1']]);
    const reread = (await runtime.repository.get(pool.task.scope, pool.task.id))!;
    assert.equal(knowledgeExecutionDeadline(reread) - reread.acceptedAt, 93_000, 'a recovered pool task keeps 93 s after rollback');
  } finally {
    runtime = shared;
    if (saved[0] === undefined) delete process.env[FROM]; else process.env[FROM] = saved[0];
    if (saved[1] === undefined) delete process.env[UNTIL]; else process.env[UNTIL] = saved[1];
  }
});
