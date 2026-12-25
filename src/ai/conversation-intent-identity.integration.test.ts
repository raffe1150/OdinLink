/**
 * Conversation intent authority and identity continuity (Messenger Test 18, turn f87b4774:
 * "Hey! How are you doing today?" received a missing-service booking prompt plus a repeated introduction).
 * Full foreground path (handleUnifiedBookingEngine -> executePreparedLiteralTurn -> Booking Engine) with a SCRIPTED classifier,
 * an offline calendar and no provider. Measures integration mechanics and safety only, never model accuracy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentConfig, incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
incidentFlags();
let network = 0;
globalThis.fetch = (async () => { network++; throw new Error('offline'); }) as typeof fetch;
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../server');
const { SemanticRoutingRuntime, readSemanticRoutingConfig } = await import('./understanding/routing/runtime');

// Business 3 shape: several configured services and NO default service (the incident tenant).
const config = { ...incidentConfig, defaultBookingService: undefined,
  services: [{ id: 'video', name: 'Video Consultation', durationMinutes: 60 }, { id: 'strategy', name: 'Strategy Session', durationMinutes: 45 }] };
const now = new Date('2026-12-08T23:55:00+01:00');
const mutations = { create: 0, cancel: 0, update: 0, record: 0 };
const mutationCount = () => mutations.create + mutations.cancel + mutations.update + mutations.record;

type Script = (message: string) => Record<string, unknown> | 'throw';
const span = (m: string, intent: string) => [{ quote: [...m].slice(0, 120).join(''), intent }];
const base = (m: string, intent: string, language: string) => ({ primaryIntent: intent, secondaryIntents: [], confidence: 0.95, requestsMutation: false,
  asksInformation: false, confirmation: 'none', continuesActiveBooking: false, language, resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  bookingRequest: { serviceMention: '', affirmative: false }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: span(m, intent) });
const general = (language = 'en'): Script => m => base(m, 'general_conversation', language);
const knowledge = (language = 'en'): Script => m => ({ ...base(m, 'business_information', language), asksInformation: true });
const newBooking = (language = 'en'): Script => m => ({ ...base(m, 'new_booking', language), requestsMutation: true, bookingRequest: { serviceMention: '', affirmative: true } });
const continuation: Script = m => ({ ...base(m, 'booking_continuation', 'en'), continuesActiveBooking: true });
const operation = (intent: 'cancellation' | 'reschedule'): Script => m => ({ ...base(m, intent, 'en'), requestsMutation: true, bookingRequest: { serviceMention: '', affirmative: true } });
const mixed = (info: string, booking: string): Script => m => ({ ...base(m, 'mixed', 'en'), secondaryIntents: ['business_information', 'new_booking'],
  requestsMutation: true, asksInformation: true, bookingRequest: { serviceMention: '', affirmative: true },
  mixedParts: { informationSpan: info, bookingSpan: booking, informationQuestion: info },
  evidence: [{ quote: info, intent: 'business_information' }, { quote: booking, intent: 'new_booking' }] });

function runtime(mode: 'off' | 'shadow' | 'owner', script: Script, stats: { classify: number; lanes: string[] } = { classify: 0, lanes: [] }) {
  if (mode === 'off') return { rt: null, stats };
  const rt = new SemanticRoutingRuntime({
    config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: mode, ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77',
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '77:telegram:owner-conversation', ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '50' }),
    classifier: { classify: async input => {
      stats.classify++;
      const out = script(input.message);
      if (out === 'throw') throw new Error('provider_down');
      return { output: out };
    } },
    observe: o => { stats.lanes.push(o.lane); },
  });
  return { rt, stats };
}
function configure(rt: unknown) {
  b.reset();
  b.configure({
    calendarAdapter: { getCalendarId: () => 'c', getEvents: async () => [], checkSlots: async () => ({ available_slots_string: '' }),
      insertAppointment: async () => { mutations.create++; return { success: false }; }, getEventById: async () => null,
      cancelAppointment: async () => { mutations.cancel++; return { success: false }; }, updateAppointment: async () => { mutations.update++; return { success: false }; },
      verifyEventDeleted: async () => false },
    recordAppointment: async () => { mutations.record++; return null; },
    postProcess: async () => undefined, notifyBooking: async () => true, incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    claimOperation: async (p: any) => ({ claimed: true, keyHash: p.exactId, storageId: p.exactId, storagePlatform: 'x',
      state: { type: p.type, status: 'processing', attempts: 1, claimedAt: Date.now(), updatedAt: Date.now() } }),
    settleOperation: async () => true,
    semanticRoutingRuntime: rt as any,
  } as any);
}
let serial = 0;
type Turn = { kind: string; replies: string[]; pending: any };
const turn = (session: string, text: string, conv = 'owner-conversation') =>
  b.turn({ sessionId: session, platformName: 'telegram', recipientUserId: conv, text, inputMode: 'text', businessConfig: config, now,
    inboundEvent: { account: 'bot-77', eventId: `evt-${++serial}` } } as any) as Promise<Turn>;
/** One owner-routed conversation whose classifier answers per message (default: general conversation). */
function conversation(defaultScript: Script = general()) {
  const scripts = new Map<string, Script>();
  const stats = { classify: 0, lanes: [] as string[] };
  configure(runtime('owner', m => (scripts.get(m) ?? defaultScript)(m), stats).rt);
  const session = `conv-${++serial}`;
  return { stats, say: (text: string, script?: Script) => { if (script) scripts.set(text, script); return turn(session, text); } };
}
const bookingState = (p: any) => p && { status: p.status, service: p.service, selectedDate: p.selectedDate, dateTime: p.dateTime,
  offeredSlots: p.offeredSlots, expectedInput: p.expectedInput, operation: p.operation };
