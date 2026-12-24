/**
 * Regression for the Telegram conversation of 2026-12-21: a service named in another language, a natural "yes" that also remarks on the
 * available times, a repeated weekday, and booking replies that were always the deterministic fallback. Real native adapters and the shared
 * booking engine; the routing and conversation providers are SCRIPTED, so this proves orchestration and authority, not model quality.
 * No network, no paid call.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { incidentConfig, incidentFlags, incidentInbound, incidentSession, interceptedIncidentSend } from '../../tests/helpers/p0-incident-knowledge';
import { configureCanonicalMessageSpend } from './knowledge-model-policy';
import { BOOKING_REPLY_MONEY, bookingReplyBody, bookingReplyPilotSelected, createManagedBookingReplyGenerator } from './understanding/conversation/managed-booking';
import { validateConfiguredSemantic } from './configured-service-semantics';
import { configureDurablePublicationScope } from '../p2/durable-publication-scope';
import { readableBookingDate } from './booking-date-presentation';
import { createAccountedRoutingClassifier } from './understanding/routing/money';
import { readSemanticRoutingConfig, SemanticRoutingRuntime } from './understanding/routing/runtime';

incidentFlags();
Object.assign(process.env, { ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true', P2_CONVERSATION_KEY_SECRET: 'synthetic-only-continuity-key' });
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

type Channel = 'telegram' | 'whatsapp' | 'messenger' | 'instagram';
const ACCOUNT: Record<Channel, string> = { telegram: '123456', whatsapp: '10001', messenger: '40001', instagram: '30001' };
const RECIPIENT = '46700000001', CONVERSATION = '4a42ea3a-12f0-4145-822a-6a996cb80c45';
const SERVICES = [
  { id: 'svc-tiktok', name: 'video for tiktok', active: true, durationMinutes: 15 },
  { id: 'svc-consultation', name: 'Video Consultation', active: true, durationMinutes: 30 },
  { id: 'svc-paused', name: 'Portrait', active: false, durationMinutes: 30 },
];
// Two days ahead, every day open: the test does not depend on the weekday it runs on.
const target = new Date(Date.now() + 2 * 86_400_000);
const DATE = target.toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' });
const weekday = (language: string) => target.toLocaleDateString(language, { weekday: 'long', timeZone: 'Europe/Stockholm' });
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

type Reading = { intent: string; mention?: string; selection?: { status: string; pick: string[] }; affirmed?: boolean; affirmative?: boolean; secondary?: string[];
  /** A question about the booking in progress: which offered service the scripted model picks. */
  duration?: { mention: string; pick: 'booking' | 'unknown' | string } };
type Lang = { service: string; ask: (d: string) => string; pick: string; accept: string; again: (d: string) => string };
const L: Record<string, Lang> = {
  en: { service: 'video advice session', ask: d => `I would like to book a video advice session on ${d} after 15:00`, pick: '15:30 works for me',
    accept: 'Yes, please book it. Great that you have available times at that hour.', again: d => `I want that same 15:30 on ${d}. Please book it.` },
  sv: { service: 'videorådgivning', ask: d => `Jag vill boka videorådgivning på ${d} efter 15:00`, pick: '15:30 passar mig',
    accept: 'Ja, boka den tack. Så bra att ni har lediga tider då.', again: d => `Samma tid 15:30 på ${d}, tack.` },
  de: { service: 'Videoberatung', ask: d => `Ich möchte eine Videoberatung am ${d} nach 15:00 buchen`, pick: '15:30 passt mir',
    accept: 'Ja, bitte buchen. Schön, dass Sie da freie Termine haben.', again: d => `Dieselbe Uhrzeit, 15:30 am ${d}, bitte.` },
  es: { service: 'asesoría por vídeo', ask: d => `Quiero reservar una asesoría por vídeo el ${d} después de las 15:00`, pick: 'Las 15:30 me va bien',
    accept: 'Sí, por favor. Genial tener horarios disponibles a esa hora.', again: d => `Quiero esa misma hora, 15:30, el ${d}. Por favor, resérvala.` },
  fa: { service: 'مشاوره ویدیویی', ask: d => `سلام، برای ${d} بعد از ساعت 15:00 مشاوره ویدیویی می خوام رزرو کنم`, pick: 'ساعت 15:30 برام مناسبه',
    accept: 'بله, لطفاً رزرو کن. خیلی خوب شد که برای اون ساعت وقت خالی دارید.', again: d => `من همون ساعت 15:30 ${d} رو می خوام. لطفاً همون رو رزرو کن.` },
  ar: { service: 'استشارة بالفيديو', ask: d => `أريد حجز استشارة بالفيديو يوم ${d} بعد الساعة 15:00`, pick: 'الساعة 15:30 تناسبني',
    accept: 'نعم، من فضلك. رائع وجود المواعيد المتاحة في ذلك الوقت.', again: d => `نفس الساعة 15:30 يوم ${d} من فضلك. احجزه.` },
};
let serial = 0;

/** Like the live model: without host state about the booking, "this session" is an unknown service. */
const selectionFor = (wire: any, pick: string) => {
  const ref = pick === 'booking' ? wire.bookingServiceRef : wire.services?.find((s: any) => s.labels[0] === pick)?.ref;
  return ref ? { status: 'selected', refs: [ref] } : { status: 'unknown', refs: [] };
};

