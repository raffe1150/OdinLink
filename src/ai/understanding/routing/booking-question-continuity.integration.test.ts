/** A question in the middle of a booking (live Swedish turn of 2026-12-24): the time chosen next to the question is kept, and the customer's
 * "yes" goes on with the booking without confirming or booking anything. Real adapters, SCRIPTED classifier. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentConfig, incidentInbound, incidentSession, interceptedIncidentSend } from '../../../../tests/helpers/p0-incident-knowledge';
Object.assign(process.env, { NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', AI_PROVIDER: 'gemini', ODINLINK_EVIDENCE_FIRST_KNOWLEDGE: 'true',
  ODINLINK_KNOWLEDGE_TIMING_POLICY: 'accuracy-first-v1', ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS: '77', ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'false',
  ODINLINK_ASYNC_KNOWLEDGE_PROCESSING: 'false', ODINLINK_ASYNC_KNOWLEDGE_DELIVERY: 'false', ODINLINK_SMART_WAITING: 'false' });
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../../../server');
const { SemanticRoutingRuntime, readSemanticRoutingConfig } = await import('./runtime');

const R = '46700000001';
type Channel = 'telegram' | 'whatsapp' | 'instagram' | 'messenger';
type Reading = Readonly<{ primary: string; secondary?: string[]; info?: string; book?: string; confirmation?: string; affirmative?: boolean; mutation?: boolean; confidence?: number }>;
const read = (m: string, r: Reading, language: string) => ({ primaryIntent: r.primary, secondaryIntents: r.secondary ?? [], confidence: r.confidence ?? 0.95,
  requestsMutation: r.mutation ?? false, asksInformation: !!r.info, confirmation: r.confirmation ?? 'none', continuesActiveBooking: r.primary !== 'business_information',
  language, resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  bookingRequest: { serviceMention: '', affirmative: r.affirmative ?? true },
  mixedParts: { informationSpan: r.primary === 'mixed' ? r.info! : '', bookingSpan: r.book ?? '', informationQuestion: r.primary === 'mixed' ? r.info! : '' },
  evidence: r.primary === 'mixed' ? [{ quote: r.info, intent: 'business_information' }, { quote: r.book, intent: r.secondary![1] }] : [{ quote: m, intent: r.primary }] });
const day = (() => { const d = new Date(Date.now() + 7 * 86400000); while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();
const local = (time: string) => { const offset = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Stockholm', timeZoneName: 'longOffset' })
  .formatToParts(new Date(`${day}T12:00:00Z`)).find(p => p.type === 'timeZoneName')!.value.slice(3); return `${day}T${time}:00${offset}`; };
const plus = (iso: string) => iso.replace(/T(\d\d)/u, (_, h) => `T${Number(h) + 1}`);
const offers = ['14:00', '14:15', '14:30'].map(local), chosen = offers[1];

async function play(t: any, channel: Channel, language: string, turns: ReadonlyArray<readonly [string, Reading]>, seed: Record<string, unknown> = {}, free = true) {
  b.reset(); const perTurn: string[][] = []; let actions = 0, turn = -1;
  t.mock.method(globalThis, 'fetch', async (i: any, o: any) => { perTurn.at(-1)!.push(String(interceptedIncidentSend(i, o)));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 }, message_id: 'm', messages: [{ id: 'wamid.x' }] }), { status: 200 }); });
  const original = { ...incidentConfig };
  Object.assign(incidentConfig, { language, timezone: 'Europe/Stockholm', services: [{ id: 'golden', name: 'Golden video', durationMinutes: 60 }], defaultBookingService: undefined });
  const forbidden = async () => { actions++; throw Error('no mutation'); };
  const rt = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
    ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${R}` }),
    classifier: { classify: async (input: any) => ({ output: read(input.message, turns[turn][1], language) }) } });
  b.configure({ semanticRoutingRuntime: rt as any, semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [],
    geminiGenerate: async () => ({ text: 'GENERATED' }),
    calendarAdapter: { getCalendarId: () => 's', getEvents: async () => free ? [] : [{ id: 'taken', summary: 'x', start: { dateTime: chosen }, end: { dateTime: plus(chosen) } }],
      checkSlots: async () => [], insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden } as any);
  const session = incidentSession(b, channel, R), states: any[] = [];
  b.seedPending(session, { bookingStateVersion: 3, businessId: '77', platform: channel, userId: channel === 'telegram' ? R : session, businessConfig: incidentConfig, operation: 'new_booking',
    status: 'awaiting_time_selection', expectedInput: 'slot_selection', language, service: 'Golden video', serviceId: 'golden', serviceResolution: 'authoritative',
    durationMinutes: 60, selectedDate: day, offeredSlots: offers.map(s => `(ISO: ${s})`),
    ownedOfferedSlots: offers.map(start => ({ businessId: '77', platform: channel, userId: R, sessionId: session, start, end: plus(start), durationMinutes: 60,
      service: 'Golden video', serviceId: 'golden', generatedAt: Date.now() })), createdAt: Date.now(), ...seed } as any);
  try {
    for (const [text] of turns) { turn++; perTurn.push([]); await incidentInbound(b, channel, text, R); states.push(structuredClone(b.pendingStateSnapshot(session))); }
    return { perTurn, states, actions };
  } finally { Object.assign(incidentConfig, original); b.reset(); }
}
const languages = {
  sv: ['14:15 passar bra!', 'Men först en fråga: finns det hiss till receptionen?', 'Ja, gärna!'],
  en: ['14:15 works for me!', 'But first a question: is there a lift to the reception?', 'Yes, please!'],
  de: ['14:15 passt gut!', 'Aber zuerst eine Frage: Gibt es einen Aufzug zur Rezeption?', 'Ja, gerne!'],
  es: ['¡Las 14:15 me va bien!', 'Pero antes una pregunta: ¿hay ascensor hasta la recepción?', '¡Sí, por favor!'],
  fa: ['ساعت 14:15 خوبه!', 'ولی اول یک سؤال: تا پذیرش آسانسور هست؟', 'بله، لطفا!'],
  ar: ['14:15 مناسب لي!', 'لكن لدي سؤال أولاً: هل يوجد مصعد إلى الاستقبال؟', 'نعم، من فضلك!'],
} as const;
const mixed = (book: string, info: string, more: Partial<Reading> = {}): Reading => ({ primary: 'mixed', secondary: ['business_information', 'booking_continuation'], info, book, ...more });
const CONTINUE: Reading = { primary: 'booking_continuation' };
const QUESTION = (info: string): Reading => ({ primary: 'business_information', info });

for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const [language, [book, info, yes]] of Object.entries(languages)) {
  test(`${channel}/${language}: a time chosen next to a question is kept and shown for confirmation after "yes"`, async t => {
    const r = await play(t, channel, language, [[`${book} ${info}`, mixed(book, info)], [yes, CONTINUE]]);
    assert.equal(r.states[0].chosenOfferedStart && Date.parse(r.states[0].chosenOfferedStart), Date.parse(chosen));
    assert.equal(r.states[0].dateTime ?? null, null, 'nothing is selected or confirmed by the split turn');
    assert.ok(r.perTurn[0].length, 'the question is answered');
    assert.equal(r.states[1].status, 'awaiting_confirmation', r.perTurn[1].join(' '));
    assert.equal(Date.parse(r.states[1].dateTime), Date.parse(chosen));
    assert.match(r.perTurn[1].join(' '), /14:15|١٤:١٥|۱۴:۱۵/u);
    assert.equal(r.actions, 0);
  });
  test(`${channel}/${language}: "yes" after a plain question goes on and shows the offered times again`, async t => {
    const r = await play(t, channel, language, [[info, QUESTION(info)], [yes, CONTINUE]]);
    assert.equal(r.states[0].continuationPaused, true);
    assert.ok(!r.states[1].continuationPaused);
    assert.equal(r.states[1].dateTime ?? null, null, '"yes" never picks a time');
    assert.match(r.perTurn[1].join(' '), /14:00|١٤:٠٠|۱۴:۰۰/u);
    assert.equal(r.actions, 0);
  });
}

const UNCLEAR: Record<string, Reading> = { unclear: { primary: 'clarification', affirmative: false }, 'small talk': { primary: 'general_conversation', affirmative: false },
  'low confidence': { primary: 'booking_continuation', confidence: 0.2 } };
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const [language, [book, info, yes]] of Object.entries(languages))
  for (const [name, reading] of Object.entries(UNCLEAR)) test(`${channel}/${language}: a plain "yes" read as ${name} still goes on, and books nothing`, async t => {
    const kept = await play(t, channel, language, [[`${book} ${info}`, mixed(book, info)], [yes, reading]]);
    assert.equal(kept.states[1].status, 'awaiting_confirmation', kept.perTurn[1].join(' ')); assert.equal(Date.parse(kept.states[1].dateTime), Date.parse(chosen));
    assert.match(kept.perTurn[1].join(' '), /14:15|١٤:١٥|۱۴:۱۵/u); assert.equal(kept.actions, 0);
    const paused = await play(t, channel, language, [[info, QUESTION(info)], [yes, reading]]);
    assert.ok(!paused.states[1].continuationPaused); assert.equal(paused.states[1].dateTime ?? null, null); assert.equal(paused.actions, 0);
  });

for (const channel of ['telegram', 'whatsapp'] as const) {
  for (const [name, reading] of Object.entries(UNCLEAR)) {
    test(`${channel}: a "yes" read as ${name} never confirms a selected time`, async t => {
      const r = await play(t, channel, 'sv', [[languages.sv[1], QUESTION(languages.sv[1])], [languages.sv[2], reading]], { status: 'awaiting_confirmation', dateTime: chosen,
        selectedSlotEnd: plus(chosen), customerName: 'Sara Test', customerPhone: '0701740605' });
      assert.equal(r.states[1].status, 'awaiting_confirmation'); assert.ok(r.perTurn[1].length); assert.equal(r.actions, 0);
    });
    test(`${channel}: a "yes" read as ${name} cannot bring back a booking the customer stopped`, async t => {
      const r = await play(t, channel, 'sv', [['Jag vill inte boka något just nu.', { primary: 'general_conversation', affirmative: false }], [languages.sv[2], reading]]);
      assert.equal(r.states[1].stoppedByCustomer, true); assert.equal(r.states[1].status, 'awaiting_time_selection');
      assert.equal(r.states[1].dateTime ?? null, null); assert.doesNotMatch(r.perTurn[1].join(' '), /14:\d\d/u); assert.equal(r.actions, 0);
    });
  }
  for (const words of ['Tack!', 'Ja, men inte den tiden.', 'Vad menar du?']) test(`${channel}: "${words}" read as unclear does not go on by itself`, async t => {
    const [b1, i1] = languages.sv, r = await play(t, channel, 'sv', [[`${b1} ${i1}`, mixed(b1, i1)], [words, UNCLEAR.unclear]]);
    assert.equal(r.states[1].status, 'awaiting_time_selection'); assert.equal(r.states[1].dateTime ?? null, null); assert.equal(r.actions, 0);
  });
}

for (const channel of ['telegram', 'whatsapp'] as const) {
  const [book, info, yes] = languages.sv;
  test(`${channel}: a conditional choice is not kept`, async t => {
    const words = '14:15 passar om jag får ta med min hund.', question = 'Får jag det?';
    const r = await play(t, channel, 'sv', [[`${words} ${question}`, mixed(words, question, { affirmative: false })]]);
    assert.ok(!r.states[0].chosenOfferedStart); assert.equal(r.states[0].dateTime ?? null, null); assert.equal(r.actions, 0);
  });
  test(`${channel}: a time that was not offered is not kept`, async t => {
    const words = '16:45 passar bra!';
    const r = await play(t, channel, 'sv', [[`${words} ${info}`, mixed(words, info)]]);
    assert.ok(!r.states[0].chosenOfferedStart); assert.equal(r.actions, 0);
  });
  test(`${channel}: a booking the customer stopped still needs their own request to go on`, async t => {
    const r = await play(t, channel, 'sv', [['Jag vill inte boka något just nu.', { primary: 'general_conversation', affirmative: false }], [info, QUESTION(info)], [yes, CONTINUE],
      ['Fortsätt min bokning.', CONTINUE]]);
    assert.equal(r.states[2].continuationPaused, true);
    assert.match(r.perTurn[2].join(' '), /fortsätt min bokning/iu);
    assert.ok(!r.states[3].continuationPaused);
    assert.equal(r.actions, 0);
  });
  test(`${channel}: stopping the booking after a question also needs an explicit request`, async t => {
    const r = await play(t, channel, 'sv', [[info, QUESTION(info)], ['Jag vill inte boka något just nu.', { primary: 'general_conversation', affirmative: false }], [yes, CONTINUE]]);
    assert.equal(r.states[2].continuationPaused, true); assert.equal(r.actions, 0);
  });
  test(`${channel}: a chosen time taken meanwhile is never confirmed`, async t => {
    const r = await play(t, channel, 'sv', [[`${book} ${info}`, mixed(book, info)], [yes, CONTINUE]], {}, false);
    assert.equal(r.states[1].dateTime ?? null, null); assert.equal(r.actions, 0);
  });
  test(`${channel}: "yes" after a question never confirms the selected time, even with complete contact details`, async t => {
    const r = await play(t, channel, 'sv', [[info, QUESTION(info)], [yes, CONTINUE]], { status: 'awaiting_confirmation', dateTime: chosen, selectedSlotEnd: plus(chosen),
      customerName: 'Sara Test', customerPhone: '0701740605' });
    assert.equal(r.states[1].status, 'awaiting_confirmation'); assert.ok(!r.states[1].continuationPaused);
    assert.ok(r.perTurn[1].length, 'the time is shown again'); assert.equal(r.actions, 0);
  });
  for (const [name, reading] of [['confirmation', { primary: 'confirmation', confirmation: 'affirmed' }], ['new booking', { primary: 'new_booking', mutation: true }]] as const)
    test(`${channel}: "yes" read as ${name} also goes on with the kept time`, async t => {
      const r = await play(t, channel, 'sv', [[`${book} ${info}`, mixed(book, info)], [yes, reading]]);
      assert.equal(r.states[1].status, 'awaiting_confirmation', r.perTurn[1].join(' ')); assert.equal(Date.parse(r.states[1].dateTime), Date.parse(chosen)); assert.equal(r.actions, 0);
    });
  test(`${channel}: another time named afterwards replaces the kept one`, async t => {
    const r = await play(t, channel, 'sv', [[`${book} ${info}`, mixed(book, info)], ['14:30 passar bättre', CONTINUE]]);
    assert.equal(Date.parse(r.states[1].dateTime), Date.parse(offers[2])); assert.equal(r.actions, 0);
  });
}

test('the closing question names the kept time in every language and claims no booking', () => {
  const texts = Object.keys(languages).map(language => b.keptTimeQuestion(language, '2026-12-28T14:15:00+01:00'));
  assert.equal(texts[0], 'Du valde måndag 28 december kl. 14:15. Vill du gå vidare med bokningen?');
  assert.equal(new Set(texts).size, 6);
  for (const text of texts) { assert.match(text, /14:15.*[?؟]$/u); assert.doesNotMatch(text, /booked|confirmed|bokad|bekräftad|gebucht|bestätigt|reservad|confirmad|رزرو شد|تأیید شد|تم الحجز|مؤكد/iu); }
});