const SERVICE_PROMPT = /which service|vilken tjänst|welche leistung|qué servicio|کدام سرویس|أي خدمة|لأي خدمة/iu;

test('1/12. fresh natural greeting with a date or daypart word never opens a booking (Test 18, six languages)', async () => {
  const greetings: Array<[string, string]> = [
    ['en', 'Hey! How are you doing today?'],            // Test 18, verbatim
    ['sv', 'Hej! Hur mår du idag?'],
    ['de', 'Guten Abend! Wie war Ihr Tag heute?'],
    ['es', '¡Hola! ¿Qué tal va tu viernes?'],
    ['fa', 'سلام! امروز حالت چطوره؟'],
    ['ar', 'مرحباً! كيف كان يومك اليوم؟'],
    ['en', 'What a lovely Friday morning'],
  ];
  for (const [lang, text] of greetings) {
    const c = conversation(general(lang));
    const before = mutationCount();
    const r = await c.say(text);
    assert.deepEqual(c.stats.lanes, ['general'], text);
    assert.equal(r.kind, 'continue_conversation', `${lang}: shared conversational path replies: ${text}`);
    assert.deepEqual(r.replies, [], `${lang}: no booking prompt: ${text}`);
    assert.equal(r.pending, null, `${lang}: no booking state created: ${text}`);
    assert.equal(mutationCount(), before);
  }
});

test('3/12. social question during a pending booking: natural path, pending state preserved exactly', async () => {
  const cases: Array<[string, string, string]> = [
    ['en', 'I want to book a Video Consultation', 'Haha nice, how is the weather there today?'],
    ['sv', 'Jag vill boka en Video Consultation', 'Vad trevligt! Hur är vädret hos er idag?'],
    ['de', 'Ich möchte eine Video Consultation buchen', 'Schön! Wie ist das Wetter heute bei Ihnen?'],
  ];
  for (const [lang, start, social] of cases) {
    const c = conversation(general(lang));
    const offered = await c.say(start, newBooking(lang));
    assert.equal(offered.pending?.status, 'awaiting_time_selection', start);
    assert.ok(offered.pending.offeredSlots.length > 0);
    const before = mutationCount();
    const r = await c.say(social);
    assert.equal(r.kind, 'continue_conversation', social);
    assert.deepEqual(r.replies, [], social);
    assert.deepEqual(bookingState(r.pending), bookingState(offered.pending), `${lang}: pending offer untouched (no re-search for "today")`);
    assert.equal(mutationCount(), before);
  }
  // Awaiting a service: a social message does not re-ask the service; state preserved.
  const c = conversation();
  const asked = await c.say('I want to book an appointment', newBooking());
  assert.equal(asked.pending?.status, 'awaiting_service');
  const r = await c.say('Hey, how is your day going?');
  assert.equal(r.kind, 'continue_conversation');
  assert.deepEqual(r.replies, []);
  assert.deepEqual(bookingState(r.pending), bookingState(asked.pending));
});

