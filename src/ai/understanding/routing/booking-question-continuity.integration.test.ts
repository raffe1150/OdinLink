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

const EVERYDAY_YES: Record<string, string[]> = {
  sv: ['Ja absolut', 'Ja det vill jag', 'Absolut, gärna', 'Japp kör', 'Ja, fortsätt'], en: ['Yes, definitely', 'Absolutely', 'Sure, go ahead', 'Yeah sure', 'Let’s do it'],
  de: ['Ja, auf jeden Fall', 'Ja natürlich', 'Klar, gerne', 'Ja, weiter'], es: ['Claro que sí', 'Sí, adelante', 'Por supuesto', 'Dale'],
  fa: ['آره حتماً', 'آره بریم', 'اوکی', 'بله ادامه بدیم', 'باشه حتما'], ar: ['أكيد', 'نعم تابع', 'طبعا', 'تمام، نكمل'],
};
const NOT_YES: Record<string, string[]> = {
  sv: ['Nej tack', 'Ja, men en annan tid', 'Ja om jag får ta med hunden', 'Ja, fast på tisdag'], en: ['No thanks', 'Yes, but another time', 'Yes if my dog can come', 'Yes, but on Tuesday'],
  de: ['Nein danke', 'Ja, aber eine andere Zeit', 'Ja, wenn mein Hund mitkommen darf'], es: ['No, gracias', 'Sí, pero otra hora', 'Sí, si puedo llevar a mi perro'],
  fa: ['نه ممنون', 'آره ولی یه ساعت دیگه', 'آره اگه بتونم سگم رو بیارم'], ar: ['لا شكرا', 'نعم لكن وقت آخر', 'نعم إذا أمكنني إحضار كلبي'],
};
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const [language, [book, info]] of Object.entries(languages)) {
  test(`${channel}/${language}: every clear everyday acceptance shows the kept time and books nothing`, async t => {
    for (const yes of EVERYDAY_YES[language]) {
      const r = await play(t, channel, language, [[`${book} ${info}`, mixed(book, info)], [yes, CONTINUE]]);
      assert.equal(r.states[1].status, 'awaiting_confirmation', `${yes}: ${r.perTurn[1].join(' ')}`); assert.equal(Date.parse(r.states[1].dateTime), Date.parse(chosen), yes);
      assert.match(r.perTurn[1].join(' '), /14:15|١٤:١٥|۱۴:۱۵/u, yes); assert.equal(r.actions, 0);
    }
  });
  test(`${channel}/${language}: a refusal, a condition or another wish never brings the kept time back`, async t => {
    // Both when the router reads it correctly (not affirmative) and, for wording the host recognises itself, when it does not.
    for (const words of NOT_YES[language]) {
      const r = await play(t, channel, language, [[`${book} ${info}`, mixed(book, info)], [words, { primary: 'booking_continuation', affirmative: false }]]);
      assert.equal(r.states[1]?.dateTime ?? null, null, `${words}: ${r.perTurn[1].join(' ')}`); assert.equal(r.actions, 0);
    }
  });
}
for (const channel of ['telegram', 'whatsapp'] as const) {
  const [book, info] = languages.fa;
  test(`${channel}: an everyday acceptance after a plain question shows the offered times, and never confirms a selected one`, async t => {
    const r = await play(t, channel, 'fa', [[info, QUESTION(info)], ['آره حتماً', CONTINUE]]);
    assert.equal(r.states[1].dateTime ?? null, null); assert.match(r.perTurn[1].join(' '), /14:00|۱۴:۰۰/u); assert.equal(r.actions, 0);
    const selected = await play(t, channel, 'fa', [[info, QUESTION(info)], ['آره حتماً', CONTINUE]], { status: 'awaiting_confirmation', dateTime: chosen, selectedSlotEnd: plus(chosen),
      customerName: 'Sara Test', customerPhone: '0701740605' });
    assert.equal(selected.states[1].status, 'awaiting_confirmation'); assert.equal(selected.actions, 0);
  });
  test(`${channel}: a day, a time or a question in the words overrides a wrong "accepts" reading`, async t => {
    for (const words of ['آره ولی چهارشنبه', 'آره ساعت ۱۶', 'آره، چقدر طول می‌کشه؟']) {
      const r = await play(t, channel, 'fa', [[`${book} ${info}`, mixed(book, info)], [words, CONTINUE]]);
      assert.notEqual(r.states[1]?.dateTime && Date.parse(r.states[1].dateTime), Date.parse(chosen), words); assert.equal(r.actions, 0);
    }
  });
}

