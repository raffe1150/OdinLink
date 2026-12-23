/**
 * Closed-set service selection v1 through the REAL native adapters (Telegram, WhatsApp, Instagram and Messenger) and the shared server path: intake, routing
 * request, binding, sealing, durable attachment, worker revalidation and Reference Engine admission (stopped at the answer reservation,
 * so no paid call). The routing provider is SCRIPTED: this proves orchestration and channel parity, not model semantics.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { incidentConfig, incidentFlags, incidentSession } from '../../../../tests/helpers/p0-incident-knowledge';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../../../tests/helpers/fake-knowledge-lifecycle';
import { configureDurablePublicationScope } from '../../../p2/durable-publication-scope';
import type { KnowledgeInput, KnowledgeScope } from '../../../p2/knowledge-lifecycle';
import { KnowledgeRunner } from '../../../p2/knowledge-runner';
import type { NativeKnowledgeAdmission } from '../../../p2/native-knowledge-runtime';
import { NativeKnowledgeRuntime } from '../../../p2/native-knowledge-runtime';
import { executeReferenceKnowledgeTask } from '../../../p2/reference-knowledge-executor';
import { CURRENT_BOOKING_STATE_VERSION } from '../../booking-operation-state';
import { isExplicitBusinessActionRequest } from '../../business-information';
import { validateConfiguredSemantic } from '../../configured-service-semantics';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import { createAccountedRoutingClassifier } from './money';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingObservation } from './runtime';

incidentFlags();
Object.assign(process.env, {
  P2_CONVERSATION_KEY_SECRET: 'synthetic-only-selection-key',
  ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4',
  ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const services = [
  { id: 'synthetic-consultation', name: 'Video Consultation', active: true, price: 300, currency: 'SEK', durationMinutes: 60 },
  { id: 'synthetic-tiktok', name: 'video for tiktok', active: true, price: 900, currency: 'SEK', durationMinutes: 15 },
  { id: 'synthetic-instagram', name: 'video for Instagram', active: true, price: 500, currency: 'SEK', durationMinutes: 1 },
];
const config = { ...incidentConfig, services };
const recipient = '46700000001';
const conversationId = '4a42ea3a-12f0-4145-822a-6a996cb80c45';
const otherConversationId = '5b53fb4b-23f1-4256-933b-7b0a7dc91d56';
const SV = 'Hej! Jag funderar på att boka en video för TikTok. Vad kostar det, hur lång tid behöver jag avsätta och finns det något jag behöver tänka på inför mitt första besök?';
const requirements = [
  { kind: 'price', quote: 'Hej! Jag funderar på att boka en video för TikTok. Vad kostar det' },
  { kind: 'duration', quote: 'hur lång tid behöver jag avsätta' },
  { kind: 'documentary', quote: 'och finns det något jag behöver tänka på inför mitt första besök?' },
];
type Selection = { status: string; refs: string[] };
let serial = 9700;

async function run(t: import('node:test').TestContext, channel: 'telegram' | 'whatsapp' | 'instagram' | 'messenger', options: { selection: boolean;
  proposal?: (refs: string[]) => Selection; mention?: string; followUp?: 'duration' | 'price'; ambiguousHistory?: boolean; shared?: boolean;
  /** A booking waits for confirmation and the customer withholds it while asking how long the session takes. */
  withheld?: { language: string; question: string; earlier: string; mention: string; confirmation?: string; requestsMutation?: boolean } }) {
  const question = options.withheld ? options.withheld.question : options.followUp === 'duration' ? 'And how long does that service take?'
    : options.followUp === 'price' ? 'And what does that service cost?' : SV;
  const language = options.withheld?.language ?? (options.followUp ? 'en' : 'sv');
  const mixed = channel === 'telegram' || channel === 'whatsapp';
  const scope = { businessId: config.id, channel, providerAccount: { telegram: '123456', whatsapp: '10001', instagram: '30001', messenger: '40001' }[channel], conversationId } as const;
  const env: Record<string, string | undefined> = {
    ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: !mixed ? undefined : `${scope.businessId}:${channel}:${conversationId}`,
    ODINLINK_SEMANTIC_SERVICE_SELECTION_OWNER_CONVERSATION: options.selection ? `${scope.businessId}:${channel}:${conversationId}` : undefined,
    ...(channel !== 'telegram' ? {
      ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${scope.businessId}:${channel}:${scope.providerAccount}:${recipient}:${conversationId}`,
      ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: mixed ? 'true' : undefined, ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
      ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${scope.businessId}:${channel}:${recipient}`,
      ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(scope.businessId),
      ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `${scope.businessId}:${channel}:${conversationId}`,
    } : {}),
  };
  // One configuration for both channels at once, as deployed: each channel's own durable conversation in every list.
  if (options.shared) {
    const list = (id: (c: string) => string) => ['telegram', 'whatsapp'].map(c => `${scope.businessId}:${c}:${id(c)}`).join(',');
    const durable = list(c => c === channel ? conversationId : otherConversationId);
    Object.assign(env, { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: durable, ODINLINK_SEMANTIC_SERVICE_SELECTION_OWNER_CONVERSATION: durable,
      ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: durable, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: list(() => recipient),
      ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${scope.businessId}:whatsapp:10001:${recipient}:${channel === 'whatsapp' ? conversationId : otherConversationId}`,
      ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
      ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(scope.businessId) });
  }
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: id => id === scope.businessId });
  boundary.reset();
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null); configureDurablePublicationScope(); });

  const routing: RoutingObservation[] = [], diagnostics: Record<string, unknown>[] = [], bodies: any[] = [], sends: string[] = [];
  const mockDb = new FakeKnowledgeDatabase();
  const repo = new FakeKnowledgeLifecycle(mockDb, Date.now, async () => true);
  let attached: Awaited<ReturnType<typeof repo.accept>> | undefined;
  let prepared: KnowledgeInput | undefined;
  let answerReservations = 0;
  const eventId = String(++serial);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    sends.push(String(JSON.parse(String(init?.body ?? '{}')).text?.body ?? JSON.parse(String(init?.body ?? '{}')).text ?? ''));
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(recipient) } }, messaging_product: 'whatsapp',
      contacts: [{ wa_id: recipient }], messages: [{ id: 'wamid.x' }] });
  });
  t.mock.method(console, 'info', (prefix: string, value: string) => {
    if (prefix === '[ConfiguredSemantic]' || prefix === '[ServiceSelection]') diagnostics.push(JSON.parse(value));
  });
  const intakeRuntime = {
    admissionEnabled: true, admissionEnabledFor: () => true,
    options: { controls: () => ({ admission: true }) }, stopped: false, event: () => {},
    bindings: { resolve: async () => ({
      binding: { ...scope, account: scope.providerAccount, connectionId: 'fake', recipient, mac: 'synthetic' },
      connection: { id: 'fake', businessId: scope.businessId, provider: scope.channel, providerAccountId: scope.providerAccount,
        status: 'connected', credential: { accessToken: { telegram: config.telegramToken, whatsapp: config.whatsappAccessToken, instagram: config.instagramAccessToken, messenger: config.messengerPageAccessToken }[channel] } },
    }) },
    beginIntake: async (inbound: { order: NativeKnowledgeAdmission['order'] }) => {
      const acceptance = await repo.accept(scope, eventId, undefined, { executionMs: 75000, maxModelAttempts: 4 });
      const admission: NativeKnowledgeAdmission = { scope, eventId, order: inbound.order, intakeOwner: 'offline-owner',
        result: { mayAttach: true, disposition: 'ACCEPTED', acceptance } };
      return { run: true, admission };
    },
    intakeStatus: async () => ({ state: 'ROUTING', owner: 'offline-owner' }),
    finishIntake: async () => ({ state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' }),
    history: async (_admission: unknown, history: KnowledgeInput['history']) => options.withheld ? [
      { role: 'user', content: options.withheld.earlier }, { role: 'assistant', content: 'Video Consultation 14:15?' },
    ] : options.followUp ? [
      { role: 'user', content: options.ambiguousHistory ? 'Video Consultation or video for Instagram?' : 'How much does Video Consultation cost, and can you confirm whether this specific service is available remotely?' },
      { role: 'assistant', content: 'I can’t verify the requested details right now.' },
    ] : history,
    attach: NativeKnowledgeRuntime.prototype.attach,
    repository: {
      intake: async (ownedScope: KnowledgeScope, ownedEvent: string, _order: unknown, command: string, _owner: string, _context?: string,
        input?: KnowledgeInput) => {
        if (command === 'prepare') { prepared = input; return; }
        assert.ok(prepared);
        const accepted = await repo.accept(ownedScope, ownedEvent, prepared);
        mockDb.rows.tasks.get(accepted.task!.id)!.publicationV2 = true;
        attached = { ...accepted, task: { ...accepted.task!, publicationV2: true } };
        return { result: { acceptance: attached, mayAttach: true, disposition: 'ACCEPTED' } };
      },
    },
  };
  const forbidden = async () => assert.fail('Unexpected unmanaged call');
  boundary.configure({
    nativeKnowledgeRuntime: intakeRuntime as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${scope.businessId}:${channel}:${recipient}` }),
      observe: event => routing.push(event),
      classifier: createAccountedRoutingClassifier({
        authority: () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test',
          maximumRequestNanoUsd: 100_000_000, maximumTurnNanoUsd: 900_000_000,
          transition: async (command, payload) => command === 'reserve' ? { id: 'hold', reservationKey: (payload.quote as any).reservationKey,
            maximumNanoUsd: (payload.quote as any).maximumNanoUsd } : { settled: true } }),
        transport: async body => {
          bodies.push(body);
          const { message, services: offered } = JSON.parse(String(body.input));
          const refs: string[] = (offered ?? []).map((s: { ref: string }) => s.ref);
          const output = { primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.99, requestsMutation: false, asksInformation: true,
            confirmation: 'none', continuesActiveBooking: false, language, resolvedQuestion: options.followUp ? question.replace('that service', 'Video Consultation') : message,
            referencesResolved: !!options.followUp, languageSwitch: false,
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, bookingRequest: { serviceMention: '', affirmative: false },
            clarificationCandidates: [], evidence: [{ quote: options.followUp ? message : 'Vad kostar det', intent: 'business_information' }],
            informationRequest: options.followUp ? { serviceMention: 'Video Consultation', attributes: [options.followUp],
              otherNeeds: false, premise: null, ...(mixed ? { requirements: [] } : {}), serviceSelection: { status: 'selected', refs: [refs[0]] } }
              : { serviceMention: options.mention ?? 'video för TikTok', attributes: ['price', 'duration'], otherNeeds: true, premise: null,
              requirements, ...(refs.length ? { serviceSelection: options.proposal ? options.proposal(refs) : { status: 'selected', refs: [refs[1]] } } : {}) } };
          if (options.withheld) Object.assign(output, { primaryIntent: 'knowledge_interruption', secondaryIntents: ['confirmation'],
            confirmation: options.withheld.confirmation ?? 'rejected', requestsMutation: options.withheld.requestsMutation ?? false,
            resolvedQuestion: message, evidence: ['knowledge_interruption', 'confirmation'].map(intent => ({ quote: message, intent })),
            informationRequest: { ...output.informationRequest, serviceMention: options.withheld.mention } });
          return { status: 200, json: { id: 'resp_test', status: 'completed', usage: { input_tokens: 300, output_tokens: 90 },
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }] } };
        },
      }),
    }),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    knowledgeSearch: forbidden, semanticKnowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden,
  });
  const session = incidentSession(boundary, channel, recipient);
  if (options.withheld) {
    const start = new Date(Date.now() + 6 * 86_400_000).toISOString(), end = new Date(Date.parse(start) + 3_600_000).toISOString();
    boundary.seedPending(session, { businessConfig: config, businessId: String(config.id), platform: channel,
      userId: channel === 'telegram' ? recipient : channel === 'whatsapp' ? session.replace(/\D/g, '') : session.slice(3),
      bookingStateVersion: CURRENT_BOOKING_STATE_VERSION, operation: 'new_booking', status: 'awaiting_confirmation', service: 'Video Consultation',
      serviceId: 'synthetic-consultation', serviceResolution: 'authoritative', language, selectedDate: start.slice(0, 10), dateTime: start, selectedSlotEnd: end, durationMinutes: 60,
      offeredSlots: [], ownedOfferedSlots: [{ start, end, durationMinutes: 60, service: 'Video Consultation', businessId: String(config.id), platform: channel,
        userId: recipient, generatedAt: Date.now(), searchStartDate: start.slice(0, 10), searchEndDate: start.slice(0, 10) }] });
  }
  const pendingBefore = boundary.pendingStateSnapshot(session) as any;
  if (channel === 'whatsapp') await boundary.whatsappInbound({ id: eventId, from: recipient, text: { body: question }, type: 'text',
    timestamp: String(Math.floor(Date.now() / 1000)) }, { phone_number_id: scope.providerAccount }, config);
  else if (channel === 'instagram' || channel === 'messenger') {
    const event = { sender: { id: recipient }, recipient: { id: scope.providerAccount }, timestamp: Date.now(),
      message: { mid: eventId, text: question } };
    if (channel === 'instagram') await boundary.instagramInbound(event, config);
    else await boundary.messengerInbound(event, config);
  }
  else await boundary.telegramInbound({ update_id: eventId, message: { chat: { id: recipient }, text: question, date: Math.floor(Date.now() / 1000) } }, config);

  /** Worker side: revalidate the sealed contract against the live catalog and run Reference Engine admission up to the first (refused)
   * answer reservation. No provider call is possible: the transport is forbidden and the reservation returns no hold. */
  const worker = async () => {
    const task = attached?.task;
    assert.ok(task);
    let admitted: boolean | undefined;
    const runner = new KnowledgeRunner(repo, async (claimed, context) => {
      const result = await executeReferenceKnowledgeTask(claimed, context, async () => true, {
        listSources: async () => [{ id: 'doc', businessId: scope.businessId, type: 'text' as const, title: 'Första besöket', status: 'ready' as const,
          content: 'Kom gärna tio minuter före ditt första besök.', updatedAt: '', createdAt: '', metadata: {} }],
        owner: () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test', businessIds: [scope.businessId],
          maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 900_000_000,
          reserve: async () => { answerReservations++; return null; }, settle: forbidden, retainUnknown: forbidden }),
        transport: forbidden, remainingMs: () => 60000, configuredPolicyAuthority: () => true,
        // The owner setting that answers a question whose service was named earlier in the conversation.
        ...(options.withheld ? { groundedDraft: () => true } : {}),
        diagnostic: event => diagnostics.push(event),
        mixedAuthority: { requirePartition: true, generation: async () => 1, services: async () => services, excluded: () => false,
          configuredPolicy: () => false,
          configuredRequest: (candidate, catalog) => {
            const checked = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, { ...scope, account: scope.providerAccount, eventId },
              candidate.input, candidate.input.semantic, catalog);
            return checked.ok ? checked.request : null;
          } },
      });
      admitted = result.admitted;
      return result.admitted ? result.result : null;
    }, 'offline-runner');
    t.after(() => runner.stop());
    await runner.run(scope, task.id);
    return admitted;
  };
  return { pendingBefore, pending: () => boundary.pendingStateSnapshot(session) as any, routing, diagnostics, bodies, sends, attached: () => attached, worker, answerReservations: () => answerReservations };
}

