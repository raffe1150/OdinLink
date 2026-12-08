// Direct reproductions of the four release-blocking findings (independent release safety audit), on a disposable PostgreSQL
// with mocked providers only. No live provider, model or money endpoint is reachable: every fetch is answered here.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { encryptCredential } from '../channels/connections/credential-crypto';
import { NativeKnowledgeBindings } from '../p2/native-knowledge-binding';
import { configuredResultProtocol, envelopeDigest, inventoryRevision } from '../p2/configured-result-envelope';
import { coverageRow } from '../../tests/architecture/configured-result-envelope';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { incidentConfig, incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
import { messengerPageToken } from '../../tests/fixtures/messenger-page-token';
import { NativeKnowledgeRuntime, nativeAsyncControls, type NativeAsyncControls } from '../p2/native-knowledge-runtime';
import { deliverKnowledge } from '../p2/knowledge-runner';
import { safeUnavailableKnowledge, type KnowledgeTask } from '../p2/knowledge-lifecycle';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';
import { configureCanonicalMessageSpend } from './knowledge-model-policy';
import { metaOwnerCanarySpendActive } from './owner-canary-spend';
import { authorizeMetaOwner, runMetaOwnerDurable, validateMetaRolloutConfiguration } from './meta-owner-canary';
import { createAccountedRoutingClassifier } from './understanding/routing/money';
import { validateMetaCanaryDeployment } from '../../scripts/diagnostics/validate-meta-canary-config';
import { readSemanticRoutingConfig, SemanticRoutingRuntime } from './understanding/routing/runtime';

incidentFlags();
process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT = 'routing-v4';
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

type Meta = 'whatsapp' | 'messenger' | 'instagram';
type Native = Meta | 'telegram';
const OWNER = '46700000001', OTHER = '46700000002';
const ACCOUNT = { whatsapp: '10001', messenger: '40001', instagram: '30001', telegram:'123456' } as const;
const WABA = '20001', APP = '999';
const business = { ...incidentConfig, id: 3, businessId: 3 };
const SCOPE_ENV = 'ODINLINK_META_OWNER_CANARY_CONVERSATIONS';
const ENV_KEYS = [SCOPE_ENV, 'META_APP_ID', 'META_APP_SECRET', 'META_WHATSAPP_APP_ID', 'CHANNEL_CREDENTIAL_ENCRYPTION_KEY'];
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
const realNow = Date.now;
let offset = 0;
// Native order times are whole seconds and must strictly increase within one conversation.
let clock = Math.floor(realNow() / 1000) * 1000 - 3_600_000;
const nextAt = () => (clock += 1000);
// A fresh customer (fresh durable conversation) per dispatch scenario, so ordering state never couples scenarios.
let customers = 0;
const customer = () => String(46_710_000_000 + ++customers);

let pg: DisposableNativeKnowledgeDatabase;
before(() => {
  pg = new DisposableNativeKnowledgeDatabase();
  pg.sql('INSERT INTO public.businesses VALUES (3)');
  pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
  // Normalized connections table, deliberately EMPTY: the "missing normalized connection" evidence.
  pg.sql(`create table if not exists public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,
    reconnect_required boolean,token_expires_at timestamptz);`);
  Object.assign(process.env, { META_APP_ID: APP, META_APP_SECRET: 'synthetic-messenger-app', META_WHATSAPP_APP_ID: APP });
  process.env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY=Buffer.alloc(32,7).toString('base64');
  Date.now = () => realNow() + offset;
});
after(() => {
  Date.now = realNow;
  for (const [key, value] of Object.entries(savedEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  configureCanonicalMessageSpend(null);
  boundary.reset();
  pg?.close();
});

// ---------------------------------------------------------------- one native runtime with mocked Graph provider
function harness(initial: Partial<NativeAsyncControls> = {}, metaOwnerRollout?:()=>ReturnType<typeof validateMetaRolloutConfiguration>) {
  let controls: NativeAsyncControls = { admission: true, processing: true, delivery: true, executionMs: 40000, publicationV2: true, ...initial };
  const connections = new Map<Native, ResolvedChannelConnection>((['whatsapp', 'messenger', 'instagram','telegram'] as const).map(channel => [channel, {
    id: 'conn-' + channel, businessId: 3, provider: channel, providerAccountId: ACCOUNT[channel],
    providerConnectionId: channel === 'whatsapp' ? WABA : null, tokenExpiresAt: null, status: 'connected', reconnectRequired: false,
    grantedScopes: channel === 'whatsapp' ? ['whatsapp_business_messaging', 'whatsapp_business_management']
      : channel === 'messenger' ? ['pages_messaging'] : ['instagram_business_manage_messages'],
    connectedAt: null, lastVerifiedAt: null, displayName: null, source: 'self_service', credential: { accessToken: 'tok-1' }, metadata: {},
  } satisfies ResolvedChannelConnection]));
  const posts: { channel: string; token: string; recipient: string }[] = [];
  // Race injection. A delivery authorizes the provider several times (each pass ends with its final eligibility GET). An unhooked
  // delivery calibrates how many passes there are; a hooked delivery then runs `hook` right after the 2nd connection read that
  // follows the FINAL pass: the send's own post-authorization re-read. Everything after it is the "intervening" window.
  let armed = false, passes = 0, postPass = 0, targetPass = 0, calibrated = 0;
  let hook: (() => void | Promise<void>) | null = null, hookRead = 2;
  const resolver = async (id: number, channel: string) => {
    const current = id === 3 ? connections.get(channel as Native) ?? null : null;
    const snapshot = current ? structuredClone(current) : null;
    if (armed && hook && passes === targetPass && ++postPass === hookRead) { const run = hook; hook = null; await run(); }
    return snapshot;
  };
  const finalGet = () => { passes++; postPass = 0; };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.ok(['graph.facebook.com', 'graph.instagram.com','api.telegram.org'].includes(url.hostname), 'no request leaves the mocked Graph API');
    const path = url.pathname.replace('/v25.0', '');
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const recipient = String(body.chat_id ?? body.to ?? body.recipient?.id);
      const channel = url.hostname==='api.telegram.org' ? 'telegram' : path === `/${ACCOUNT.whatsapp}/messages` ? 'whatsapp' : path === `/${ACCOUNT.messenger}/messages` ? 'messenger' : 'instagram';
      posts.push({ channel, token: String((init.headers as Record<string, string>).Authorization).replace('Bearer ', ''), recipient });
      if (channel==='telegram') return json({ok:true,result:{message_id:posts.length,chat:{id:Number(recipient)}}});
      return channel === 'whatsapp' ? json({ messages: [{ id: 'wamid.synthetic' + posts.length }], contacts: [{ wa_id: recipient }] })
        : json({ recipient_id: recipient, message_id: 'mid.synthetic' + posts.length });
    }
    if (url.hostname==='api.telegram.org') {
      if (path.endsWith('/getMe')) return json({ok:true,result:{id:123456,is_bot:true}});
      if (path.endsWith('/getChat')) return json({ok:true,result:{id:Number(url.searchParams.get('chat_id')),type:'private'}});
      if (path.endsWith('/getChatMember')) { finalGet();return json({ok:true,result:{user:{id:123456},status:'member'}}); }
    }
    const user = url.searchParams.get('user_id');
    if (path === '/debug_token') return json({ data: url.searchParams.get('input_token') && init?.headers &&
      String((init.headers as Record<string, string>).Authorization).includes('|') ? messengerPageToken(ACCOUNT.messenger, APP)
      : { app_id: APP, is_valid: true, user_id: '4567', scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'], expires_at: 0, data_access_expires_at: 0 } });
    if (path === `/${WABA}`) return json({ id: WABA, owner_business_info: { id: '5678' } });
    if (path === `/${WABA}/assigned_users`) return json({ data: [{ id: '4567', tasks: ['MANAGE'] }] });
    if (path === `/${WABA}/phone_numbers`) return json({ data: [{ id: ACCOUNT.whatsapp }] });
    if (path === `/${ACCOUNT.whatsapp}`) { finalGet(); return json({ id: ACCOUNT.whatsapp, health_status: { can_send_message: 'AVAILABLE' } }); }
    if (path === `/${ACCOUNT.messenger}/conversations`) {
      finalGet();
      return json({ data: [{ id: 'thread-1', can_reply: true, participants: { data: [{ id: ACCOUNT.messenger }, { id: user }] } }] });
    }
    return assert.fail('unexpected provider read ' + path);
  };
  const runtime = new NativeKnowledgeRuntime({
    db: pg.db as any, secret: 'synthetic-release-blocker-binding-secret-0123456789', controls: () => controls,
    connections: resolver, fetcher, metaOwnerRollout, waiting: () => ({ enabled: false }) as any,
    execute: async task => safeUnavailableKnowledge(task.input.language),
  });
  let serial = 0;
  /** One authenticated durable turn queued for delivery (finalized, outbox row ready). */
  const queue = async (channel: Native, recipient: string, atMs = nextAt()) => {
    const eventId = `evt-${channel}-${++serial}-${realNow()}`;
    const intake = await runtime.beginIntake({ businessId: 3, channel, account: ACCOUNT[channel], recipient, eventId, order: { atMs, sequence: channel==='telegram'?serial:null } }, 'Where can I park?');
    assert.ok(intake?.run, 'durable intake admitted ' + JSON.stringify(intake?.admission.result.disposition));
    const attached = await runtime.attach(intake.admission, { question: 'Where can I park?', language: 'en', history: [] });
    await runtime.finishIntake(intake.admission, 'reconcile');
    const task = attached!.acceptance!.task!;
    const delivery = await runtime.runner.run(task.scope, task.id);
    assert.ok(delivery, 'finalized with a delivery');
    return { task, delivery };
  };
  const deliver = async (queued: Awaited<ReturnType<typeof queue>>, race?: () => void | Promise<void>, read=2) => {
    if (race) assert.ok(calibrated > 0, 'calibrate with one unhooked delivery first');
    armed = true; passes = 0; postPass = 0; targetPass = calibrated; hook = race ?? null; hookRead=read;
    try {
      const out = await deliverKnowledge(runtime.repository, runtime.transport, queued.task.scope, queued.task.id, queued.delivery.id, 'sender');
      if (!race && out?.outcome.kind === 'API_ACCEPTED') calibrated = passes;
      if (race) assert.equal(hook, null, 'the race was injected inside the send');
      return out;
    }
    catch (error) {
      // A stopped delivery switch is reported by the lifecycle as a stopped operation; it is never a send.
      assert.match(String((error as Error)?.message), /knowledge_operation_stopped/);
      return null;
    } finally { armed = false; hook = null; }
  };
  return { runtime, connections, posts, queue, deliver, setControls: (next: Partial<NativeAsyncControls>) => { controls = { ...controls, ...next }; } };
}

// ================================================================ P0-1 durable recovery financial scope
test('P0-1 durable recovery: a protected owner on a stale account and conversation never escapes managed-only scope', async t => {
  const h = harness();
  t.after(() => h.runtime.stop());
  const owner = await h.runtime.bindings.ensure(3, 'whatsapp', ACCOUNT.whatsapp, OWNER);
  const rollout = validateMetaRolloutConfiguration({ [SCOPE_ENV]: `3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:${owner.conversationId}` });
  assert.equal(rollout.valid, true);
  // The same tenant's WhatsApp connection now reports another account (stale/rotated identity): new account AND new durable UUID.
  const original = h.connections.get('whatsapp')!;
  h.connections.set('whatsapp', { ...original, providerAccountId: '10002' });
  t.after(() => h.connections.set('whatsapp', original));
  const begin = async (recipient: string, publicationV2: boolean) => {
    h.setControls({ publicationV2 });
    const intake = await h.runtime.beginIntake({ businessId: 3, channel: 'whatsapp', account: '10002', recipient,
      eventId: `stale-${recipient}-${publicationV2}-${realNow()}`, order: { atMs: nextAt(), sequence: null } }, 'Parking?');
    const attached = await h.runtime.attach(intake!.admission, { question: 'Parking?', language: 'en', history: [] });
    h.setControls({ publicationV2: true });
    return attached!.acceptance!.task! as KnowledgeTask;
  };
  const stale = await begin(OWNER, true);
  assert.notEqual(stale.scope.conversationId, owner.conversationId);
  assert.notEqual(stale.scope.providerAccount, ACCOUNT.whatsapp);
  let unmanaged = 0;
  const generate = async () => { if (!metaOwnerCanarySpendActive()) unmanaged++; return 'generated'; };
  assert.equal(await runMetaOwnerDurable(stale, h.runtime.bindings, generate, rollout), null, 'stale owner identity is denied');
  const preV2 = await begin(OWNER, false);
  assert.notEqual(preV2.publicationV2, true);
  assert.equal(await runMetaOwnerDurable(preV2, h.runtime.bindings, generate, rollout), null, 'pre-publication-v2 owner task never runs');
  assert.equal(unmanaged, 0, 'zero unmanaged paid generation for the protected owner');
  // A genuinely unrelated customer of the same tenant, account and channel keeps the ordinary durable path.
  const unrelated = await begin(OTHER, true);
  assert.equal(await runMetaOwnerDurable(unrelated, h.runtime.bindings, generate, rollout), 'generated');
});

// ================================================================ P0-2 invalid configuration selectors
test('P0-2 malformed declaration with recoverable tenant, channel and account keeps a refusing selector', () => {
  const recoverable = validateMetaRolloutConfiguration({ [SCOPE_ENV]: `3:whatsapp:${ACCOUNT.whatsapp}:4670000000x:not-a-uuid` });
  assert.equal(recoverable.valid, false);
  assert.equal(recoverable.blocks({ businessId: 3, channel: 'whatsapp', account: ACCOUNT.whatsapp, recipient: OWNER }), true,
    'the owner of the declared account is refused');
  assert.equal(recoverable.blocks({ channel: 'whatsapp', account: ACCOUNT.whatsapp, recipient: OWNER }), true,
    'refused even before the tenant is established');
  assert.equal(recoverable.blocks({ businessId: 3, channel: 'whatsapp', account: '10009', recipient: OWNER }), false, 'another account is unaffected');
  assert.equal(recoverable.blocks({ businessId: 3, channel: 'messenger', account: ACCOUNT.messenger, recipient: OWNER }), false);
  assert.equal(recoverable.blocks({ businessId: 4, channel: 'whatsapp', account: '10001', recipient: OWNER }), false, 'other tenant unaffected');
  // Tenant and channel only: refuse when tenant resolution is inconclusive.
  const tenantOnly = validateMetaRolloutConfiguration({ [SCOPE_ENV]: '3:whatsapp:x:y:z' });
  assert.equal(tenantOnly.blocks({ businessId: 3, channel: 'whatsapp', account: '10009', recipient: OTHER }), true);
  assert.equal(tenantOnly.blocks({ channel: 'whatsapp', account: '10009', recipient: OTHER }), true);
  assert.equal(tenantOnly.blocks({ businessId: 4, channel: 'whatsapp', account: '10009', recipient: OTHER }), false);
  // Documented limit: when nothing about the protected scope is recoverable, every Meta conversation is refused (fail closed),
  // never downgraded to unmanaged generation. Telegram is outside the Meta rollout and unaffected.
  assert.equal(validateMetaRolloutConfiguration({ [SCOPE_ENV]: ',,' }).blocks({ channel: 'whatsapp', account: ACCOUNT.whatsapp }),true);
  const opaque = validateMetaRolloutConfiguration({ [SCOPE_ENV]: 'unrecognizable' });
  for (const channel of ['whatsapp', 'messenger', 'instagram']) assert.equal(opaque.blocks({ businessId: 9, channel, recipient: OTHER }), true);
  assert.equal(opaque.blocks({ businessId: 3, channel: 'telegram', recipient: OTHER }), false);
  // A trailing empty position declares nobody and does not widen the refusal.
  const trailing = validateMetaRolloutConfiguration({ [SCOPE_ENV]: `3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:dbc761bc-45a1-4f4f-9923-433dec37283d,` });
  assert.equal(trailing.blocks({ businessId: 3, channel: 'whatsapp', account: ACCOUNT.whatsapp, recipient: OTHER }), false);
  assert.equal(trailing.blocks({ businessId: 3, channel: 'whatsapp', account: ACCOUNT.whatsapp, recipient: OWNER }), true);
});

// ---------------------------------------------------------------- server entry harness (real adapters, mocked model + routing)
function emptyConnectionDb(table: string) {
  if (!['channel_connections','appointments_leads','calendar_connections'].includes(table)) return pg.db.from(table);
  const q = {select(){return q;},insert(){return q;},update(){return q;},eq(){return q;},
    async maybeSingle(){return {data:null};},then(resolve: (x: unknown) => void){resolve({data:[]});}};
  return q;
}

function serverEntry(t: import('node:test').TestContext, runtime: NativeKnowledgeRuntime, options: { routedRecipients?: string[]; database?: boolean; dbOverride?: any } = {}) {
  const calls = { unmanaged: 0, paid: 0, outgoing: 0 };
  const routing = new SemanticRoutingRuntime({
    config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: (options.routedRecipients ?? [OWNER]).flatMap(r =>
        (['whatsapp', 'messenger', 'instagram'] as const).map(c => `3:${c}:${r}`)).join(',') }),
    classifier: createAccountedRoutingClassifier({
      authority: () => ({ id: 'test-owner', approvalReference: 'test', providerProjectId: 'proj_test', maximumRequestNanoUsd: 100000000,
        maximumTurnNanoUsd: 900000000, transition: async command => command === 'reserve' ? { id: 'hold' } : { settled: true } }),
      transport: async () => { calls.paid++; return { status: 500, json: {} }; },
    }),
  });
  boundary.reset();
  boundary.configure({
    nativeKnowledgeRuntime: runtime, semanticRoutingRuntime: routing,
    ...(options.dbOverride ? { supabaseClient: options.dbOverride } : options.database ? { supabaseClient: {from:emptyConnectionDb} } : {}),
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    aiGenerate: async () => { calls.unmanaged++; return { text: 'Offline ordinary response', functionCalls: [] }; },
    postProcess: async () => {}, semanticLanguageResolver: async () => ({ language: 'en', confidence: 1 }),
  } as any);
  t.mock.method(globalThis, 'fetch', async () => { calls.outgoing++; return Response.json({ recipient_id: OWNER, message_id: 'm', messages: [{ id: 'wamid.m' }] }); });
  for (const level of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, level, () => {});
  t.after(() => boundary.reset());
  let serial = 0;
  const ingress = (channel: Meta, from: string, account: string = ACCOUNT[channel], text = 'Where can I park?') => {
    const at = Date.now() - 30_000, eventId = `srv-${channel}-${++serial}-${realNow()}`;
    return channel === 'whatsapp'
      ? boundary.whatsappInbound({ id: eventId, from, type: 'text', text: { body: text }, timestamp: String(Math.floor(at / 1000)) }, { phone_number_id: account }, business)
      : boundary[channel === 'instagram' ? 'instagramInbound' : 'messengerInbound']({ sender: { id: from }, recipient: { id: account },
        message: { mid: eventId, text }, timestamp: at }, business);
  };
  return { calls, ingress };
}

test('P0-2 admission disabled with no normalized connection: an identifiable protected scope never reaches legacy generation', async t => {
  const h = harness({ admission: false, processing: false, delivery: false });
  t.after(() => h.runtime.stop());
  const previous = process.env[SCOPE_ENV];
  t.after(() => { if (previous === undefined) delete process.env[SCOPE_ENV]; else process.env[SCOPE_ENV] = previous; });
  process.env[SCOPE_ENV] = `3:whatsapp:${ACCOUNT.whatsapp}:4670000000x:not-a-uuid`;
  const entry = serverEntry(t, h.runtime, { database: true, routedRecipients: [] });
  await entry.ingress('whatsapp', OWNER);
  assert.deepEqual(entry.calls, { unmanaged: 0, paid: 0, outgoing: 0 }, 'protected scope refused before the replay/legacy branch');
});

test('P0-1/P0-2 request-level scope: inconsistent routing runtime cannot dispatch for a protected owner without its managed scope', async t => {
  const h = harness({ admission: false, processing: false, delivery: false });
  t.after(() => h.runtime.stop());
  const owner = await h.runtime.bindings.ensure(3, 'whatsapp', ACCOUNT.whatsapp, OWNER);
  const previous = process.env[SCOPE_ENV];
  t.after(() => { if (previous === undefined) delete process.env[SCOPE_ENV]; else process.env[SCOPE_ENV] = previous; });
  process.env[SCOPE_ENV] = `3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:${owner.conversationId}`;
  const entry = serverEntry(t, h.runtime, { routedRecipients: [OWNER, OTHER] });
  const direct = (boundary as any).metaUnifiedRequestWithoutIntake;
  assert.equal(typeof direct, 'function', 'test entry without intake exists');
  let work = 0;
  const event = (recipient: string) => ({ eventId: `direct-${recipient}-${realNow()}`, account: ACCOUNT.whatsapp, recipient, order: null });
  await direct('whatsapp', event(OWNER), 'Where can I park?', business, async () => { work++; });
  assert.deepEqual([work, entry.calls.paid, entry.calls.unmanaged, entry.calls.outgoing], [0, 0, 0, 0], 'owner without managed scope is refused');
  // Unrelated customer: ordinary request proceeds (its routing is the existing, separately accounted pilot path).
  await direct('whatsapp', event(OTHER), 'Where can I park?', business, async () => { work++; });
  assert.equal(work, 1, 'valid unrelated traffic proceeds');
});

// ================================================================ P1 explicit channel admission boundary
test('Meta durable intake requires the exact owner and is independently disabled by channel or admission switch', async t => {
  const defaults = nativeAsyncControls({ ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'true' });
  assert.deepEqual([...defaults.admissionChannels!], ['telegram']);
  assert.throws(() => nativeAsyncControls({ ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS: 'whatsapp,sms' }), /knowledge_invalid_admission_channels/);
  const h = harness({ ...defaults, processing: false, delivery: false, executionMs: 40000, publicationV2: true });
  t.after(() => h.runtime.stop());
  const previous = process.env[SCOPE_ENV];
  t.after(() => {
    if (previous === undefined) delete process.env[SCOPE_ENV]; else process.env[SCOPE_ENV] = previous;
    configureCanonicalMessageSpend(null);
  });
  const targets = await Promise.all((['whatsapp','messenger'] as const).map(async channel => ({
    channel, scope: await h.runtime.bindings.ensure(3, channel, ACCOUNT[channel], OWNER),
  })));
  process.env[SCOPE_ENV] = targets.map(({channel,scope}) => `3:${channel}:${ACCOUNT[channel]}:${OWNER}:${scope.conversationId}`).join(',');
  configureCanonicalMessageSpend(3);
  assert.equal(h.runtime.admissionEnabledFor(3, 'telegram'), true);
  assert.equal(await h.runtime.beginIntake({ businessId: 3, channel: 'instagram', account: ACCOUNT.instagram, recipient: OTHER,
    eventId: 'ig-direct', order: { atMs: nextAt(), sequence: null } }, 'Parking?'), null);
  const intakes: string[] = [];
  const begin = h.runtime.beginIntake.bind(h.runtime);
  h.runtime.beginIntake = async (...args) => {
    const intake = await begin(...args);
    if (intake?.run) intakes.push(args[0].channel);
    return intake;
  };
  const entry = serverEntry(t, h.runtime, { routedRecipients: [] });
  await entry.ingress('whatsapp', OWNER);
  assert.deepEqual(intakes, []);
  h.setControls({ admissionChannels: new Set(['telegram','whatsapp','messenger']) });
  for (const channel of ['whatsapp','messenger','instagram'] as const) await entry.ingress(channel, OTHER);
  assert.deepEqual(intakes, [], 'unrelated traffic stays foreground on every Meta channel');
  assert.ok(entry.calls.unmanaged + entry.calls.outgoing > 0);
  for (const channel of ['whatsapp','messenger'] as const) await entry.ingress(channel, OWNER);
  assert.deepEqual(intakes, ['whatsapp','messenger']);
  const beforeDenied = {...entry.calls};
  const mismatchedUuid = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  process.env[SCOPE_ENV] = `3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:${mismatchedUuid}`;
  await entry.ingress('whatsapp', OWNER);
  assert.deepEqual(intakes, ['whatsapp','messenger'], 'mismatched UUID is refused before ordered intake');
  assert.deepEqual(entry.calls, beforeDenied);
  h.setControls({admission:false});
  await entry.ingress('whatsapp', OWNER);
  assert.deepEqual(entry.calls, beforeDenied, 'admission off never sends owner to unmanaged work');
});

test('same sender on a different authoritative tenant is allowed without granting owner scope', async t => {
  const h = harness({admission:false});
  t.after(() => h.runtime.stop());
  const owner = await h.runtime.bindings.ensure(3, 'whatsapp', ACCOUNT.whatsapp, OWNER);
  const previous = process.env[SCOPE_ENV];
  t.after(() => { if (previous === undefined) delete process.env[SCOPE_ENV]; else process.env[SCOPE_ENV] = previous; });
  process.env[SCOPE_ENV] = `3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:${owner.conversationId}`;
  const db = {from(table: string) {
    if (table !== 'channel_connections') return emptyConnectionDb(table);
    const filters = new Map<string,string>();
    const row = {business_id:4};
    const q = {select(){return q;},eq(key: string,value: string){filters.set(key,value);return q;},
      async maybeSingle(){return {data:filters.get('provider_account_id')==='10002' ? row : null};}};
    return q;
  }};
  let reachedReplay = false;
  const reader = {from(table: string) {
    if (table === 'odin_inbox') { reachedReplay = true; return pg.db.from(table); }
    return db.from(table);
  }};
  const entry=serverEntry(t,h.runtime,{routedRecipients:[],dbOverride:reader});
  await entry.ingress('whatsapp',OWNER,'10002');
  assert.equal(reachedReplay,true,'tenant B reaches its own ordinary foreground replay path');
  assert.equal(authorizeMetaOwner(validateMetaRolloutConfiguration(),{businessId:4,channel:'whatsapp',account:'10002',recipient:OWNER}).kind,'unrelated');
});

test('tenant-only malformed Messenger configuration refuses attachments after legacy lookup and fails closed if unresolved', async t => {
  const h = harness({admission:false});
  t.after(() => h.runtime.stop());
  const previous=process.env[SCOPE_ENV];
  t.after(()=>{if(previous===undefined)delete process.env[SCOPE_ENV];else process.env[SCOPE_ENV]=previous;});
  process.env[SCOPE_ENV]='3:messenger:bad:bad:bad';
  let legacyReads=0, exposeTenant=true;
  const entry=serverEntry(t,h.runtime,{routedRecipients:[],dbOverride:{
    from(table: string) {
      const q = {select(){return q;},insert(){return q;},update(){return q;},eq(){return q;},async maybeSingle(){return {data:null};},
        then(resolve: (x: unknown) => void){ if(table==='businesses')legacyReads++;resolve({data:table==='businesses'&&exposeTenant ?
          [{...business,messenger_page_id:ACCOUNT.messenger,messenger_page_access_token:'offline-only'}] : []}); }};
      return q;
    },
  }});
  for (const resolved of [true,false]){
    exposeTenant=resolved;
    await boundary.messengerInbound({sender:{id:OWNER},recipient:{id:ACCOUNT.messenger},timestamp:Date.now()-4000,
      message:{mid:`offline-audio-${resolved}`,attachments:[{type:'audio',payload:{url:'https://example.invalid/offline'}}]}},business);
  }
  assert.equal(legacyReads,2);
  assert.deepEqual(entry.calls,{paid:0,unmanaged:0,outgoing:0});
  let worked=false;
  await boundary.metaUnifiedRequestWithoutIntake('messenger',{account:ACCOUNT.messenger,recipient:OWNER,eventId:'unresolved',order:null},
    'Parking?',business,async()=>{worked=true;});
  assert.equal(worked,false);
});

test('offline promotion rejects broadened, partial, globally active and malformed declarations', () => {
  const uuid='dbc761bc-45a1-4f4f-9923-433dec37283d';
  const env = {
    [SCOPE_ENV]:`3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:${uuid}`,
    ODINLINK_SEMANTIC_ROUTING_MODE:'owner',ODINLINK_SEMANTIC_ROUTING_CONTRACT:'routing-v4',
    ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS:'3',ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS:`3:whatsapp:${OWNER}`,
    ODINLINK_KNOWLEDGE_REFERENCE_ENGINE:'owner',ODINLINK_KNOWLEDGE_REFERENCE_TENANTS:'3',
    ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS:`3:whatsapp:${uuid}`,
    ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE:'sol-routing-v1',ODINLINK_AI_MONEY_ACCOUNT:'offline',ODINLINK_AI_MONEY_APPROVAL:'offline',OPENAI_API_KEY:'synthetic-only',
    ODINLINK_ASYNC_KNOWLEDGE_ADMISSION:'true',ODINLINK_ASYNC_KNOWLEDGE_PROCESSING:'true',ODINLINK_ASYNC_KNOWLEDGE_DELIVERY:'true',
    ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2:'true',ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_TENANTS:'3',
    ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS:'telegram,whatsapp',
  };
  assert.deepEqual(validateMetaCanaryDeployment(env),[]);
  for (const edit of [
    {[SCOPE_ENV]:',,'}, {ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS:''},
    {ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS:'whatsapp,messenger'}, {ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS:'whatsapp,instagram'},
    {ODINLINK_SEMANTIC_ROUTING_MODE:'active'}, {ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION:`3:telegram:${uuid}`},
    {ODINLINK_AI_MONEY_APPROVAL:''}, {ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS:`3:whatsapp:${uuid},4:telegram:${uuid}`},
    {OPENAI_BASE_URL:'https://example.invalid/v1'},
  ]) assert.notEqual(validateMetaCanaryDeployment({...env,...edit}).length,0);
});

// ================================================================ P1 final dispatch freshness
for (const channel of ['whatsapp', 'messenger'] as const) {
  test(`P1 ${channel}: exactly one authorized delivery, and no POST after credential rotation or binding change past authorization`, async t => {
    const h = harness();
    t.after(() => h.runtime.stop());
    const who = customer();
    const ok = await h.queue(channel, who);
    const first = await h.deliver(ok);
    assert.equal(first?.outcome.kind, 'API_ACCEPTED');
    assert.deepEqual(h.posts, [{ channel, token: 'tok-1', recipient: who }], 'exactly one authorized text POST');
    assert.equal(await h.deliver(ok), null, 'no duplicate delivery');
    assert.equal(h.posts.length, 1);

    const rotated = await h.queue(channel, customer());
    await h.deliver(rotated, () => { h.connections.set(channel, { ...h.connections.get(channel)!, credential: { accessToken: 'tok-2' } }); });
    assert.equal(h.posts.length, 1, 'credential rotated after authorization: zero POSTs with the earlier credential');
    h.connections.set(channel, { ...h.connections.get(channel)!, credential: { accessToken: 'tok-1' } });

    const rebound = await h.queue(channel, customer());
    await h.deliver(rebound, () => { h.connections.set(channel, { ...h.connections.get(channel)!, id: 'conn-' + channel + '-reconnected' }); });
    assert.equal(h.posts.length, 1, 'connection/binding changed after authorization: zero POSTs');
    h.connections.set(channel, { ...h.connections.get(channel)!, id: 'conn-' + channel });

    const revoked = await h.queue(channel, customer());
    await h.deliver(revoked, () => { h.connections.set(channel, { ...h.connections.get(channel)!, status: 'reconnect_required' as any, reconnectRequired: true }); });
    assert.equal(h.posts.length, 1, 'revocation after authorization: zero POSTs');
    h.connections.set(channel, { ...h.connections.get(channel)!, status: 'connected', reconnectRequired: false });
  });
}

test('P1 whatsapp: the customer-service window closing during awaited dispatch work stops the POST', async t => {
  const h = harness();
  t.after(() => { offset = 0; return h.runtime.stop(); });
  // The event is authorized with the 24 h window still open; the window then closes during the intervening awaited steps.
  // The clock jump stays below the per-operation database deadline (KNOWLEDGE_OPERATION_LIMITS.databaseMs), so the only
  // guard that can stop the POST is the WhatsApp window itself, not an operation timeout.
  await h.deliver(await h.queue('whatsapp', customer())); // calibration: one authorized delivery
  assert.equal(h.posts.length, 1);
  const eventAt = Math.ceil((Date.now() - 86_400_000 + 8_000) / 1000) * 1000;
  const late = await h.queue('whatsapp', customer(), eventAt);
  const closesAt = eventAt + 86_400_000;
  offset += closesAt - Date.now() - 1_500; // about 1.5 s of window left when delivery begins
  let openAtHook = false;
  const out = await h.deliver(late, () => { openAtHook = Date.now() < closesAt; offset += closesAt - Date.now() + 50; });
  assert.ok(openAtHook, 'every provider authorization pass ran with the window still open');
  assert.equal(out?.outcome.kind, 'DEFINITIVELY_UNSENT', 'refused as unsent by the dispatch boundary, not stopped by a timeout');
  assert.equal(h.posts.length, 1, 'zero POSTs once the WhatsApp window has closed');
});

for (const channel of ['telegram','messenger','whatsapp'] as const) {
  test(`${channel}: a newer accepted event during final credential resolution prevents the stale POST`, async t => {
    const h=harness();
    t.after(()=>h.runtime.stop());
    const eligible=await h.queue(channel,customer());
    assert.equal((await h.deliver(eligible))?.outcome.kind,'API_ACCEPTED');
    assert.equal(await h.deliver(eligible),null);
    // On Meta the first read follows the Graph response and the second
    // follows the event-time read. Telegram performs these as one later read.
    const finalRead=channel==='telegram'?2:3;
    for (let read=1;read<=finalRead;read++) {
      const recipient=customer(), stale=await h.queue(channel,recipient);
      let superseded=false;
      const outcome=await h.deliver(stale,async()=>{
        const next=await h.runtime.beginIntake({businessId:3,channel,account:ACCOUNT[channel],recipient,
          eventId:'superseding-'+stale.task.id,order:{atMs:nextAt(),sequence:channel==='telegram'?1000:null}},'A newer message');
        assert.ok(next?.run);
        superseded=true;
      },read);
      assert.equal(superseded,true);
      assert.notEqual(outcome?.outcome.kind,'API_ACCEPTED');
      assert.equal(h.posts.length,1);
    }
  });
}

test('production dispatch witness reads the bound credential and watermark through one tenant-filtered request', async t => {
  const h=harness();
  t.after(()=>h.runtime.stop());
  const queued=await h.queue('messenger',customer());
  const bound=await h.runtime.bindings.resolve(queued.task.scope);
  assert.ok(bound);
  const scope=queued.task.scope;
  const row=JSON.parse(pg.sql(`SELECT row_to_json(c) FROM public.odin_conversations c WHERE id='${scope.conversationId}';`));
  let seq=queued.task.sequence, credential='tok-1', requests=0;
  const client=createClient('https://fixture.invalid','offline-only',{global:{fetch:async input=>{
    requests++;
    const url=new URL(String(input));
    assert.equal(url.pathname,'/rest/v1/odin_conversations');
    assert.match(url.searchParams.get('select')??'',/knowledge_sequence.*tenant:businesses!odin_conversations_business_id_fkey.*connections:channel_connections!channel_connections_business_id_fkey/u);
    assert.equal(url.searchParams.get('business_id'),'eq.3');
    assert.equal(url.searchParams.get('id'),'eq.'+scope.conversationId);
    assert.equal(url.searchParams.get('tenant.connections.provider'),'eq.messenger');
    assert.equal(url.searchParams.get('tenant.connections.status'),'eq.connected');
    assert.equal(url.searchParams.get('tenant.connections.reconnect_required'),'eq.false');
    return Response.json({...row,knowledge_sequence:seq,tenant:{id:3,connections:[{
      id:bound.connection.id,business_id:3,provider:'messenger',provider_account_id:scope.providerAccount,
      granted_scopes:['pages_messaging'],status:'connected',reconnect_required:false,token_expires_at:null,
      credential_ciphertext:encryptCredential({accessToken:credential}),
    }]}});
  }},auth:{persistSession:false,autoRefreshToken:false}});
  const bindings=new NativeKnowledgeBindings(client,'synthetic-release-blocker-binding-secret-0123456789');
  assert.equal((await bindings.resolveDispatch(queued.task))?.connection.credential.accessToken,'tok-1');
  credential='tok-2';
  assert.equal((await bindings.resolveDispatch(queued.task))?.connection.credential.accessToken,'tok-2');
  seq++;
  assert.equal(await bindings.resolveDispatch(queued.task),null);
  assert.equal(requests,3,'each authorization uses exactly one snapshot request');
});

test('hosted policy refuses unrelated queued Meta work before provider reads or posts', async t => {
  const producer=harness();
  t.after(()=>producer.runtime.stop());
  const queued=await producer.queue('messenger',customer());
  const h=harness({},()=>validateMetaRolloutConfiguration({}));
  t.after(()=>h.runtime.stop());
  assert.equal(await h.deliver(queued),null);
  assert.deepEqual(h.posts,[]);
  let ran=false;
  await runMetaOwnerDurable(queued.task, producer.runtime.bindings, async()=>{ran=true;},validateMetaRolloutConfiguration({}),true);
  assert.equal(ran,false);
});

test('configured fence is consumed exactly once, and supersession during its await prevents the POST', async t => {
  const h=harness();
  t.after(()=>h.runtime.stop());
  const who=customer();
  const queued=await h.queue('messenger',who);
  const scope=queued.task.scope;
  const source:KnowledgeSource={id:'offline-doc',businessId:3,type:'text',title:'Parking',status:'ready',
    content:'Parking is available nearby.',createdAt:'offline',updatedAt:'offline',metadata:{}};
  const sourcePin={id:source.id,revision:knowledgeSourceRevision(source)};
  const result={protocol:configuredResultProtocol,text:'Parking is available nearby. The service costs 700 SEK.',
    independentlyVerified:true,completeRequiredFacts:true,binding:{scope,eventId:queued.task.eventId,turnId:queued.task.turnId,sequence:queued.task.sequence},
    configured:{businessId:3,serviceId:'video',scope:'current_tenant_catalog',attribute:'price',value:700,currency:'SEK',
      revision:'a'.repeat(64),catalogRevision:'b'.repeat(64)},
    sources:[sourcePin],inventory:{revision:inventoryRevision([sourcePin]),catalogRevision:'b'.repeat(64),generation:1},
    coverage:[coverageRow({subject:'video',attribute:'price',scope:'current_tenant_catalog',qualifiers:['currency'],authority:'configured'},['video']),
      coverageRow({subject:'parking',attribute:'location',scope:'studio visit',qualifiers:[],authority:'documentary'},[source.id])]};
  const task={...queued.task,result:result as KnowledgeTask['result'],resultDigest:envelopeDigest(result)};
  let fences=0, posts=0, superseded=false;
  const runtime=new NativeKnowledgeRuntime({
    db:{from:pg.db.from,rpc:async()=>({data:true,error:null})},secret:'synthetic-release-blocker-binding-secret-0123456789',
    controls:()=>({admission:true,processing:true,delivery:true,executionMs:40000,publicationV2:true}),
    connections:async()=>h.connections.get('messenger')!,sources:{list:async()=>[source]},execute:async()=>null,
    fetcher:async(input,init)=>{
      if(init?.method==='POST'){posts++;return Response.json({message_id:'mid.synthetic-fence',recipient_id:who});}
      return String(input).includes('debug_token') ? Response.json({data:messengerPageToken(ACCOUNT.messenger,APP)})
        : Response.json({data:[{id:'thread-fence',can_reply:true,participants:{data:[{id:who},{id:ACCOUNT.messenger}]}}]});
    },
  });
  t.after(()=>runtime.stop());
  runtime.repository.get=async()=>task;
  runtime.repository.consumeConfiguredDispatch=async()=>{
    fences++;
    const newer=await h.runtime.beginIntake({businessId:3,channel:'messenger',account:ACCOUNT.messenger,recipient:who,
      eventId:'newer-during-fence',order:{atMs:nextAt(),sequence:null}},'Newer turn');
    superseded=newer?.run===true;
    return true;
  };
  const outcome=await runtime.transport.send({...scope,recipient:who,taskId:task.id},result.text,new AbortController().signal,
    {deliveryId:queued.delivery.id,owner:'sender',fence:1});
  assert.equal(fences,1);
  assert.equal(superseded,true);
  assert.equal(outcome.kind,'DEFINITIVELY_UNSENT');
  assert.equal(posts,0);
});

// ================================================================ rollback with queued and in-flight work
test('rollback sequence: stop admission and sends, reconcile queued and in-flight work, keep protection until terminal', async t => {
  const h = harness();
  t.after(() => { offset = 0; return h.runtime.stop(); });
  const owner = await h.runtime.bindings.ensure(3, 'whatsapp', ACCOUNT.whatsapp, OWNER);
  const declaration = `3:whatsapp:${ACCOUNT.whatsapp}:${OWNER}:${owner.conversationId}`;
  await h.deliver(await h.queue('whatsapp', customer())); // calibration: one authorized delivery before rollback starts
  assert.equal(h.posts.length, 1);
  h.posts.length = 0;
  const rollbackAt=Math.floor((Date.now()-10_000)/1000)*1000;
  const queued = await h.queue('whatsapp', OWNER, rollbackAt);
  const inflight = await h.queue('whatsapp', OWNER, rollbackAt+1000);
  // Step 1 — stop new admission and sends (ODINLINK_ASYNC_KNOWLEDGE_ADMISSION/DELIVERY=false). An in-flight send that already
  // passed authorization is stopped at the final dispatch boundary.
  await h.deliver(inflight, () => h.setControls({ admission: false, delivery: false }));
  assert.equal(h.posts.length, 0, 'in-flight send stopped');
  assert.equal(await h.runtime.beginIntake({ businessId: 3, channel: 'whatsapp', account: ACCOUNT.whatsapp, recipient: OWNER, eventId: 'after-stop',
    order: { atMs: nextAt(), sequence: null } }, 'Parking?'), null, 'no new admission');
  assert.equal(await h.deliver(queued), null);
  assert.equal(h.posts.length, 0, 'queued work is not sent while stopped');
  // Step 2 — reconcile: queued and in-flight tasks reach their expiry and can never be sent afterwards, even with sends re-enabled.
  offset += 120_000;
  h.setControls({ delivery: true });
  await h.deliver(queued); await h.deliver(inflight);
  assert.equal(h.posts.length, 0, 'expired protected work is terminal, never delivered');
  h.setControls({ delivery: false });
  // Step 3 — remove routing and Reference together while managed-only protection stays: still valid, nothing activated, and any
  // recovered owner task can only run inside the managed scope.
  const protectedOnly = validateMetaRolloutConfiguration({ [SCOPE_ENV]: declaration });
  assert.deepEqual([protectedOnly.valid, protectedOnly.activated, protectedOnly.targets.length], [true, 0, 1]);
  const partial = validateMetaRolloutConfiguration({ ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `3:whatsapp:${OWNER}` });
  assert.equal(partial.valid, false, 'removing protection before activation is refused (fails closed)');
  let managed: boolean | null = null;
  await runMetaOwnerDurable(queued.task, h.runtime.bindings, async () => { managed = metaOwnerCanarySpendActive(); }, protectedOnly);
  assert.notEqual(managed, false, 'a recovered owner task never runs unmanaged while protection is retained');
  // Step 4 — only after the protected work is terminal, removing the declaration restores ordinary behaviour.
  const ordinary = validateMetaRolloutConfiguration({});
  assert.deepEqual([ordinary.valid, ordinary.targets.length], [true, 0]);
  assert.equal(h.posts.length, 0, 'zero unauthorized text POSTs across the whole rollback');
});
