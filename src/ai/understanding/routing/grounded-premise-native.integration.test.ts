/** Brain V2 Phase 2: routing-v4 premise carriage through every REAL native channel adapter (foreground inbound -> Sol routing ->
 * bind -> seal -> durable attachment). SCRIPTED routing output and mocked transport/accounting; no provider, network or database. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { incidentChannels, incidentConfig, incidentFlags, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../../../tests/helpers/p0-incident-knowledge';
import { detectNormalizedIntent, normalizeConversationText } from '../../booking-intelligence';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import type { KnowledgeInput } from '../../../p2/knowledge-lifecycle';
import { validateConfiguredSemantic } from '../../configured-service-semantics';
import { validateCustomerPremise } from '../../grounded-reasoning';
import { withOwnerCanarySpend } from '../../owner-canary-spend';
import { generateWithOpenAi } from '../../providers/openai';
import { embedWithConfiguredProvider, transcribeWithConfiguredProvider } from '../../providers/router';
import { createAccountedRoutingClassifier } from './money';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingClassifierInput } from './runtime';

incidentFlags();
Object.assign(process.env, { GEMINI_API_KEY: 'synthetic-offline', P2_CONVERSATION_KEY_SECRET: 'synthetic-native-secret' });
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const recipient = '46700000001';
const REKLAM = '5a879086-2628-4294-85a3-d91a9d978da3';
const config = { ...incidentConfig, services: [
  { id: 'e87321e8-f67f-4fbe-9c58-fb5aace4e046', name: 'Video Consultation', price: 300, currency: 'SEK', durationMinutes: 60 },
  { id: REKLAM, name: 'Reklam', price: 1200, currency: 'SEK', durationMinutes: 60 },
  { id: '9d7c7c98-5c82-4f86-b918-805cb7d92d2c', name: 'Golden video', price: 1500, currency: 'SEK', durationMinutes: 60 },
] };
/** The customer's available time and a fits-within question about the Reklam service, in each supported language. */
const questions = {
  en: 'I only have 30 minutes. Is Reklam enough time?',
  sv: 'Jag har bara 30 minuter. Hinner jag med Reklam?',
  de: 'Ich habe nur 30 Minuten. Reicht die Zeit für Reklam?',
  es: 'Solo tengo 30 minutos. ¿Me da tiempo para Reklam?',
  fa: 'من فقط ۳۰ دقیقه وقت دارم. آیا برای Reklam کافی است؟',
  ar: 'لدي ٣٠ دقيقة فقط. هل يكفي ذلك لـ Reklam؟',
} as const;
const quotes = { en: '30 minutes', sv: '30 minuter', de: '30 Minuten', es: '30 minutos', fa: '۳۰ دقیقه', ar: '٣٠ دقيقة' } as const;
type Lang = keyof typeof questions;

let serial = 9000;
async function nativeInbound(channel: IncidentChannel, text: string, _label: string, business = config) {
  const now = Date.now(), eventId = String(++serial);
  if (channel === 'telegram') return boundary.telegramInbound({ update_id: eventId, message: { chat: { id: recipient }, text, date: Math.floor(now / 1000) } }, business);
  if (channel === 'whatsapp') return boundary.whatsappInbound({ id: eventId, from: recipient, text: { body: text }, type: 'text', timestamp: String(Math.floor(now / 1000)) },
    { phone_number_id: '10001' }, business);
  const event = { sender: { id: recipient }, recipient: { id: channel === 'instagram' ? '30001' : '40001' }, timestamp: now, message: { mid: eventId, text } };
  return channel === 'instagram' ? boundary.instagramInbound(event, business) : boundary.messengerInbound(event, business);
}