async function harness(t: TestContext, channel: Channel, language: string, options: { managed?: boolean; pilot?: string; pilotList?: string; services?: any[]; hours?: [string, string];
  /** The owner settings that are live today: questions are answered by the grounded engine and never start a booking step. */
  grounded?: boolean } = {}) {
  const businessId = incidentConfig.id, original = { ...incidentConfig };
  Object.assign(incidentConfig, { language, services: options.services ?? SERVICES, defaultBookingService: undefined,
    workingHours: Object.fromEntries(DAYS.map(d => [d, [{ start: options.hours?.[0] ?? '09:00', end: options.hours?.[1] ?? '17:00' }]])) });
  const env: Record<string, string | undefined> = {
    ODINLINK_SEMANTIC_SERVICE_SELECTION_OWNER_CONVERSATION: `${businessId}:${channel}:${CONVERSATION}`,
    ODINLINK_BOOKING_REPLY_PILOT_OWNER_CONVERSATION: options.pilotList ?? (options.managed ? `${businessId}:${channel}:${options.pilot ?? CONVERSATION}` : undefined),
    ODINLINK_META_OWNER_CANARY_CONVERSATIONS: channel === 'telegram' || channel === 'instagram' ? undefined
      : `${businessId}:${channel}:${ACCOUNT[channel]}:${RECIPIENT}:${CONVERSATION}`,
    ...(options.grounded ? { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: `${businessId}:${channel}:${CONVERSATION}`,
      ODINLINK_GROUNDED_DRAFT_MIXED: '1', ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
      ODINLINK_KNOWLEDGE_INVENTORY_I1_OWNER_CONVERSATION: `${businessId}:${channel}:${CONVERSATION}`,
      ODINLINK_KNOWLEDGE_INVENTORY_I2_OWNER_CONVERSATION: `${businessId}:${channel}:${CONVERSATION}`,
      ...(channel === 'whatsapp' ? { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
        ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(businessId), ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${businessId}:${channel}:${RECIPIENT}`,
        ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(businessId),
        ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `${businessId}:${channel}:${CONVERSATION}` } : {}) } : {}) };
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const apply = (values: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  apply(env);
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  if (options.grounded) configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: id => id === businessId });
  boundary.reset();
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null); if (options.grounded) configureDurablePublicationScope(); apply(prior); Object.assign(incidentConfig, original); });

  const state = { reading: { intent: 'general_conversation' } as Reading, sends: [] as string[], presentations: [] as any[], observations: [] as any[],
    routingCalls: 0, money: [] as string[], pilot: [] as any[], incomplete: false, bodies: [] as any[], routingInputs: [] as any[], routingInstructions: '', attached: [] as any[], unmanaged: 0, mutations: 0, denyConversation: false,
    reply: undefined as undefined | ((facts: any) => string) };
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    if (/sendMessage|\/messages/u.test(String(input))) { const text = interceptedIncidentSend(input, init); if (text) state.sends.push(text); }
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(RECIPIENT) } }, message_id: 'm', recipient_id: RECIPIENT,
      messaging_product: 'whatsapp', contacts: [{ wa_id: RECIPIENT }], messages: [{ id: 'wamid.x' }] });
  });
  const scope = { businessId, channel, providerAccount: ACCOUNT[channel], conversationId: CONVERSATION };
  const intakeRuntime = {
    admissionEnabled: true, admissionEnabledFor: () => true, options: { controls: () => ({ admission: true }) }, stopped: false, event: () => {},
    bindings: { resolve: async () => ({ binding: { ...scope, account: scope.providerAccount, connectionId: 'fake', recipient: RECIPIENT, mac: 'synthetic' },
      connection: { id: 'fake', businessId, provider: channel, providerAccountId: scope.providerAccount, status: 'connected',
        credential: { accessToken: channel === 'telegram' ? incidentConfig.telegramToken : 'synthetic-only' } } }) },
    beginIntake: async (inbound: any) => {
      const eventId = String(inbound.eventId ?? inbound.order?.eventId ?? inbound.event?.eventId), acceptedAt = Date.now();
      return { run: true, admission: { scope, eventId, order: inbound.order, intakeOwner: 'offline-owner', result: { mayAttach: true, disposition: 'ACCEPTED',
        acceptance: { identity: { turnId: `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`, eventId, sequence: serial, acceptedAt, expiresAt: acceptedAt + 75_000 } } } } };
    },
    intakeStatus: async () => ({ state: 'ROUTING', owner: 'offline-owner' }), finishIntake: async () => ({ state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' }),
    history: async (_: unknown, history: unknown) => history,
    attach: async (admission: any, input: any) => { state.attached.push({ admission, input }); },
  };
  const authority = (ledger: (c: string) => void) => () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test',
    maximumRequestNanoUsd: 100_000_000, maximumTurnNanoUsd: 900_000_000, transition: async (command: string, payload: any) => {
      ledger(command);
      return command !== 'reserve' ? { settled: true } : payload.quote.stage === 'booking_reply' && state.denyConversation ? { denied: 'budget_exhausted' } : { id: 'hold', reservationKey: payload.quote.reservationKey, maximumNanoUsd: payload.quote.maximumNanoUsd };
    } });
  const answer = (value: unknown) => ({ status: 200, json: { id: 'resp_test', status: 'completed', usage: { input_tokens: 300, output_tokens: 90, input_tokens_details: { cached_tokens: 0 } },
    output: [{ content: [{ type: 'output_text', text: JSON.stringify(value) }] }] } });
  const forbidden = async () => { state.mutations++; throw new Error('no mutation'); };
  boundary.configure({
    nativeKnowledgeRuntime: channel === 'instagram' ? undefined : intakeRuntime,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(businessId),
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${businessId}:${channel}:${RECIPIENT}` }),
      observe: (event: any) => state.observations.push(event),
      classifier: createAccountedRoutingClassifier({ authority: authority(() => {}) as any, transport: async (body: any) => {
        state.routingCalls++;
        const wire = JSON.parse(body.input), mixed = String(body.text.format.name).includes('mixed') ? { requirements: [] } : {}, { message, services } = wire, r = state.reading;
        state.routingInputs.push(wire); state.routingInstructions = String(body.instructions);
        const refs = (r.selection?.pick ?? []).map(name => services?.find((s: any) => s.labels[0] === name)?.ref).filter(Boolean);
        return answer({ primaryIntent: r.intent, secondaryIntents: r.secondary ?? [], confidence: 0.97, requestsMutation: r.intent === 'new_booking' || r.intent === 'confirmation',
          asksInformation: !!r.duration, confirmation: r.duration ? 'rejected' : r.affirmed ? 'affirmed' : 'none', continuesActiveBooking: r.intent === 'booking_continuation', language, resolvedQuestion: message,
          referencesResolved: false, languageSwitch: false, clarificationCandidates: [], mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
          bookingRequest: { serviceMention: r.mention ?? '', affirmative: r.affirmative ?? r.intent === 'new_booking' }, evidence: [r.intent, ...r.secondary ?? []].map(intent => ({ quote: message, intent })),
          // Exactly what a booking turn carries: no attribute, no informational service mention.
          informationRequest: r.duration ? { serviceMention: r.duration.mention, attributes: ['duration'], otherNeeds: false, premise: null, ...mixed,
            serviceSelection: selectionFor(wire, r.duration.pick) } : { serviceMention: '', attributes: [], otherNeeds: false, premise: null, ...mixed,
            ...(services ? { serviceSelection: r.selection ? { status: r.selection.status, refs } : { status: 'none', refs: [] } } : {}) } });
      } } as any),
    }),
    bookingReplyGenerator: createManagedBookingReplyGenerator({ authority: authority(c => state.money.push(c)) as any, transport: async (body: any) => {
      state.money.push('dispatch'); state.bodies.push(body);
      const facts = JSON.parse(body.input).FACTS;
      if (state.incomplete) return { status: 200, json: { ...answer({}).json, status: 'incomplete' } } as any;
      return answer({ reply: state.reply?.(facts) ?? 'unscripted' }) as any;
    } }),
    bookingReplyPilotDiagnostic: (event: any) => state.pilot.push(event),
    bookingPresentationDiagnostic: (event: any) => state.presentations.push(event),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {}, incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [], aiGenerate: async () => { state.unmanaged++; return { text: 'unmanaged', functionCalls: [] }; },
    calendarAdapter: { getCalendarId: () => 'cal', getEvents: async () => [], checkSlots: async () => ({ available_slots_string: '' }), insertAppointment: forbidden, cancelAppointment: forbidden },
    recordAppointment: forbidden,
  } as any);
  const session = incidentSession(boundary, channel, RECIPIENT);
  const say = async (text: string, reading: Reading) => {
    state.reading = reading; state.sends.length = 0; state.presentations.length = 0; state.observations.length = 0; state.money.length = 0; state.pilot.length = 0;
    await incidentInbound(boundary, channel, text, RECIPIENT);
    return { pending: boundary.pendingStateSnapshot(session) as any, reply: state.sends.join('\n'), presentation: state.presentations.at(-1), money: [...state.money] };
  };
  return { state, say };
}
const SELECTED = (l: Lang): Reading => ({ intent: 'new_booking', mention: l.service, selection: { status: 'selected', pick: ['Video Consultation'] } });
const localStart = (value: unknown) => new Date(String(value)).toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm' }).slice(0, 16);

for (const channel of ['telegram', 'whatsapp', 'messenger'] as const) for (const [language, l] of Object.entries(L)) {
  test(`${channel}/${language}: translated service, natural yes and repeated weekday keep one service and one slot`, async t => {
    const h = await harness(t, channel, language), day = weekday(language);
    const asked = await h.say(l.ask(day), SELECTED(l));
    assert.equal(h.state.observations[0]?.serviceSelection?.status, 'selected', 'the selection of a booking turn is reported');
    assert.equal(asked.pending?.service, 'Video Consultation', asked.reply);
    assert.equal(asked.pending?.status, 'awaiting_time_selection', asked.reply);
    const picked = await h.say(l.pick, { intent: 'booking_continuation' });
    assert.equal(localStart(picked.pending?.dateTime), `${DATE} 15:30`, picked.reply);
    assert.equal(picked.pending?.status, 'awaiting_confirmation');

    // The repeated weekday names one day, never a range, and the slot shown is the slot held.
    const again = await h.say(l.again(day), { intent: 'booking_continuation' });
    assert.equal(localStart(again.pending?.dateTime), `${DATE} 15:30`, again.reply);
    const constraint = again.pending?.availabilityConstraint;
    if (constraint) assert.equal(constraint.endDate, constraint.startDate, 'one weekday is one day');
    assert.ok((again.pending?.offeredSlots ?? []).every((slot: string) => slot.includes(DATE)), JSON.stringify(again.pending?.offeredSlots));

    const accepted = await h.say(l.accept, { intent: 'confirmation', affirmed: true });
    assert.equal(accepted.pending?.status, 'awaiting_contact', accepted.reply);
    assert.equal(localStart(accepted.pending?.dateTime), `${DATE} 15:30`);
    assert.equal(accepted.presentation?.kind, 'missing_contact', 'the yes is not answered with another availability search');
    assert.equal(h.state.mutations, 0, 'nothing is booked before the contact details');
    assert.equal(h.state.unmanaged, 0);
  });
}

