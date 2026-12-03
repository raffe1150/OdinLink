import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { incidentChannels, incidentConfig, incidentFlags, interceptedIncidentSend, type IncidentChannel } from '../../../../tests/helpers/p0-incident-knowledge';
import { normalizeConversationText } from '../../booking-intelligence';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import type { KnowledgeInput } from '../../../p2/knowledge-lifecycle';
import { validateConfiguredSemantic } from '../../configured-service-semantics';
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
const questions = {
  en: 'Could you tell me the price of your Reklam service?',
  sv: 'Kan du berätta vad er tjänst Reklam kostar?',
  de: 'Können Sie mir sagen, was Ihr Service Reklam kostet?',
  es: '¿Podría decirme el precio de su servicio Reklam?',
  fa: 'می‌توانید بگویید هزینه خدمت Reklam شما چقدر است؟',
  ar: 'هل يمكنك إخباري بسعر خدمة Reklam لديكم؟',
} as const;
type Lang = keyof typeof questions;

let serial = 9000;
async function nativeInbound(channel: IncidentChannel, text: string, _label: string) {
  const now = Date.now(), eventId = String(++serial);
  if (channel === 'telegram') return boundary.telegramInbound({ update_id: eventId, message: { chat: { id: recipient }, text, date: Math.floor(now / 1000) } }, config);
  if (channel === 'whatsapp') return boundary.whatsappInbound({ id: eventId, from: recipient, text: { body: text }, type: 'text', timestamp: String(Math.floor(now / 1000)) },
    { phone_number_id: '10001' }, config);
  const event = { sender: { id: recipient }, recipient: { id: channel === 'instagram' ? '30001' : '40001' }, timestamp: now, message: { mid: eventId, text } };
  return channel === 'instagram' ? boundary.instagramInbound(event, config) : boundary.messengerInbound(event, config);
}

function fixture(t: TestContext, language: Lang, env: Record<string, string>, proposal: unknown, override: (message: string) => object = () => ({})) {
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  boundary.reset();
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const attached: { scope: any; eventId: string; input: KnowledgeInput }[] = [], sends: string[] = [], bodies: Record<string, unknown>[] = [];
  const reservations: number[] = [], forbiddenCalls: string[] = [], lanes: string[] = [];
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
  boundary.configure({
    nativeKnowledgeRuntime: runtime as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'ai-money-entitlements' }),
      tenantAuthorized: id => id === config.id, observe: o => lanes.push(String(o.lane)),
      classifier: createAccountedRoutingClassifier({
        authority: id => id === config.id ? { id: 'owner', approvalReference: 'test', providerProjectId: 'proj_test', maximumRequestNanoUsd: 100_000_000,
          maximumTurnNanoUsd: 900_000_000, transition: async (command, payload) => {
            if (command === 'reserve') { reservations.push(Number((payload.quote as any).maximumNanoUsd)); return { id: 'hold' }; }
            return { settled: true };
          } } : undefined,
        transport: async body => {
          bodies.push(body);
          const input: RoutingClassifierInput = JSON.parse(String(body.input));
          const v3 = (body as any).text.format.name === 'odinlink_semantic_routing_v3';
          const output = { primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.98, requestsMutation: false, asksInformation: true,
            confirmation: 'none', continuesActiveBooking: false, language, resolvedQuestion: input.message, referencesResolved: false, languageSwitch: false,
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, bookingRequest: { serviceMention: '', affirmative: false },
            evidence: [{ quote: input.message.slice(0, 180), intent: 'business_information' }], ...(v3 ? { informationRequest: proposal } : {}), ...override(input.message) };
          return { status: 200, json: { id: 'resp_test', status: 'completed', usage: { input_tokens: 400, output_tokens: 120 },
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }] } };
        },
      }),
    }),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: forbidden,
    semanticKnowledgeSearch: forbidden, openaiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => 's', getEvents: forbidden, checkSlots: forbidden, insertAppointment: forbidden,
      cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden,
  } as Parameters<typeof boundary.configure>[0]);
  return { attached, sends, bodies, reservations, forbiddenCalls, lanes };
}
const ON = { ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true' };
const proposal = { serviceMention: 'Reklam', attributes: ['price'], otherNeeds: false };
const identity = (a: { scope: any; eventId: string }) => ({ businessId: a.scope.businessId, channel: a.scope.channel, account: a.scope.providerAccount,
  conversationId: a.scope.conversationId, eventId: a.eventId });

for (const channel of incidentChannels) {
  for (const language of Object.keys(questions) as Lang[]) {
    test(`${channel}/${language}: routing-v3 + carriage seal the Reklam contract onto the durable attachment; customer words unchanged`, async t => {
      const f = fixture(t, language, ON, proposal);
      await nativeInbound(channel, questions[language], `${channel}-${language}-1`);
      assert.equal(f.attached.length, 1);
      assert.deepEqual(f.lanes, ['knowledge']);
      const a = f.attached[0];
      assert.equal(a.input.question, questions[language]);
      assert.equal(a.input.semantic?.serviceId, REKLAM);
      assert.deepEqual(a.input.semantic?.attributes, ['price']);
      assert.equal(a.scope.channel, channel);
      // The worker's validation (same identity derivation as server.ts) accepts it; another channel's identity does not.
      const ok = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, identity(a), a.input, a.input.semantic, config.services);
      assert.ok(ok.ok, JSON.stringify(ok));
      const other = incidentChannels.find(c => c !== channel)!;
      assert.equal((validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, { ...identity(a), channel: other }, a.input, a.input.semantic,
        config.services) as { reason?: string }).reason, 'SEAL');
      assert.equal((f.bodies[0] as any).text.format.name, 'odinlink_semantic_routing_v3');
      assert.equal(f.bodies.length, 1, 'exactly one routing call; no new model stage');
      assert.deepEqual(f.sends, []);
      assert.deepEqual(f.forbiddenCalls, []);
    });
  }
  test(`${channel}: flags off keeps routing-v2 and an unchanged attachment (no semantic field)`, async t => {
    const f = fixture(t, 'en', { ODINLINK_SEMANTIC_ROUTING_CONTRACT: '', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: '' }, proposal);
    await nativeInbound(channel, questions.en, `${channel}-off`);
    assert.equal(f.attached.length, 1);
    assert.deepEqual(f.attached[0].input.semantic, undefined);
    assert.equal((f.bodies[0] as any).text.format.name, 'odinlink_semantic_routing_v2');
  });
  test(`${channel}: routing-v3 without carriage never attaches the field (pre-migration safe)`, async t => {
    const f = fixture(t, 'en', { ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: '' }, proposal);
    await nativeInbound(channel, questions.en, `${channel}-v3only`);
    assert.equal(f.attached[0].input.semantic, undefined);
  });
  test(`${channel}: an invented or translated service mention never binds`, async t => {
    const f = fixture(t, 'en', ON, { serviceMention: 'Golden video', attributes: ['price'], otherNeeds: false });
    await nativeInbound(channel, questions.en, `${channel}-invent`);
    assert.equal(f.attached.length, 1);
    assert.equal(f.attached[0].input.semantic, undefined);
  });
}

