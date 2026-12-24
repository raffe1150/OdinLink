/**
 * Regression for the Telegram conversation of 2026-12-22, 14:14 CET: a customer with five appointments named the one to move, then answered the
 * list with its number, and only ever got the same list back. Real native adapters and the shared booking engine; routing is SCRIPTED,
 * calendar and database are in-memory. No network, no paid call.
 */
import { declinesPendingChange } from './reschedule-consent';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { incidentConfig, incidentFlags, incidentInbound, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../tests/helpers/p0-incident-knowledge';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './understanding/routing/runtime';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const RECIPIENT = '46700000001';
const FIVE = ['2026-12-23T10:00', '2026-12-23T15:30', '2026-12-24T15:30', '2026-12-28T11:00', '2026-12-29T13:00'];
const at = (local: string) => new Date(`${local}:00+01:00`).toISOString();

function fixture(t: TestContext, language: string, options: { starts?: string[]; channel?: IncidentChannel; busy?: string; foreign?: string; writer?: () => Promise<unknown>;
  /** The appointment (by position) that was booked in this conversation a moment ago, under its own customer name. */
  justBooked?: { position: number; name: string } } = {}) {
  const channel = options.channel ?? 'telegram';
  boundary.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T13:14:00Z') });
  const saved = { ...incidentConfig };
  Object.assign(incidentConfig, { language, workingHours: Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(d => [d, [{ start: '09:00', end: '20:00' }]])) });
  t.after(() => { for (const key of Object.keys(incidentConfig)) delete (incidentConfig as any)[key]; Object.assign(incidentConfig, saved); boundary.reset(); });
  const row = (start: string, i: number, user = RECIPIENT) => ({ id: `row-${i}`, business_id: 77, platform: channel, user_id: user, service: 'Video Consultation',
    customer_name: 'Sara Synthetic', phone_number: '0700000031', start_time: at(start), end_time: new Date(Date.parse(at(start)) + 30 * 60_000).toISOString(), status: 'booked' });
  const rows = (options.starts ?? FIVE).map((start, i) => row(start, i + 1));
  if (options.justBooked) rows[options.justBooked.position - 1].customer_name = options.justBooked.name;
  const visible = [...rows, ...(options.foreign ? [row(options.foreign, 99, '46799999999')] : [])];
  const events = visible.map(r => ({ id: r.id.replace('row', 'event'), etag: '"1"', status: 'confirmed', start: { dateTime: r.start_time }, end: { dateTime: r.end_time },
    extendedProperties: { private: { platform: channel, userId: r.user_id, businessId: '77' } } }));
  if (options.busy) events.push({ id: 'busy', etag: '"1"', status: 'confirmed', start: { dateTime: at(options.busy) }, end: { dateTime: new Date(Date.parse(at(options.busy)) + 30 * 60_000).toISOString() },
    extendedProperties: { private: { platform: channel, userId: 'someone-else', businessId: '77' } } });
  const replies: string[] = [], moves: string[] = [];
  let intent = 'reschedule', routed = 0, lookups = 0;
  const failures: Error[] = [];
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    if (failures.length) throw failures.shift();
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
        return { output: { primaryIntent: intent === 'refusal' ? 'confirmation' : intent, secondaryIntents: [], confidence: 0.99, requestsMutation: move, asksInformation: false, confirmation: intent === 'confirmation' ? 'affirmed' : intent === 'refusal' ? 'rejected' : 'none',
          continuesActiveBooking: intent === 'booking_continuation', language, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
          bookingRequest: { serviceMention: '', affirmative: move }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [{ quote: message, intent: intent === 'refusal' ? 'confirmation' : intent }] } }; } } as any,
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
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, loadCancellationConfig: async (id: string) => ({ id, allowCancellation: true, googleCalendarId: 'cal' }),
  } as never);
  const session = incidentSession(boundary, channel, RECIPIENT);
  if (options.justBooked) {
    const booked = rows[options.justBooked.position - 1];
    boundary.seedRecentCompletedBooking(session, language, { ok: true, bookingId: booked.id, businessId: '77', serviceName: booked.service, startTime: booked.start_time,
      customerName: booked.customer_name, customerPhone: booked.phone_number, sourceChannel: channel } as any, 30);
  }
  const say = async (text: string, as = 'reschedule') => { intent = as; t.mock.timers.tick(5000); const before = replies.length; await incidentInbound(boundary, channel, text);
    return { reply: replies.slice(before).join('\n'), phase: (boundary.appointmentOperationState(session) as any).phase, selection: (boundary.pendingStateSnapshot?.(session) as any)?.selection }; };
  return { say, moves, rows, session, failures, counts: () => ({ routed, lookups }) };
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

