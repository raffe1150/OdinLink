/**
 * Regression for the WhatsApp conversation of 2026-12-25, 16:49 CET: two appointments, "which one do you mean?", and the answer "The Tuesday one
 * please, but keep the Monday appointment" started a new booking; "cancel Tuesday, keep Monday" picked Monday. Real native adapters and the
 * shared booking engine; routing is SCRIPTED, calendar and database are in-memory. No network, no paid call.
 */
import { withoutKeptAppointments } from './kept-appointment';
import { getBookingWeekdayReference, namesSeveralWeekdays } from './booking-intelligence';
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


const TWO = ['2026-12-28T14:15', '2026-12-29T11:30'];
const start = (t: TestContext, language: string, channel: IncidentChannel, starts = TWO) => {
  const f = fixture(t, language, { channel, starts });
  Object.assign(incidentConfig, { allowCancellation: true, allow_cancellation: true });
  return { ...f, held: () => { const s = (boundary.cancellationState(f.session) as any)?.appointment?.start; return s ? new Date(s).getUTCDate() : null; } };
};
const W: Record<string, { cancel: string; move: string; tuesday: string[]; unclear: string[]; fresh: string; moveAnswer: string }> = {
  en: { cancel: 'I want to cancel one of my appointments', move: 'I want to move one of my appointments to 17:00 the same day',
    tuesday: ['The Tuesday one please', 'The Tuesday one please, but keep the Monday appointment', 'The appointment on Tuesday', 'Cancel Tuesday, keep Monday', 'Keep Monday, cancel Tuesday', 'Cancel Tuesday and leave Monday as it is', 'Cancel 29 December, keep 28 December', 'Number 2, but keep number 1'],
    unclear: ['Keep the Monday one', 'Monday or Tuesday, not sure', 'Keep Monday cancel Tuesday'], fresh: 'I want to book a new appointment on Tuesday', moveAnswer: 'The Tuesday appointment, keep the Monday appointment' },
  sv: { cancel: 'Jag vill avboka en av mina tider', move: 'Jag vill flytta en av mina tider till 17:00 samma dag',
    tuesday: ['Den på tisdag tack', 'Den på tisdag, men behåll måndagstiden', 'Tiden på tisdag', 'Avboka tisdag, behåll måndag', 'Behåll måndag, avboka tisdag', 'Avboka tisdag men låt måndag vara kvar', 'Nummer 2, men behåll nummer 1'],
    unclear: ['Behåll tiden på måndag', 'Måndag eller tisdag, vet inte'], fresh: 'Jag vill boka en ny tid på tisdag', moveAnswer: 'Tiden på tisdag, behåll tiden på måndag' },
  de: { cancel: 'Ich möchte einen meiner Termine absagen', move: 'Ich möchte einen meiner Termine auf 17:00 am selben Tag verschieben',
    tuesday: ['Den am Dienstag bitte', 'Den am Dienstag bitte, aber den Termin am Montag behalten', 'Den Termin am Dienstag', 'Dienstag absagen, Montag behalten', 'Montag behalten, Dienstag absagen', 'Dienstag absagen, aber Montag bitte nicht absagen', 'Nummer 2, aber Nummer 1 behalten'],
    unclear: ['Den Termin am Montag behalten', 'Montag oder Dienstag, weiß nicht'], fresh: 'Ich möchte einen neuen Termin buchen am Dienstag', moveAnswer: 'Den Termin am Dienstag, den Termin am Montag behalten' },
  es: { cancel: 'Quiero cancelar una de mis citas', move: 'Quiero cambiar una de mis citas a las 17:00 el mismo día',
    tuesday: ['La del martes por favor', 'La del martes, pero mantén la cita del lunes', 'La cita del martes', 'Cancela el martes y mantén el lunes', 'Mantén el lunes, cancela el martes', 'Cancela el martes, pero no canceles el lunes', 'La número 2, pero deja la número 1'],
    unclear: ['Mantén la cita del lunes', 'Lunes o martes, no sé'], fresh: 'Quiero reservar una nueva cita el martes', moveAnswer: 'La cita del martes, mantén la cita del lunes' },
  fa: { cancel: 'می‌خوام یکی از نوبت‌هام رو لغو کنم', move: 'می‌خوام یکی از وقت‌هام رو به ساعت ۱۷:۰۰ همون روز منتقل کنم',
    tuesday: ['همون سه‌شنبه لطفا', 'همون سه‌شنبه، ولی نوبت دوشنبه بمونه', 'نوبت سه‌شنبه', 'سه‌شنبه رو لغو کن، دوشنبه بمونه', 'دوشنبه بمونه، سه‌شنبه رو لغو کن', 'سه‌شنبه رو لغو کن ولی دوشنبه رو نگه دار', 'شماره ۲، ولی شماره ۱ بمونه'],
    unclear: ['نوبت دوشنبه بمونه', 'دوشنبه یا سه‌شنبه، نمی‌دونم'], fresh: 'می‌خوام یه نوبت جدید برای سه‌شنبه رزرو کنم', moveAnswer: 'نوبت سه‌شنبه، نوبت دوشنبه بمونه' },
  ar: { cancel: 'أريد إلغاء أحد مواعيدي', move: 'أريد تغيير موعدي إلى الساعة 17:00 في نفس اليوم',
    tuesday: ['موعد الثلاثاء من فضلك', 'موعد الثلاثاء، لكن أبقِ موعد الاثنين', 'الموعد يوم الثلاثاء', 'ألغِ الثلاثاء وأبقِ الاثنين', 'أبقِ الاثنين وألغِ الثلاثاء', 'رقم 2، لكن أبقِ رقم 1'],
    unclear: ['أبقِ موعد الاثنين', 'الاثنين أو الثلاثاء، لست متأكدا'], fresh: 'أريد حجز موعد جديد يوم الثلاثاء', moveAnswer: 'موعد الثلاثاء، أبقِ موعد الاثنين' },
};
for (const channel of ['whatsapp', 'telegram'] as const) for (const [language, w] of Object.entries(W)) {
  for (const answer of w.tuesday) test(`${channel}/${language}: "${answer}" chooses Tuesday, and nothing is cancelled yet`, async t => {
    const f = start(t, language, channel);
    assert.ok(isList((await f.say(w.cancel, 'cancellation')).reply));
    const r = await f.say(answer, 'cancellation');
    assert.equal(f.held(), 29, r.reply);
    assert.match(String(r.phase), /cancel/u);
    assert.ok(f.rows.every(row => row.status === 'booked'));
  });
  for (const answer of w.unclear) test(`${channel}/${language}: "${answer}" chooses nothing and asks again`, async t => {
    const f = start(t, language, channel);
    await f.say(w.cancel, 'cancellation');
    for (const routed of ['clarification', 'cancellation']) {
      const r = await f.say(answer, routed);
      assert.equal(f.held(), null, r.reply);
      if (routed === 'cancellation') assert.ok(isList(r.reply), r.reply);
    }
  });
  test(`${channel}/${language}: naming both days in the first request takes Tuesday or asks, never Monday`, async t => {
    const f = start(t, language, channel);
    const r = await f.say(w.tuesday.find(a => /cancel|avboka|absagen|لغو|لغِ/iu.test(a))!, 'cancellation');
    assert.ok(f.held() === 29 || isList(r.reply), r.reply);
  });
  test(`${channel}/${language}: a real request for a new appointment still leaves the list`, async t => {
    const f = start(t, language, channel);
    await f.say(w.cancel, 'cancellation');
    let reply = ''; try { reply = (await f.say(w.fresh, 'new_booking')).reply; } catch { /* the scripted calendar offers no slots */ }
    assert.equal(f.held(), null); assert.equal(isList(reply), false, reply);
  });
  test(`${channel}/${language}: the same answer moves the Tuesday appointment, not the kept one`, async t => {
    const f = start(t, language, channel);
    const list = await f.say(w.move);
    assert.ok(isList(list.reply), list.reply);
    const r = await f.say(w.moveAnswer, 'booking_continuation');
    assert.match(String(r.phase), /reschedule/u, r.reply);
    assert.match(r.reply.normalize('NFKC').replace(/[۰-۹٠-٩]/gu, d => String(d.charCodeAt(0) & 15)), /29/u, r.reply);
    assert.deepEqual(f.moves, []);
  });
}
test('"cancel Tuesday and don\'t cancel Monday" never takes Monday', async t => {
  const f = start(t, 'en', 'whatsapp');
  await f.say(W.en.cancel, 'cancellation');
  await f.say("Cancel Tuesday and don't cancel Monday", 'cancellation');
  assert.notEqual(f.held(), 28);
});
test('only the kept part is removed; everything else stays as written', () => {
  for (const [text, rest] of [['Cancel Tuesday at 11:30, keep Monday at 14:15', 'Cancel Tuesday at 11:30'], ['The Tuesday one please', 'The Tuesday one please'],
    ["I can't keep the Tuesday one", "I can't keep the Tuesday one"], ['Avboka den 29.12, behåll den 28.12', 'Avboka den 29.12'], ['Keep Monday', '']]) assert.equal(withoutKeptAppointments(text), rest);
});
test('each weekday name is one weekday in every language and spelling', () => {
  const days = [['Sunday', 'söndag', 'Sonntag', 'domingo', 'یکشنبه', 'یک‌شنبه', 'یک شنبه', 'الأحد'], ['Monday', 'måndag', 'Montag', 'lunes', 'دوشنبه', 'دو‌شنبه', 'دو شنبه', 'الاثنين'],
    ['Tuesday', 'tisdag', 'Dienstag', 'martes', 'سه‌شنبه', 'سه شنبه', 'سهشنبه', 'الثلاثاء'], ['Wednesday', 'onsdag', 'Mittwoch', 'miércoles', 'چهارشنبه', 'چهار‌شنبه', 'چهار شنبه', 'الأربعاء'],
    ['Thursday', 'torsdag', 'Donnerstag', 'jueves', 'پنجشنبه', 'پنج‌شنبه', 'پنج شنبه', 'الخميس'], ['Friday', 'fredag', 'Freitag', 'viernes', 'جمعه', 'الجمعة'], ['Saturday', 'lördag', 'Samstag', 'sábado', 'شنبه', 'السبت']];
  days.forEach((names, weekday) => names.forEach(name => {
    assert.equal(getBookingWeekdayReference(name)?.weekday, weekday, name);
    assert.equal(namesSeveralWeekdays(name), false, name);
  }));
  for (const text of ['شنبه یا چهارشنبه', 'Monday or Tuesday', 'الاثنين أو الثلاثاء']) assert.equal(namesSeveralWeekdays(text), true, text);
});