test('4/12 + 5/12. genuine short continuations still advance, after unrelated conversation and even under a general label', async () => {
  for (const label of ['continuation', 'general'] as const) {
    const c = conversation();
    const offered = await c.say('I want to book a Video Consultation', newBooking());
    await c.say('Haha nice, how is the weather there today?');
    const slot = String(offered.pending.offeredSlots[0]).match(/(\d{2}:\d{2})/)![1];
    const r = await c.say(slot, label === 'continuation' ? continuation : general());
    assert.equal(r.kind, 'handled', `${label}: owned offered slot ${slot} continues`);
    assert.notEqual(r.pending?.status, 'awaiting_time_selection', `${label}: booking advanced past slot selection`);
    assert.ok(r.pending?.dateTime, `${label}: slot selected`);
  }
  for (const label of ['continuation', 'general'] as const) {
    const c = conversation();
    await c.say('I want to book an appointment', newBooking());
    const r = await c.say('Strategy Session', label === 'continuation' ? continuation : general());
    assert.equal(r.kind, 'handled', `${label}: exact configured service continues`);
    assert.equal(r.pending?.service, 'Strategy Session');
    assert.doesNotMatch(r.replies.join('\n'), SERVICE_PROMPT);
  }
});

test('6/12. explicit booking, cancellation and rescheduling keep deterministic authority; a general label starts no appointment change', async () => {
  for (const script of [newBooking(), general()]) {
    const c = conversation();
    const r = await c.say('I want to book a Strategy Session tomorrow', script);
    assert.equal(r.kind, 'handled', 'explicit booking request reaches the Booking Engine');
    assert.ok(r.pending, 'booking state opened by the explicit request');
  }
  for (const [text, script] of [['I want to cancel my appointment', operation('cancellation')],
    ['Can I reschedule my appointment to Friday?', operation('reschedule')]] as Array<[string, Script]>) {
    const c = conversation();
    const before = mutationCount();
    const r = await c.say(text, script);
    assert.equal(r.kind, 'handled', `operation wording keeps the Booking Engine: ${text}`);
    assert.equal(mutationCount(), before, 'no mutation without the existing confirmations');
  }
  // Wording alone cannot tell "cancel it" from "I may have to cancel later" (six-language cases in cancellation-confirmation-native), so the
  // router's reading decides. A wrong general label must cost nothing: no change starts and the reply may not claim one.
  for (const text of ['I want to cancel my appointment', 'Can I reschedule my appointment to Friday?']) {
    const c = conversation();
    const before = mutationCount();
    const r = await c.say(text, general());
    assert.equal(r.kind, 'continue_conversation', text); assert.deepEqual(r.replies, []); assert.equal(mutationCount(), before);
  }
});

test('7/12. knowledge question during an active booking: information path, booking preserved', async () => {
  const c = conversation();
  const offered = await c.say('I want to book a Video Consultation', newBooking());
  const r = await c.say('Is there parking near the studio today?', knowledge());
  assert.equal(r.kind, 'information_prepared');
  assert.deepEqual(bookingState(r.pending), bookingState(offered.pending));
});

test('8/12. mixed information and booking request is unaffected by the general guard', async () => {
  const c = conversation();
  const info = 'Is there parking nearby', booking = 'can you book me a Strategy Session tomorrow';
  const r = await c.say(`${info} and ${booking}?`, mixed(info, booking));
  assert.deepEqual(c.stats.lanes, ['mixed']);
  // Baseline 04bb97a outcome, unchanged: booking span ran first (one booking reply), then the information part was prepared.
  assert.equal(r.kind, 'information_prepared');
  assert.equal(r.replies.length, 1);
  assert.equal(r.pending?.status, 'awaiting_time_selection', 'booking span reached the Booking Engine');
});

