/** P0 routing-failure recovery (Test 18-R): a Meta owner-canary turn whose semantic routing fails receives exactly one unpaid,
 * fact-free, localized recovery reply through the authorized adapter boundary, and its intake is terminalized truthfully.
 * Disposable PostgreSQL, scripted money authority, scripted routing transport, mocked Graph sends. No live provider, no paid model. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { incidentConfig, incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
import { NativeKnowledgeRuntime } from '../p2/native-knowledge-runtime';
import { configureCanonicalMessageSpend } from './knowledge-model-policy';
import { CURRENT_BOOKING_STATE_VERSION } from './booking-operation-state';
import { createAccountedRoutingClassifier, } from './understanding/routing/money';
import { readSemanticRoutingConfig, SemanticRoutingRuntime } from './understanding/routing/runtime';

incidentFlags();
process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT = 'routing-v4';
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

type Channel = 'whatsapp' | 'messenger' | 'instagram';
type RoutingMode = 'timeout' | 'invalid' | 'provider_error' | 'budget' | 'general' | 'knowledge';
type DeliveryMode = 'ok' | 'reject' | 'revoked' | 'error500' | 'throw' | 'crash';
const accounts: Record<Channel, string> = { whatsapp: '10001', instagram: '30001', messenger: '40001' };
const owner = '46700000001';
const senders = [owner, '46700000011', '46700000012', '46700000013', '46700000014', '46700000015'];
// The production webhook path overlays the bound channel connection's credential onto the business config (applyChannelConnectionToConfig).
const business = { ...incidentConfig, id: 3, businessId: 3, messengerPageAccessToken: 'offline-token', whatsappAccessToken: 'offline-token' };
const RECOVERY: Record<string, string> = {
  en: 'Sorry, a technical problem occurred. Please try again in a few minutes.',
  sv: 'Ursäkta, jag stötte på ett tekniskt problem. Försök gärna igen om några minuter.',
  de: 'Entschuldigung, es ist ein technisches Problem aufgetreten. Bitte versuchen Sie es in ein paar Minuten erneut.',
  es: 'Lo siento, ha ocurrido un problema técnico. Por favor, inténtalo de nuevo en unos minutos.',
  fa: 'متأسفم، در حال حاضر یک مشکل فنی پیش آمده است. لطفاً چند دقیقه دیگر دوباره تلاش کنید.',
  ar: 'عذرًا، حدثت مشكلة تقنية. يرجى المحاولة مرة أخرى بعد بضع دقائق.',
};
const understanding = (intent: 'general_conversation' | 'business_information', text: string) => JSON.stringify({
  primaryIntent: intent, secondaryIntents: [], confidence: 0.99, requestsMutation: false, asksInformation: intent === 'business_information',
  confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: text, referencesResolved: false, languageSwitch: false,
  informationRequest: null, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
  bookingRequest: { serviceMention: '', affirmative: false }, evidence: [{ quote: text, intent }] });

async function harness(t: TestContext, options: { executionMs?: number; timeoutMs?: number } = {}) {
  const pg = new DisposableNativeKnowledgeDatabase();
  t.after(() => pg.close());
  pg.sql('INSERT INTO public.businesses VALUES (3)');
  pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
  const connections = new Map((['whatsapp', 'messenger', 'instagram'] as const).map(channel => [channel, {
    id: 'offline-' + channel, businessId: 3, provider: channel, providerAccountId: accounts[channel], providerConnectionId: null,
    tokenExpiresAt: null, grantedScopes: [], status: 'connected', connectedAt: null, lastVerifiedAt: null, reconnectRequired: false,
    displayName: null, source: 'self_service', credential: { accessToken: 'offline-token' }, metadata: {} } as any]));
  const state = {
    routing: 'timeout' as RoutingMode, delivery: 'ok' as DeliveryMode,
    duringDispatch: undefined as undefined | (() => Promise<void>),
    /** Fault seam (test dependency `routingRecoveryBeforeFinalAuthority`): runs as the recovery's FINAL dispatch authority starts,
     * i.e. after the initial authorization and every adapter step, immediately before the reads that guard the provider POST. */
    beforeFinalAuthority: undefined as undefined | ((runtime: NativeKnowledgeRuntime) => Promise<void> | void),
    forgeOwner: false, failFinish: false, statusCalls: 0,
    ledger: [] as string[], sends: [] as Array<{ url: string; recipient: string; text: string; token: string }>,
    recovery: [] as any[], unmanaged: 0,
  };
  // Database finalization failure injection (provider accepted, intake finish fails).
  const originalRpc = pg.db.rpc.bind(pg.db);
  (pg.db as any).rpc = async (name: string, args: any) => {
    if (state.failFinish && args?.p_command === 'finish') { state.failFinish = false; return { data: null, error: { message: 'injected_finish_failure' } }; }
    return originalRpc(name, args);
  };
  const makeRuntime = () => {
    const created = new NativeKnowledgeRuntime({ db: pg.db, secret: 'offline-meta-signed-binding-0123456789',
      controls: () => ({ admission: true, processing: false, delivery: false, publicationV2: true, executionMs: options.executionMs ?? 20000 }),
      connections: async (id: number, channel: string) => id === 3 ? connections.get(channel as Channel) ?? null : null,
      execute: async () => assert.fail('no background execution'), fetcher: async () => assert.fail('no live provider read') } as any);
    const status = created.intakeStatus.bind(created);
    created.intakeStatus = async admission => {
      ++state.statusCalls;
      const result = await status(admission);
      return state.forgeOwner ? { ...result, owner: 'another-owner' } : result;
    };
    t.after(() => created.stop());
    return created;
  };
  let runtime = makeRuntime();
  const tuples: string[] = [];
  for (const channel of ['whatsapp', 'messenger', 'instagram'] as const) for (const sender of senders) {
    const scope = await runtime.bindings.ensure(3, channel, accounts[channel], sender);
    tuples.push([3, channel, accounts[channel], sender, scope.conversationId].join(':'));
  }
  process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS = tuples.join(',');
  configureCanonicalMessageSpend(3);
  t.after(() => { delete process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS; configureCanonicalMessageSpend(null); boundary.reset(); });

  const routing = new SemanticRoutingRuntime({
    config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
      ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: String(options.timeoutMs ?? 300),
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: (['whatsapp', 'messenger', 'instagram'] as const)
        .flatMap(channel => senders.map(sender => `3:${channel}:${sender}`)).join(',') }),
    classifier: createAccountedRoutingClassifier({
      authority: () => ({ id: 'test-owner', approvalReference: 'test', providerProjectId: 'proj_test', maximumRequestNanoUsd: 100000000,
        maximumTurnNanoUsd: 900000000, transition: async (command: string) => {
          state.ledger.push(command);
          if (command === 'reserve') return state.routing === 'budget' ? { denied: 'budget_exhausted' } : { id: 'hold' };
          return { settled: true };
        } }),
      transport: async (_body: any, signal: AbortSignal) => {
        state.ledger.push('dispatch');
        await state.duringDispatch?.();
        const json = (text: string) => ({ status: 200, json: { id: 'resp_scripted', status: 'completed', usage: { input_tokens: 10, output_tokens: 10 },
          output: [{ content: [{ type: 'output_text', text }] }] } });
        if (state.routing === 'timeout') return new Promise((_, reject) => signal.addEventListener('abort', () => {
          state.ledger.push('aborted'); reject(new Error('aborted')); }));
        if (state.routing === 'provider_error') return { status: 500, json: { error: { type: 'server_error' } } };
        if (state.routing === 'invalid') return json('{}');
        return json(understanding(state.routing === 'knowledge' ? 'business_information' : 'general_conversation', 'routed'));
      },
    } as any),
  });
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'graph.facebook.com', 'only mocked Graph sends; no model, calendar or other network');
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    // A process crash at the POST: nothing leaves the process.
    if (state.delivery === 'crash') throw new Error('process_crash_before_post');
    state.sends.push({ url: url.pathname, recipient: String(body.to || body.recipient?.id || ''), text: body.text?.body ?? body.message?.text,
      token: url.searchParams.get('access_token') || String(new Headers(init?.headers).get('authorization') || '').replace(/^Bearer /u, '') });
    if (state.delivery === 'throw') throw new TypeError('network reset after write');
    if (state.delivery === 'error500') return Response.json({ error: { code: 2, type: 'OAuthException' } }, { status: 500 });
    if (state.delivery === 'reject') return Response.json({ error: { code: 10, type: 'OAuthException' } }, { status: 400 });
    if (state.delivery === 'revoked') return Response.json({ error: { code: 190, type: 'OAuthException' } }, { status: 401 });
    return Response.json({ recipient_id: body.recipient?.id, message_id: 'mid.mock', messages: [{ id: 'wamid.mock' }],
      contacts: [{ wa_id: body.to }] });
  });
  const warn = console.warn;
  t.mock.method(console, 'warn', (...args: any[]) => {
    if (args[0] === '[RoutingRecovery]') state.recovery.push(JSON.parse(args[1])); else warn(...args);
  });
  const configure = () => {
    boundary.reset();
    boundary.configure({ nativeKnowledgeRuntime: runtime, semanticRoutingRuntime: routing, incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
      aiGenerate: async () => { state.unmanaged++; return { text: 'unmanaged', functionCalls: [] }; }, postProcess: async () => {},
      semanticLanguageResolver: async () => ({ language: 'en', confidence: 1 }),
      routingRecoveryBeforeFinalAuthority: () => state.beforeFinalAuthority?.(runtime) } as any);
  };
  configure();
  /** A process restart: every process-local claim, session and language map is discarded (boundary.reset), a new runtime is
   * created over the SAME disposable database, and only persisted lifecycle state survives. */
  const restart = async () => {
    await runtime.stop();
    runtime = makeRuntime();
    configure();
    configureCanonicalMessageSpend(3);
  };

  let serial = 0;
  const eventTimes = new Map<string, number>();
  const ingress = (channel: Channel, text: string, options: { sender?: string; eventId?: string } = {}) => {
    const eventId = options.eventId ?? `evt-${channel}-${++serial}`, from = options.sender ?? owner;
    // A replay carries the provider's original event timestamp.
    const at = eventTimes.get(eventId) ?? Date.now() - 1000;
    eventTimes.set(eventId, at);
    const run = channel === 'whatsapp'
      ? boundary.whatsappInbound({ id: eventId, from, type: 'text', text: { body: text }, timestamp: String(Math.floor(at / 1000)) },
          { phone_number_id: accounts.whatsapp }, business)
      : boundary[channel === 'instagram' ? 'instagramInbound' : 'messengerInbound']({ sender: { id: from }, recipient: { id: accounts[channel] },
          message: { mid: eventId, text }, timestamp: at }, business);
    return Promise.resolve(run).catch(error => error).then(error => ({ eventId, error: error instanceof Error ? error.message : null }));
  };
  const intake = (eventId: string) => JSON.parse(pg.sql(`SELECT coalesce(jsonb_agg(jsonb_build_object('state',knowledge_intake_state,
    'reason',knowledge_intake_reason)),'[]') FROM public.odin_inbox WHERE provider_event_id='${eventId}';`))[0] ?? null;
  const tasks = () => Number(pg.sql('SELECT count(*) FROM public.odin_tasks;'));
  /** The existing recovery scan, once the intake's own deadline has really passed (ingress rows are immutable). */
  const recoverAfterDeadline = async (eventId: string) => {
    const expiresAt = Number(pg.sql(`SELECT (extract(epoch from knowledge_expires_at)*1000)::bigint FROM public.odin_inbox WHERE provider_event_id='${eventId}';`));
    await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 50));
    await runtime.repository.recoverIntakes();
  };
  const reset = (routingMode: RoutingMode, deliveryMode: DeliveryMode = 'ok') => {
    Object.assign(state, { routing: routingMode, delivery: deliveryMode, duringDispatch: undefined, beforeFinalAuthority: undefined,
      forgeOwner: false, failFinish: false, statusCalls: 0, ledger: [], sends: [], recovery: [], unmanaged: 0 });
  };
  return { pg, get runtime() { return runtime; }, connections, state, ingress, intake, tasks, recoverAfterDeadline, reset, restart };
}