// The live pilot defect: the answer to "which service?" is a continuation turn, and the listed service Sol identified for it was dropped,
// so a service the business offers was refused. The reading's `affirmative` flag is about consent and must not decide this.
const SERVICE_ANSWER: Record<string, [ask: (d: string) => string, answer: (service: string) => string]> = {
  en: [d => `Hi, what times are available on ${d}?`, s => `For ${s}, preferably in the afternoon`],
  sv: [d => `Hej, vilka tider är lediga på ${d}?`, s => `För ${s}, helst på eftermiddagen`],
  de: [d => `Hallo, welche Zeiten sind am ${d} frei?`, s => `Für ${s}, am liebsten nachmittags`],
  es: [d => `Hola, ¿qué horas hay disponibles el ${d}?`, s => `Para ${s}, preferiblemente por la tarde`],
  fa: [d => `سلام، برای ${d} چه وقت‌های خالی دارید؟`, s => `برای ${s} می‌خوام، ترجیحاً بعدازظهر`],
  ar: [d => `مرحبا، ما المواعيد المتاحة يوم ${d}؟`, s => `من أجل ${s}، ويفضل بعد الظهر`],
};
for (const channel of ['telegram', 'whatsapp'] as const) for (const [language, l] of Object.entries(L)) for (const affirmative of [true, false]) {
  test(`${channel}/${language}: the service named in answer to "which service?" is kept (affirmative=${affirmative})`, async t => {
    const h = await harness(t, channel, language), [ask, answer] = SERVICE_ANSWER[language];
    const asked = await h.say(ask(weekday(language)), { intent: 'availability' });
    assert.equal(asked.pending?.status, 'awaiting_service', asked.reply);
    const r = await h.say(answer(l.service), { ...SELECTED(l), intent: 'booking_continuation', affirmative });
    assert.equal(r.pending?.service, 'Video Consultation', r.reply);
    assert.equal(r.pending?.status, 'awaiting_time_selection', r.reply);
    const times = (r.pending?.ownedOfferedSlots ?? []).map((slot: any) => localStart(slot.start));
    assert.ok(times.length > 0 && times.every((time: string) => time.startsWith(DATE) && time.slice(11) >= '12:00'), times.join());
    assert.equal(h.state.mutations, 0);
  });
}
for (const [name, text, mention, selection, service, kind] of [
  ['an unlisted service is never guessed', 'For a haircut, please', 'haircut', { status: 'unknown', pick: [] }, 'Bokning', 'missing_service'],
  ['two possible services are asked about', 'For a video advice session or a clip', 'video advice session or a clip',
    { status: 'ambiguous', pick: ['Video Consultation', 'video for tiktok'] }, 'Bokning', 'ambiguous_service'],
  ['an exactly named service wins over a different selection', 'For video for tiktok, please', 'video for tiktok',
    { status: 'selected', pick: ['Video Consultation'] }, 'video for tiktok', 'availability'],
] as const) {
  test(`answer to "which service?": ${name}`, async t => {
    const h = await harness(t, 'telegram', 'en');
    await h.say(SERVICE_ANSWER.en[0](weekday('en')), { intent: 'availability' });
    const r = await h.say(text, { intent: 'booking_continuation', mention, selection: { status: selection.status, pick: [...selection.pick] } });
    assert.equal(r.pending?.service, service, r.reply);
    assert.equal(r.presentation?.kind, kind, r.reply);
    assert.equal(h.state.mutations, 0);
  });
}

// The live pilot defect: "Tuesday next week", asked midweek, was searched one week late. Every weekday, so the run day does not matter.
const NEXT_WEEK_DAY: Record<string, (d: string) => string> = { en: d => `${d} next week`, sv: d => `${d} nästa vecka`, de: d => `${d} nächste Woche`,
  es: d => `${d} de la próxima semana`, fa: d => `${d}ٔ هفتهٔ آینده`, ar: d => `${d} الأسبوع القادم` };
for (const channel of ['telegram', 'whatsapp'] as const) for (const [language, l] of Object.entries(L)) {
  test(`${channel}/${language}: a weekday next week is searched in the next calendar week`, async t => {
    const today = new Date(`${new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' })}T12:00:00Z`);
    for (let index = 0; index < 7; index++) {
      const day = new Date(today.getTime() + (8 - (today.getUTCDay() || 7) + index) * 86_400_000), expected = day.toISOString().slice(0, 10);
      const h = await harness(t, channel, language);
      const asked = await h.say(l.ask(NEXT_WEEK_DAY[language](day.toLocaleDateString(language, { weekday: 'long', timeZone: 'UTC' }))), SELECTED(l));
      assert.equal(asked.pending?.status, 'awaiting_time_selection', asked.reply);
      const offered: string[] = asked.pending?.offeredSlots ?? [];
      assert.ok(offered.length && offered.every(slot => slot.includes(expected)), `${expected}: ${JSON.stringify(offered)}`);
      assert.equal(h.state.mutations, 0);
      t.mock.restoreAll();
    }
  });
}

// Instagram has no owner rollout (closed at native intake), so its real adapter runs without an offered inventory; same shared engine.
// The live pilot conversation of 2026-12-23, message by message: ask for times, name the service, pick a time, then withhold the booking and
// ask how long "this session" takes. The service was named two customer turns earlier, so only the booking itself says which one is meant.
const HOLD: Record<string, { pick: string; question: string; mention: string; bare: string; other: string; unlisted: string }> = {
  en: { pick: '15:30 works for me', question: "Don't book it yet, first tell me how long this session takes?", mention: 'this session',
    bare: "Don't book it yet, how long does it take?", other: "Don't book it yet, how long does video for tiktok take?", unlisted: "Don't book it yet, how long does a massage take?" },
  sv: { pick: '15:30 passar mig', question: 'Boka inte än, säg först hur lång tid mötet tar?', mention: 'mötet',
    bare: 'Boka inte än, hur lång tid tar det?', other: 'Boka inte än, hur lång tid tar video for tiktok?', unlisted: 'Boka inte än, hur lång tid tar en massage?' },
  de: { pick: '15:30 passt mir', question: 'Bitte noch nicht buchen, wie lange dauert diese Sitzung?', mention: 'diese Sitzung',
    bare: 'Bitte noch nicht buchen, wie lange dauert es?', other: 'Bitte noch nicht buchen, wie lange dauert video for tiktok?', unlisted: 'Bitte noch nicht buchen, wie lange dauert eine Massage?' },
  es: { pick: 'A las 15:30 me va bien', question: 'No lo reserves todavía, primero dime cuánto dura esta sesión.', mention: 'esta sesión',
    bare: 'No lo reserves todavía, ¿cuánto dura?', other: 'No lo reserves todavía, ¿cuánto dura video for tiktok?', unlisted: 'No lo reserves todavía, ¿cuánto dura un masaje?' },
  fa: { pick: 'ساعت 15:30 خوبه', question: 'فعلاً رزرو نکن، اول بگو این جلسه چقدر طول می‌کشه؟', mention: 'این جلسه',
    bare: 'فعلاً رزرو نکن، چقدر طول می‌کشه؟', other: 'فعلاً رزرو نکن، video for tiktok چقدر طول می‌کشه؟', unlisted: 'فعلاً رزرو نکن، ماساژ چقدر طول می‌کشه؟' },
  ar: { pick: 'الساعة 15:30 تناسبني', question: 'لا تحجز الآن، أخبرني أولاً كم تستغرق هذه الجلسة؟', mention: 'هذه الجلسة',
    bare: 'لا تحجز الآن، كم تستغرق؟', other: 'لا تحجز الآن، كم يستغرق video for tiktok؟', unlisted: 'لا تحجز الآن، كم يستغرق المساج؟' },
};
const HELD = { intent: 'knowledge_interruption', secondary: ['confirmation'] };
async function heldBooking(t: TestContext, channel: Channel, language: string) {
  const h = await harness(t, channel, language, { grounded: true }), [ask, answer] = SERVICE_ANSWER[language], l = L[language];
  await h.say(ask(weekday(language)), { intent: 'availability' });
  assert.equal(h.state.routingInputs.at(-1).bookingServiceRef, undefined, 'no service is known yet');
  await h.say(answer(l.service), { intent: 'booking_continuation', mention: l.service, selection: { status: 'selected', pick: ['Video Consultation'] } });
  const picked = await h.say(HOLD[language].pick, { intent: 'booking_continuation' });
  assert.equal(picked.pending?.status, 'awaiting_confirmation', picked.reply);
  assert.equal(localStart(picked.pending?.dateTime), `${DATE} 15:30`);
  const ask2 = async (text: string, duration: NonNullable<Reading['duration']>) => {
    h.state.attached.length = 0;
    const r = await h.say(text, { ...HELD, duration });
    assert.equal(r.pending?.status, 'awaiting_confirmation', r.reply);
    assert.equal(r.pending?.dateTime, picked.pending?.dateTime, 'the chosen time is kept');
    assert.equal(h.state.mutations + h.state.unmanaged, 0);
    return { ...r, lane: h.state.observations[0]?.lane, semantic: h.state.attached[0]?.input.semantic, attached: h.state.attached.length };
  };
  return { h, ask: ask2 };
}
const checkContract = (h: any, services: any[] = SERVICES) => {
  const { admission, input } = h.state.attached[0];
  return validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, { businessId: admission.scope.businessId, channel: admission.scope.channel,
    account: admission.scope.providerAccount, conversationId: admission.scope.conversationId, eventId: admission.eventId }, input, input.semantic, services);
};
for (const channel of ['telegram', 'whatsapp'] as const) for (const language of Object.keys(L)) {
  const q = HOLD[language];
  test(`${channel}/${language}: "how long is this session?" means the booking in progress, whole conversation`, async t => {
    const { h, ask } = await heldBooking(t, channel, language);
    const r = await ask(q.question, { mention: q.mention, pick: 'booking' });
    const wire = h.state.routingInputs.at(-1);
    assert.equal(wire.services.find((s: any) => s.ref === wire.bookingServiceRef)?.labels[0], 'Video Consultation');
    assert.ok(!JSON.stringify(wire).includes('svc-consultation'), 'stable ids never reach the provider');
    assert.match(h.state.routingInstructions, /bookingServiceRef/u);
    assert.equal(r.lane, 'knowledge');
    assert.equal(r.reply, '', 'no "which service?" question');
    assert.equal(r.semantic?.serviceId, 'svc-consultation');
    const checked = checkContract(h);
    assert.ok(checked.ok && checked.request.booking === true, JSON.stringify(checked));
    assert.equal(checkContract(h, SERVICES.map(s => s.id === 'svc-consultation' ? { ...s, durationMinutes: 45 } : s)).ok, false, 'a changed duration is never answered from this contract');
    const { selection, ...rest } = h.state.attached[0].input.semantic;
    h.state.attached[0].input = { ...h.state.attached[0].input, semantic: { ...rest, selection: { v: selection.v, inventory: selection.inventory } } };
    assert.equal(checkContract(h).ok, false, 'the booking mark is sealed');
  });
  test(`${channel}/${language}: no reference word, another service, or an unlisted one`, async t => {
    const { h, ask } = await heldBooking(t, channel, language);
    // The model may quote the service wording from an older turn: the booking, not the transcript, proves the identity.
    const bare = await ask(q.bare, { mention: L[language].service, pick: 'booking' });
    assert.equal(bare.semantic?.serviceId, 'svc-consultation');
    assert.ok(checkContract(h).ok);
    const other = await ask(q.other, { mention: 'video for tiktok', pick: 'video for tiktok' });
    assert.equal(other.semantic?.serviceId, 'svc-tiktok');
    assert.equal(other.semantic?.selection?.booking, undefined);
    const wrong = await ask(q.other, { mention: 'video for tiktok', pick: 'booking' });
    assert.equal(wrong.semantic, undefined, 'the booking never overrides a service the customer names');
    const unlisted = await ask(q.unlisted, { mention: 'massage', pick: 'unknown' });
    assert.equal(unlisted.semantic, undefined, 'an unlisted service is never answered as the booked one');
  });
}

