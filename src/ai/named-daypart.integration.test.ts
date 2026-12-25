/**
 * Regression for the WhatsApp conversation of 2026-12-25, 21:35 CET: "am liebsten vormittags" on an empty Wednesday was answered with 14:00,
 * 14:15 and 14:30. Real native adapters and the shared booking engine; routing is SCRIPTED, calendar and database are in-memory. No network,
 * no paid call.
 */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { incidentConfig, incidentFlags, incidentInbound, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../tests/helpers/p0-incident-knowledge';
import { nothingFreeInDaypart } from './named-daypart';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './understanding/routing/runtime';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const RECIPIENT = '46700000001';
const SERVICE = 'Video Consultation';

/** `busy` are hour ranges on 30 December that are already taken. */
function fixture(t: TestContext, language: string, channel: IncidentChannel, busy: [string, string][] = []) {
  boundary.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T13:14:00Z') });
  const saved = { ...incidentConfig };
  Object.assign(incidentConfig, { language, defaultBookingService: undefined, services: [{ id: 'svc-1', name: SERVICE, active: true, durationMinutes: 20 }],
    workingHours: Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(d => [d, [{ start: '09:00', end: '20:00' }]])) });
  t.after(() => { for (const key of Object.keys(incidentConfig)) delete (incidentConfig as any)[key]; Object.assign(incidentConfig, saved); boundary.reset(); });
  const events = busy.map(([from, to], i) => ({ id: `busy-${i}`, status: 'confirmed', start: { dateTime: `2026-12-30T${from}:00+01:00` }, end: { dateTime: `2026-12-30T${to}:00+01:00` } }));
  const replies: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    replies.push(interceptedIncidentSend(input, init));
    return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: Number(RECIPIENT) } }, message_id: String(replies.length), recipient_id: RECIPIENT,
      messages: [{ id: `wamid.${replies.length}` }], contacts: [{ wa_id: RECIPIENT }] });
  });
  const forbidden = async () => { assert.fail('Unexpected model call or booking mutation'); };
  let intent = 'new_booking';
  boundary.configure({
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${RECIPIENT}` }),
      classifier: { classify: async ({ message }: any) => ({ output: { primaryIntent: intent, secondaryIntents: [], confidence: 0.99, requestsMutation: intent === 'new_booking', asksInformation: false, confirmation: 'none',
        continuesActiveBooking: intent === 'booking_continuation', language, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
        bookingRequest: { serviceMention: intent === 'new_booking' ? SERVICE : '', affirmative: intent === 'new_booking' }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [{ quote: message, intent }] } }) } as any,
    }),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), postProcess: async () => {},
    knowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden, readAppointmentLookupRows: async () => [],
    calendarAdapter: { getCalendarId: () => 'cal', getEvents: async () => events, getEventById: async () => null, checkSlots: forbidden, insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden,
  } as never);
  const session = incidentSession(boundary, channel, RECIPIENT);
  const say = async (text: string, as = 'new_booking') => { intent = as; t.mock.timers.tick(5000); const before = replies.length; await incidentInbound(boundary, channel, text);
    const pending = boundary.pendingStateSnapshot(session) as any;
    const hours = (pending?.pending?.ownedOfferedSlots ?? pending?.ownedOfferedSlots ?? []).map((s: any) => new Date(s.start).toLocaleTimeString('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit' }));
    return { reply: replies.slice(before).join('\n'), hours, pending }; };
  return { say };
}
const W: Record<string, { morning: string; plain: string; follow: string; evening: string }> = {
  en: { morning: `I would like to book ${SERVICE} on Wednesday 30 December, preferably in the morning. What do you have free?`, plain: `I would like to book ${SERVICE} on Wednesday 30 December`, follow: 'In the afternoon, please', evening: `I would like to book ${SERVICE} on 30 December in the evening` },
  sv: { morning: `Jag vill boka ${SERVICE} onsdag den 30 december, helst på förmiddagen. Vad har ni ledigt?`, plain: `Jag vill boka ${SERVICE} onsdag den 30 december`, follow: 'På eftermiddagen tack', evening: `Jag vill boka ${SERVICE} den 30 december på kvällen` },
  de: { morning: `Danke, das hilft mir! Ich würde dann lieber „${SERVICE}“ buchen, am Mittwoch, den 30. Dezember, am liebsten vormittags. Was hättet ihr da frei?`, plain: `Ich möchte ${SERVICE} am Mittwoch, den 30. Dezember buchen`, follow: 'Lieber nachmittags', evening: `Ich möchte ${SERVICE} am 30. Dezember abends buchen` },
  es: { morning: `Quiero reservar ${SERVICE} el miércoles 30 de diciembre, mejor por la mañana. ¿Qué tienen libre?`, plain: `Quiero reservar ${SERVICE} el miércoles 30 de diciembre`, follow: 'Por la tarde, por favor', evening: `Quiero reservar ${SERVICE} el 30 de diciembre por la noche` },
  fa: { morning: `می‌خوام ${SERVICE} رو برای چهارشنبه ۳۰ دسامبر رزرو کنم، ترجیحاً صبح. چه وقت‌هایی خالیه؟`, plain: `می‌خوام ${SERVICE} رو برای چهارشنبه ۳۰ دسامبر رزرو کنم`, follow: 'بعد از ظهر لطفاً', evening: `می‌خوام ${SERVICE} رو برای ۳۰ دسامبر عصر رزرو کنم` },
  ar: { morning: `أريد حجز ${SERVICE} يوم الأربعاء 30 ديسمبر، ويفضل صباحًا. ما المواعيد المتاحة؟`, plain: `أريد حجز ${SERVICE} يوم الأربعاء 30 ديسمبر`, follow: 'بعد الظهر من فضلك', evening: `أريد حجز ${SERVICE} يوم 30 ديسمبر مساءً` },
};
const within = (hours: string[], from: string, to: string, reply: string) => { assert.ok(hours.length, `nothing offered: ${reply}`); for (const h of hours) assert.ok(h >= from && h < to, `${hours} | ${reply}`); };
for (const channel of ['telegram', 'whatsapp'] as const) for (const [language, w] of Object.entries(W)) {
  test(`${channel}/${language}: a wished morning is offered in the morning`, async t => { const r = await fixture(t, language, channel).say(w.morning); within(r.hours, '09:00', '12:00', r.reply); });
  test(`${channel}/${language}: a wished evening is offered in the evening`, async t => { const r = await fixture(t, language, channel).say(w.evening); within(r.hours, '17:00', '20:01', r.reply); });
  test(`${channel}/${language}: naming the afternoon afterwards keeps the day and changes the times`, async t => {
    const f = fixture(t, language, channel); await f.say(w.plain);
    const r = await f.say(w.follow, 'booking_continuation'); within(r.hours, '12:00', '18:00', r.reply);
  });
  test(`${channel}/${language}: a full morning is said to be full, with other times that day`, async t => {
    const r = await fixture(t, language, channel, [['09:00', '12:30']]).say(w.morning);
    within(r.hours, '12:30', '20:01', r.reply);
    assert.ok(r.reply.startsWith(nothingFreeInDaypart('morning', language)), r.reply);
  });
}
for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`${channel}: one of the other times can then be chosen`, async t => {
    const f = fixture(t, 'de', channel, [['09:00', '12:30']]); const offered = await f.say(W.de.morning);
    const r = await f.say(`${offered.hours[0]} Uhr passt mir`, 'booking_continuation');
    const pending = r.pending?.pending ?? r.pending;
    assert.equal(new Date(pending?.dateTime).toLocaleTimeString('sv-SE', { timeZone: 'Europe/Stockholm', hour: '2-digit', minute: '2-digit' }), offered.hours[0], r.reply);
  });
  test(`${channel}: a completely full day still asks for another date`, async t => {
    const r = await fixture(t, 'de', channel, [['08:00', '20:30']]).say(W.de.morning);
    assert.deepEqual(r.hours, []); assert.match(r.reply, /Datum/u);
  });
}
test('German "morgen" (tomorrow) is the whole day, not only the morning', async t => {
  const f = fixture(t, 'de', 'whatsapp'); const r = await f.say(`Ich möchte ${SERVICE} morgen buchen`);
  assert.ok(r.hours.length, r.reply); assert.equal((r.pending?.pending ?? r.pending)?.availabilityConstraint?.daypart, undefined);
});
