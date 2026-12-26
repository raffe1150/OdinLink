/**
 * Regression for the WhatsApp conversation of 2026-12-25, 21:04 CET: "Yes, please go ahead and cancel it." did not count as a yes, so the
 * cancellation question was asked again. Real native adapters and the shared booking engine; routing is SCRIPTED, calendar and database are
 * in-memory. No network, no paid call.
 */
import { approvesPendingCancellation } from './cancellation-consent';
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
  const replies: string[] = [], moves: string[] = [], cancelled: string[] = [];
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
      insertAppointment: forbidden,
      cancelAppointment: async (id: string) => { cancelled.push(id); return { success: true, outcome: 'deleted' }; },
      cancellationEventState: async (id: string) => cancelled.includes(id) ? 'deleted' : 'active', verifyEventDeleted: async (id: string) => cancelled.includes(id),
      updateAppointment: async (id: string, start: string, duration: number) => { const e = events.find(e => e.id === id)!; moves.push(`${id} ${start}`);
        e.start.dateTime = new Date(start).toISOString(); e.end.dateTime = new Date(Date.parse(start) + duration * 60_000).toISOString(); return { success: true }; } },
    updateAppointmentRow: async (a: any, start: string, end: string) => { const r = rows.find(r => r.id === a.id)!; Object.assign(r, { start_time: start, end_time: end }); return { ...r }; },
    recordAppointment: forbidden, cancelAppointmentRow: async (a: any) => { const r = rows.find(r => r.id === a.id)!; r.status = 'cancelled'; return { ...r }; }, loadCancellationConfig: async (id: string) => ({ id, allowCancellation: true, googleCalendarId: 'cal' }),
  } as never);
  const session = incidentSession(boundary, channel, RECIPIENT);
  if (options.justBooked) {
    const booked = rows[options.justBooked.position - 1];
    boundary.seedRecentCompletedBooking(session, language, { ok: true, bookingId: booked.id, businessId: '77', serviceName: booked.service, startTime: booked.start_time,
      customerName: booked.customer_name, customerPhone: booked.phone_number, sourceChannel: channel } as any, 30);
  }
  const say = async (text: string, as = 'reschedule') => { intent = as; t.mock.timers.tick(5000); const before = replies.length; await incidentInbound(boundary, channel, text);
    return { reply: replies.slice(before).join('\n'), phase: (boundary.appointmentOperationState(session) as any).phase, selection: (boundary.pendingStateSnapshot?.(session) as any)?.selection }; };
  return { say, cancelled, moves, rows, session, failures, counts: () => ({ routed, lookups }) };
}