for (const [language, l] of Object.entries(L)) test(`instagram/${language}: natural yes keeps the selected slot`, async t => {
  const h = await harness(t, 'instagram', language);
  const asked = await h.say(l.ask(weekday(language)).replace(l.service, 'Video Consultation'), { intent: 'new_booking', mention: 'Video Consultation' });
  assert.equal(asked.pending?.service, 'Video Consultation', asked.reply);
  await h.say(l.pick, { intent: 'booking_continuation' });
  const accepted = await h.say(l.accept, { intent: 'confirmation', affirmed: true });
  assert.equal(accepted.pending?.status, 'awaiting_contact', accepted.reply);
  assert.equal(localStart(accepted.pending?.dateTime), `${DATE} 15:30`);
});

test('fa: every fused weekday name is one day, not that day until Saturday', async t => {
  for (let ahead = 1; ahead <= 6; ahead++) {
    const day = new Date(Date.now() + ahead * 86_400_000), iso = day.toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' });
    const name = day.toLocaleDateString('fa', { weekday: 'long', timeZone: 'Europe/Stockholm' }).replace(/[\u200c\s]/gu, '');
    const h = await harness(t, 'telegram', 'fa');
    const r = await h.say(`مشاوره ویدیویی ${name} رو می خوام ساعت 15:30`, SELECTED(L.fa));
    assert.deepEqual([r.pending?.availabilityConstraint?.startDate, r.pending?.availabilityConstraint?.endDate], [iso, iso], name);
    t.mock.restoreAll();
  }
});

test('fa/ar: a real weekday range stays a range', async t => {
  for (const [language, text] of [['fa', 'مشاوره ویدیویی دوشنبه تا چهارشنبه'], ['fa', 'مشاوره ویدیویی دوشنبه و سه شنبه'], ['ar', 'استشارة بالفيديو الاثنين والثلاثاء']] as const) {
    const h = await harness(t, 'telegram', language);
    const r = await h.say(text, SELECTED(L[language]));
    const c = r.pending?.availabilityConstraint;
    assert.ok(c && c.endDate > c.startDate, `${text}: ${JSON.stringify(c)}`);
    t.mock.restoreAll();
  }
});

async function selectedSlot(t: TestContext, language: string, options: Parameters<typeof harness>[3] = {}, channel: Channel = 'telegram') {
  const h = await harness(t, channel, language, options), l = L[language];
  // Instagram has no semantic service selection yet, so there the service is named as it is listed.
  await h.say((channel === 'instagram' ? SPOKEN[language].ask(weekday(language)) : l.ask(weekday(language))), channel === 'instagram' ? BOOK : SELECTED(l));
  await h.say(l.pick, { intent: 'booking_continuation' });
  return h;
}

// Without any semantic affirmation (routing says only "continuation"), the customer's own words still decide.
for (const [language, l] of Object.entries(L)) test(`${language}: a remark after a deterministic yes keeps the slot without a semantic signal`, async t => {
  const h = await selectedSlot(t, language);
  const r = await h.say(l.accept, { intent: 'booking_continuation' });
  assert.equal(r.pending?.status, 'awaiting_contact', r.reply);
  assert.equal(localStart(r.pending?.dateTime), `${DATE} 15:30`);
});

const SEARCHES: Record<string, string> = {
  en: 'Yes. But show me other available times first.', sv: 'Ja. Men visa andra lediga tider först.', de: 'Ja. Aber zeigen Sie mir zuerst freie Termine.',
  es: 'Sí. Pero ¿qué horarios disponibles hay?', fa: 'بله. ولی اول وقت های خالی دیگه رو نشان بده؟', ar: 'نعم. لكن ما المواعيد المتاحة الأخرى؟',
};
for (const [language, text] of Object.entries(SEARCHES)) test(`${language}: a yes followed by a request for available times is still a search`, async t => {
  const h = await selectedSlot(t, language);
  const r = await h.say(text, { intent: 'booking_continuation' });
  assert.notEqual(r.pending?.status, 'awaiting_contact', r.reply);
  assert.equal(h.state.mutations, 0);
});

test('a semantic yes never overrides a different date or time', async t => {
  const h = await selectedSlot(t, 'en');
  const r = await h.say('Yes, book it at 16:00. Great that you have available times.', { intent: 'confirmation', affirmed: true });
  assert.notEqual(r.pending?.status, 'awaiting_contact', r.reply);
});

test('service choice is never guessed: ambiguous asks, unknown and inactive stay unbookable, an exact contrary name wins', async t => {
  // A phrase no lexical table knows, so only the catalog selection can identify the service.
  const day = weekday('fa'), l = { ...L.fa, service: 'گفتگوی تصویری با کارشناس', ask: (d: string) => `گفتگوی تصویری با کارشناس می خوام، ${d} بعد از ساعت 15:00` };
  const run = async (text: string, reading: Partial<Reading>) => { const h = await harness(t, 'telegram', 'fa');
    const r = await h.say(text, { ...SELECTED(l), ...reading }); t.mock.restoreAll(); return r; };
  const ambiguous = await run(l.ask(day), { selection: { status: 'ambiguous', pick: ['Video Consultation', 'video for tiktok'] } });
  assert.equal(ambiguous.presentation?.kind, 'ambiguous_service');
  assert.ok(ambiguous.reply.includes('Video Consultation') && ambiguous.reply.includes('video for tiktok'), ambiguous.reply);
  const unknown = await run(l.ask(day), { selection: { status: 'unknown', pick: [] } });
  assert.equal(unknown.presentation?.kind, 'unsupported_service', unknown.reply);
  const absent = await run(l.ask(day), { selection: undefined });
  assert.equal(absent.presentation?.kind, 'unsupported_service', absent.reply);
  const known = await run(l.ask(day), {});
  assert.equal(known.pending?.service, 'Video Consultation', known.reply);
  const contrary = await run(`video for tiktok ${day} رزرو می خوام`, { mention: 'video for tiktok' });
  assert.equal(contrary.pending?.service, 'video for tiktok', contrary.reply);
});