// The protected Instagram owner lane is deliberately closed at native intake.
test('instagram: a contextual turn cannot bypass the existing owner rollout exclusion', async t => {
  const f = await run(t, 'instagram', { selection: true, followUp: 'duration' });
  assert.equal(f.routing.length, 0);
  assert.equal(f.attached(), undefined);
  assert.deepEqual(f.sends, []);
});

for (const channel of ['telegram', 'whatsapp', 'messenger'] as const) {
  for (const attribute of ['duration', 'price'] as const) {
    test(`${channel}: contextual ${attribute} reaches a sealed durable task after a prior fallback`, async t => {
      const f = await run(t, channel, { selection: true, followUp: attribute });
      assert.equal(f.routing[0]?.serviceSelection?.status, 'selected');
      const task = f.attached()?.task;
      assert.ok(task, JSON.stringify(f.diagnostics));
      assert.equal(task.input.question, attribute === 'duration' ? 'And how long does that service take?' : 'And what does that service cost?');
      assert.equal(task.input.semantic?.anchorSource, 'history');
      assert.equal(task.input.semantic?.serviceId, 'synthetic-consultation');
      assert.deepEqual(task.input.semantic?.attributes, [attribute]);
      assert.deepEqual(f.sends.filter(Boolean), []);
      const scope = { businessId: task.scope.businessId, channel, account: task.scope.providerAccount,
        conversationId: task.scope.conversationId, eventId: task.eventId };
      const valid = (identity: typeof scope, catalog = services) => validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!,
        identity, task.input, task.input.semantic!, catalog).ok;
      assert.equal(valid(scope), true);
      assert.equal(valid({ ...scope, eventId: 'unrelated-event' }), false);
      assert.equal(valid({ ...scope, businessId: scope.businessId + 1 }), false);
      assert.equal(valid({ ...scope, conversationId: 'another-conversation' }), false);
      assert.equal(valid(scope, [{ ...services[0], price: 999 }, ...services.slice(1)]), false);
    });
  }
  test(`${channel}: two earlier services cannot authorize a guessed selection`, async t => {
    const f = await run(t, channel, { selection: true, followUp: 'duration', ambiguousHistory: true });
    assert.equal(f.diagnostics.find(d => d.stage === 'bind')?.outcome, 'AMBIGUOUS_SERVICE');
    assert.equal(f.attached()?.task?.input.semantic, undefined);
  });
}