const W: Record<string, { cancel: string; pick: string; reason: string; yes: string[]; not: string[] }> = {
  en: { cancel: 'I need to cancel my appointment.', pick: 'The Tuesday one please', reason: 'Something came up at work',
    yes: ['Yes, please go ahead and cancel it.', 'Yes, cancel it', 'Yes please cancel the appointment', 'Yes, I want to cancel my appointment', 'Sure, thanks', 'Please cancel it', 'Go ahead', 'Yes, I confirm', 'Okay, cancel it then'],
    not: ['Yes, but keep it', 'Yes, but is there a fee?', 'Yes, cancel Monday instead', 'Yes if it is free', 'Yes, move it to Friday', 'Yes, cancel both', 'Yes, my appointment', 'Yes, confirm my appointment', 'Yes, I want it', "Yes, don't cancel it", 'Yes, cancel the other one', 'Okay', 'Thank you', 'Cancel my appointment', 'Yes, cancel it at 14:15', 'Can you cancel it?'] },
  sv: { cancel: 'Jag behöver avboka min tid.', pick: 'Den på tisdag tack', reason: 'Det dök upp något på jobbet',
    yes: ['Ja, avboka den tack', 'Ja, gör det', 'Ja tack, avboka tiden', 'Ja, jag vill avboka', 'Avboka den tack'],
    not: ['Ja, men behåll den', 'Ja, avboka måndag istället', 'Ja, avboka den inte', 'Ja, om det är gratis', 'Ja, min tid', 'Ja, flytta den', 'Ja, avboka båda', 'Okej', 'Ja, vad kostar det?'] },
  de: { cancel: 'Ich muss meinen Termin absagen.', pick: 'Den am Dienstag bitte', reason: 'Mir ist etwas bei der Arbeit dazwischengekommen',
    yes: ['Ja, bitte stornieren', 'Ja, stornieren Sie den Termin bitte', 'Ja, sagen Sie den Termin bitte ab', 'Ja, machen Sie das', 'Ja, ich möchte ihn stornieren'],
    not: ['Ja, aber nicht stornieren', 'Ja, stornieren Sie ihn nicht', 'Ja, lieber den am Montag', 'Ja, wenn es kostenlos ist', 'Ja, meinen Termin', 'Ja, bestätigen Sie meinen Termin', 'Ja, beide stornieren', 'Ja, verschieben Sie ihn'] },
  es: { cancel: 'Necesito cancelar mi cita.', pick: 'La del martes por favor', reason: 'Me surgió algo en el trabajo',
    yes: ['Sí, cancélala por favor', 'Sí, adelante', 'Sí, quiero cancelar mi cita', 'Sí, puede cancelarla', 'Cancélela, gracias'],
    not: ['Sí, pero no la canceles', 'Sí, mejor la del lunes', 'Sí, si es gratis', 'Sí, reserva', 'Sí, mi cita', 'Sí, cancela las dos', 'Sí, cámbiala', 'Vale', 'Sí, ¿cuánto cuesta?'] },
  fa: { cancel: 'می‌خوام نوبتم رو لغو کنم.', pick: 'سه‌شنبه لطفاً', reason: 'یه کاری توی محل کارم پیش اومد',
    yes: ['بله لطفاً لغوش کن', 'بله، لغو کنید', 'آره لغو کن', 'بله می‌خوام لغو بشه', 'بله نوبتم رو لغو کنید', 'لغوش کنید ممنون', 'بله انجامش بدید'],
    not: ['بله ولی دوشنبه را لغو کن', 'بله لغو نکن', 'بله لغوش نکنید', 'بله اگر رایگان است', 'بله نوبتم', 'بله ثبت کنید', 'بله هر دو رو لغو کن', 'بله عوضش کن', 'باشه', 'بله هزینه داره؟'] },
  ar: { cancel: 'أحتاج إلى إلغاء موعدي.', pick: 'موعد الثلاثاء من فضلك', reason: 'طرأ أمر في العمل',
    yes: ['نعم، ألغِ الموعد من فضلك', 'نعم، تفضل بالإلغاء', 'نعم، ألغه', 'نعم أريد إلغاء موعدي', 'نعم، قم بإلغائه'],
    not: ['نعم، لكن لا تلغه', 'نعم، لا تلغ الموعد', 'نعم، ألغ موعد الاثنين', 'نعم إذا كان مجانيًا', 'نعم، موعدي', 'نعم، أكد موعدي', 'نعم، ألغ الموعدين', 'نعم، غيّره', 'حسنًا', 'نعم، هل توجد رسوم؟'] },
};
/** 2026-12-26: "Danke dir!" after a clear yes made the bot ask again. Courtesy never decides anything, in either direction. */
const POLITE: Record<string, { yes: string[]; not: string[] }> = {
  en: { yes: ["Yes please cancel it, thank you so much!", "Yes, cancel it. Thanks a lot for your help!", "Sorry, yes, cancel it please. Have a nice day!"], not: ["Thank you so much!", "Sorry", "No, thank you so much", "Thanks a lot, but keep it", "Yes, thanks, but cancel Monday"] },
  sv: { yes: ["Ja tack, avboka den. Tack så mycket!", "Ja, avboka den tack. Tack för hjälpen!", "Ja, avboka tiden. Förlåt för besväret, ha en bra dag!"], not: ["Tack så mycket!", "Nej tack", "Tack för hjälpen, men behåll den", "Förlåt"] },
  de: { yes: ["Ja, bitte storniere den Termin. Danke dir!", "Ja, bitte. Vielen Dank!", "Ja, danke schön", "Ja, bitte absagen. Tut mir leid, schönen Tag noch!", "Ja, stornieren Sie ihn bitte. Danke Ihnen für die Hilfe"], not: ["Danke dir!", "Vielen Dank", "Nein, danke dir", "Danke dir, aber ich komme doch", "Ja, danke, aber nur den am Montag", "Tut mir leid"] },
  es: { yes: ["Sí, cancélala. ¡Muchas gracias!", "Sí, por favor cancela la cita. Perdón por las molestias"], not: ["¡Muchas gracias!", "No, muchas gracias", "Muchas gracias, pero la mantengo", "Lo siento"] },
  fa: { yes: ["بله لغوش کن، خیلی ممنون", "بله لطفا لغو کنید، دستتون درد نکنه", "ببخشید، بله لغوش کنید. روز خوش"], not: ["خیلی ممنون", "نه خیلی ممنون", "خیلی ممنون ولی نگهش دار", "ببخشید"] },
  ar: { yes: ["نعم، ألغِ الموعد. شكرا جزيلا", "نعم من فضلك ألغه، شكرًا لك", "نعم، ألغه. آسف على الإزعاج"], not: ["شكرا جزيلا", "لا، شكرا لك", "شكرا لك، لكن احتفظ به", "آسف"] },
};
for (const [language, more] of Object.entries(POLITE)) { W[language].yes.push(...more.yes); W[language].not.push(...more.not); }
const TWO = ['2026-12-28T14:15', '2026-12-29T11:30'];
async function asked(t: TestContext, language: string, channel: IncidentChannel) {
  const f = fixture(t, language, { starts: TWO, channel }), w = W[language];
  Object.assign(incidentConfig, { allowCancellation: true, googleCalendarId: 'cal' });
  await f.say(w.cancel, 'cancellation'); await f.say(w.pick, 'cancellation');
  const r = await f.say(w.reason, 'booking_continuation');
  assert.equal(r.phase, 'awaiting_cancellation_confirmation', r.reply);
  return { ...f, question: r.reply };
}
for (const [language, w] of Object.entries(W)) test(`${language}: a whole-sentence yes is read, and nothing that adds or changes something is`, () => {
  for (const text of w.yes) assert.equal(approvesPendingCancellation(text), true, text);
  for (const text of w.not) assert.equal(approvesPendingCancellation(text), false, text);
  for (const other of Object.values(W)) for (const text of [other.cancel, other.pick, other.reason]) assert.equal(approvesPendingCancellation(text), false, text);
});
for (const channel of ['telegram', 'whatsapp'] as const) for (const [language, w] of Object.entries(W)) {
  for (const yes of w.yes) test(`${channel}/${language}: "${yes}" cancels Tuesday and only Tuesday`, async t => {
    const f = await asked(t, language, channel);
    const r = await f.say(yes, 'confirmation');
    assert.deepEqual(f.cancelled, ['event-2'], r.reply);
    assert.deepEqual(f.rows.map(row => row.status), ['booked', 'cancelled']);
    assert.ok(r.reply); assert.notEqual(r.reply, f.question);
    await f.say(yes, 'confirmation');
    assert.deepEqual(f.cancelled, ['event-2'], 'a repeated yes cancels nothing more');
  });
  for (const text of w.not) test(`${channel}/${language}: "${text}" cancels nothing`, async t => {
    const f = await asked(t, language, channel);
    try { await f.say(text, 'confirmation'); } catch { /* a question may reach the scripted, forbidden model */ }
    assert.deepEqual(f.cancelled, []); assert.ok(f.rows.every(row => row.status === 'booked'));
  });
  test(`${channel}/${language}: a yes after the question has expired cancels nothing`, async t => {
    const f = await asked(t, language, channel);
    t.mock.timers.tick(16 * 60_000);
    try { await f.say(w.yes[0], 'confirmation'); } catch { /* as above */ }
    assert.deepEqual(f.cancelled, []);
  });
}