function fixture(t: TestContext, language: Lang, env: Record<string, string>, proposal: unknown,
  override: (message: string, signal: AbortSignal) => object | Promise<object> = () => ({}), ownerCanary = false, timeoutMs?: number) {
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  boundary.reset();
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const attached: { scope: any; eventId: string; input: KnowledgeInput }[] = [], sends: string[] = [], bodies: Record<string, unknown>[] = [];
  const reservations: number[] = [], forbiddenCalls: string[] = [], lanes: string[] = [], reasons: string[] = [], transitions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, opts: RequestInit) => {
    sends.push(interceptedIncidentSend(input, opts));
    return Response.json({ ok: true, result: { message_id: 1 }, message_id: 'm', messages: [{ id: 'wamid.x' }] });
  });
  const runtime = {
    admissionEnabled: true, admissionEnabledFor: () => true,
    beginIntake: async (scope: { businessId: number; channel: IncidentChannel; account: string; eventId: string }) => ({ run: true, admission: {
      scope: { businessId: scope.businessId, channel: scope.channel, providerAccount: scope.account, conversationId: 'conv-' + scope.channel },
      eventId: scope.eventId, order: null, result: { mayAttach: true, acceptance: { identity: { turnId: 'turn-' + scope.eventId, acceptedAt: Date.now() } } } } }),
    finishIntake: async () => {},
    history: async (_a: unknown, history: KnowledgeInput['history']) => history,
    attach: async (admission: any, input: KnowledgeInput) => { attached.push({ scope: admission.scope, eventId: admission.eventId, input }); return { attached: true }; },
  };
  const forbidden = async () => { forbiddenCalls.push('foreground'); throw Error('Unexpected foreground effect'); };
  let languageCalls = 0;
  boundary.configure({
    nativeKnowledgeRuntime: runtime as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig(ownerCanary
        ? { ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(config.id),
            ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${config.id}:telegram:${recipient}`, ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: String(timeoutMs ?? 6000) }
        : { ODINLINK_SEMANTIC_ROUTING_MODE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'ai-money-entitlements' }),
      tenantAuthorized: id => id === config.id, observe: o => { lanes.push(o.lane); reasons.push(o.reason); },
      classifier: createAccountedRoutingClassifier({
        authority: id => id === config.id ? { id: 'owner', approvalReference: 'test', providerProjectId: 'proj_test', maximumRequestNanoUsd: 100_000_000,
          maximumTurnNanoUsd: 900_000_000, transition: async (command, payload) => {
            transitions.push(command);
            if (command === 'reserve') { reservations.push(Number((payload.quote as any).maximumNanoUsd)); return { id: 'hold' }; }
            return { settled: true };
          } } : undefined,
        transport: async (body, signal) => {
          bodies.push(body);
          const input: RoutingClassifierInput = JSON.parse(String(body.input));
          const v3 = /odinlink_semantic_routing_v[34]$/u.test((body as any).text.format.name);
          const output = { primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.98, requestsMutation: false, asksInformation: true,
            confirmation: 'none', continuesActiveBooking: false, language, resolvedQuestion: input.message, referencesResolved: false, languageSwitch: false,
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, bookingRequest: { serviceMention: '', affirmative: false },
            evidence: [{ quote: input.message.slice(0, 180), intent: 'business_information' }], ...(v3 ? { informationRequest: proposal } : {}), ...await override(input.message, signal) };
          return { status: 200, json: { id: 'resp_test', status: 'completed', usage: { input_tokens: 400, output_tokens: 120 },
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }] } };
        },
      }),
    }),
    semanticLanguageResolver: async () => { languageCalls++; return { language, confidence: 1 }; }, postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: forbidden,
    semanticKnowledgeSearch: forbidden, openaiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => 's', getEvents: forbidden, checkSlots: forbidden, insertAppointment: forbidden,
      cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden,
  } as Parameters<typeof boundary.configure>[0]);
  return { attached, sends, bodies, reservations, forbiddenCalls, lanes, reasons, transitions, get languageCalls() { return languageCalls; } };
}
const V4 = { ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true', ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true' };
const proposalFor = (language: Lang) => ({ serviceMention: 'Reklam', attributes: ['duration'], otherNeeds: false,
  premise: { quote: quotes[language], role: 'available_time', amount: 30, unit: 'minute', comparison: 'fits_within', certainty: 'stated' } });
const identity = (a: { scope: any; eventId: string }) => ({ businessId: a.scope.businessId, channel: a.scope.channel, account: a.scope.providerAccount,
  conversationId: a.scope.conversationId, eventId: a.eventId });

for (const channel of incidentChannels) {
  for (const language of Object.keys(questions) as Lang[]) {
    test(`${channel}/${language}: routing-v4 seals the validated premise onto the durable attachment in the same single routing call`, async t => {
      const f = fixture(t, language, V4, proposalFor(language));
      await nativeInbound(channel, questions[language], `${channel}-${language}-v4`);
      assert.equal(f.attached.length, 1);
      assert.deepEqual(f.lanes, ['knowledge']);
      const a = f.attached[0];
      assert.equal(a.input.question, questions[language]);
      assert.deepEqual(a.input.semantic?.premise, proposalFor(language).premise);
      const ok = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, identity(a), a.input, a.input.semantic, config.services);
      assert.ok(ok.ok, JSON.stringify(ok));
      assert.deepEqual((ok as any).request.premise, proposalFor(language).premise);
      // Cross-channel and cross-conversation replays of the same sealed contract are refused.
      const other = incidentChannels.find(c => c !== channel)!;
      for (const forged of [{ ...identity(a), channel: other }, { ...identity(a), conversationId: 'another' }, { ...identity(a), businessId: 88 }])
        assert.equal((validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, forged, a.input, a.input.semantic, config.services) as any).reason, 'SEAL');
      assert.equal((f.bodies[0] as any).text.format.name, 'odinlink_semantic_routing_v4');
      assert.equal(f.bodies.length, 1, 'no new paid stage');
      assert.deepEqual(f.sends, []); assert.deepEqual(f.forbiddenCalls, []);
    });
  }
  test(`${channel}: routing-v4 with grounded reasoning off seals the unchanged pre-Phase-2 contract (no premise)`, async t => {
    const f = fixture(t, 'en', { ...V4, ODINLINK_KNOWLEDGE_GROUNDED_REASONING: '' }, proposalFor('en'));
    await nativeInbound(channel, questions.en, `${channel}-v4-off`);
    assert.equal(f.attached[0].input.semantic?.serviceId, REKLAM);
    assert.equal('premise' in (f.attached[0].input.semantic ?? {}), false);
  });
  test(`${channel}: routing-v3 stays available and never carries a premise`, async t => {
    const f = fixture(t, 'en', { ...V4, ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3' }, { serviceMention: 'Reklam', attributes: ['duration'], otherNeeds: false });
    await nativeInbound(channel, questions.en, `${channel}-v3`);
    assert.equal((f.bodies[0] as any).text.format.name, 'odinlink_semantic_routing_v3');
    assert.equal('premise' in (f.attached[0].input.semantic ?? {}), false);
  });
  test(`${channel}: a premise that is not the customer's words is not carried; the request still binds`, async t => {
    const f = fixture(t, 'en', V4, { ...proposalFor('en'), premise: { ...proposalFor('en').premise, quote: '45 minutes', amount: 45 } });
    await nativeInbound(channel, questions.en, `${channel}-v4-invented`);
    assert.equal(f.attached[0].input.semantic?.serviceId, REKLAM);
    assert.equal('premise' in (f.attached[0].input.semantic ?? {}), false);
  });
  test(`${channel}: Example F: an availability/booking turn keeps Booking authority; no contract or premise is carried`, async t => {
    const text = 'I have 30 minutes tomorrow at 10, can you book Reklam?';
    const f = fixture(t, 'en', V4, proposalFor('en'), message => ({ primaryIntent: 'new_booking', requestsMutation: true, asksInformation: false,
      resolvedQuestion: message, bookingRequest: { serviceMention: 'Reklam', affirmative: true }, evidence: [{ quote: message, intent: 'new_booking' }] }));
    await nativeInbound(channel, text, `${channel}-v4-booking`);
    assert.deepEqual(f.lanes, ['booking']);
    assert.ok(f.attached.every(a => a.input.semantic === undefined));
  });
}

test('routing-v4 reservation stays inside the unchanged per-request routing allowance (measured against v3)', async t => {
  const v3 = fixture(t, 'en', { ...V4, ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3' }, { serviceMention: 'Reklam', attributes: ['duration'], otherNeeds: false });
  await nativeInbound('telegram', questions.en, 'quote-v3');
  const q3 = v3.reservations[0];
  boundary.reset();
  const v4 = fixture(t, 'en', V4, proposalFor('en'));
  await nativeInbound('telegram', questions.en, 'quote-v4');
  const q4 = v4.reservations[0];
  assert.ok(q3 > 0 && q4 > q3 && q4 < 100_000_000, JSON.stringify({ q3, q4 }));
  process.stdout.write(`[Phase2Measure] ${JSON.stringify({ routingReservationNanoUsd: { v3: q3, v4: q4, delta: q4 - q3 } })}\n`);
});


for (const language of Object.keys(questions) as Lang[]) {
  test(`owner Telegram canary attaches ${language} without a separate language call`, async t => {
    const f = fixture(t, language, V4, proposalFor(language), undefined, true);
    await nativeInbound('telegram', questions[language], 'owner language');
    assert.equal(f.languageCalls, 0);
    assert.equal(f.bodies.length, 1);
    assert.equal(f.attached.length, 1);
    assert.equal(f.attached[0].input.language, language);
    assert.deepEqual(f.attached[0].input.semantic?.premise, proposalFor(language).premise);
  });
}

test('owner canary retains deterministic explicit language switching over router language', async t => {
  const f = fixture(t, 'en', V4, proposalFor('en'), undefined, true);
  await nativeInbound('telegram', 'Please reply in Persian. How long does Reklam take?', 'explicit language');
  assert.equal(f.languageCalls, 0);
  assert.equal(f.attached[0]?.input.language, 'fa');
});

test('owner canary preserves conversation language on a short ambiguous reply', async t => {
  const f = fixture(t, 'de', V4, proposalFor('de'),
    text => text === 'OK' ? { primaryIntent: 'general_conversation', asksInformation: false, language: 'en', informationRequest: null } : {}, true);
  await nativeInbound('telegram', questions.de, 'establish language');
  await nativeInbound('telegram', 'OK', 'ambiguous reply');
  assert.equal(f.languageCalls, 0);
  assert.equal(f.attached.length, 1);
  assert.deepEqual(f.forbiddenCalls, []);
});

test('owner canary with v3 and grounded reasoning disabled uses existing language resolver', async t => {
  const f = fixture(t, 'fa', { ...V4, ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3',
    ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'false' }, { serviceMention: 'Reklam', attributes: ['duration'], otherNeeds: false }, undefined, true);
  await nativeInbound('telegram', questions.fa, 'default off');
  assert.ok(f.languageCalls > 0);
  assert.equal(f.attached[0]?.input.semantic?.premise, undefined);
});

test('owner canary budget refusal cannot spill into a paid fallback', async t => {
  const f = fixture(t, 'fa', V4, proposalFor('fa'), undefined, true);
  configureCanonicalMessageSpend(null);
  await nativeInbound('telegram', questions.fa, 'no spend key');
  assert.equal(f.languageCalls, 0);
  assert.equal(f.bodies.length, 0);
  assert.equal(f.reservations.length, 0);
  assert.deepEqual(f.forbiddenCalls, []);
});

test('owner canary refuses unmanaged generation, embedding and transcription at the provider boundary', async () => {
  await withOwnerCanarySpend(async () => {
    await assert.rejects(generateWithOpenAi({ messages: [{ role: 'user', content: 'hello' }] }), /owner_canary_unmanaged_ai/);
    await assert.rejects(embedWithConfiguredProvider(['hello'], {
      embedDocuments: async () => assert.fail('Embedding dispatch'),
    }), /owner_canary_unmanaged_ai/);
    await assert.rejects(transcribeWithConfiguredProvider({} as never), /owner_canary_unmanaged_ai/);
  });
});

const fallbackQuestions = {
  en: 'How long is the Reklam?',
  sv: 'Hur länge varar Reklam?',
  de: 'Wie lange dauert Reklam?',
  es: '¿Cuánto tiempo dura Reklam?',
  fa: 'مدت Reklam چقدر است؟',
  ar: 'ما مدة Reklam؟',
} as const;

for (const language of Object.keys(fallbackQuestions) as Lang[]) {
  test(`Telegram/${language}: unavailable routing preserves explicit configured duration with no premise`, async t => {
    const f = fixture(t, language, V4, proposalFor(language), () => { throw Error('offline transport failure'); }, true);
    await nativeInbound('telegram', fallbackQuestions[language], 'routing unavailable');
    assert.equal(f.bodies.length, 1);
    assert.equal(f.reservations.length, 1);
    assert.equal(f.languageCalls, 0);
    assert.deepEqual(f.lanes, ['legacy']);
    assert.equal(f.attached.length, 1);
    const a = f.attached[0];
    const validation = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, identity(a), a.input, a.input.semantic, config.services);
    assert.ok(validation.ok, JSON.stringify(validation));
    assert.deepEqual(a.input.semantic?.attributes, ['duration']);
    assert.equal(a.input.semantic?.serviceId, REKLAM);
    assert.equal(a.input.semantic?.premise, undefined);
    assert.deepEqual(f.forbiddenCalls, []);
  });
}

test('routing failure cannot infer a premise or select one among multiple service identities', async t => {
  const f = fixture(t, 'en', V4, proposalFor('en'), () => { throw Error('offline transport failure'); }, true);
  await nativeInbound('telegram', 'How long does Reklam or Golden video last?', 'ambiguous service');
  await nativeInbound('telegram', questions.en, 'unverified premise');
  assert.ok(f.attached.every(a => a.input.semantic === undefined));
  assert.equal(f.bodies.length, 2);
  assert.equal(f.languageCalls, 0);
});

const equalityQuestion = 'اگه دقیقاً یک ربع وقت داشته باشم، برای انجام سرویس video for tiktok کافیه؟';
const equalityService = { ...config.services[1], name: 'video for tiktok', durationMinutes: 15 };
const equalityBusiness = { ...config, services: [equalityService] };

test('the original Persian equality question carries its exact implicit duration anchor for independent verification', async t => {
  const question = equalityQuestion, service = equalityService;
  const premise = { quote: 'یک ربع', role: 'available_time', amount: 15, unit: 'minute', comparison: 'fits_within', certainty: 'stated' };
  const f = fixture(t, 'fa', V4, { serviceMention: service.name, attributes: ['duration'], otherNeeds: false, premise }, undefined, true);
  await nativeInbound('telegram', question, 'equality anchor', equalityBusiness);
  assert.deepEqual(f.lanes, ['knowledge']);
  assert.equal(f.attached.length, 1);
  assert.equal(f.attached[0].input.semantic?.serviceId, service.id);
  assert.deepEqual(f.attached[0].input.semantic?.attributes, ['duration']);
  assert.deepEqual(f.attached[0].input.semantic?.premise, premise);
  const reading = validateCustomerPremise(question, premise, service.name);
  assert.ok(reading.ok && reading.premise.interpretation === 'semantic');
  assert.equal(f.bodies.length, 1);
  assert.equal(f.languageCalls, 0);
});

test('without a routing result the exact Persian question cannot acquire a guessed attribute or premise', async t => {
  const f = fixture(t, 'fa', V4, proposalFor('fa'), () => { throw Error('offline transport failure'); }, true);
  await nativeInbound('telegram', equalityQuestion, 'no independent attribute', equalityBusiness);
  assert.deepEqual(f.lanes, ['legacy']);
  assert.ok(f.attached.every(a => a.input.semantic === undefined));
  assert.equal(f.bodies.length, 1);
  assert.equal(f.languageCalls, 0);
  assert.deepEqual(f.forbiddenCalls, []);
});

const fallbackBookingCases = {
  en: { channel: 'telegram', explicit: 'Please book Golden video.', availability: 'Is Golden video available on Friday?', conditional: 'If Friday works, could you book Golden video?', clarification: /asking about the service|confirm the service/iu },
  sv: { channel: 'whatsapp', explicit: 'Jag vill boka Golden video.', availability: 'Finns det lediga tider för Golden video på fredag?', conditional: 'Om fredag fungerar, kan du boka Golden video?', clarification: /veta mer om tjänsten|bekräfta vilken tjänst/iu },
  de: { channel: 'instagram', explicit: 'Ich möchte Golden video buchen.', availability: 'Gibt es freie Termine für Golden video am Freitag?', conditional: 'Falls Freitag passt, könnten Sie Golden video buchen?', clarification: /über die Leistung|für welche Leistung/iu },
  es: { channel: 'messenger', explicit: 'Quiero reservar Golden video.', availability: '¿Hay horarios disponibles para Golden video el viernes?', conditional: 'Si el viernes funciona, por favor reservar Golden video.', clarification: /información sobre el servicio|confirmar para qué servicio/iu },
  fa: { channel: 'telegram', explicit: 'لطفاً Golden video را رزرو کنید.', availability: 'آیا برای Golden video جمعه وقت خالی دارید؟', conditional: 'اگر جمعه مناسب است، لطفاً Golden video را رزرو کنید.', clarification: /دربارهٔ خدمت|برای کدام خدمت/u },
  ar: { channel: 'whatsapp', explicit: 'أريد حجز Golden video.', availability: 'هل هناك مواعيد متاحة لخدمة Golden video يوم الجمعة؟', conditional: 'إذا كان يوم الجمعة مناسبًا، أريد حجز Golden video.', clarification: /معلومات عن الخدمة|تأكيد الخدمة/u },
} as const;

for (const language of Object.keys(fallbackBookingCases) as Lang[]) {
  const { channel, explicit, availability, conditional, clarification } = fallbackBookingCases[language];
  test(`${channel}/${language}: fallback keeps availability and hypothetical action free of new booking state`, async t => {
    const f = fixture(t, language, V4, proposalFor(language), () => { throw Error('offline routing failure'); }, channel === 'telegram');
    const session = incidentSession(boundary, channel, recipient);
    for (const question of [conditional, availability]) {
      await nativeInbound(channel, question, 'clarify', { ...config, language });
      assert.equal(boundary.pendingStateSnapshot(session), null);
      assert.match(f.sends.at(-1) || '', clarification);
    }
    assert.deepEqual(f.lanes, ['legacy', 'legacy']);
    assert.deepEqual(f.transitions, ['reserve', 'unknown', 'reserve', 'unknown']);
    assert.deepEqual(f.forbiddenCalls, []);
  });
  test(`${channel}/${language}: fallback still accepts an affirmative request and a service selection for an owned draft`, async t => {
    const f = fixture(t, language, V4, proposalFor(language), () => { throw Error('offline routing failure'); }, channel === 'telegram');
    const business = { ...config, language };
    const session = incidentSession(boundary, channel, recipient);
    await nativeInbound(channel, explicit, 'affirmative', business);
    const drafted = boundary.pendingStateSnapshot(session);
    assert.equal(drafted?.service, 'Golden video');
    assert.equal(drafted?.status, 'awaiting_date_or_time');
    boundary.seedPending(session, { ...drafted, businessConfig: business, service: 'Bokning', serviceId: null,
      serviceResolution: 'unresolved', status: 'awaiting_service', expectedInput: 'service' });
    await nativeInbound(channel, 'Golden video', 'owned service selection', business);
    assert.equal(boundary.pendingStateSnapshot(session)?.service, 'Golden video');
    assert.equal(boundary.pendingStateSnapshot(session)?.status, 'awaiting_date_or_time');
    assert.deepEqual(f.forbiddenCalls, []);
  });
}

test('the incident question after a real transport abort does not open a fresh draft', async t => {
  const question = 'I have an hour and a half before my next meeting, but I need to leave 20 minutes early. Would I have enough time for Golden video?';
  assert.equal(detectNormalizedIntent(question), 'new_booking', 'reproduce the legacy classification the guard must stop');
  const f = fixture(t, 'en', V4, null, async (_message, signal) => new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), true, 80);
  const session = incidentSession(boundary, 'telegram', recipient);
  await nativeInbound('telegram', question, 'transport timeout', { ...config, language: 'en' });
  assert.deepEqual(f.reasons, ['unavailable:timeout']);
  assert.deepEqual(f.transitions, ['reserve', 'unknown']);
  assert.equal(f.bodies.length, 1);
  assert.equal(f.languageCalls, 0);
  assert.equal(boundary.pendingStateSnapshot(session), null);
  assert.equal(f.attached.length, 0);
  assert.match(f.sends.join(' '), /asking about the service/iu);
  assert.doesNotMatch(f.sends.join(' '), /what date would you like to book|is bookable/iu);
  assert.deepEqual(f.forbiddenCalls, []);
});

test('quoted booking instructions and an uncertain route do not authorize a fresh booking', async t => {
  const f = fixture(t, 'en', V4, null, () => ({ confidence: 0.3 }), true);
  const business = { ...config, language: 'en' };
  const session = incidentSession(boundary, 'telegram', recipient);
  await nativeInbound('telegram', 'What does "please book Golden video" mean?', 'quoted instruction', business);
  assert.deepEqual(f.reasons, ['low_confidence']);
  assert.equal(boundary.pendingStateSnapshot(session), null);
  assert.match(f.sends.join(' '), /asking about the service/iu);
  assert.deepEqual(f.forbiddenCalls, []);
});

test('owner Telegram draft-only stop clears the draft without reading or mutating the calendar', async t => {
  const f = fixture(t, 'en', V4, null, () => { throw Error('offline routing failure'); }, true);
  const business = { ...config, language: 'en' };
  const session = incidentSession(boundary, 'telegram', recipient);
  await nativeInbound('telegram', 'Please book Golden video.', 'create synthetic draft', business);
  assert.equal(boundary.pendingStateSnapshot(session)?.status, 'awaiting_date_or_time');
  await nativeInbound('telegram', 'Cancel this booking request.', 'stop draft only', business);
  assert.equal(boundary.pendingStateSnapshot(session), null);
  assert.match(f.sends.at(-1) || '', /stopped this booking request/iu);
  assert.deepEqual(f.forbiddenCalls, []);
});