const NATURAL = (f: any) => `پس ${f.service} را برای ${f.times[0].day} ساعت ${f.times[0].times[0]} کنار گذاشتم؛ آیا این زمان را تأیید می‌کنید تا رزرو را ادامه بدهم؟`;
for (const channel of ['telegram', 'whatsapp', 'messenger'] as const) {
  test(`${channel}: in the owner pilot, the booking reply is generated once through the accounted stage`, async t => {
    const h = await harness(t, channel, 'fa', { managed: true }), l = L.fa;
    await h.say(l.ask(weekday('fa')), SELECTED(l));
    h.state.reply = NATURAL;
    const r = await h.say(l.pick, { intent: 'booking_continuation' });
    assert.deepEqual([r.presentation?.kind, r.presentation?.source, r.presentation?.validationReason], ['confirm_slot', 'openai', undefined], JSON.stringify(r.presentation));
    assert.ok(r.reply.includes('کنار گذاشتم') && r.reply.includes(`${readableBookingDate(DATE, 'fa')} ساعت 15:30`) && !r.reply.includes(DATE), r.reply);
    assert.deepEqual(r.money, ['reserve', 'dispatch', 'settle'], 'one accounted dispatch');
    assert.equal(h.state.unmanaged, 0);
    const body = h.state.bodies.at(-1);
    assert.equal('tools' in body, false);
    assert.deepEqual([body.model, body.reasoning, body.max_output_tokens], ['gpt-5.6-luna', { effort: 'none' }, 150]);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= BOOKING_REPLY_MONEY.maxBodyBytes);
    const [m] = h.state.pilot;
    assert.equal(h.state.pilot.length, 1);
    assert.deepEqual([m.source, m.fallbackReason, m.dispatched, m.inputTokens, m.outputTokens, m.costUsd], ['openai', null, true, 300, 90, (300 * 200 + 90 * 1200) / 1e9]);
    assert.ok(Number.isSafeInteger(m.latencyMs) && m.latencyMs >= 0);
    assert.ok(!JSON.stringify(m).includes(RECIPIENT) && !JSON.stringify(m).includes(l.pick), 'content-free');
  });
}

// Readable days, a permission question without the plain verb "book", and a contact request, all the way to the delivered message.
const SPOKEN_REPLY: Record<string, { offer: (f: any, t: string) => string; ask: (f: any) => string; contact: string }> = {
  en: { offer: (f, t) => `Happy to help! For ${f.service} I have ${t}. Which time would you like?`, ask: f => `Great, ${f.service} on ${f.times[0].day} at ${f.times[0].times[0]} it is. May I reserve that for you?`, contact: 'Lovely! Could you provide your name and phone number?' },
  sv: { offer: (f, t) => `Vad roligt! För ${f.service} har jag ${t}. Vilken tid vill du ha?`, ask: f => `Då blir det ${f.service} ${f.times[0].day} kl. ${f.times[0].times[0]}. Ska jag reservera den åt dig?`, contact: 'Toppen! Vad heter du, och vilket nummer når jag dig på?' },
  de: { offer: (f, t) => `Sehr gern! Für ${f.service} habe ich ${t}. Welche Zeit möchten Sie?`, ask: f => `Prima, ${f.service} am ${f.times[0].day} um ${f.times[0].times[0]} Uhr. Darf ich den Termin für Sie reservieren?`, contact: 'Wunderbar! Wie heißen Sie, und unter welcher Nummer erreiche ich Sie?' },
  es: { offer: (f, t) => `¡Claro! Para ${f.service} tengo ${t}. ¿Qué hora prefieres?`, ask: f => `Perfecto, entonces te quedarías con el servicio ${f.service} el ${f.times[0].day} a las ${f.times[0].times[0]}. ¿Te la agendo?`, contact: '¡Genial! ¿Cómo te llamas y cuál es tu número de teléfono?' },
  fa: { offer: (f, t) => `حتماً! برای ${f.service} ${t} خالی دارم. کدام ساعت را می‌خواهید؟`, ask: f => `عالیه، ${f.service} برای ${f.times[0].day} ساعت ${f.times[0].times[0]}. ثبتش کنم؟`, contact: 'عالی! لطفاً اسم و شماره تلفنتان را برایم می‌فرستید؟' },
  ar: { offer: (f, t) => `بكل سرور! لدينا ${f.service} ${t}. أي وقت تريد؟`, ask: f => `رائع، ${f.service} يوم ${f.times[0].day} الساعة ${f.times[0].times[0]}. هل تود حجز هذا الموعد؟`, contact: 'رائع! ما اسمك وما رقم هاتفك؟' },
};
for (const language of Object.keys(L)) test(`telegram/${language}: natural offer, permission question and contact request are delivered as written`, async t => {
  const h = await harness(t, 'telegram', language, { managed: true }), l = L[language], w = SPOKEN_REPLY[language];
  h.state.reply = f => w.offer(f, f.times.map((d: any) => `${d.day}: ${d.times.join(', ')}`).join('; '));
  const offer = await h.say(l.ask(weekday(language)), SELECTED(l));
  assert.deepEqual([offer.presentation?.kind, offer.presentation?.source], ['availability', 'openai'], JSON.stringify([offer.presentation, offer.reply]));
  h.state.reply = w.ask;
  const ask = await h.say(l.pick, { intent: 'booking_continuation' });
  assert.deepEqual([ask.presentation?.kind, ask.presentation?.source], ['confirm_slot', 'openai'], JSON.stringify([ask.presentation, ask.reply]));
  assert.ok(ask.reply.includes(readableBookingDate(DATE, language)) && !ask.reply.includes(DATE), ask.reply);
  assert.equal(localStart(ask.pending?.dateTime), `${DATE} 15:30`);
  h.state.reply = () => w.contact;
  const contact = await h.say(l.accept, { intent: 'confirmation', affirmed: true });
  assert.deepEqual([contact.presentation?.kind, contact.presentation?.source], ['missing_contact', 'openai'], JSON.stringify([contact.presentation, contact.reply]));
  assert.equal(contact.reply, w.contact);
  assert.deepEqual(contact.money, ['reserve', 'dispatch', 'settle'], 'one paid call');
  assert.equal(h.state.mutations, 0);
});

// The production failure of 2026-12-22: a good offer whose own question was not recognized. Real engine and its real localized question.
for (const language of Object.keys(L)) test(`telegram/${language}: an offer and a selection without the required question are completed, not discarded`, async t => {
  const h = await harness(t, 'telegram', language, { managed: true }), l = L[language], w = SPOKEN_REPLY[language];
  const statement = (reply: string) => reply.replace(/[^.!?؟]*[?؟]\s*$/u, '').trim();
  h.state.reply = f => statement(w.offer(f, f.times.map((d: any) => `${d.day}: ${d.times.join(', ')}`).join('; ')));
  const offer = await h.say(l.ask(weekday(language)), SELECTED(l));
  assert.deepEqual([offer.presentation?.kind, offer.presentation?.source, offer.presentation?.questionAppended], ['availability', 'openai', true], JSON.stringify([offer.presentation, offer.reply]));
  assert.equal(offer.reply.match(/[?؟]/gu)?.length, 1, offer.reply);
  assert.deepEqual(offer.money, ['reserve', 'dispatch', 'settle'], 'one paid call');
  h.state.reply = f => statement(w.ask(f));
  const ask = await h.say(l.pick, { intent: 'booking_continuation' });
  assert.deepEqual([ask.presentation?.kind, ask.presentation?.source, ask.presentation?.questionAppended], ['confirm_slot', 'openai', true], JSON.stringify([ask.presentation, ask.reply]));
  assert.equal(localStart(ask.pending?.dateTime), `${DATE} 15:30`);
  assert.equal(h.state.pilot.at(-1).questionAppended, true);
  assert.equal(h.state.mutations, 0);
});

