/**
 * Three defects reported from live conversations on 2026-12-22: a spoken time that repeated the offers, a natural yes to a move that was
 * not accepted, and Persian dates that switched calendar between replies. Real native adapters and the shared engine; routing is SCRIPTED,
 * calendar and database are in-memory. No network, no paid call.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { incidentChannels, incidentConfig, incidentFlags, incidentInbound, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../tests/helpers/p0-incident-knowledge';
import { approvesProposedMove } from './reschedule-consent';
import { readSpokenClock } from './spoken-clock';
import { renderCancellationConfirmation } from './cancellation-policy';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './understanding/routing/runtime';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const RECIPIENT = '46700000001';
const at = (local: string) => new Date(`${local}:00+01:00`).toISOString();
const later = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();

function fixture(t: TestContext, language: string, channel: IncidentChannel = 'telegram', appointments: string[] = []) {
  boundary.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T13:14:00Z') });
  const saved = { ...incidentConfig };
  // Only 15:15, 15:30 and 15:45 are free on Wednesday.
  Object.assign(incidentConfig, { language, googleCalendarId: 'cal', allowCancellation: true, cancellationDeadlineMinutes: 45, cancellationFeeEnabled: false, cancellationFeeAmount: 0, cancellationFeeCurrency: 'SEK', services: [{ id: 'video', name: 'Video Consultation', durationMinutes: 15 }],
    workingHours: Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(d => [d, [{ start: '09:00', end: '20:00' }]])) });
  t.after(() => { for (const key of Object.keys(incidentConfig)) delete (incidentConfig as any)[key]; Object.assign(incidentConfig, saved); boundary.reset(); });
  const rows = appointments.map((start, i) => ({ id: `row-${i + 1}`, business_id: 77, platform: channel, user_id: RECIPIENT, service: 'Video Consultation',
    customer_name: 'Sara Synthetic', phone_number: '0700000031', start_time: at(start), end_time: later(at(start), 15), status: 'booked' }));
  const events: any[] = rows.map(r => ({ id: r.id.replace('row', 'event'), etag: '"v1"', status: 'confirmed', start: { dateTime: r.start_time }, end: { dateTime: r.end_time },
    extendedProperties: { private: { platform: channel, userId: RECIPIENT, businessId: '77' } } }));
  if (!rows.length) for (const [from, to] of [['09:00', '15:15'], ['16:00', '20:00']])
    events.push({ id: `busy-${from}`, status: 'confirmed', start: { dateTime: at(`2026-12-23T${from}`) }, end: { dateTime: at(`2026-12-23T${to}`) } });
  const replies: string[] = [], moves: string[] = [];
  let intent = 'new_booking';
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    replies.push(interceptedIncidentSend(input, init));
    return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: Number(RECIPIENT) } }, message_id: String(replies.length), recipient_id: RECIPIENT,
      messages: [{ id: `wamid.${replies.length}` }], contacts: [{ wa_id: RECIPIENT }] });
  });
  const forbidden = async () => { assert.fail('Unexpected model call or booking mutation'); };
  boundary.configure({
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${RECIPIENT}` }),
      classifier: { classify: async ({ message }: any) => { const act = ['new_booking', 'reschedule', 'cancellation'].includes(intent);
        return { output: { primaryIntent: intent, secondaryIntents: [], confidence: 0.99, requestsMutation: act, asksInformation: false, confirmation: intent === 'confirmation' ? 'affirmed' : 'none',
          continuesActiveBooking: intent === 'booking_continuation', language, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
          bookingRequest: { serviceMention: message.includes('Video Consultation') ? 'Video Consultation' : '', affirmative: act }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [{ quote: message, intent }] } }; } } as any,
    }),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), postProcess: async () => {},
    knowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden, notifyReschedule: async () => true, savePendingBooking: async () => true,
    readAppointmentLookupRows: async (_: string, from: string, to: string) => rows.filter(r => r.start_time >= from && r.start_time <= to),
    validateAppointment: async (a: any) => { const r = rows.find(r => r.id === a.id); return r ? { ...a, start: r.start_time, end: r.end_time, status: r.status } : null; },
    calendarAdapter: { getCalendarId: () => 'cal', getEvents: async () => events, getEventById: async (id: string) => events.find(e => e.id === id) ?? null, checkSlots: async () => ({ available_slots_string: '' }),
      insertAppointment: forbidden, cancelAppointment: forbidden,
      updateAppointment: async (id: string, start: string, duration: number) => { const e = events.find(e => e.id === id)!; moves.push(`${id} ${start}`);
        e.start.dateTime = new Date(start).toISOString(); e.end.dateTime = later(start, duration); return { success: true }; } },
    updateAppointmentRow: async (a: any, start: string, end: string) => { const r = rows.find(r => r.id === a.id)!; Object.assign(r, { start_time: start, end_time: end }); return { ...r }; },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden,
  } as never);
  const session = incidentSession(boundary, channel, RECIPIENT);
  return { moves, replies, say: async (text: string, as: string) => { intent = as; t.mock.timers.tick(5000); const before = replies.length; await incidentInbound(boundary, channel, text);
    return { reply: replies.slice(before).join('\n'), pending: (boundary as any).pendingStateSnapshot?.(session) ?? null, phase: (boundary.appointmentOperationState(session) as any).phase }; } };
}

const ASK: Record<string, string> = {
  fa: 'می‌خوام برای ۲۳ دسامبر بعد از ساعت ۱۵:۰۰ Video Consultation رزرو کنم', ar: 'أريد حجز Video Consultation يوم 23 ديسمبر بعد الساعة 15:00', sv: 'Jag vill boka Video Consultation den 23 december efter 15:00',
  en: 'I want to book a Video Consultation on 23 December after 15:00', de: 'Ich möchte eine Video Consultation am 23. Dezember nach 15:00 buchen', es: 'Quiero reservar una Video Consultation el 23 de diciembre después de las 15:00',
};
const SPOKEN: Record<string, string[]> = {
  fa: ['سه و نیم برام عالیه، اون موقع دیگه کارم تموم شده', 'سه و نیم خوبه', '۳:۳۰ عالیه'], ar: ['الثالثة والنصف تناسبني، أكون قد أنهيت عملي', '٣:٣٠ مناسب'], sv: ['halv fyra passar perfekt, då har jag slutat jobbet', '15.30 blir bra'],
  en: ['three thirty is perfect, I will be done with work by then', 'half past three works', '3:30 is great'], de: ['halb vier passt super, dann habe ich Feierabend', 'drei Uhr dreißig passt'], es: ['tres y media me va genial, ya habré salido del trabajo', 'las tres y media está bien'],
};

for (const [language, answers] of Object.entries(SPOKEN)) for (const answer of answers) for (const channel of language === 'fa' ? incidentChannels : ['telegram'] as const)
  test(`1 ${channel}/${language}: "${answer}" selects the offered 15:30`, async t => {
    const f = fixture(t, language, channel);
    const offer = await f.say(ASK[language], 'new_booking');
    assert.match(offer.reply, /15:15[\s\S]*15:30[\s\S]*15:45/u);
    const next = await f.say(answer, 'booking_continuation');
    assert.equal(next.pending?.dateTime && new Date(next.pending.dateTime).toISOString(), at('2026-12-23T15:30'), next.reply);
    assert.doesNotMatch(next.reply, /15:15/u);
    assert.deepEqual(f.moves, []);
  });

for (const answer of ['سه و نیم نمی‌تونم', 'ساعت سه و نیم نمی‌تونم', 'سه و ربع یا سه و نیم؟', 'چهار و نیم خوبه', 'یک و نیم ساعت طول می‌کشه'])
  test(`1 fa: "${answer}" selects nothing`, async t => {
    const f = fixture(t, 'fa');
    await f.say(ASK.fa, 'new_booking');
    assert.ok(!(await f.say(answer, 'booking_continuation')).pending?.dateTime);
  });

test('1 a stated minute is read only against the offers', () => {
  const offered = [915, 930, 945], open = [{ start: 540, end: 1200 }];
  for (const [text, time] of [['سه و ربع خوبه', '15:15'], ['سه و چهل و پنج دقیقه', '15:45'], ['یک ربع به چهار', '15:45'], ['three forty-five please', '15:45'], ['tre och femton', null], ['tres y cuarto', '15:15'], ['cuatro menos cuarto', '15:45'], ['الثالثة والربع', '15:15'], ['الرابعة إلا ربع', '15:45'], ['kvart över tre', '15:15'], ['viertel vor vier', '15:45'], ['2', null], ['number 3', null], ['3:30 or 3:45', null]] as const)
    assert.equal(/klockan (\d\d:\d\d)/u.exec(readSpokenClock(text, { offered, open }).text)?.[1] ?? null, time, text);
  assert.equal(readSpokenClock('سه و نیم خوبه', { open }).text, 'سه و نیم خوبه');
});

const MOVE: Record<string, { request: string; yes: string[]; no: string[] }> = {
  fa: { request: 'نوبتم رو به ۲۹ دسامبر ساعت ۱۶:۰۰ منتقل کن', yes: ['بله، لطفاً همین تغییر رو انجام بدید', 'لطفاً همین تغییر را انجام دهید'], no: ['اگه بشه همین تغییر رو انجام بدید', 'بله، ولی تغییرش بدید به ساعت ۱۷:۰۰', 'نه، این تغییر رو انجام ندید', 'شاید این تغییر رو انجام بدید', 'بله، یه تغییر دیگه انجام بدید', 'همین تغییر رو انجام می‌دید؟'] },
  ar: { request: 'انقل موعدي إلى 29 ديسمبر الساعة 16:00', yes: ['نعم، من فضلك نفّذ هذا التغيير', 'نعم، قم بإجراء هذا التغيير من فضلك'], no: ['نعم إذا كان مجانياً نفذ هذا التغيير', 'لا تنفذ هذا التغيير', 'نفذ تغييراً آخر'] },
  sv: { request: 'Flytta min tid till 29 december kl 16:00', yes: ['Ja tack, gör den ändringen', 'Ja, genomför ändringen', 'Ja, flytta min bokning'], no: ['Ja, om det är gratis gör den ändringen', 'Gör inte den ändringen', 'Kanske, gör den ändringen', 'Ja, gör en annan ändring', 'Ja, gör den ändringen på fredag'] },
  en: { request: 'Move my appointment to 29 December at 16:00', yes: ['Yes, please make this change', 'Please go ahead and make that change', 'Yes, move it'], no: ['Yes, make this change if it is free', 'Do not make this change', 'Yes, make another change', 'Yes, make this change but at 17:00', 'Change my appointment please', 'Will you make this change?'] },
  de: { request: 'Verschieben Sie meinen Termin auf den 29. Dezember um 16:00', yes: ['Ja, bitte führen Sie diese Änderung durch', 'Ja, bitte verschieben'], no: ['Ja, falls es kostenlos ist, diese Änderung', 'Bitte nehmen Sie diese Änderung nicht vor', 'Ja, eine andere Änderung bitte'] },
  es: { request: 'Cambia mi cita al 29 de diciembre a las 16:00', yes: ['Sí, por favor haga este cambio', 'Sí, realice el cambio'], no: ['Sí, si es gratis haga este cambio', 'No haga este cambio', 'Sí, haga otro cambio'] },
};
for (const [language, row] of Object.entries(MOVE)) {
  for (const yes of row.yes) for (const channel of language === 'fa' ? incidentChannels : ['telegram'] as const) for (const as of ['confirmation', 'reschedule'])
    test(`2 ${channel}/${language}: "${yes}" (${as}) moves the appointment once`, async t => {
      const f = fixture(t, language, channel, ['2026-12-23T15:30']);
      const offer = await f.say(row.request, 'reschedule');
      assert.equal(offer.phase, 'awaiting_reschedule_confirmation', offer.reply);
      assert.deepEqual(f.moves, []);
      await f.say(yes, as);
      assert.deepEqual(f.moves, ['event-1 2026-12-29T16:00:00+01:00']);
      await f.say(yes, as);
      assert.equal(f.moves.length, 1, 'a repeated yes moves nothing again');
    });
  for (const no of row.no) test(`2 ${language}: "${no}" is not consent`, async t => {
    assert.equal(approvesProposedMove(no), false);
    const f = fixture(t, language, 'telegram', ['2026-12-23T15:30']);
    await f.say(row.request, 'reschedule');
    await f.say(no, 'reschedule');
    assert.deepEqual(f.moves, []);
  });
}

const JALALI = /فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|(?<!\p{L})دی(?!\p{L})|بهمن|اسفند|۱۴۰۵|1405/u;
const MONTH: Record<string, RegExp> = { fa: /۲۳ دسامبر/u, ar: /23 ديسمبر/u, sv: /23 december/u, en: /23 December/u, de: /23\. Dezember/u, es: /23 de diciembre/u };
const TWO = ['2026-12-23T15:30', '2026-12-29T13:00'];
const LIST: Record<string, [string, string, string]> = {
  fa: ['می‌خوام یکی از وقت‌هام رو به ساعت ۱۷:۰۰ همون روز منتقل کنم', 'می‌خوام یکی از نوبت‌هام رو لغو کنم', 'مریض شدم'], ar: ['أريد نقل أحد مواعيدي إلى الساعة 17:00 في نفس اليوم', 'أريد إلغاء أحد مواعيدي', 'أنا مريض'],
  sv: ['Jag vill flytta en av mina tider till 17:00 samma dag', 'Jag vill avboka en av mina tider', 'Jag är sjuk'], en: ['I want to move one of my appointments to 17:00 the same day', 'I want to cancel one of my appointments', 'I am ill'],
  de: ['Ich möchte einen meiner Termine auf 17:00 am selben Tag verschieben', 'Ich möchte einen meiner Termine stornieren', 'Ich bin krank'], es: ['Quiero cambiar una de mis citas a las 17:00 el mismo día', 'Quiero cancelar una de mis citas', 'Estoy enfermo'],
};
for (const [language, [move, cancel, reason]] of Object.entries(LIST)) for (const channel of language === 'fa' ? incidentChannels : ['telegram'] as const)
  test(`3 ${channel}/${language}: list, reschedule and cancellation show the same Gregorian date`, async t => {
    const f = fixture(t, language, channel, TWO);
    const seen = [(await f.say(move, 'reschedule')).reply, (await f.say('1', 'booking_continuation')).reply];
    const g = await (async () => { t.mock.timers.reset(); t.mock.reset(); return fixture(t, language, channel, TWO); })();
    seen.push((await g.say(cancel, 'cancellation')).reply); await g.say('1', 'booking_continuation'); seen.push((await g.say(reason, 'booking_continuation')).reply);
    for (const reply of seen) { assert.match(reply, MONTH[language], JSON.stringify(seen)); assert.doesNotMatch(reply, JALALI); }
    assert.deepEqual([...f.moves, ...g.moves], []);
  });
test('3 the cancellation question is Gregorian in Persian', () => {
  const text = renderCancellationConfirmation({ appointmentId: 'a', eventId: 'e', businessId: '77', service: '', start: at(TWO[0]), end: later(at(TWO[0]), 15) } as any, { feeAmount: 0, currency: 'SEK' } as any, 'fa', false)!;
  assert.match(text, /۲۳ دسامبر/u); assert.doesNotMatch(text, JALALI);
});

// "23 December after 15:00" is a limit on that day; "after 23 December" is a later day.
const ON_THE_DAY: Record<string, string[]> = {
  sv: ['Jag vill boka Video Consultation den 23 december efter 15:00', 'Jag vill boka Video Consultation 23 december efter 15', 'Jag vill boka Video Consultation efter 15:00 den 23 december', 'Jag vill boka Video Consultation den 23 december efter 15.00', 'Jag vill boka Video Consultation på onsdag efter 15:00', 'Jag vill boka Video Consultation imorgon efter 15:00'],
  en: ['I want to book a Video Consultation on 23 December after 15:00', 'I want to book a Video Consultation after 15:00 on 23 December', 'I want to book a Video Consultation tomorrow after 15:00'],
  de: ['Ich möchte eine Video Consultation am 23. Dezember nach 15:00 buchen', 'Ich möchte eine Video Consultation am 23. Dezember nach 15 Uhr buchen', 'Ich möchte eine Video Consultation am Mittwoch nach 15:00 buchen'],
  es: ['Quiero reservar una Video Consultation el 23 de diciembre después de 15:00', 'Quiero reservar una Video Consultation el 23 de diciembre después de las 15:00', 'Quiero reservar una Video Consultation mañana después de 15:00'],
  fa: ['می‌خوام برای ۲۳ دسامبر بعد از ۱۵:۰۰ Video Consultation رزرو کنم', 'می‌خوام برای ۲۳ دسامبر بعد از ساعت ۱۵ Video Consultation رزرو کنم', 'می‌خوام برای فردا بعد از ۱۵:۰۰ Video Consultation رزرو کنم'],
  ar: ['أريد حجز Video Consultation يوم 23 ديسمبر بعد 15:00', 'أريد حجز Video Consultation يوم 23 ديسمبر بعد ١٥:٠٠', 'أريد حجز Video Consultation يوم الأربعاء بعد 15:00'],
};
const PAST_THE_DAY: Record<string, string> = {
  sv: 'Jag vill boka Video Consultation efter den 23 december', en: 'I want to book a Video Consultation after 23 December', de: 'Ich möchte eine Video Consultation nach dem 23. Dezember buchen',
  es: 'Quiero reservar una Video Consultation después del 23 de diciembre', fa: 'می‌خوام بعد از ۲۳ دسامبر Video Consultation رزرو کنم', ar: 'أريد حجز Video Consultation بعد 23 ديسمبر',
};
for (const [language, requests] of Object.entries(ON_THE_DAY)) for (const text of requests)
  test(`4 ${language}: "${text}" stays on 23 December`, async t => {
    const { reply, pending } = await fixture(t, language).say(text, 'new_booking');
    assert.equal(pending?.selectedDate, '2026-12-23', reply);
    assert.match(reply, /15:15[\s\S]*15:30[\s\S]*15:45/u);
  });
for (const [language, text] of Object.entries(PAST_THE_DAY)) test(`4 ${language}: "${text}" still starts after that day`, async t => {
  const { reply, pending } = await fixture(t, language).say(text, 'new_booking');
  assert.ok((pending?.availabilityStartDate ?? pending?.selectedDate) >= '2026-12-24', `${pending?.availabilityStartDate} ${reply}`);
});