const YES_TO_SLOT: Reading = { primary: 'confirmation', confirmation: 'affirmed' };
const HELD = { status: 'awaiting_confirmation', expectedInput: 'confirmation', dateTime: chosen, selectedSlotEnd: plus(chosen) };
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const language of Object.keys(languages)) {
  test(`${channel}/${language}: every clear everyday yes to "shall I book it?" moves on to the contact details, once and without booking`, async t => {
    for (const yes of [languages[language as keyof typeof languages][2], ...EVERYDAY_YES[language]]) {
      const r = await play(t, channel, language, [[yes, YES_TO_SLOT]], HELD);
      assert.equal(r.states[0].status, 'awaiting_contact', `${yes}: ${r.perTurn[0].join(' ')}`); assert.equal(Date.parse(r.states[0].dateTime), Date.parse(chosen));
      assert.ok(!r.states[0].customerName, `"${yes}" is not a name: ${r.states[0].customerName}`); assert.equal(r.perTurn[0].length, 1); assert.equal(r.actions, 0);
    }
  });
  test(`${channel}/${language}: a refusal, a condition or another wish is never consent, even when the router says it is`, async t => {
    for (const words of NOT_YES[language]) {
      const r = await play(t, channel, language, [[words, YES_TO_SLOT]], { ...HELD, customerName: 'Sara Test', customerPhone: '0701740605' });
      assert.notEqual(r.states[0]?.status, 'awaiting_contact', words); assert.equal(r.actions, 0, words);
    }
  });
}
for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`${channel}: without an affirmed reading, with a question, or for a time we never offered, an everyday yes is not consent`, async t => {
    const complete = { ...HELD, customerName: 'Sara Test', customerPhone: '0701740605' };
    for (const [words, reading, seed] of [
      ['آره حتماً', { primary: 'booking_continuation' }, complete], ['آره حتماً', { primary: 'general_conversation', affirmative: false }, complete],
      ['آره حتماً', { primary: 'clarification', affirmative: false }, complete], ['آره حتماً', { ...YES_TO_SLOT, confidence: 0.2 }, complete],
      ['آره حتماً، پارکینگ دارید؟', YES_TO_SLOT, complete], ['آره حتماً', YES_TO_SLOT, { ...complete, ownedOfferedSlots: [] }],
    ] as ReadonlyArray<readonly [string, Reading, Record<string, unknown>]>) {
      const r = await play(t, channel, 'fa', [[words, reading]], seed);
      assert.equal(r.actions, 0, words + JSON.stringify(reading)); assert.notEqual(r.states[0]?.status, 'awaiting_contact', words + JSON.stringify(reading));
    }
  });
  test(`${channel}: a yes after a question in between shows the selected time again before it can be consent`, async t => {
    const info = languages.fa[1];
    const r = await play(t, channel, 'fa', [[info, QUESTION(info)], ['آره حتماً', YES_TO_SLOT], ['آره حتماً', YES_TO_SLOT]], HELD);
    assert.equal(r.states[1].status, 'awaiting_confirmation'); assert.ok(!r.states[1].continuationPaused); assert.equal(r.states[2].status, 'awaiting_contact'); assert.equal(r.actions, 0);
  });
}

