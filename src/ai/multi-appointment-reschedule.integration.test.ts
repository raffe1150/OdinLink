/**
 * Regression for the Telegram conversation of 2026-12-22, 14:14 CET: a customer with five appointments named the one to move, then answered the
 * list with its number, and only ever got the same list back. Real native adapters and the shared booking engine; routing is SCRIPTED,
 * calendar and database are in-memory. No network, no paid call.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { incidentConfig, incidentFlags, incidentInbound, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../tests/helpers/p0-incident-knowledge';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './understanding/routing/runtime';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const RECIPIENT = '46700000001';
const FIVE = ['2026-12-23T10:00', '2026-12-23T15:30', '2026-12-24T15:30', '2026-12-28T11:00', '2026-12-29T13:00'];
const at = (local: string) => new Date(`${local}:00+01:00`).toISOString();

function fixture(t: TestContext, language: string, options: { starts?: string[]; channel?: IncidentChannel; busy?: string; foreign?: string; writer?: () => Promise<unknown> } = {}) {
  const channel = options.channel ?? 'telegram';
  boundary.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T13:14:00Z') });
  const saved = { ...incidentConfig };
  Object.assign(incidentConfig, { language, workingHours: Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(d => [d, [{ start: '09:00', end: '20:00' }]])) });
  t.after(() => { for (const key of Object.keys(incidentConfig)) delete (incidentConfig as any)[key]; Object.assign(incidentConfig, saved); boundary.reset(); });
  const row = (start: string, i: number, user = RECIPIENT) => ({ id: `row-${i}`, business_id: 77, platform: channel, user_id: user, service: 'Video Consultation',
    customer_name: 'Sara Synthetic', phone_number: '0700000031', start_time: at(start), end_time: new Date(Date.parse(at(start)) + 30 * 60_000).toISOString(), status: 'booked' });
  const rows = (options.starts ?? FIVE).map((start, i) => row(start, i + 1));
  const visible = [...rows, ...(options.foreign ? [row(options.foreign, 99, '46799999999')] : [])];
  const events = visible.map(r => ({ id: r.id.replace('row', 'event'), status: 'confirmed', start: { dateTime: r.start_time }, end: { dateTime: r.end_time },
    extendedProperties: { private: { platform: channel, userId: r.user_id, businessId: '77' } } }));
  if (options.busy) events.push({ id: 'busy', status: 'confirmed', start: { dateTime: at(options.busy) }, end: { dateTime: new Date(Date.parse(at(options.busy)) + 30 * 60_000).toISOString() },
    extendedProperties: { private: { platform: channel, userId: 'someone-else', businessId: '77' } } });
  const replies: string[] = [], moves: string[] = [];
  let intent = 'reschedule', routed = 0, lookups = 0;
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    replies.push(interceptedIncidentSend(input, init));
    return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: Number(RECIPIENT) } }, message_id: String(replies.length), recipient_id: RECIPIENT,
      messages: [{ id: `wamid.${replies.length}` }], contacts: [{ wa_id: RECIPIENT }] });
  });
  const forbidden = async () => { assert.fail('Unexpected model call or booking mutation'); };
  boundary.configure({
    ...(options.writer ? { bookingPresentationGenerate: options.writer } : {}),
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${RECIPIENT}` }),
      classifier: { classify: async ({ message }: any) => { routed++; const move = ['reschedule', 'cancellation'].includes(intent);
        return { output: { primaryIntent: intent, secondaryIntents: [], confidence: 0.99, requestsMutation: move, asksInformation: false, confirmation: intent === 'confirmation' ? 'affirmed' : 'none',
          continuesActiveBooking: intent === 'booking_continuation', language, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
          bookingRequest: { serviceMention: '', affirmative: move }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [{ quote: message, intent }] } }; } } as any,
    }),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), postProcess: async () => {},
    knowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden, notifyReschedule: async () => true,
    readAppointmentLookupRows: async (_: string, from: string, to: string) => { lookups++; return visible.filter(r => r.start_time >= from && r.start_time <= to); },
    validateAppointment: async (a: any) => { const r = rows.find(r => r.id === a.id); return r ? { ...a, start: r.start_time, end: r.end_time, status: r.status } : null; },
    calendarAdapter: { getCalendarId: () => 'cal', getEvents: async () => events, getEventById: async (id: string) => events.find(e => e.id === id) ?? null, checkSlots: forbidden,
      insertAppointment: forbidden, cancelAppointment: forbidden,
      updateAppointment: async (id: string, start: string, duration: number) => { const e = events.find(e => e.id === id)!; moves.push(`${id} ${start}`);
        e.start.dateTime = new Date(start).toISOString(); e.end.dateTime = new Date(Date.parse(start) + duration * 60_000).toISOString(); return { success: true }; } },
    updateAppointmentRow: async (a: any, start: string, end: string) => { const r = rows.find(r => r.id === a.id)!; Object.assign(r, { start_time: start, end_time: end }); return { ...r }; },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden,
  } as never);
  const session = incidentSession(boundary, channel, RECIPIENT);
  const say = async (text: string, as = 'reschedule') => { intent = as; t.mock.timers.tick(5000); const before = replies.length; await incidentInbound(boundary, channel, text);
    return { reply: replies.slice(before).join('\n'), phase: (boundary.appointmentOperationState(session) as any).phase, selection: (boundary.pendingStateSnapshot?.(session) as any)?.selection }; };
  return { say, moves, rows, session, counts: () => ({ routed, lookups }) };
}
const isList = (reply: string) => /1\).*\n2\)/u.test(reply);


/** The full confirmation: the verified original time (23 December, 15:30) and the new one (17:00), each with its date. */
const CONFIRMATION: Record<string, string> = {
  fa: 'چهارشنبه 23 دسامبر ساعت 17:00 خالیه. وقتتون رو از چهارشنبه 23 دسامبر ساعت 15:30 به این زمان منتقل کنم؟',
  ar: 'الأربعاء، 23 ديسمبر الساعة 17:00 متاح. هل أنقل موعدك من الأربعاء، 23 ديسمبر الساعة 15:30 إلى هذا الوقت؟',
  sv: 'onsdag 23 december kl. 17:00 är ledigt. Ska jag flytta din bokning från onsdag 23 december kl. 15:30 till den tiden?',
  en: 'Wednesday 23 December at 17:00 is available. Shall I move your appointment from Wednesday 23 December at 15:30 to that time?',
  de: 'Mittwoch, 23. Dezember um 17:00 Uhr ist frei. Soll ich Ihren Termin von Mittwoch, 23. Dezember um 15:30 Uhr auf diese Zeit verschieben?',
  es: 'miércoles, 23 de diciembre a las 17:00 está libre. ¿Cambio tu cita del miércoles, 23 de diciembre a las 15:30 a ese horario?',
};
const digits = (text: string) => text.normalize('NFKC').replace(/[۰-۹]/gu, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/gu, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
const SECOND_MOVED = ['event-2 2026-12-23T17:00:00+01:00'];
const BOTH = /both|båda|هر دو|هردو|beide|ambas|\balle\b|todas|الكل|كلاهما/iu;

const LANGUAGES = [
  { language: 'fa', named: 'نوبت چهارشنبه ساعت ۱۵:۳۰ رو به ساعت ۱۷:۰۰ همون روز منتقل کن', vague: 'می‌خوام یکی از وقت‌هام رو به ساعت ۱۷:۰۰ همون روز منتقل کنم', numbers: ['منظورم شماره ۲ هست', '۲', '2', 'دومی'], byTime: 'چهارشنبه ساعت ۱۵:۳۰', yes: 'بله' },
  { language: 'ar', named: 'أريد نقل موعد الأربعاء الساعة 15:30 إلى الساعة 17:00 في نفس اليوم', vague: 'أريد نقل أحد مواعيدي إلى الساعة 17:00 في نفس اليوم', numbers: ['أقصد رقم ٢', '٢', '2', 'الثاني'], byTime: 'الأربعاء الساعة 15:30', yes: 'نعم' },
  { language: 'sv', named: 'Flytta min tid på onsdag kl 15:30 till 17:00 samma dag', vague: 'Jag vill flytta en av mina tider till 17:00 samma dag', numbers: ['Jag menar nummer 2', '2', 'nr 2 tack', 'den andra'], byTime: 'onsdag kl 15:30', yes: 'ja' },
  { language: 'en', named: 'Move my Wednesday 15:30 appointment to 17:00 the same day', vague: 'I want to move one of my appointments to 17:00 the same day', numbers: ['I mean number 2', '2', '2 please', 'the second one'], byTime: 'Wednesday at 15:30', yes: 'yes' },
  { language: 'de', named: 'Verschieben Sie meinen Termin am Mittwoch um 15:30 auf 17:00 am selben Tag', vague: 'Ich möchte einen meiner Termine auf 17:00 am selben Tag verschieben', numbers: ['Ich meine Nummer 2', '2', '2 bitte', 'der zweite'], byTime: 'Mittwoch um 15:30', yes: 'ja' },
  { language: 'es', named: 'Cambia mi cita del miércoles a las 15:30 a las 17:00 el mismo día', vague: 'Quiero cambiar una de mis citas a las 17:00 el mismo día', numbers: ['Me refiero al número 2', '2', '2 por favor', 'la segunda'], byTime: 'miércoles a las 15:30', yes: 'sí' },
] as const;

for (const row of LANGUAGES) {
  test(`${row.language}: the appointment named by date and time is offered at the requested time and moved only on consent`, async t => {
    const f = fixture(t, row.language);
    const offer = await f.say(row.named);
    assert.equal(offer.phase, 'awaiting_reschedule_confirmation', offer.reply);
    assert.equal(digits(offer.reply), CONFIRMATION[row.language]);
    assert.deepEqual(f.moves, []);
    await f.say(row.yes, 'confirmation');
    assert.deepEqual(f.moves, SECOND_MOVED);
    await f.say(row.yes, 'confirmation');
    assert.deepEqual(f.moves, SECOND_MOVED, 'a repeated yes moves nothing again');
  });
  for (const routed of ['reschedule', 'booking_continuation', 'clarification', 'general_conversation']) for (const answer of [...row.numbers, row.byTime])
    test(`${row.language}: "${answer}" answers the list when the router reads it as ${routed}`, async t => {
      const f = fixture(t, row.language);
      const list = await f.say(row.vague);
      assert.ok(isList(list.reply), list.reply);
      assert.doesNotMatch(list.reply, BOTH);
      const offer = await f.say(answer, routed);
      assert.equal(offer.phase, 'awaiting_reschedule_confirmation', offer.reply);
      assert.equal(digits(offer.reply), CONFIRMATION[row.language]);
      assert.deepEqual(f.moves, []);
      await f.say(row.yes, 'confirmation');
      assert.deepEqual(f.moves, SECOND_MOVED);
    });
  test(`${row.language}: "both" is offered for exactly two`, async t => {
    const f = fixture(t, row.language, { starts: FIVE.slice(1, 3) });
    assert.match((await f.say(row.vague)).reply, BOTH);
  });
}

test('the incident wording that moved the first appointment of the day now moves the named one', async t => {
  const f = fixture(t, 'fa');
  await f.say('می‌خوام وقت چهارشنبه ساعت ۱۵:۳۰ رو به ساعت ۱۷:۰۰ همون روز تغییر بدم');
  await f.say('بله', 'confirmation');
  assert.deepEqual(f.moves, SECOND_MOVED);
});

for (const channel of ['whatsapp', 'messenger', 'instagram'] as const) test(`${channel}: named and numbered selection reach the same offer`, async t => {
  const f = fixture(t, 'fa', { channel }), row = LANGUAGES[0];
  await f.say(row.vague);
  assert.equal((await f.say('۲', 'clarification')).phase, 'awaiting_reschedule_confirmation');
  await f.say(row.yes, 'confirmation');
  assert.deepEqual(f.moves, SECOND_MOVED);
  const next = await f.say('نوبت پنجشنبه ساعت ۱۵:۳۰ رو به ساعت ۱۶:۳۰ همون روز منتقل کن');
  assert.equal(next.phase, 'awaiting_reschedule_confirmation', next.reply);
  await f.say(row.yes, 'confirmation');
  assert.deepEqual(f.moves, [...SECOND_MOVED, 'event-3 2026-12-24T16:30:00+01:00']);
});

for (const [answer, why] of [['7', 'no such row'], ['0', 'no such row'], ['number 9', 'no such row'], ['2 or 3', 'two numbers'], ['number 2 or number 3', 'two numbers'], ['no 3pm', 'a clock time'], ['har ni andra tider', '"andra" means other'], ['الساعة الثالثة', 'three o\'clock'], ['15:30', 'two appointments at that time'], ['Sara Synthetic', 'every appointment has that name']] as const)
  test(`stays a question: "${answer}" (${why})`, async t => {
    const f = fixture(t, 'en');
    await f.say(LANGUAGES[3].vague);
    const r = await f.say(answer);
    assert.notEqual(r.phase, 'awaiting_reschedule_confirmation', r.reply);
    assert.ok(isList(r.reply), r.reply);
    await f.say('yes', 'confirmation');
    assert.deepEqual(f.moves, []);
  });

test('two Wednesdays at 15:30 are ambiguous, and the full date settles it', async t => {
  const f = fixture(t, 'en', { starts: ['2026-12-23T15:30', '2026-12-30T15:30', '2026-12-28T11:00'] });
  assert.ok(isList((await f.say(LANGUAGES[3].named)).reply));
  const r = await f.say('30 December at 15:30');
  assert.equal(r.phase, 'awaiting_reschedule_confirmation', r.reply);
  await f.say('yes', 'confirmation');
  assert.deepEqual(f.moves, ['event-2 2026-12-30T17:00:00+01:00']);
});

test('a new destination given with the number replaces the first one', async t => {
  const f = fixture(t, 'en');
  await f.say(LANGUAGES[3].vague);
  await f.say('number 2, to 18:00');
  await f.say('yes', 'confirmation');
  assert.deepEqual(f.moves, ['event-2 2026-12-23T18:00:00+01:00']);
});

test('without a destination the customer is asked for one', async t => {
  const f = fixture(t, 'en');
  await f.say('I want to move one of my appointments');
  assert.equal((await f.say('2')).phase, 'awaiting_reschedule_target');
  assert.deepEqual(f.moves, []);
});

test('an occupied destination is not offered', async t => {
  const f = fixture(t, 'en', { busy: '2026-12-23T17:00' });
  await f.say(LANGUAGES[3].vague);
  await f.say('2');
  await f.say('yes', 'confirmation');
  assert.ok(!f.moves.some(m => m.includes('T17:00')), String(f.moves));
});

test("another customer's appointment can be neither named nor numbered", async t => {
  const f = fixture(t, 'en', { foreign: '2026-12-23T12:15' });
  const r = await f.say('Move my Wednesday 12:15 appointment to 17:00 the same day');
  assert.notEqual(r.phase, 'awaiting_reschedule_confirmation', r.reply);
  assert.ok(!digits(r.reply).includes('12:15'), r.reply);
  await f.say('6'); await f.say('yes', 'confirmation');
  assert.deepEqual(f.moves, []);
});

test('an expired list is not answered by a number', async t => {
  const f = fixture(t, 'en');
  await f.say(LANGUAGES[3].vague);
  t.mock.timers.tick(31 * 60_000);
  assert.notEqual((await f.say('2')).phase, 'awaiting_reschedule_confirmation');
  assert.deepEqual(f.moves, []);
});

test('a number answers a cancellation list with the reason question, not a cancellation', async t => {
  const f = fixture(t, 'en');
  Object.assign(incidentConfig, { allowCancellation: true });
  assert.ok(isList((await f.say('I want to cancel one of my appointments', 'cancellation')).reply));
  const r = await f.say('2', 'booking_continuation');
  assert.ok(!isList(r.reply), r.reply);
  assert.match(String(r.phase), /cancel/u);
});

test('a move to another day names both dates', async t => {
  const f = fixture(t, 'en'), both = 'Tuesday 29 December at 16:00 is available. Shall I move your appointment from Wednesday 23 December at 15:30 to that time?';
  assert.equal((await f.say('Move my Wednesday 15:30 appointment to 29 December at 16:00')).reply, both);
  assert.deepEqual(f.moves, []);
  await f.say('yes', 'confirmation');
  assert.deepEqual(f.moves, ['event-2 2026-12-29T16:00:00+01:00']);
});

test('the confirmation keeps its fixed wording when a reply writer is configured', async t => {
  let calls = 0;
  const f = fixture(t, 'en', { writer: async () => { calls++; return { text: 'Shall I move it to 17:00?' }; } });
  assert.equal((await f.say(LANGUAGES[3].named)).reply, CONFIRMATION.en);
  assert.equal(calls, 0);
});