const report = (name: string, value: unknown) => console.log('[RRT]', JSON.stringify({ name, ...value as object }));

for (const channel of ['messenger', 'whatsapp'] as const) test(`${channel}: routing timeout gets one localized recovery reply (18-R)`, async t => {
  const h = await harness(t);
  h.reset('timeout');
  const { eventId, error } = await h.ingress(channel, 'Hey! How are you doing today?');
  report(`${channel}-timeout`, { ledger: h.state.ledger, sends: h.state.sends.map(s => s.text), intake: h.intake(eventId), tasks: h.tasks() });
  assert.equal(error, null);
  assert.deepEqual(h.state.ledger, ['reserve', 'dispatch', 'aborted', 'unknown'], 'one dispatch; the UNKNOWN hold is never settled or released');
  assert.deepEqual(h.state.sends.map(s => s.text), [RECOVERY.en]);
  assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' });
  assert.equal(h.tasks(), 0);
  assert.equal(h.state.unmanaged, 0);
  // Provider acceptance is reported first; the persisted terminal state only after the database confirmed it.
  assert.deepEqual(h.state.recovery.map(r => [r.stage, r.routingFailure, r.decision, r.delivery, r.intake, r.language]),
    [['dispatch', 'timeout', 'recovery_reply', 'provider_accepted', 'finalization_pending', 'en'],
     ['intake_finalized', 'timeout', 'recovery_reply', 'provider_accepted', 'TERMINAL/FOREGROUND_HANDLED', 'en']]);
  assert.ok(h.state.recovery.every(record => Object.keys(record).every(key => ['schema', 'channel', 'businessId', 'turnId', 'routingFailure',
    'stage', 'decision', 'language', 'authorization', 'delivery', 'intake'].includes(key))), 'content-free diagnostic: no text, recipient or provider ids');
  // Isolation: the exact tenant account endpoint, the exact customer and the bound connection's own credential.
  assert.deepEqual(h.state.sends.map(s => [s.url, s.recipient, s.token]),
    [[channel === 'whatsapp' ? `/v25.0/${accounts.whatsapp}/messages` : '/v25.0/me/messages', owner, 'offline-token']]);
});