// The live Telegram conversation of 2026-12-24: the listed appointment was the one booked minutes earlier, and naming it was answered with
// "your booking is confirmed, nothing more to do" instead of the move that had been asked for.
const JUST_BOOKED: Record<string, { name: string; pick: string[]; cancel: string; yes: string; january: string }> = {
  fa: { name: 'سارا محمدی', pick: ['شماره ۲، همون نوبت سارا محمدی', 'همون نوبت سارا محمدی'], cancel: 'می‌خوام یکی از نوبت‌هام رو لغو کنم', yes: 'بله، منتقلش کن', january: 'نوبت چهارشنبه ساعت ۱۵:۳۰ رو به ۴ ژانویه ساعت ۱۶:۰۰ منتقل کن' },
  ar: { name: 'سارة محمد', pick: ['رقم 2، نفس موعد سارة محمد', 'موعد سارة محمد'], cancel: 'أريد إلغاء أحد مواعيدي', yes: 'نعم، انقله', january: 'أريد نقل موعد الأربعاء الساعة 15:30 إلى 4 يناير الساعة 16:00' },
  sv: { name: 'Sara Testdotter', pick: ['Nummer 2, bokningen för Sara Testdotter', 'Den för Sara Testdotter'], cancel: 'Jag vill avboka en av mina tider', yes: 'Ja, flytta den', january: 'Flytta min tid på onsdag kl 15:30 till 4 januari kl 16:00' },
  en: { name: 'Sara Tester', pick: ['Number 2, the booking for Sara Tester', 'The one for Sara Tester'], cancel: 'I want to cancel one of my appointments', yes: 'Yes, move it', january: 'Move my Wednesday 15:30 appointment to 4 January at 16:00' },
  de: { name: 'Sara Tester', pick: ['Nummer 2, der Termin von Sara Tester', 'Der von Sara Tester'], cancel: 'Ich möchte einen meiner Termine absagen', yes: 'Ja, verschieben Sie ihn', january: 'Verschieben Sie meinen Termin am Mittwoch um 15:30 auf den 4. Januar um 16:00' },
  es: { name: 'Sara Prueba', pick: ['El número 2, la cita de Sara Prueba', 'La de Sara Prueba'], cancel: 'Quiero cancelar una de mis citas', yes: 'Sí, muévela', january: 'Cambia mi cita del miércoles a las 15:30 al 4 de enero a las 16:00' },
};
for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) for (const { language, vague } of LANGUAGES) {
  const w = JUST_BOOKED[language];
  for (const [i, pick] of w.pick.entries()) test(`${channel}/${language}: choosing the appointment that was just booked continues the move (${i + 1})`, async t => {
    const f = fixture(t, language, { channel, justBooked: { position: 2, name: w.name } });
    const list = await f.say(vague);
    assert.ok(isList(list.reply), list.reply);
    const offer = await f.say(pick, 'booking_continuation');
    assert.equal(offer.phase, 'awaiting_reschedule_confirmation', offer.reply);
    assert.equal(digits(offer.reply), CONFIRMATION[language], 'the time given before the list is remembered');
    assert.deepEqual(f.moves, []);
    await f.say(w.yes, 'confirmation');
    assert.deepEqual(f.moves, SECOND_MOVED);
  });
  test(`${channel}/${language}: choosing the appointment that was just booked continues the cancellation`, async t => {
    const f = fixture(t, language, { channel, justBooked: { position: 2, name: w.name } });
    Object.assign(incidentConfig, { allowCancellation: true });
    assert.ok(isList((await f.say(w.cancel, 'cancellation')).reply));
    const r = await f.say(w.pick[0], 'booking_continuation');
    assert.match(String(r.phase), /cancel/u, r.reply);
  });
  test(`${channel}/${language}: a January date said in December is next January`, async t => {
    const f = fixture(t, language, { channel });
    const offer = await f.say(w.january);
    assert.equal(offer.phase, 'awaiting_reschedule_confirmation', offer.reply);
    assert.deepEqual(f.moves, []);
    await f.say(w.yes, 'confirmation');
    assert.deepEqual(f.moves, ['event-2 2027-01-04T16:00:00+01:00']);
  });
}
test('a question or thanks about the just-completed booking is still answered about that booking', async t => {
  const f = fixture(t, 'en', { justBooked: { position: 2, name: 'Sara Tester' } });
  await f.say(LANGUAGES[3].vague);
  const r = await f.say('Is the booking for Sara Tester confirmed?', 'booking_status');
  assert.notEqual(r.phase, 'awaiting_reschedule_confirmation', r.reply);
  assert.deepEqual(f.moves, []);
});