test('9/11. OFF, shadow, routing unavailable and non-canary conversations keep their baseline behaviour', async () => {
  // Baseline outcomes measured on an export of unchanged production 04bb97a with this same harness (legacy routing admits both
  // to the existing information path; that pre-existing legacy behaviour is out of scope and must not change here).
  const baseline: Record<string, { kind: string; pending: string | null }> = {
    'Hey! How are you doing today?': { kind: 'information_prepared', pending: null },
    'What a lovely Friday morning': { kind: 'information_prepared', pending: null },
  };
  for (const [text, expected] of Object.entries(baseline)) {
    for (const mode of ['off', 'shadow'] as const) {
      configure(runtime(mode, general()).rt);
      const r = await turn(`base-${mode}-${++serial}`, text);
      assert.deepEqual({ kind: r.kind, pending: r.pending?.status ?? null }, expected, `${mode}: ${text}`);
    }
    const down = runtime('owner', () => 'throw');
    configure(down.rt);
    const unavailable = await turn(`base-down-${++serial}`, text);
    assert.equal(down.stats.lanes[0], 'legacy', 'provider failure falls back to legacy');
    assert.deepEqual({ kind: unavailable.kind, pending: unavailable.pending?.status ?? null }, expected, `routing unavailable keeps baseline: ${text}`);
    const other = runtime('owner', general());
    configure(other.rt);
    const nonCanary = await turn(`base-other-${++serial}`, text, 'other-conversation');
    assert.equal(other.stats.classify, 0, 'non-owner conversation is not classified');
    assert.deepEqual({ kind: nonCanary.kind, pending: nonCanary.pending?.status ?? null }, expected, `non-canary: ${text}`);
  }
});

test('2/10/11. introduction window: acknowledged durable replies close it; unsent, foreign scope and failures never reopen it', async () => {
  const admission = (businessId = 3, channel = 'messenger') =>
    ({ scope: { businessId, channel, providerAccount: '1206339572553466', conversationId: '676e9a66-2b67-43dd-85f4-da284df9f3a5' } }) as any;
  const runtimeWith = (latest: string | null | Error) => ({ latestAcknowledgedReplyAt: async () => { if (latest instanceof Error) throw latest; return latest; } }) as any;
  const at = Date.parse('2026-12-08T22:55:20Z');
  const window = (native: any, businessId = '3', platform = 'messenger') => b.durableConversationIntroWindow(native, businessId, platform, at);
  // Test 18: SENT durable replies at 22:31, 22:45, 22:53 -> no repeated introduction at 22:55.
  assert.equal(await window({ runtime: runtimeWith('2026-12-08T22:53:39Z'), admission: admission(), failed: false }), false);
  // First contact in this durable scope (no acknowledged reply; the store returns only SENT rows) -> introduction allowed.
  assert.equal(await window({ runtime: runtimeWith(null), admission: admission(), failed: false }), true);
  // Existing 24 h introduction-window policy preserved.
  assert.equal(await window({ runtime: runtimeWith('2026-12-07T22:55:19Z'), admission: admission(), failed: false }), true);
  assert.equal(await window({ runtime: runtimeWith('2026-12-07T22:55:21Z'), admission: admission(), failed: false }), false);
  // No durable admission (legacy/non-native turn, or admission unavailable) -> legacy chat_history decision stands unchanged.
  assert.equal(await window(undefined), true);
  assert.equal(await window({ runtime: null, admission: null, failed: true }), true);
  // Tenant / channel mismatch and storage failure fail closed (no repeated introduction).
  assert.equal(await window({ runtime: runtimeWith(null), admission: admission(88), failed: false }), false);
  assert.equal(await window({ runtime: runtimeWith(null), admission: admission(3, 'telegram'), failed: false }), false);
  assert.equal(await window({ runtime: runtimeWith(new Error('db')), admission: admission(), failed: false }), false);
  assert.equal(b.conversationIntroWindow(null, at), true, 'legacy first-contact policy unchanged');
});

test('no network and no mutation across the suite', () => {
  assert.equal(network, 0);
  assert.equal(mutations.cancel + mutations.update + mutations.record, 0);
});