test('instagram: a synthetic owner declaration still fails closed before routing (Instagram not activated)', async t => {
  const h = await harness(t);
  h.reset('timeout');
  const { eventId } = await h.ingress('instagram', 'Hey! How are you doing today?');
  report('instagram-timeout', { ledger: h.state.ledger, sends: h.state.sends.length, intake: h.intake(eventId) });
  assert.deepEqual([h.state.ledger.length, h.state.sends.length, h.state.unmanaged, h.state.recovery.length], [0, 0, 0, 0]);
});

for (const [mode, failure, ledger] of [
  ['invalid', 'invalid', ['reserve', 'dispatch', 'settle']],
  ['provider_error', 'provider_error', ['reserve', 'dispatch', 'unknown']],
  ['budget', 'budget_refused', ['reserve']],
] as const) test(`messenger: routing ${failure} gets one recovery reply without further spend`, async t => {
  const h = await harness(t);
  h.reset(mode);
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report(`messenger-${mode}`, { ledger: h.state.ledger, sends: h.state.sends.map(s => s.text), intake: h.intake(eventId) });
  assert.deepEqual(h.state.ledger, ledger, 'a refused reservation is never bypassed and no second paid request is made');
  assert.deepEqual(h.state.sends.map(s => s.text), [RECOVERY.en]);
  assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' });
  assert.equal(h.state.recovery[0]?.routingFailure, failure);
  assert.equal(h.state.unmanaged, 0);
});