for (const channel of ['telegram', 'whatsapp'] as const) for (const shared of [false, true]) {
  test(`${channel}: Swedish TikTok incident binds through selection and is carried with its indexed spans (${shared ? 'one configuration for both channels' : 'scripted routing'})`, async t => {
    const f = await run(t, channel, { selection: true, shared });
    const body = f.bodies[0];
    assert.equal(body.text.format.name, 'odinlink_semantic_routing_v4_mixed_svcsel_v1');
    const wire = String(body.input);
    assert.ok(wire.includes('"servicesComplete":true') && wire.includes('video for tiktok'));
    for (const service of services) assert.ok(!wire.includes(service.id), 'stable ids never reach the provider');
    assert.deepEqual(f.routing[0].serviceSelection, { offered: 3, complete: true, status: 'selected' });
    assert.equal(f.routing[0].routingSchema, 'routing-v4-mixed-service-selection-v1');
    const task = f.attached()?.task;
    assert.ok(task);
    assert.equal(task.input.question, SV);
    assert.equal(task.input.semantic?.serviceId, 'synthetic-tiktok');
    assert.equal(task.input.semantic?.anchor, 'video för TikTok');
    assert.deepEqual(task.input.semantic?.selection?.v, 'closed-set-v1');
    assert.equal(task.input.semantic?.requirements?.length, 3);
    const bind = f.diagnostics.find(d => d.stage === 'bind');
    assert.equal(bind?.outcome, 'bound');
    assert.equal(bind?.selection, 'closed-set-v1');
    assert.equal(bind?.boundRequirementCount, 3);
    const v = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, { businessId: task.scope.businessId, channel: task.scope.channel,
      account: task.scope.providerAccount, conversationId: task.scope.conversationId, eventId: task.eventId }, task.input, task.input.semantic, services);
    assert.ok(v.ok, JSON.stringify(v));
    // Worker: the carried partition admits the mixed Reference path (before: CONFIGURED_POLICY_AUTHORITY / PARTITION_MISSING).
    assert.equal(await f.worker(), true);
    assert.equal(f.answerReservations(), 1);
    assert.equal(f.diagnostics.find(d => d.stage === 'admission')?.refusal, undefined);
  });
}