// Booking & operational safety: the proposal is carried ONLY on the knowledge lane. A booking or mixed decision never seals a contract,
// whatever Sol proposes, so the deterministic Booking Engine keeps sole authority over state, availability and confirmation.
for (const channel of incidentChannels) {
  test(`${channel}: booking-lane turn never carries a configured semantic contract`, async t => {
    const text = 'Book Reklam tomorrow at 10, please';
    const f = fixture(t, 'en', ON, proposal, message => ({ primaryIntent: 'new_booking', requestsMutation: true, asksInformation: false,
      resolvedQuestion: message, bookingRequest: { serviceMention: 'Reklam', affirmative: true }, evidence: [{ quote: message, intent: 'new_booking' }] }));
    await nativeInbound(channel, text, `${channel}-booking`);
    assert.deepEqual(f.lanes, ['booking']);
    assert.ok(f.attached.every(a => a.input.semantic === undefined), JSON.stringify(f.attached));
    assert.equal(f.bodies.length, 1);
  });
  test(`${channel}: mixed booking + price turn never carries a configured semantic contract`, async t => {
    const info = 'Could you tell me the price of your Reklam service', book = 'book it tomorrow at 10';
    const f = fixture(t, 'en', ON, { ...proposal, otherNeeds: true }, () => ({ primaryIntent: 'mixed', secondaryIntents: ['business_information', 'new_booking'], requestsMutation: true,
      mixedParts: { informationSpan: info, bookingSpan: book, informationQuestion: info }, bookingRequest: { serviceMention: '', affirmative: true },
      evidence: [{ quote: info, intent: 'business_information' }, { quote: book, intent: 'new_booking' }] }));
    await nativeInbound(channel, `${info} and ${book}?`, `${channel}-mixed`);
    assert.deepEqual(f.lanes, ['mixed']);
    assert.ok(f.attached.every(a => a.input.semantic === undefined), JSON.stringify(f.attached));
  });
}

test('routing-v3 reservation stays inside the unchanged per-request routing allowance', async t => {
  const v2 = fixture(t, 'en', { ODINLINK_SEMANTIC_ROUTING_CONTRACT: '', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: '' }, proposal);
  await nativeInbound('telegram', questions.en, 'quote-v2');
  const q2 = v2.reservations[0];
  boundary.reset();
  const v3 = fixture(t, 'en', ON, proposal);
  await nativeInbound('telegram', questions.en, 'quote-v3');
  const q3 = v3.reservations[0];
  assert.ok(q2 > 0 && q3 > q2 && q3 < 100_000_000, JSON.stringify({ q2, q3 }));
  console.info('[RoutingQuote]', JSON.stringify({ v2: q2, v3: q3, deltaNanoUsd: q3 - q2, normalizedSame: normalizeConversationText(questions.en) === questions.en }));
});