for (const mode of ['general', 'knowledge'] as const) test(`messenger: successful ${mode} routing is unchanged (no recovery)`, async t => {
  const h = await harness(t);
  h.reset(mode);
  const { eventId, error } = await h.ingress('messenger', mode === 'knowledge' ? 'Where can I park when I visit you?' : 'Hey! How are you doing today?');
  const observed = { error, ledger: h.state.ledger, sends: h.state.sends.map(s => s.text), intake: h.intake(eventId), tasks: h.tasks(), unmanaged: h.state.unmanaged };
  report(`messenger-${mode}-success`, observed);
  assert.equal(error, null);
  assert.deepEqual(h.state.recovery, []);
  assert.deepEqual(h.state.ledger, ['reserve', 'dispatch', 'settle']);
  assert.equal(h.state.unmanaged, 0);
  if (mode === 'knowledge') {
    // The intended durable handoff: exactly one task attached to THIS inbound row, and no direct foreground send.
    assert.deepEqual(h.intake(eventId), { state: 'ATTACHED', reason: null });
    assert.equal(Number(h.pg.sql(`SELECT count(*) FROM public.odin_tasks t JOIN public.odin_inbox i ON i.id=t.knowledge_inbox_id
      AND i.business_id=t.business_id WHERE i.provider_event_id='${eventId}';`)), 1);
    assert.equal(h.tasks(), 1);
    assert.deepEqual(h.state.sends, []);
  } else {
    // No conversation stage is installed in this suite: the managed general lane fails truthfully (MANAGED_STAGE_UNAVAILABLE, not
    // UNKNOWN) and its single localized recovery is sent once through the managed final gate, never the routing recovery path.
    // (The natural managed reply itself is covered by managed-general-conversation.integration.test.ts.)
    assert.deepEqual(h.state.sends.map(s => [s.url, s.recipient, s.text]), [['/v25.0/me/messages', owner, RECOVERY.en]]);
    assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' });
    assert.equal(h.tasks(), 0);
  }
});