for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`${channel}: flag off keeps the exact pre-change request and the lexical UNKNOWN_SERVICE outcome`, async t => {
    const f = await run(t, channel, { selection: false });
    assert.equal(f.bodies[0].text.format.name, 'odinlink_semantic_routing_v4_mixed');
    assert.ok(!String(f.bodies[0].input).includes('servicesComplete'));
    assert.equal(f.routing[0].serviceSelection, undefined);
    assert.equal(f.diagnostics.find(d => d.stage === 'bind')?.outcome, 'UNKNOWN_SERVICE');
    assert.equal(f.attached()?.task?.input.semantic, undefined);
    // The pre-change production outcome of the incident: the Reference engine refuses the unbound partition.
    assert.equal(await f.worker(), false);
    assert.equal(f.answerReservations(), 0);
    const refusal = f.diagnostics.find(d => d.stage === 'admission');
    assert.equal(refusal?.refusal, 'CONFIGURED_POLICY_AUTHORITY');
    assert.equal(refusal?.mixedAdmission, 'PARTITION_MISSING');
  });

  test(`${channel}: an ambiguous service asks one natural Swedish clarification with catalog names and never attaches knowledge`, async t => {
    const f = await run(t, channel, { selection: true, mention: 'video', proposal: refs => ({ status: 'ambiguous', refs: [refs[1], refs[2]] }) });
    assert.equal(f.routing[0].lane, 'knowledge', 'routing itself is unchanged; the shared selection step converts the decision');
    assert.equal(f.diagnostics.find(d => d.stage === 'route')?.outcome, 'clarify');
    assert.equal(f.attached()?.task, undefined);
    assert.deepEqual(f.sends.filter(Boolean), ['Vilken tjänst menar du: ”video for tiktok” eller ”video for Instagram”?'],
      JSON.stringify({ sends: f.sends, diagnostics: f.diagnostics, lane: f.routing[0]?.lane }));
  });
}