// The live Telegram conversation of 2026-12-24, 03:15: right after moving one appointment, "cancel one of my appointments" silently took the
// moved one. The appointment last discussed is meant only when the customer points at nothing else.
const CHANGE_WORDS: Record<string, { one: string; time: string; name: (n: string) => string; it: string; moveName: (n: string) => string; reason: string; yes: string; reasonWithTime: string }> = {
  fa: { one: 'می‌خوام یکی از نوبت‌هام رو لغو کنم', time: 'نوبت ۲۸ دسامبر ساعت ۱۱:۰۰ رو لغو کن', name: n => `نوبت ${n} رو لغو کن`, it: 'لغوش کن', moveName: n => `نوبت ${n} رو به ساعت ۱۶:۰۰ همون روز منتقل کن`, reason: 'برنامه‌ام عوض شده', yes: 'بله', reasonWithTime: 'ساعت ۱۸:۴۵ جلسه دارم' },
  ar: { one: 'أريد إلغاء أحد مواعيدي', time: 'أريد إلغاء موعد 28 ديسمبر الساعة 11:00', name: n => `أريد إلغاء موعد ${n}`, it: 'أريد إلغاء موعدي', moveName: n => `أريد نقل موعد ${n} إلى الساعة 16:00 في نفس اليوم`, reason: 'تغيرت خططي', yes: 'نعم', reasonWithTime: 'لدي اجتماع الساعة 18:45' },
  sv: { one: 'Jag vill avboka en av mina tider', time: 'Avboka min tid den 28 december kl 11:00', name: n => `Avboka tiden för ${n}`, it: 'Avboka den', moveName: n => `Flytta tiden för ${n} till 16:00 samma dag`, reason: 'Mina planer har ändrats', yes: 'Ja', reasonWithTime: 'Jag har möte 18:45' },
  en: { one: 'I want to cancel one of my appointments', time: 'Cancel my appointment on 28 December at 11:00', name: n => `Cancel the appointment for ${n}`, it: 'Cancel it', moveName: n => `Move the appointment for ${n} to 16:00 the same day`, reason: 'My plans changed', yes: 'Yes', reasonWithTime: 'I have a meeting at 18:45' },
  de: { one: 'Ich möchte einen meiner Termine absagen', time: 'Stornieren Sie meinen Termin am 28. Dezember um 11:00', name: n => `Stornieren Sie den Termin von ${n}`, it: 'Stornieren Sie den Termin', moveName: n => `Verschieben Sie den Termin von ${n} auf 16:00 am selben Tag`, reason: 'Meine Pläne haben sich geändert', yes: 'Ja', reasonWithTime: 'Ich habe um 18:45 eine Besprechung' },
  es: { one: 'Quiero cancelar una de mis citas', time: 'Cancela mi cita del 28 de diciembre a las 11:00', name: n => `Cancela la cita de ${n}`, it: 'Cancela la cita', moveName: n => `Cambia la cita de ${n} a las 16:00 el mismo día`, reason: 'Mis planes cambiaron', yes: 'Sí', reasonWithTime: 'Tengo una reunión a las 18:45' },
};
const heldStart = (f: ReturnType<typeof fixture>) => new Date((boundary.cancellationState(f.session) as any)?.appointment?.start ?? 0).toISOString();
for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) for (const { language, named, vague } of LANGUAGES) {
  const w = CHANGE_WORDS[language], NAME = JUST_BOOKED[language].name;
  const moved = async (t: TestContext) => {
    const f = fixture(t, language, { channel, justBooked: { position: 4, name: NAME } });
    Object.assign(incidentConfig, { allowCancellation: true, googleCalendarId: 'cal' });
    await f.say(named); await f.say(w.yes, 'confirmation');
    assert.deepEqual(f.moves, SECOND_MOVED);
    return f;
  };
  test(`${channel}/${language}: "one of my appointments" after a move asks which one, to cancel and to move`, async t => {
    const f = await moved(t);
    const cancel = await f.say(w.one, 'cancellation');
    assert.ok(isList(cancel.reply), cancel.reply);
    const chosen = await f.say('4', 'booking_continuation');
    assert.match(String(chosen.phase), /cancellation_reason/u, chosen.reply);
    assert.ok(heldStart(f).startsWith('2026-12-28T1'), heldStart(f));
    const move = await f.say(vague);
    assert.ok(isList(move.reply), `while a reason is awaited: ${move.reply}`);
  });
  test(`${channel}/${language}: "move one of my appointments" after a move asks which one`, async t => {
    const f = await moved(t), move = await f.say(vague);
    assert.ok(isList(move.reply), move.reply);
    assert.deepEqual(f.moves, SECOND_MOVED);
  });
  for (const request of [w.time, w.name(NAME)]) test(`${channel}/${language}: "${request}" cancels that one, not the appointment last discussed`, async t => {
    const f = await moved(t);
    const r = await f.say(request, 'cancellation');
    assert.match(String(r.phase), /cancellation_reason/u, r.reply);
    assert.ok(heldStart(f).startsWith('2026-12-28T10:00'), heldStart(f));
    const confirm = digits((await f.say(w.reason, 'booking_continuation')).reply);
    assert.ok(confirm.includes('28') && confirm.includes('11:00') && !confirm.includes('17:00'), confirm);
  });
  test(`${channel}/${language}: a named customer is moved, not the appointment last discussed`, async t => {
    const f = await moved(t);
    const r = await f.say(w.moveName(NAME));
    assert.equal(r.phase, 'awaiting_reschedule_confirmation', r.reply);
    await f.say(w.yes, 'confirmation');
    assert.deepEqual(f.moves, [...SECOND_MOVED, 'event-4 2026-12-28T16:00:00+01:00']);
  });
  test(`${channel}/${language}: "one of my appointments" with a single appointment goes on with that one`, async t => {
    const f = fixture(t, language, { channel, starts: ['2026-12-28T11:00'] });
    Object.assign(incidentConfig, { allowCancellation: true, googleCalendarId: 'cal' });
    const r = await f.say(w.one, 'cancellation');
    assert.match(String(r.phase), /cancellation_reason/u, r.reply);
    assert.ok(heldStart(f).startsWith('2026-12-28T10:00'), heldStart(f));
  });
  test(`${channel}/${language}: "cancel it" still means the appointment last discussed, and a reason may contain a time`, async t => {
    const f = await moved(t);
    const r = await f.say(w.it, 'cancellation');
    assert.match(String(r.phase), /cancellation_reason/u, r.reply);
    const confirm = digits((await f.say(w.reasonWithTime, 'booking_continuation')).reply);
    assert.ok(confirm.includes('17:00') && confirm.includes('23'), confirm);
  });
}