test('pending booking state survives a routing failure untouched', async t => {
  const h = await harness(t);
  const sessionId = boundary.channelSessionId('messenger', owner, business, accounts.messenger);
  const day = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const start = `${day}T13:00:00+01:00`, end = `${day}T14:00:00+01:00`, userId = sessionId.slice('ms_'.length);
  // The full, valid shape of an offered-slot booking awaiting contact details (as the existing native-knowledge suite seeds it).
  const pending = { businessConfig: business, bookingStateVersion: CURRENT_BOOKING_STATE_VERSION, businessId: '3', platform: 'messenger',
    userId, sessionId, operation: 'new_booking', status: 'awaiting_contact', expectedInput: 'contact', service: 'Video Consultation',
    durationMinutes: 60, selectedDate: day, dateTime: start, selectedSlotEnd: end, language: 'en',
    availabilityConstraint: { startDate: day, endDate: day, kind: 'exact_time', exactTime: '13:00', rejectedTimes: [] }, offeredSlots: [],
    ownedOfferedSlots: [{ start, end, durationMinutes: 60, service: 'Video Consultation', businessId: '3', platform: 'messenger', userId,
      generatedAt: Date.now() - 120000, searchStartDate: day, searchEndDate: day }] };
  boundary.seedPending(sessionId, pending);
  const before = boundary.pendingStateSnapshot(sessionId);
  h.reset('timeout');
  await h.ingress('messenger', 'Hey! How are you doing today?');
  report('pending-booking', { before, after: boundary.pendingStateSnapshot(sessionId), sends: h.state.sends.map(s => s.text) });
  assert.deepEqual(boundary.pendingStateSnapshot(sessionId), before);
  assert.deepEqual(h.state.sends.map(s => s.text), [RECOVERY.en]);
});

test('a superseded intake never sends a stale recovery reply', async t => {
  const h = await harness(t);
  h.reset('timeout');
  h.state.duringDispatch = async () => {
    // A newer customer message is accepted for the same conversation while routing is in flight.
    const started = await h.runtime.beginIntake({ businessId: 3, channel: 'messenger', account: accounts.messenger, recipient: owner,
      eventId: 'evt-newer', order: { atMs: Date.now(), sequence: null } }, 'newer');
    assert.ok(started?.run);
  };
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report('superseded', { sends: h.state.sends.length, intake: h.intake(eventId), recovery: h.state.recovery });
  assert.equal(h.state.sends.length, 0);
  assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'SUPERSEDED' });
  assert.deepEqual(h.state.recovery.map(r => [r.decision, r.authorization, r.delivery]), [['refused', 'SUPERSEDED', 'not_sent']]);
});