test('generated text that contradicts the facts and the switch being off both keep the verified reply', async t => {
  const h = await harness(t, 'telegram', 'fa', { managed: true }), l = L.fa;
  h.state.reply = f => `${f.service} برای شما رزرو شد.`;
  await h.say(l.ask(weekday('fa')), SELECTED(l));
  const invented = await h.say(l.pick, { intent: 'booking_continuation' });
  assert.deepEqual([invented.presentation.source, invented.presentation.fallbackReason], ['deterministic', 'grounding_or_language_rejected']);
  assert.ok(!invented.reply.includes('رزرو شد'), invented.reply);
  t.mock.restoreAll();

  const off = await harness(t, 'telegram', 'fa');
  const r = await off.say(l.ask(weekday('fa')), SELECTED(l));
  assert.equal(r.presentation.source, 'deterministic');
  assert.deepEqual(r.money, [], 'no additional paid call without the switch');
});

const INCIDENT = 'این هفته خیلی سرم شلوغه, ولی می خوام یه مشاوره ویدیویی داشته باشم. پنجشنبه بعد از ساعت سه بعدازظهر وقت خالی دارید?';
for (const [label, reading] of Object.entries({
  'a longer quoted mention': { intent: 'new_booking', mention: 'یه مشاوره ویدیویی داشته باشم' },
  'an availability question, not affirmative': { intent: 'availability', mention: 'مشاوره ویدیویی', affirmative: false },
  'a new booking with availability': { intent: 'new_booking', secondary: ['availability'], mention: 'مشاوره ویدیویی' },
} as Record<string, Reading>)) test(`incident wording resolves the configured service: ${label}`, async t => {
  const h = await harness(t, 'telegram', 'fa');
  const r = await h.say(INCIDENT, { ...reading, selection: { status: 'selected', pick: ['Video Consultation'] } });
  assert.equal(r.pending?.service, 'Video Consultation', r.reply);
  assert.equal(r.presentation?.kind, 'availability', r.reply);
  assert.equal(h.state.routingCalls, 1, 'the one routing call, nothing more');
});

test('a turn whose budget is refused falls back without dispatching', async t => {
  const h = await harness(t, 'telegram', 'fa', { managed: true }), l = L.fa;
  h.state.denyConversation = true;
  const r = await h.say(l.ask(weekday('fa')), SELECTED(l));
  assert.deepEqual([r.presentation.source, r.presentation.fallbackReason, r.money], ['deterministic', 'managed_stage_money_denied', ['reserve']]);
  assert.ok(r.reply, 'the customer still gets the verified reply');
});

test('another conversation is never in the pilot, and a truncated reply records its cost and falls back', async t => {
  const other = await harness(t, 'telegram', 'fa', { managed: true, pilot: '00000000-0000-4000-8000-000000000000' }), l = L.fa;
  const r = await other.say(l.ask(weekday('fa')), SELECTED(l));
  assert.deepEqual([r.presentation.source, r.money, other.state.pilot], ['deterministic', [], []]);
  t.mock.restoreAll();
  for (const value of ['', '*', 'true', '3', '3:telegram', '3:telegram:b,3:telegram:c', '4:telegram:a', '3:whatsapp:a'])
    assert.equal(bookingReplyPilotSelected({ businessId: 3, channel: 'telegram', conversationId: 'a' }, { ODINLINK_BOOKING_REPLY_PILOT_OWNER_CONVERSATION: value }), false, value);

  const cut = await harness(t, 'telegram', 'fa', { managed: true });
  cut.state.incomplete = true;
  const c = await cut.say(l.ask(weekday('fa')), SELECTED(l));
  assert.deepEqual([c.presentation.source, c.presentation.fallbackReason, c.money], ['deterministic', 'managed_stage_provider_incomplete', ['reserve', 'dispatch', 'settle']]);
  assert.ok(cut.state.pilot[0].costUsd > 0 && c.reply);
});

const pilotListFor = (conversation = CONVERSATION) => (['telegram', 'whatsapp', 'instagram', 'messenger'] as const)
  .map(channel => `${incidentConfig.id}:${channel}:${conversation}`).join(',');

test('the pilot list matches exactly, takes at most four entries and one bad entry selects nobody', () => {
  const selected = (value: string, scope = { businessId: 3, channel: 'telegram', conversationId: 'a' }) =>
    bookingReplyPilotSelected(scope, { ODINLINK_BOOKING_REPLY_PILOT_OWNER_CONVERSATION: value });
  const four = '3:telegram:a,3:whatsapp:b, 3:instagram:c ,3:messenger:d';
  assert.equal(selected('3:telegram:a'), true); assert.equal(selected(' 3:telegram:a '), true);
  for (const [channel, conversationId] of [['telegram', 'a'], ['whatsapp', 'b'], ['instagram', 'c'], ['messenger', 'd']])
    assert.equal(selected(four, { businessId: 3, channel, conversationId }), true, channel);
  // A business, channel or conversation from one entry never combines with another entry.
  for (const scope of [{ businessId: 4, channel: 'telegram', conversationId: 'a' }, { businessId: 3, channel: 'whatsapp', conversationId: 'a' },
    { businessId: 3, channel: 'telegram', conversationId: 'b' }, { businessId: 3, channel: 'telegram', conversationId: 'A' },
    { businessId: 3, channel: 'telegram', conversationId: 'a,3:whatsapp:b' }]) assert.equal(selected(four, scope), false, JSON.stringify(scope));
  for (const bad of [`${four},3:telegram:e`, '3:telegram:a,', ',3:telegram:a', '3:telegram:a,,3:whatsapp:b', '3:telegram:a,3:telegram:a', '3:telegram:a,*',
    '3:telegram:a,3:*:b', '3:telegram:a,3:whatsapp:*', '3:telegram:a,*:whatsapp:b', '3:telegram:a,3:web:b', '3:telegram:a,03:whatsapp:b',
    '3:telegram:a,3:whatsapp', '3:telegram:a;3:whatsapp:b', '3:telegram:a 3:whatsapp:b', '3:telegram:a,3:WhatsApp:b', '3:telegram:a,3:whatsapp:b:c'])
    assert.equal(selected(bad), false, bad);
});

for (const channel of ['telegram', 'whatsapp', 'messenger'] as const) test(`${channel}: one shared list selects this conversation with a single paid call`, async t => {
  const l = L.fa, ask = l.ask(weekday('fa'));
  const listed = await harness(t, channel, 'fa', { pilotList: pilotListFor() });
  assert.deepEqual((await listed.say(ask, SELECTED(l))).money, ['reserve', 'dispatch', 'settle']);
  t.mock.restoreAll();
  for (const pilotList of [pilotListFor('00000000-0000-4000-8000-000000000000'), `${pilotListFor()},${incidentConfig.id}:telegram:extra`]) {
    const refused = await harness(t, channel, 'fa', { pilotList });
    const r = await refused.say(ask, SELECTED(l));
    assert.deepEqual([r.presentation.source, r.money, refused.state.unmanaged], ['deterministic', [], 0], pilotList);
    t.mock.restoreAll();
  }
});

test('instagram: being listed does not open the pilot while the channel has no owner rollout', async t => {
  const h = await harness(t, 'instagram', 'fa', { pilotList: pilotListFor() }), l = L.fa;
  const r = await h.say(l.ask(weekday('fa')).replace(l.service, 'Video Consultation'), { intent: 'new_booking', mention: 'Video Consultation' });
  assert.ok(r.reply); assert.deepEqual([r.money, h.state.pilot], [[], []]);
});