// The live Telegram conversation of 2026-12-24, 13:30: "نه، لغوش نکن" was not read as a no, and the repeated question was lost to one connection failure.
const REFUSALS: Record<string, { cancel: string[]; move: string[]; unlisted: string; notRefusal: string[]; cancelKept: RegExp; moveKept: RegExp }> = {
  fa: { cancel: ['نه، لغوش نکن', 'نه بذار بمونه', 'نه ممنون، نگهش دار', 'نمی‌خوام لغوش کنم', 'نه پشیمون شدم'], move: ['نه، تغییرش نده', 'نه، بذار همون‌جوری بمونه'], unlisted: 'نه دیگه، فعلاً کاری به کارش نداشته باش',
    notRefusal: ['نه، لغوش کن', 'نه، ساعت ۱۶ بهتره', 'پشیمون شدم', 'نه، نوبت آرش رو لغو کن'], cancelKept: /حفظ می/u, moveKept: /./u },
  ar: { cancel: ['لا، لا تلغه', 'لا، اتركه كما هو', 'لا شكراً', 'لا، أبقِ الموعد'], move: ['لا، لا تغيّره', 'لا، اتركه كما هو'], unlisted: 'لا، انس الأمر الآن من فضلك',
    notRefusal: ['لا، ألغه', 'لا، الساعة 16:00 أفضل', 'غيرت رأيي'], cancelKept: /سيبقى/u, moveKept: /./u },
  sv: { cancel: ['Nej, avboka den inte', 'Nej, låt den vara', 'Nej tack, jag vill behålla tiden', 'Avboka inte min tid'], move: ['Nej, flytta den inte', 'Nej, låt den vara kvar'], unlisted: 'Nej, strunt samma just nu',
    notRefusal: ['Nej, avboka den', 'Nej, 16:00 passar bättre', 'Jag har ångrat mig'], cancelKept: /behålls/u, moveKept: /./u },
  en: { cancel: ["No, don't cancel it", 'No, leave it as it is', 'No thanks, keep my appointment', 'No, I changed my mind'], move: ["No, don't move it", 'No, leave it as it is'], unlisted: 'Nah forget about it for now',
    notRefusal: ['No, cancel it', 'No, 16:00 is better', 'I changed my mind', 'No, cancel the other one'], cancelKept: /will be kept/u, moveKept: /./u },
  de: { cancel: ['Nein, stornieren Sie ihn nicht', 'Nein, bitte lassen Sie den Termin bestehen', 'Nein danke, ich möchte den Termin behalten', 'Nein, bitte nicht stornieren'], move: ['Nein, verschieben Sie ihn nicht', 'Nein, lassen Sie es so'], unlisted: 'Nein, das hat sich erledigt',
    notRefusal: ['Nein, stornieren Sie ihn', 'Nein, 16:00 passt besser', 'Ich habe es mir anders überlegt'], cancelKept: /bleibt bestehen/u, moveKept: /./u },
  es: { cancel: ['No, no la canceles', 'No, déjala así', 'No gracias, quiero mantener mi cita', 'No canceles mi cita'], move: ['No, no la cambies', 'No, déjala como está'], unlisted: 'No, olvídalo por ahora',
    notRefusal: ['No, cancélala', 'No, a las 16:00 es mejor', 'He cambiado de idea'], cancelKept: /se mantiene/u, moveKept: /./u },
};
const disconnected = (code: string, syscall = 'connect') => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('synthetic'), { code, syscall }) });
for (const { language, named } of LANGUAGES) {
  const w = CHANGE_WORDS[language], no = REFUSALS[language];
  test(`${language}: natural refusals are read, and nothing that asks for something is`, () => {
    for (const text of [...no.cancel, ...no.move]) assert.ok(declinesPendingChange(text), text);
    for (const text of [...no.notRefusal, w.yes, w.reason, w.one, w.it, named, no.unlisted, `${no.cancel[0]}?`]) assert.ok(!declinesPendingChange(text), text);
  });
}
for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) for (const { language, named } of LANGUAGES) {
  const w = CHANGE_WORDS[language], no = REFUSALS[language];
  const asked = async (t: TestContext) => {
    const f = fixture(t, language, { channel });
    Object.assign(incidentConfig, { allowCancellation: true, googleCalendarId: 'cal' });
    await f.say(w.time, 'cancellation');
    const r = await f.say(w.reason, 'booking_continuation');
    assert.equal(r.phase, 'awaiting_cancellation_confirmation', r.reply);
    return f;
  };
  test(`${channel}/${language}: a natural no keeps the appointment, also in words only the router understands`, async t => {
    const f = await asked(t);
    for (const text of [no.cancel[0], no.unlisted]) {
      const r = await f.say(text, 'refusal');
      assert.match(r.reply, no.cancelKept, `${text}: ${r.reply}`);
      assert.equal(boundary.cancellationState(f.session), null);
      await f.say(w.time, 'cancellation'); await f.say(w.reason, 'booking_continuation');
    }
  });
  test(`${channel}/${language}: a natural no leaves the appointment where it is`, async t => {
    const f = fixture(t, language, { channel });
    for (const text of [no.move[0], no.unlisted]) {
      assert.equal((await f.say(named)).phase, 'awaiting_reschedule_confirmation');
      const r = await f.say(text, 'refusal');
      assert.notEqual(r.phase, 'awaiting_reschedule_confirmation', `${text}: ${r.reply}`);
      assert.ok(r.reply && !digits(r.reply).includes('17:00'), r.reply);
    }
    assert.deepEqual(f.moves, []);
  });
  test(`${channel}/${language}: "no, <another time>" is not a refusal of the move`, async t => {
    const f = fixture(t, language, { channel });
    await f.say(named);
    const other = await f.say(no.notRefusal[1], 'refusal');
    assert.match(String(other.phase), /reschedule/u, other.reply);
    assert.deepEqual(f.moves, []);
  });
}
for (const channel of ['telegram', 'whatsapp', 'messenger', 'instagram'] as const) {
  test(`${channel}: a message that never left is sent once more; an uncertain one is not`, async t => {
    const f = fixture(t, 'fa', { channel });
    const text = 'می‌خوام یکی از وقت‌هام رو جابه‌جا کنم';
    for (const code of ['ECONNREFUSED', 'ETIMEDOUT']) {
      f.failures.push(disconnected(code));
      const r = await f.say(text);
      assert.ok(isList(r.reply), `${code}: ${r.reply}`);
      assert.equal(r.reply.match(/1\)/gu)?.length, 1);
    }
    for (const error of [disconnected('ECONNRESET', 'read'), disconnected('ETIMEDOUT', 'read'), disconnected('UND_ERR_SOCKET', '')]) {
      f.failures.push(error);
      assert.equal((await f.say(text)).reply, '', (error as any).cause.code);
      assert.equal(f.failures.length, 0);
    }
    f.failures.push(disconnected('ECONNREFUSED'), disconnected('ECONNREFUSED'));
    assert.equal((await f.say(text)).reply, '');
    assert.equal(f.failures.length, 0);
  });
}