test('an expired reply window prevents the recovery send', async t => {
  const h = await harness(t, { executionMs: 1000, timeoutMs: 1500 });
  h.reset('timeout');
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report('expired', { sends: h.state.sends.length, intake: h.intake(eventId), recovery: h.state.recovery });
  assert.equal(h.state.sends.length, 0);
  assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'ROUTING_INTERRUPTED' });
  assert.equal(h.state.recovery[0]?.decision, 'refused');
});

test('a connection revoked during routing prevents any provider POST; the intake is not recorded as handled', async t => {
  const h = await harness(t, { executionMs: 2000 });
  h.reset('timeout');
  h.state.duringDispatch = async () => { h.connections.get('messenger')!.status = 'revoked'; };
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report('revoked-binding', { sends: h.state.sends.length, intake: h.intake(eventId), recovery: h.state.recovery });
  assert.equal(h.state.sends.length, 0);
  assert.deepEqual(h.state.recovery.map(r => [r.decision, r.authorization, r.delivery, r.intake]),
    [['refused', 'binding_or_window_refused', 'not_sent', 'ROUTING_UNTIL_DEADLINE']]);
  assert.deepEqual(h.intake(eventId), { state: 'ROUTING', reason: null });
  await h.recoverAfterDeadline(eventId);
  assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'ROUTING_INTERRUPTED' });
});

for (const [delivery, expected] of [['revoked', 'provider_rejected'], ['reject', 'provider_rejected'],
  ['error500', 'ambiguous'], ['throw', 'ambiguous']] as const)
  test(`provider ${delivery}: one POST, never retried, intake not recorded as handled`, async t => {
    const h = await harness(t, { executionMs: 2000 });
    h.reset('timeout', delivery);
    const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
    // The same webhook redelivered: duplicate prevention holds even after an ambiguous attempt.
    await h.ingress('messenger', 'Hey! How are you doing today?', { eventId });
    report(`provider-${delivery}`, { posts: h.state.sends.length, ledger: h.state.ledger, intake: h.intake(eventId), recovery: h.state.recovery });
    assert.equal(h.state.sends.length, 1);
    assert.deepEqual(h.state.ledger, ['reserve', 'dispatch', 'aborted', 'unknown']);
    assert.deepEqual(h.state.recovery.map(r => [r.decision, r.delivery, r.intake]), [['recovery_reply', expected, 'ROUTING_UNTIL_DEADLINE']]);
    assert.deepEqual(h.intake(eventId), { state: 'ROUTING', reason: null });
    await h.recoverAfterDeadline(eventId);
    assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'ROUTING_INTERRUPTED' });
    assert.equal(h.state.sends.length, 1);
  });

test('a duplicate inbound event cannot produce a second recovery reply or dispatch', async t => {
  const h = await harness(t);
  h.reset('timeout');
  const { eventId } = await h.ingress('whatsapp', 'Hey! How are you doing today?');
  await h.ingress('whatsapp', 'Hey! How are you doing today?', { eventId });
  report('duplicate', { sends: h.state.sends.length, ledger: h.state.ledger });
  assert.equal(h.state.sends.length, 1);
  assert.deepEqual(h.state.ledger, ['reserve', 'dispatch', 'aborted', 'unknown']);
});

test('recovery reply follows the customer language: en, sv, de, es, fa, ar', async t => {
  const h = await harness(t);
  const cases = [['en', 'Hey! How are you doing today?'], ['sv', 'Hej! Hur mår du idag?'], ['de', 'Hallo, ich möchte wissen, wie es Ihnen geht.'],
    ['es', 'Hola, ¿cómo estás hoy?'], ['fa', 'سلام، حال شما چطور است؟'], ['ar', 'مرحبا، كيف حالك اليوم؟']] as const;
  for (const [index, [language, text]] of cases.entries()) {
    h.reset('timeout');
    await h.ingress('messenger', text, { sender: senders[index] });
    report(`language-${language}`, { sends: h.state.sends.map(s => s.text), recovery: h.state.recovery.map(r => r.language) });
    assert.deepEqual(h.state.sends.map(s => s.text), [RECOVERY[language]], language);
    assert.deepEqual(h.state.sends.map(s => s.recipient), [senders[index]]);
  }
});