test('the request carries only what the wording needs, and an unfittable list is never paid for', () => {
  const recent = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn-${i} ${'x'.repeat(900)}` }));
  const base = { recent, latestText: 'y'.repeat(1200), repeated: false, previousReply: 'z', toneConfig: { tonePreset: 'warm', emojiUsage: 'light', formality: 'casual' } };
  for (const language of Object.keys(L)) {
    const body = bookingReplyBody({ ...base, facts: { kind: 'confirm_slot', language, service: 'Video Consultation', slots: ['2026-12-24 15:30'], name: 'Private Person', phone: '+46700000009' } }) as any;
    const wire = JSON.stringify(body), input = JSON.parse(body.input);
    assert.ok(!/Private Person|46700000009/u.test(wire), 'no contact details');
    assert.equal(input.conversation.length, 4); assert.ok(input.conversation[0].includes('turn-6'));
    assert.ok(body.instructions.includes({ en: 'English', sv: 'Swedish', de: 'German', es: 'Spanish', fa: 'Persian', ar: 'Arabic' }[language]!));
    assert.ok(/welcoming/u.test(body.instructions) && /informal/u.test(body.instructions), 'business tone');
    assert.ok(Buffer.byteLength(wire) < 4000, String(Buffer.byteLength(wire)));
  }
  const slots = Array.from({ length: 12 }, (_, i) => `2026-12-24 ${String(9 + i).padStart(2, '0')}:00`);
  assert.equal(bookingReplyBody({ ...base, facts: { kind: 'availability', language: 'fa', slots } }), 'reply_exceeds_output_limit');
});

// ---------------------------------------------------------------------------------------------- spoken hours
const SPOKEN: Record<string, { ask: (d: string) => string; answer: string; yes: string; question: RegExp }> = {
  en: { ask: d => `I would like to book a Video Consultation on ${d} after three`, answer: 'In the afternoon', yes: 'Yes', question: /03:00.*15:00/u },
  sv: { ask: d => `Jag vill boka en Video Consultation på ${d} efter tre`, answer: 'På eftermiddagen', yes: 'Ja', question: /03:00 på morgonen eller 15:00/u },
  de: { ask: d => `Ich möchte eine Video Consultation am ${d} nach drei buchen`, answer: 'Nachmittags', yes: 'Ja', question: /03:00 Uhr morgens oder 15:00/u },
  es: { ask: d => `Quiero reservar una Video Consultation el ${d} después de las tres`, answer: 'Por la tarde', yes: 'Sí', question: /03:00 de la mañana o a las 15:00/u },
  fa: { ask: d => `سلام، برای ${d} بعد از ساعت سه وقت خالی برای Video Consultation دارید؟`, answer: 'بعد از ظهر', yes: 'بله', question: /03:00 صبح است یا 15:00/u },
  ar: { ask: d => `أريد حجز Video Consultation يوم ${d} بعد الساعة الثالثة`, answer: 'بعد الظهر', yes: 'نعم', question: /03:00 صباحًا أم 15:00/u },
};
const BOOK: Reading = { intent: 'new_booking', mention: 'Video Consultation', selection: { status: 'selected', pick: ['Video Consultation'] } };
const slotTimes = (pending: any): string[] => (pending?.ownedOfferedSlots ?? []).map((slot: any) => localStart(slot.start));
const afterThree = (pending: any, reply: string) => {
  const times = slotTimes(pending);
  assert.ok(times.length > 0, reply);
  assert.ok(times.every(time => time.startsWith(DATE) && time.slice(11) > '15:00'), JSON.stringify(times));
};

for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) for (const [language, l] of Object.entries(SPOKEN)) {
  test(`${channel}/${language}: "after three" at an office is 15:00 without a question`, async t => {
    const h = await harness(t, channel, language);
    const r = await h.say(l.ask(weekday(language)), BOOK);
    assert.equal(r.pending?.service, 'Video Consultation', r.reply);
    assert.doesNotMatch(r.reply, l.question);
    afterThree(r.pending, r.reply);
  });
  test(`${channel}/${language}: "after three" open around the clock asks, changes nothing, and the answer resumes the request`, async t => {
    const h = await harness(t, channel, language, { hours: ['00:00', '23:30'] });
    const asked = await h.say(l.ask(weekday(language)), BOOK);
    assert.match(asked.reply, l.question);
    assert.equal(asked.pending ?? null, null, 'asking opens no booking');
    assert.deepEqual(asked.money, []);
    const yes = await h.say(l.yes, { intent: 'confirmation', affirmed: true });
    assert.match(yes.reply, l.question, 'yes does not choose');
    assert.equal(yes.pending ?? null, null);
    const paid = h.state.routingCalls;
    const answered = await h.say(l.answer, { intent: 'general_conversation' });
    assert.equal(answered.pending?.service, 'Video Consultation', answered.reply);
    afterThree(answered.pending, answered.reply);
    if (channel === 'messenger') assert.ok(h.state.routingCalls - paid <= 1);
    assert.equal(h.state.mutations + h.state.unmanaged, 0);
  });
}

// The live pilot defect: «حالا» contains the letters of the Arabic word for "no", so an accepted slot was dropped and other times were offered.
// Arabic weekdays and "now" contain them too. A yes that repeats the held time keeps it; a real refusal still releases it.
const ACCEPT_AGAIN: Record<string, Array<(d: string) => string>> = {
  en: [() => 'Yes, now book that same 15:30 for me'], sv: [() => 'Ja, boka nu samma tid 15:30 åt mig'],
  de: [() => 'Ja, buchen Sie mir jetzt dieselbe Uhrzeit, 15:30'], es: [() => 'Sí, ahora resérvame esa misma hora, 15:30'],
  fa: [() => 'بله، حالا همون ساعت ۱۵:۳۰ رو برام رزرو کن', () => 'سلام، بله همون ساعت 15:30 رو رزرو کن'],
  ar: [() => 'نعم، احجز لي الآن الساعة 15:30', d => `نعم، احجز لي يوم ${d} الساعة 15:30`],
};
const REFUSE: Record<string, string[]> = {
  en: ['No, another time please'], sv: ['Nej, en annan tid tack'], de: ['Nein, eine andere Uhrzeit bitte'], es: ['No, otra hora por favor'],
  fa: ['نه، یه وقت دیگه می‌خوام'], ar: ['لا، هذا الوقت لا يناسبني', 'أريد موعدًا آخر من فضلك', 'ليس هذا الموعد من فضلك'],
};
for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) for (const language of Object.keys(L)) {
  for (const [i, accept] of ACCEPT_AGAIN[language].entries()) test(`${channel}/${language}: a yes that repeats the held time keeps it (${i + 1})`, async t => {
    const h = await selectedSlot(t, language, {}, channel);
    const r = await h.say(accept(weekday(language)), { intent: 'confirmation', affirmed: true });
    assert.equal(r.pending?.status, 'awaiting_contact', r.reply);
    assert.equal(localStart(r.pending?.dateTime), `${DATE} 15:30`);
    assert.equal(h.state.mutations, 0, 'nothing is booked before the contact details');
  });
  for (const [i, refuse] of REFUSE[language].entries()) test(`${channel}/${language}: a refusal of the held time releases it (${i + 1})`, async t => {
    const h = await selectedSlot(t, language, {}, channel);
    const r = await h.say(refuse, { intent: 'booking_continuation' });
    assert.notEqual(r.pending?.status, 'awaiting_contact', r.reply);
    assert.equal(r.pending?.dateTime ?? null, null, r.reply);
    assert.ok(slotTimes(r.pending).every(time => time !== `${DATE} 15:30`), 'the refused time is not offered again');
    assert.equal(h.state.mutations, 0);
  });
}

// A yes that carries a condition, a choice, another time or another day is not consent for the held slot.
const NOT_CONSENT: Record<string, string[]> = {
  es: ['Sí, 15:30 o 16:00', 'Sí, pero mejor a las 16:00', 'Si las 15:30 siguen libres, avísame', '¿Sí, a las 15:30?', 'Sí, pero todavía no reserves las 15:30'],
  ar: ['نعم، 15:30 أو 16:00', 'نعم، لكن الأفضل الساعة 16:00', 'نعم، الساعة 15:30؟', 'نعم، لكن لا تحجز الساعة 15:30 بعد'],
};
for (const [language, texts] of Object.entries(NOT_CONSENT)) for (const text of texts) test(`${language}: not consent for the held time: ${text}`, async t => {
  const h = await selectedSlot(t, language);
  const r = await h.say(text, { intent: 'booking_continuation' });
  assert.notEqual(r.pending?.status, 'awaiting_contact', r.reply);
  assert.equal(h.state.mutations, 0);
});
const OTHER_DAY: Record<string, (d: string) => string> = { en: d => `Yes, ${d} at 15:30`, sv: d => `Ja, på ${d} 15:30`, de: d => `Ja, am ${d} um 15:30`,
  es: d => `Sí, el ${d} a las 15:30`, fa: d => `بله، ${d} ساعت 15:30`, ar: d => `نعم، يوم ${d} الساعة 15:30` };
for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) for (const [language, text] of Object.entries(OTHER_DAY)) {
  test(`${channel}/${language}: a yes for the same clock on another day is not consent for the held day`, async t => {
    const h = await selectedSlot(t, language, {}, channel), other = new Date(target.getTime() + 86_400_000).toLocaleDateString(language, { weekday: 'long', timeZone: 'Europe/Stockholm' });
    const r = await h.say(text(other), { intent: 'booking_continuation' });
    assert.ok(r.pending?.status !== 'awaiting_contact', r.reply);
    assert.equal(h.state.mutations, 0);
    const same = await h.say(text(weekday(language)), { intent: 'confirmation', affirmed: true });
    assert.equal(same.pending?.status, 'awaiting_contact', same.reply);
    assert.equal(localStart(same.pending?.dateTime), `${DATE} 15:30`);
  });
}

for (const language of Object.keys(L)) test(`${language}: a written date in the yes must be the held date`, async t => {
  const written = (offset: number) => new Date(target.getTime() + offset * 86_400_000).toLocaleDateString(`${language === 'fa' ? 'fa-u-ca-gregory-nu-latn' : language === 'ar' ? 'ar-u-nu-latn' : language}`,
    { day: 'numeric', month: 'long', timeZone: 'Europe/Stockholm' });
  const yes: Record<string, string> = { en: 'Yes', sv: 'Ja', de: 'Ja', es: 'Sí', fa: 'بله', ar: 'نعم' };
  const h = await selectedSlot(t, language);
  const wrong = await h.say(`${yes[language]}, ${written(10)}, 15:30`, { intent: 'booking_continuation' });
  assert.notEqual(wrong.pending?.status, 'awaiting_contact', `${written(10)} ${wrong.reply}`);
  assert.equal(h.state.mutations, 0);
  const right = await selectedSlot(t, language);
  const r = await right.say(`${yes[language]}, ${written(0)}, 15:30`, { intent: 'confirmation', affirmed: true });
  assert.equal(r.pending?.status, 'awaiting_contact', `${written(0)} ${r.reply}`);
});

for (const [language, text] of Object.entries({ en: 'Yes, video for tiktok at 15:30', sv: 'Ja, video for tiktok 15:30', de: 'Ja, video for tiktok um 15:30',
  es: 'Sí, video for tiktok a las 15:30', fa: 'بله، video for tiktok ساعت 15:30', ar: 'نعم، video for tiktok الساعة 15:30' })) {
  test(`${language}: a yes that names another service is not consent for the held time`, async t => {
    const h = await selectedSlot(t, language);
    const r = await h.say(text, { intent: 'booking_continuation' });
    assert.ok(r.pending?.status !== 'awaiting_contact' || r.pending?.service !== 'Video Consultation', r.reply);
    assert.equal(h.state.mutations, 0);
  });
}

test('an AM/PM question never lets "yes" confirm the slot that was already selected', async t => {
  const h = await harness(t, 'telegram', 'en', { hours: ['00:00', '23:30'] }), day = weekday('en');
  await h.say(`I would like to book a Video Consultation on ${day} after 15:00`, BOOK);
  const picked = await h.say('15:30 works for me', { intent: 'booking_continuation' });
  assert.equal(localStart(picked.pending?.dateTime), `${DATE} 15:30`, picked.reply);
  const asked = await h.say(`Do you have available times on ${day} after four instead?`, { intent: 'booking_continuation' });
  assert.match(asked.reply, /04:00.*16:00/u);
  assert.equal(localStart(asked.pending?.dateTime), `${DATE} 15:30`, 'the selection is untouched');
  const yes = await h.say('Yes', { intent: 'confirmation', affirmed: true });
  assert.match(yes.reply, /04:00.*16:00/u);
  assert.equal(yes.pending?.status, 'awaiting_confirmation');
  const answered = await h.say('16:00', { intent: 'booking_continuation' });
  assert.ok(slotTimes(answered.pending).length > 0 && slotTimes(answered.pending).every(time => time.slice(11) > '16:00'), answered.reply);
});

test('a different request after the question is an ordinary new turn', async t => {
  const h = await harness(t, 'telegram', 'en', { hours: ['00:00', '23:30'] });
  await h.say(SPOKEN.en.ask(weekday('en')), BOOK);
  const other = await h.say(`I would like to book a Video Consultation on ${weekday('en')} at 10:00`, BOOK);
  assert.ok(slotTimes(other.pending).length > 0 && slotTimes(other.pending).some(time => time.endsWith('10:00')), other.reply);
});

test('outside the owner pilot a booking reply has no generator and stays deterministic', async t => {
  const h = await harness(t, 'telegram', 'en', { managed: true, pilot: '00000000-0000-4000-8000-000000000000' });
  const r = await h.say(L.en.ask(weekday('en')), SELECTED(L.en));
  assert.equal(r.presentation?.fallbackReason ?? r.presentation?.reason, 'generation_not_configured', JSON.stringify(r.presentation));
  assert.deepEqual(r.money, []);
  assert.equal(h.state.unmanaged, 0);
});

// The live Telegram conversation of 2026-12-24: name and phone in one natural sentence, and a generated reply that confirmed a phone number
// the booking did not have.
const CONTACT_SENTENCE: Record<string, { both: string[]; nameOnly: string; claim: string }> = {
  fa: { both: ['اسمم سارا محمدی است و شماره‌ام 0701740605', 'اسمم سارا محمدیه، شماره‌م ۰۷۰۱۷۴۰۶۰۵ هست', 'سارا محمدی هستم و شماره من 0701740605', 'سارا محمدی 0701740605'], nameOnly: 'اسمم سارا محمدی است', claim: 'ممنون سارا جان، شماره‌تان را هم دریافت کردم و اطلاعات لازم کامل است.' },
  en: { both: ['My name is Sara Tester and my number is 0701740605', 'Sara Tester 0701740605'], nameOnly: 'My name is Sara Tester', claim: "Thanks Sara, I've got your number and your details are complete." },
  sv: { both: ['Jag heter Sara Testdotter och mitt nummer är 0701740605', 'Sara Testdotter 0701740605'], nameOnly: 'Jag heter Sara Testdotter', claim: 'Tack Sara, jag har fått ditt nummer och alla uppgifter är klara.' },
  de: { both: ['Ich heiße Sara Tester und meine Nummer ist 0701740605', 'Sara Tester 0701740605'], nameOnly: 'Ich heiße Sara Tester', claim: 'Danke Sara, ich habe Ihre Nummer erhalten und die Angaben sind vollständig.' },
  es: { both: ['Me llamo Sara Prueba y mi número es 0701740605', 'Sara Prueba 0701740605'], nameOnly: 'Me llamo Sara Prueba', claim: 'Gracias Sara, ya recibí tu número y los datos están completos.' },
  ar: { both: ['اسمي سارة محمد ورقمي 0701740605', 'سارة محمد 0701740605'], nameOnly: 'اسمي سارة محمد', claim: 'شكرًا سارة، استلمت رقم هاتفك والمعلومات مكتملة.' },
};
const toContact = async (h: Awaited<ReturnType<typeof harness>>, language: string) => {
  const l = L[language];
  await h.say(l.ask(weekday(language)), SELECTED(l));
  await h.say(l.pick, { intent: 'booking_continuation' });
  const accepted = await h.say(l.accept, { intent: 'confirmation', affirmed: true });
  assert.equal(accepted.pending?.status, 'awaiting_contact', accepted.reply);
};
for (const channel of ['telegram', 'messenger', 'whatsapp'] as const) for (const [language, w] of Object.entries(CONTACT_SENTENCE)) for (const [i, text] of w.both.entries())
  test(`${channel}/${language}: name and phone in one message reach the booking (${i + 1})`, async t => {
    const h = await harness(t, channel, language);
    await toContact(h, language);
    const r = await h.say(text, { intent: 'booking_continuation' });
    assert.equal(h.state.mutations, 1, `the booking is attempted once: ${JSON.stringify([r.reply, r.pending?.status, r.pending?.customerName, r.pending?.customerPhone])}`);
  });
for (const [language, w] of Object.entries(CONTACT_SENTENCE)) test(`telegram/${language}: a generated claim that the missing phone arrived is not delivered`, async t => {
  const h = await harness(t, 'telegram', language, { managed: true });
  await toContact(h, language);
  h.state.reply = () => w.claim;
  const r = await h.say(w.nameOnly, { intent: 'booking_continuation' });
  assert.equal(r.pending?.status, 'awaiting_contact', r.reply);
  assert.deepEqual([r.presentation?.kind, r.presentation?.source, r.presentation?.validationReason], ['missing_contact', 'deterministic', 'missing_contact_claimed'], JSON.stringify([r.presentation, r.reply]));
  assert.ok(!r.reply.includes(w.claim), r.reply);
  assert.equal(h.state.mutations, 0);
});
const JANUARY_DAY: Record<string, string> = { sv: '4 januari', en: '4 January', de: '4. Januar', es: '4 de enero', fa: '۴ ژانویه', ar: '4 يناير' };
for (const channel of ['telegram', 'whatsapp', 'messenger'] as const) for (const [language, l] of Object.entries(L)) test(`${channel}/${language}: a new booking for a January date said in December searches that day`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-24T09:00:00Z') });
  const h = await harness(t, channel, language);
  const r = await h.say(l.ask(JANUARY_DAY[language]), SELECTED(l));
  const times = (r.pending?.ownedOfferedSlots ?? []).map((slot: any) => localStart(slot.start));
  assert.ok(times.length > 0 && times.every((time: string) => time.startsWith('2027-01-04')), JSON.stringify([times, r.reply]));
});