const WAITS_FOR_NAME = { ...HELD, status: 'awaiting_contact', expectedInput: 'contact' };
const NAMES: Record<string, string[]> = { sv: ['Sara Mohammadi', 'Jag heter Ja Nilsson', 'Bo'], en: ['Sara Mohammadi', 'My name is Will Sure'], de: ['Jan Klar', 'Mein Name ist Sara Weiter'],
  es: ['Clara Dale', 'Me llamo Sara Mohammadi'], fa: ['سارا محمدی', 'اسم من سارا محمدی است'], ar: ['سارة محمدي', 'اسمي سارة محمدي'] };
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const language of Object.keys(languages)) {
  test(`${channel}/${language}: a yes instead of a name is never stored or booked as the name, and the details are asked again`, async t => {
    for (const yes of [languages[language as keyof typeof languages][2], ...EVERYDAY_YES[language]]) {
      const r = await play(t, channel, language, [[yes, YES_TO_SLOT]], WAITS_FOR_NAME);
      assert.ok(!r.states[0].customerName, `"${yes}" stored as ${r.states[0].customerName}`); assert.equal(r.states[0].status, 'awaiting_contact', yes);
      assert.equal(Date.parse(r.states[0].dateTime), Date.parse(chosen)); assert.equal(r.perTurn[0].length, 1); assert.equal(r.actions, 0, yes);
      assert.match(r.perTurn[0][0], /namn|name|nombre|نام|اسم/iu, `${yes}: ${r.perTurn[0][0]}`);
    }
  });
  test(`${channel}/${language}: a real name is still accepted`, async t => {
    for (const words of NAMES[language]) {
      const r = await play(t, channel, language, [[words, CONTINUE]], WAITS_FOR_NAME);
      assert.ok(r.states[0].customerName && words.includes(r.states[0].customerName), `${words}: ${r.states[0].customerName}`);
    }
  });
}
for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`${channel}: a reply that opens with yes is no name, whatever the router says`, async t => {
    for (const [language, words] of [['sv', 'Ja absolut'], ['de', 'Ja natürlich'], ['en', 'Yes definitely'], ['es', 'Sí adelante'], ['fa', 'آره حتماً'], ['ar', 'نعم تابع']]) {
      const r = await play(t, channel, language, [[words, CONTINUE]], WAITS_FOR_NAME);
      assert.ok(!r.states[0].customerName, `${words}: ${r.states[0].customerName}`); assert.equal(r.actions, 0, words);
    }
  });
  test(`${channel}: an explicit name wins over a mistaken "only yes" reading, and a yes after a question is no name either`, async t => {
    const named = await play(t, channel, 'sv', [['Ja, jag heter Sara Mohammadi', YES_TO_SLOT]], WAITS_FOR_NAME);
    assert.equal(named.states[0].customerName, 'Sara Mohammadi');
    for (const [language, words] of [['sv', 'Ja, tack, det är Sara Mohammadi.'], ['en', 'Yes, thanks, it’s Sara Mohammadi.'], ['es', 'Sí, gracias, soy Sara Mohammadi.']])
      for (const reading of [YES_TO_SLOT, CONTINUE])
        assert.equal((await play(t, channel, language, [[words, reading]], WAITS_FOR_NAME)).states[0].customerName, 'Sara Mohammadi', words);
    const info = languages.en[1], paused = await play(t, channel, 'en', [[info, QUESTION(info)], ['Absolutely', YES_TO_SLOT]], WAITS_FOR_NAME);
    assert.ok(!paused.states[1].customerName, paused.states[1].customerName); assert.equal(paused.actions, 0);
  });
  test(`${channel}: a yes, then the name: the booking is attempted once, with the real name`, async t => {
    const r = await play(t, channel, 'en', [['Absolutely', YES_TO_SLOT], ['Sara Mohammadi 0701740605', CONTINUE]], WAITS_FOR_NAME);
    assert.equal(r.states[1].customerName, 'Sara Mohammadi'); assert.equal(r.actions, 1);
  });
}

test('the closing question names the kept time in every language and claims no booking', () => {
  const texts = Object.keys(languages).map(language => b.keptTimeQuestion(language, '2026-12-28T14:15:00+01:00'));
  assert.equal(texts[0], 'Du valde måndag 28 december kl. 14:15. Vill du gå vidare med bokningen?');
  assert.equal(new Set(texts).size, 6);
  for (const text of texts) { assert.match(text, /14:15.*[?؟]$/u); assert.doesNotMatch(text, /booked|confirmed|bokad|bekräftad|gebucht|bestätigt|reservad|confirmad|رزرو شد|تأیید شد|تم الحجز|مؤكد/iu); }
});

// "Is 14:15 free?" answered with "yes, book it for me": the words point at the time just shown and never name a service.
const BOOK_IT: Record<string, string[]> = {
  sv: ['Ja, boka den åt mig', 'Ja tack, boka in mig då', 'Boka den tiden'], en: ['Yes, book it for me', 'Yes please, book me in', 'Reserve that one for me'],
  de: ['Ja, buchen Sie ihn für mich'], es: ['Sí, resérvala para mí'], fa: ['آره، برام رزروش کن'], ar: ['نعم، احجزه لي'],
};
const one = { offeredSlots: [`(ISO: ${chosen})`], readOnlyExactAvailabilityInquiry: true, requestedTime: '14:15',
  ownedOfferedSlots: undefined as unknown };
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const [language, phrases] of Object.entries(BOOK_IT)) {
  test(`${channel}/${language}: "book it for me" after asking about one free time goes on with that time`, async t => {
    for (const words of phrases) {
      const user = R, session = incidentSession(b, channel, R);
      const r = await play(t, channel, language, [[words, CONTINUE]], { ...one, ownedOfferedSlots: [{ businessId: '77', platform: channel, userId: user, sessionId: session,
        start: chosen, end: plus(chosen), durationMinutes: 60, service: 'Golden video', serviceId: 'golden', generatedAt: Date.now() }] });
      assert.equal(Date.parse(r.states[0]?.dateTime), Date.parse(chosen), `${words}: ${r.states[0]?.status} ${r.perTurn[0].join(' ')}`);
      assert.equal(r.states[0].service, 'Golden video', words); assert.equal(r.actions, 0, words);
    }
  });
  test(`${channel}/${language}: "book it for me" with no service chosen is never repeated as an unknown service`, async t => {
    for (const words of phrases) {
      const r = await play(t, channel, language, [[words, CONTINUE]], { status: 'awaiting_service', expectedInput: 'service', service: 'Bokning', serviceId: null,
        serviceResolution: 'unresolved', offeredSlots: [], ownedOfferedSlots: [], durationMinutes: null });
      assert.ok(!r.states[0]?.requestedService, `${words}: ${r.states[0]?.requestedService} / ${r.perTurn[0].join(' ')}`); assert.equal(r.actions, 0, words);
    }
  });
}