// ---------------------------------------------------------------- final dispatch authority (faults after initial authorization)
const finalFaults: Array<[string, string, (h: Awaited<ReturnType<typeof harness>>, runtime: NativeKnowledgeRuntime) => Promise<void> | void]> = [
  ['a newer inbound message', 'SUPERSEDED', async (_h, runtime) => {
    const started = await runtime.beginIntake({ businessId: 3, channel: 'messenger', account: accounts.messenger, recipient: owner,
      eventId: 'evt-newer', order: { atMs: Date.now(), sequence: null } }, 'newer');
    assert.ok(started?.run);
  }],
  ['connection revoked', 'binding_or_window_refused', h => { h.connections.get('messenger')!.status = 'revoked'; }],
  ['connection replaced', 'binding_or_window_refused', h => {
    h.connections.set('messenger', { ...h.connections.get('messenger')!, id: 'offline-messenger-replacement' }); }],
  // The live binding proof already refuses a changed credential; the final token-equality check is defense in depth.
  ['credential rotated on the same connection', 'binding_or_window_refused', h => {
    h.connections.set('messenger', { ...h.connections.get('messenger')!, credential: { accessToken: 'rotated-token' } }); }],
  ['intake ownership lost', 'intake_owner_changed', h => { h.state.forgeOwner = true; }],
  ['signed recipient binding changed', 'binding_or_credential_refused', (_h, runtime) => {
    const resolve = runtime.bindings.resolve.bind(runtime.bindings);
    runtime.bindings.resolve = async scope => { const live = await resolve(scope);
      return live && { ...live, binding: { ...live.binding, recipient: '46700000099' } }; };
  }],
  ['signed binding MAC mismatched', 'binding_or_window_refused', (_h, runtime) => {
    const resolve = runtime.bindings.resolve.bind(runtime.bindings);
    runtime.bindings.resolve = async scope => { const live = await resolve(scope);
      return live && { ...live, binding: { ...live.binding, mac: 'f'.repeat(64) } }; };
  }],
];
for (const [fault, refusal, inject] of finalFaults) test(`final dispatch authority: ${fault} after initial authorization -> zero POSTs`, async t => {
  const h = await harness(t, { executionMs: 2000 });
  h.reset('timeout');
  let injected = false;
  h.state.beforeFinalAuthority = async runtime => { injected = true; await inject(h, runtime); };
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report(`final-${fault}`, { posts: h.state.sends.length, intake: h.intake(eventId), recovery: h.state.recovery });
  assert.equal(injected, true, 'the fault ran between the initial authorization and the provider POST');
  assert.equal(h.state.sends.length, 0, 'no unauthorized provider POST');
  assert.deepEqual(h.state.recovery.map(r => [r.stage, r.decision, r.authorization, r.delivery]), [['dispatch', 'refused', refusal, 'not_sent']]);
  if (refusal === 'SUPERSEDED') assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'SUPERSEDED' });
  else {
    assert.deepEqual(h.intake(eventId), { state: 'ROUTING', reason: null }, 'never recorded as handled');
    h.state.forgeOwner = false;
    await h.recoverAfterDeadline(eventId);
    assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'ROUTING_INTERRUPTED' });
  }
});