// The live pilot defect: "don't book yet, first tell me how long this session takes" was answered with "What exactly do you mean?".
const WITHHELD: Record<string, { question: string; earlier: string; mention: string }> = {
  en: { question: "Don't book it yet, first tell me how long this session takes?", earlier: 'For a video advice session, preferably in the afternoon', mention: 'video advice session' },
  sv: { question: 'Boka inte än, säg först hur lång tid mötet tar?', earlier: 'För videorådgivning, helst på eftermiddagen', mention: 'videorådgivning' },
  de: { question: 'Bitte noch nicht buchen, wie lange dauert diese Sitzung?', earlier: 'Für Videoberatung, am liebsten nachmittags', mention: 'Videoberatung' },
  es: { question: 'No lo reserves todavía, primero dime cuánto dura esta sesión.', earlier: 'Para asesoría por vídeo, preferiblemente por la tarde', mention: 'asesoría por vídeo' },
  fa: { question: 'فعلاً رزرو نکن، اول بگو این جلسه چقدر طول می‌کشه؟', earlier: 'برای مشاوره ویدیویی می‌خوام، ترجیحاً بعدازظهر', mention: 'مشاوره ویدیویی' },
  ar: { question: 'لا تحجز الآن، أخبرني أولاً كم تستغرق هذه الجلسة؟', earlier: 'من أجل استشارة بالفيديو، ويفضل بعد الظهر', mention: 'استشارة بالفيديو' },
};
for (const channel of ['telegram', 'whatsapp'] as const) {
  for (const [language, words] of Object.entries(WITHHELD)) {
    test(`${channel}/${language}: withheld consent with a question is answered from the service and keeps the booking waiting`, async t => {
      const f = await run(t, channel, { selection: true, followUp: 'duration', withheld: { language, ...words } });
      assert.equal(f.routing[0]?.lane, 'knowledge', f.routing[0]?.reason);
      const task = f.attached()?.task;
      assert.ok(task, JSON.stringify(f.diagnostics));
      const semantic = task.input.semantic;
      assert.equal(semantic?.serviceId, 'synthetic-consultation', JSON.stringify(f.diagnostics));
      assert.deepEqual(semantic?.attributes, ['duration']);
      const checked = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, { businessId: task.scope.businessId, channel,
        account: task.scope.providerAccount, conversationId: task.scope.conversationId, eventId: task.eventId }, task.input, semantic!, services);
      assert.ok(checked.ok);
      // Validation reads the live catalog: the answer can only come from this service's configured duration.
      const identity = { businessId: task.scope.businessId, channel, account: task.scope.providerAccount, conversationId: task.scope.conversationId, eventId: task.eventId };
      const changed = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, identity, task.input, semantic!, [{ ...services[0], durationMinutes: 45 }, ...services.slice(1)]);
      assert.equal(changed.ok, false, 'a changed duration is never answered from this contract');
      assert.equal(await f.worker(), true, 'the worker admits the configured question');
      assert.equal(f.answerReservations(), 1, 'the answer is requested, then stopped before any paid call');
      assert.deepEqual(f.sends.filter(Boolean), [], 'no clarification is sent');
      assert.equal(f.pending()?.status, 'awaiting_confirmation');
      assert.equal(f.pending()?.dateTime, f.pendingBefore.dateTime);
    });
  }
  for (const [name, conflict] of Object.entries({ affirmed: { confirmation: 'affirmed' }, 'requested change': { requestsMutation: true } })) {
    test(`${channel}: a question with ${name} is still clarified and books nothing`, async t => {
      const f = await run(t, channel, { selection: true, followUp: 'duration', withheld: { language: 'en', ...WITHHELD.en, ...conflict } });
      assert.equal(f.routing[0]?.lane, 'clarify');
      assert.equal(f.attached()?.task, undefined);
      assert.equal(f.pending()?.status, 'awaiting_confirmation');
    });
  }
}

test('wording that withholds a booking is never read as a request to book', () => {
  for (const { question } of Object.values(WITHHELD)) assert.equal(isExplicitBusinessActionRequest(question), false, question);
  for (const question of ['Bitte nicht buchen.', 'Bitte den Termin noch nicht buchen.', 'Bitte jetzt nicht stornieren.']) assert.equal(isExplicitBusinessActionRequest(question), false, question);
  for (const question of ['Bitte buchen Sie das.', 'Bitte den Termin um 14 Uhr buchen.', 'Bitte noch nicht stornieren, sondern bitte verschieben.'])
    assert.equal(isExplicitBusinessActionRequest(question), true, question);
});