/** Live German turn of 2026-12-26: the customer picks a time, holds back the final word and asks. The router reads the turn as a question only. */
const HOLDS_BACK: Record<string, string> = {
  sv: '14:15 passar bra! Innan jag bestämmer mig: finns det hiss till receptionen?', en: '14:15 sounds good! Before I commit: is there a lift to the reception?',
  de: '14:15 Uhr klingt gut! Bevor ich fest zusage: Gibt es einen Aufzug zur Rezeption?', es: '¡Las 14:15 me va bien! Antes de confirmar: ¿hay ascensor hasta la recepción?',
  fa: 'ساعت ۱۴:۱۵ خوبه! قبل از اینکه قطعی کنم: تا پذیرش آسانسور هست؟', ar: 'الساعة 14:15 مناسبة لي! قبل أن أؤكد: هل يوجد مصعد إلى الاستقبال؟',
};
const REFUSED: Record<string, string> = {
  sv: '14:15 passar inte. Finns det hiss till receptionen?', en: "14:15 doesn't work. Is there a lift to the reception?", de: '14:15 passt mir nicht. Gibt es einen Aufzug zur Rezeption?',
  es: 'Las 14:15 no me va bien. ¿Hay ascensor hasta la recepción?', fa: 'ساعت ۱۴:۱۵ نمی‌تونم. تا پذیرش آسانسور هست؟', ar: '14:15 لا يناسبني. هل يوجد مصعد إلى الاستقبال؟',
};
for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) for (const [language, [, info, yes]] of Object.entries(languages)) {
  const text = HOLDS_BACK[language];
  for (const confirmation of ['none', 'rejected']) test(`${channel}/${language}: a time chosen in a turn read as a question only (${confirmation}) is kept, and only shown after "yes"`, async t => {
    const r = await play(t, channel, language, [[text, { ...QUESTION(text), confirmation }], [yes, CONTINUE]]);
    assert.equal(r.states[0].chosenOfferedStart && Date.parse(r.states[0].chosenOfferedStart), Date.parse(chosen));
    assert.equal(r.states[0].dateTime ?? null, null, 'nothing is selected or confirmed'); assert.ok(!r.states[0].continuationPaused); assert.ok(r.perTurn[0].length, 'the question is answered');
    assert.equal(r.states[1].status, 'awaiting_confirmation', r.perTurn[1].join(' ')); assert.equal(Date.parse(r.states[1].dateTime), Date.parse(chosen));
    assert.match(r.perTurn[1].join(' '), /14:15|١٤:١٥|۱۴:۱۵/u); assert.equal(r.actions, 0);
  });
  test(`${channel}/${language}: a choice after an earlier question is kept too`, async t => {
    const r = await play(t, channel, language, [[info, QUESTION(info)], [text, QUESTION(text)], [yes, CONTINUE]]);
    assert.equal(r.states[0].continuationPaused, true); assert.ok(!r.states[1].continuationPaused);
    assert.equal(Date.parse(r.states[2].dateTime), Date.parse(chosen)); assert.equal(r.states[2].status, 'awaiting_confirmation'); assert.equal(r.actions, 0);
  });
  test(`${channel}/${language}: a refused time or a time that was not offered is not kept`, async t => {
    for (const words of [REFUSED[language], text.replace(/14:15|۱۴:۱۵/u, '16:45')]) {
      const r = await play(t, channel, language, [[words, QUESTION(words)]]);
      assert.ok(!r.states[0].chosenOfferedStart, words); assert.equal(r.states[0].dateTime ?? null, null); assert.equal(r.actions, 0);
    }
  });
}
for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`${channel}: a time chosen beside a question but taken meanwhile is never confirmed`, async t => {
    const r = await play(t, channel, 'de', [[HOLDS_BACK.de, QUESTION(HOLDS_BACK.de)], [languages.de[2], CONTINUE]], {}, false);
    assert.equal(r.states[1].dateTime ?? null, null); assert.equal(r.actions, 0);
  });
  test(`${channel}: a choice beside a question does not bring back a booking the customer stopped`, async t => {
    const r = await play(t, channel, 'de', [['Ich möchte gerade nichts buchen.', { primary: 'general_conversation', affirmative: false }], [HOLDS_BACK.de, QUESTION(HOLDS_BACK.de)]]);
    assert.equal(r.states[1].dateTime ?? null, null); assert.equal(r.actions, 0);
  });
}