test('final dispatch authority: intake deadline expiring after initial authorization -> zero POSTs', async t => {
  const h = await harness(t, { executionMs: 1000, timeoutMs: 300 });
  h.reset('timeout');
  h.state.beforeFinalAuthority = async () => {
    const expiresAt = Number(h.pg.sql(`SELECT (extract(epoch from knowledge_expires_at)*1000)::bigint FROM public.odin_inbox
      WHERE knowledge_intake_state='ROUTING' LIMIT 1;`));
    await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 50));
  };
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report('final-deadline', { posts: h.state.sends.length, intake: h.intake(eventId), recovery: h.state.recovery });
  assert.equal(h.state.statusCalls, 2, 'initial authorization passed; the final authority refused');
  assert.equal(h.state.sends.length, 0);
  assert.deepEqual(h.state.recovery.map(r => [r.stage, r.authorization, r.delivery]), [['dispatch', 'ROUTING_INTERRUPTED', 'not_sent']]);
  assert.deepEqual(h.intake(eventId), { state: 'TERMINAL', reason: 'ROUTING_INTERRUPTED' });
});

// ---------------------------------------------------------------- truthful finalization
test('provider acceptance followed by a database finalization failure is never reported as persisted success', async t => {
  const h = await harness(t, { executionMs: 2000 });
  h.reset('timeout');
  h.state.failFinish = true;
  const { eventId, error } = await h.ingress('messenger', 'Hey! How are you doing today?');
  report('finalization-failure', { error, posts: h.state.sends.length, intake: h.intake(eventId), recovery: h.state.recovery });
  assert.equal(h.state.sends.length, 1);
  assert.deepEqual(h.state.recovery.map(r => [r.stage, r.delivery, r.intake]),
    [['dispatch', 'provider_accepted', 'finalization_pending'], ['intake_finalization_failed', 'provider_accepted', 'ROUTING_UNTIL_DEADLINE']]);
  assert.ok(!h.state.recovery.some(r => String(r.intake).includes('FOREGROUND_HANDLED')));
  assert.deepEqual(h.intake(eventId), { state: 'ROUTING', reason: null });
  // Replay after a restart cannot send the accepted reply again.
  await h.restart();
  await h.ingress('messenger', 'Hey! How are you doing today?', { eventId });
  assert.equal(h.state.sends.length, 1);
});

// ---------------------------------------------------------------- crash / restart: replay over the same database
for (const [point, setup, expectedPosts] of [
  ['immediately before the provider POST', (h: Awaited<ReturnType<typeof harness>>) => {
    // The process dies at the POST: the mock throws before any request is recorded as sent.
    h.state.beforeFinalAuthority = () => { h.state.delivery = 'crash' as DeliveryMode; }; }, 0],
  ['after provider acceptance, before intake finalization', (h: Awaited<ReturnType<typeof harness>>) => { h.state.failFinish = true; }, 1],
  ['after an ambiguous provider result', (h: Awaited<ReturnType<typeof harness>>) => { h.state.delivery = 'throw'; }, 1],
  ['during inbound claim settlement (after intake finalization)', (_h: Awaited<ReturnType<typeof harness>>) => {}, 1],
] as const) test(`crash ${point}: restart and replay never dispatch the recovery reply twice`, async t => {
  const h = await harness(t, { executionMs: 2000 });
  h.reset('timeout');
  setup(h);
  const { eventId } = await h.ingress('messenger', 'Hey! How are you doing today?');
  const postsBefore = h.state.sends.filter(s => s.text).length;
  const persisted = h.intake(eventId);
  // Every process-local claim is lost; only the persisted intake survives. Replay the identical provider event.
  await h.restart();
  h.reset('timeout');
  const replay = await h.ingress('messenger', 'Hey! How are you doing today?', { eventId });
  const afterReplay = h.state.sends.length;
  await h.recoverAfterDeadline(eventId);
  await h.restart();
  const late = await h.ingress('messenger', 'Hey! How are you doing today?', { eventId });
  report(`crash-${point}`, { postsBefore, persisted, replayError: replay.error, afterReplay, lateError: late.error,
    finalIntake: h.intake(eventId), postsAfter: h.state.sends.length, ledger: h.state.ledger });
  assert.equal(postsBefore, expectedPosts);
  assert.equal(afterReplay, 0, 'replay while ROUTING or TERMINAL dispatches nothing');
  assert.equal(h.state.sends.length, 0, 'replay after the deadline dispatches nothing');
  assert.deepEqual(h.state.ledger, [], 'no second routing reservation or dispatch on replay');
  assert.equal(h.intake(eventId)?.state, 'TERMINAL');
});
