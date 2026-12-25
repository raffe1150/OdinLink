import { renderCancellationReasonQuestion } from '../../cancellation-policy';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { incidentChannels, incidentConfig, incidentFlags, incidentInbound, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../../../tests/helpers/p0-incident-knowledge';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingBookingSummary } from './runtime';
import { normalizeConversationText } from '../../booking-intelligence';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const recipient = '46700000001';
const calendarId = 'synthetic-cancellation-calendar';

const examples = [
  { language: 'sv', yes: 'ja', no: 'nej', reason: 'Jag har fått förhinder.' },
  { language: 'en', yes: 'yes', no: 'no', reason: 'My travel plans changed.' },
  { language: 'de', yes: 'ja', no: 'nein', reason: 'Ich bin an dem Tag unterwegs.' },
  { language: 'es', yes: 'sí', no: 'no', reason: 'Tengo un compromiso familiar.' },
  { language: 'fa', yes: 'بله', no: 'نه', reason: 'برای سفر از شهر خارج می‌شوم.' },
  { language: 'ar', yes: 'نعم', no: 'لا', reason: 'لدي التزام عائلي في ذلك الوقت.' },
];

const naturalRequests = [
  ["sv", "Jag har fått förhinder och behöver avboka min tid imorgon.\nKan du hjälpa mig?"],
  ["sv", "Mitt schema har ändrats. Jag behöver att ni tar bort mitt besök på torsdag."],
  ["en", "My schedule changed and I won't make Thursday. Would you take my appointment off the calendar?"],
  ["de", "Mir ist etwas dazwischengekommen. Könnten Sie meinen Termin am Donnerstag aus dem Kalender nehmen?"],
  ["es", "Me ha surgido un imprevisto. ¿Podrían quitar mi cita del jueves de la agenda?"],
  ["fa", "برنامه‌ام عوض شده و پنج‌شنبه نمی‌رسم. لطفاً نوبتم را از برنامه بردارید."],
  ["ar", "طرأ أمر ولن أتمكن من الحضور يوم الخميس. أرجو إزالة موعدي من الجدول."],
] as const;

const nonActions = [
  ["sv", "Hur långt i förväg behöver jag avboka för att slippa en avgift?", "booking_policy_question"],
  ["en", "If I had to cancel next Thursday, would there be a charge?", "booking_policy_question"],
  ["de", "Ich möchte meinen Termin stornieren können, falls sich meine Pläne später ändern.", "general_conversation"],
  ["es", "No canceles mi cita del jueves. Te aviso si cambian mis planes.", "general_conversation"],
  ["fa", "اگر بخواهم نوبتم را لغو کنم، هزینه‌ای دارد؟", "booking_policy_question"],
  ["ar", "لا أريد إلغاء موعدي الآن، أريد معرفة شروط الإلغاء فقط.", "booking_policy_question"],
] as const;

function fixture(t: TestContext, row: typeof examples[number],
  operation: 'lookup' | 'cancellation' | 'reschedule' | 'new_booking', initialRequest?: { reasonQuote?: string; text: string; intent: 'cancellation' | 'booking_policy_question' | 'general_conversation' | 'reschedule'; followUpIntent?: 'booking_continuation' | 'reschedule'; selected?: string; alternateRequest?: string; originalDay?: string; originalStart?: string; now?: string },
  channel: IncidentChannel = 'telegram', unverified?: 'calendar' | 'database',
  lifecycle?: { booking: string; move: string; cancel: string }) {
  boundary.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(initialRequest?.now || '2026-07-01T10:00:00Z') });
  const saved = { ...incidentConfig };
  const config = Object.assign(incidentConfig, {
    language: row.language, googleCalendarId: calendarId, allowCancellation: true, cancellationDeadlineMinutes: 45,
    cancellationFeeEnabled: false, cancellationFeeAmount: 0, cancellationFeeCurrency: 'SEK',
    workingHours: { ...incidentConfig.workingHours, thursday: [{ start: '09:00', end: '20:00' }], friday: [{ start: '09:00', end: '20:00' }] },
  });
  if (lifecycle) Object.assign(config, {
    services: [{ id: 'frames', name: 'Frame fitting', durationMinutes: 40 }], defaultBookingService: 'Frame fitting',
    workingHours: { ...config.workingHours, thursday: [{ start: '14:00', end: '20:00' }] },
  });
  t.after(() => {
    for (const key of Object.keys(incidentConfig)) delete (incidentConfig as Record<string, unknown>)[key];
    Object.assign(incidentConfig, saved);
    boundary.reset();
  });

  const sessionId = incidentSession(boundary, channel, recipient);
  const originalStart = initialRequest?.originalStart || `${initialRequest?.originalDay || '2026-07-02'}T15:00:00.000Z`;
  const appointment = {
    id: 'owned-row', calendarEventId: 'owned-event', source: 'appointments_table', customerName: 'Synthetic Name',
    phone: '0700000031', platform: channel, userId: recipient, businessId: '77',
    service: 'Frame fitting', start: originalStart, end: new Date(Date.parse(originalStart) + 40 * 60_000).toISOString(), status: 'booked',
  };
  const event = { id: appointment.calendarEventId, etag: '"exact-version"', status: 'confirmed',
    start: { dateTime: appointment.start }, end: { dateTime: appointment.end },
    extendedProperties: { private: { platform: channel, userId: recipient, businessId: '77' } },
  };
  let databaseStart = appointment.start;
  let databaseEnd = appointment.end;
  let calendarExists = !lifecycle;
  let databaseStatus = 'booked';
  const actions: string[] = [];
  const replies: string[] = [];
  const notifications: string[] = [];
  let failedCustomerReceipt: 'connect' | 'ambiguous' | 'wrong_recipient' | null = null;
  let ownerNotificationSucceeds = true;
  let customerReceiptAttempts = 0;
  const summaries = new Map<string, RoutingBookingSummary | null>();
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const reply = interceptedIncidentSend(input, options);
    if (reply === cancellationReplies[row.language]) {
      customerReceiptAttempts++;
      const failure = failedCustomerReceipt;
      failedCustomerReceipt = null;
      if (failure === 'connect' || failure === 'ambiguous') {
        throw new TypeError('fetch failed', { cause: { code: failure === 'connect' ? 'UND_ERR_CONNECT_TIMEOUT' : 'ECONNRESET' } });
      }
      if (failure === 'wrong_recipient') {
        return Response.json({ ok: true, result: { message_id: 1, chat: { id: 55 } } });
      }
    }
    replies.push(reply);
    return Response.json(channel === 'telegram'
      ? { ok: true, result: { message_id: replies.length, chat: { id: Number(recipient) } } }
      : { message_id: String(replies.length), recipient_id: recipient, messages: [{ id: `wamid.synthetic-${replies.length}` }], contacts: [{ wa_id: recipient }] });
  });
  const forbidden = async () => { assert.fail('Unexpected unmanaged call or booking mutation'); };
  boundary.configure({
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77',
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${recipient}` }),
      classifier: { classify: async ({ message, booking }) => {
        summaries.set(message.trim(), booking);
        if (lifecycle) {
          const matches = (text: string) => message === normalizeConversationText(text);
          const intent = matches(lifecycle.booking) ? 'new_booking' : matches(lifecycle.move) ? 'reschedule'
            : matches(lifecycle.cancel) ? 'cancellation' : message === row.yes ? 'confirmation' : 'booking_continuation';
          const affirmative = ['new_booking', 'reschedule', 'cancellation'].includes(intent);
          return { output: { primaryIntent: intent, secondaryIntents: [], confidence: 0.99,
            requestsMutation: affirmative, asksInformation: false, confirmation: intent === 'confirmation' ? 'affirmed' : 'none',
            continuesActiveBooking: intent === 'booking_continuation', language: row.language, resolvedQuestion: message,
            referencesResolved: false, languageSwitch: false, bookingRequest: { serviceMention: intent === 'new_booking' ? 'Frame fitting' : '', affirmative },
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [{ quote: message, intent }] } };
        }
        const initial = initialRequest && [initialRequest.text, initialRequest.alternateRequest].some(
          request => request && normalizeConversationText(message) === normalizeConversationText(request));
        const isReason = !initial && message !== row.yes && message !== row.no;
        const primaryIntent = initial ? initialRequest.intent : isReason ? initialRequest?.followUpIntent ?? 'cancellation'
          : message === row.yes ? 'confirmation' : 'clarification';
        const actionable = primaryIntent === 'cancellation' || primaryIntent === 'reschedule';
        const quoted = initial && initialRequest.reasonQuote;
        return { output: { primaryIntent, secondaryIntents: quoted ? ['general_conversation'] : [], confidence: 0.99,
          requestsMutation: actionable, asksInformation: primaryIntent === 'booking_policy_question', confirmation: message === row.yes ? 'affirmed' : 'none',
          continuesActiveBooking: primaryIntent === 'booking_continuation', language: row.language, resolvedQuestion: message,
          referencesResolved: false, languageSwitch: false, bookingRequest: { serviceMention: '', affirmative: !!initial && actionable },
          mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
          evidence: [{ quote: quoted ? message.slice(0, 60) : message, intent: primaryIntent }, ...(quoted ? [{ quote: quoted, intent: 'general_conversation' }] : [])] } };
      } },
    }),
    semanticLanguageResolver: async () => ({ language: row.language, confidence: 1 }),
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    postProcess: async () => {},
    notifyCancellation: async () => { notifications.push('owner'); return ownerNotificationSucceeds; },
    knowledgeSearch: initialRequest?.intent === 'booking_policy_question' ? async () => [] : forbidden,
    aiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => calendarId, getEvents: async () => calendarExists ? [event] : [],
      getEventById: async () => calendarExists ? event : null, checkSlots: forbidden,
      insertAppointment: lifecycle ? async (name: string, phone: string, _service: string, start: string, duration: number) => {
        assert.equal(calendarExists, false);
        actions.push('create_calendar');
        appointment.customerName = name;
        appointment.phone = phone;
        calendarExists = true;
        event.start.dateTime = new Date(start).toISOString();
        event.end.dateTime = new Date(new Date(start).getTime() + duration * 60_000).toISOString();
        return { success: true, event };
      } : forbidden,
      updateAppointment: async (id: string, start: string, duration: number) => {
        assert.equal(id, appointment.calendarEventId);
        actions.push('move_calendar');
        event.start.dateTime = new Date(start).toISOString();
        event.end.dateTime = new Date(new Date(start).getTime() + duration * 60_000).toISOString();
        return { success: true };
      }, cancelAppointment: async (id: string, conditions: { ifMatch: string }) => {
        assert.equal(id, appointment.calendarEventId);
        assert.equal(conditions.ifMatch, event.etag);
        assert.ok(calendarExists);
        actions.push('delete');
        calendarExists = false;
        return { success: true };
      },
      verifyEventDeleted: async (id: string) => {
        assert.equal(id, appointment.calendarEventId);
        actions.push('verify_calendar');
        return unverified !== 'calendar' && !calendarExists;
      },
    },
    ...(lifecycle ? {
      readAppointmentLookupRows: async (businessId: string, from: string, to: string) =>
        calendarExists && businessId === '77' && databaseStart >= from && databaseStart <= to
          ? [{ id: appointment.id, business_id: 77, platform: channel, user_id: recipient, service: appointment.service,
            customer_name: appointment.customerName, phone_number: appointment.phone, start_time: databaseStart, end_time: databaseEnd, status: databaseStatus }] : [],
      recordAppointment: async () => {
        actions.push('create_database');
        databaseStatus = 'booked';
        databaseStart = event.start.dateTime;
        databaseEnd = event.end.dateTime;
        return { id: appointment.id, business_id: 77, platform: channel, user_id: recipient, service: appointment.service,
          start_time: databaseStart, end_time: databaseEnd, status: databaseStatus };
      },
      readSlotReservationAppointment: async (id: string) => id === appointment.id ? {
        id, business_id: 77, platform: channel, user_id: recipient,
        start_time: databaseStart, end_time: databaseEnd, status: databaseStatus,
      } : null,
      notifyBooking: async () => true,
      notifyReschedule: async () => true,
    } : {}),
    validateAppointment: async () => ({ ...appointment, start: databaseStart, end: databaseEnd, status: databaseStatus }),
    updateAppointmentRow: async (selected: typeof appointment, start: string, end: string) => {
      assert.equal(selected.id, appointment.id);
      actions.push('move_database');
      if (unverified === 'database') return null;
      databaseStart = start;
      databaseEnd = end;
      return { id: appointment.id, business_id: 77, platform: channel, user_id: recipient, start_time: start, end_time: end, status: databaseStatus };
    },
    cancelAppointmentRow: async (selected: typeof appointment) => {
      assert.equal(selected.id, appointment.id);
      assert.equal(selected.userId, recipient);
      assert.equal(databaseStatus, 'booked');
      actions.push('update_database');
      if (unverified === 'database') return null;
      databaseStatus = 'cancelled';
      return { id: appointment.id, business_id: 77, platform: channel, user_id: recipient, status: databaseStatus };
    },
  } as never);
  if (operation !== 'new_booking') {
    boundary.seedOwnedAppointment({ sessionId, platform: channel, userId: recipient, businessConfig: config, appointment, operation, selectedNewStartTime: initialRequest?.selected });
  }
  const turn = async (text: string, elapsed = 2000) => {
    t.mock.timers.tick(elapsed);
    await incidentInbound(boundary, channel, text);
  };
  return { turn, sessionId, replies, notifications, summaries, actions,
    failReceipt: (fault: 'connect' | 'ambiguous' | 'wrong_recipient') => { failedCustomerReceipt = fault; },
    failOwner: () => { ownerNotificationSucceeds = false; }, receiptAttempts: () => customerReceiptAttempts, moved: () => ({ calendarStart: event.start.dateTime, databaseStart }), state: () => ({ calendarExists, databaseStatus }) };
}

for (const [language, text] of naturalRequests) {
  test(`native natural cancellation request (${language}): ${text.split('\n')[0]}`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text, intent: 'cancellation' });
    await f.turn(text);
    assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason', f.replies.join('\n'));
    assert.equal(f.replies.at(-1), renderCancellationReasonQuestion(boundary.cancellationState(f.sessionId)!.appointment, language, 'Europe/Stockholm'));
    assert.match(f.replies.at(-1)!, /[\d۰-۹٠-٩]{2}:[\d۰-۹٠-٩]{2}/u, 'the question names the appointment that was found');
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.state(), { calendarExists: true, databaseStatus: 'booked' });
  });
}

const statedReasons: Record<string, [request: string, reason: string]> = {
  sv: ['Jag behöver avboka min tid på torsdag, något dök upp på jobbet', 'något dök upp på jobbet'],
  en: ['I need to cancel my appointment on Thursday, something came up at work', 'something came up at work'],
  de: ['Ich muss meinen Termin am Donnerstag stornieren, mir ist bei der Arbeit etwas dazwischengekommen', 'mir ist bei der Arbeit etwas dazwischengekommen'],
  es: ['Necesito cancelar mi cita del jueves, me ha surgido algo en el trabajo', 'me ha surgido algo en el trabajo'],
  fa: ['می‌خوام نوبت پنج‌شنبه‌ام رو لغو کنم، برنامه‌م عوض شده', 'برنامه‌م عوض شده'],
  ar: ['أريد إلغاء موعدي يوم الخميس، طرأ أمر في العمل', 'طرأ أمر في العمل'],
};
for (const channel of incidentChannels) for (const row of examples) {
  const [text, reason] = statedReasons[row.language];
  test(`native ${channel}/${row.language}: a reason given with the request is not asked again, and only an explicit yes cancels`, async t => {
    const f = fixture(t, row, 'lookup', { text, intent: 'cancellation', reasonQuote: reason }, channel);
    await f.turn(text);
    const state = boundary.cancellationState(f.sessionId);
    assert.equal(state?.lastOperation, 'awaiting_confirmation', f.replies.join('\n')); assert.equal(state?.reason, reason);
    assert.equal(f.replies.length, 1); assert.equal(f.replies[0], state?.confirmation?.reply, 'the full confirmation question'); assert.ok(state?.confirmation?.deliveredAt);
    assert.deepEqual(f.actions, []); assert.deepEqual(f.state(), { calendarExists: true, databaseStatus: 'booked' });
    await f.turn(row.yes);
    assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' }); assert.equal(f.actions.filter(action => action === 'delete').length, 1);
  });
  test(`native ${channel}/${row.language}: a refusal after a stated reason keeps the appointment`, async t => {
    const f = fixture(t, row, 'lookup', { text, intent: 'cancellation', reasonQuote: reason }, channel);
    await f.turn(text); await f.turn(row.no);
    assert.deepEqual(f.actions, []); assert.deepEqual(f.state(), { calendarExists: true, databaseStatus: 'booked' }); assert.equal(boundary.cancellationState(f.sessionId), null);
  });
}
for (const [text, quote] of [['Hello, I need to cancel my appointment on Thursday', 'Hello'], ['I need to cancel my appointment on Thursday', 'I need to cancel my appointment'],
  ['I need to cancel my appointment on Thursday, thanks', 'thanks'], ['I need to cancel my appointment on Thursday, my name is Sara Mohammadi', 'my name is Sara Mohammadi'],
  ['I need to cancel my appointment on Thursday, ok', 'ok']] as const) test(`"${quote}" is not a cancellation reason, whatever the router says`, async t => {
  const f = fixture(t, examples[1], 'lookup', { text, intent: 'cancellation', reasonQuote: quote });
  await f.turn(text);
  assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason', f.replies.join('\n')); assert.deepEqual(f.actions, []);
});

for (const [language, text, intent] of nonActions) {
  test(`native cancellation topic stays read-only (${language}): ${text}`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text, intent });
    await f.turn(text);
    assert.equal(boundary.cancellationState(f.sessionId), null, f.replies.join('\n'));
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.state(), { calendarExists: true, databaseStatus: 'booked' });
  });
}

for (const row of examples) for (const confirm of [true, false]) {
  test(`native Telegram cancellation ${row.language} ${confirm ? 'confirmation and repeats' : 'rejection and stale confirmation'}`, async t => {
    const f = fixture(t, row, 'cancellation');
    if (confirm) {
      await f.turn(row.yes);
      assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason');
      assert.deepEqual(f.actions, []);
    }
    await f.turn(row.reason);
    const pending = boundary.cancellationState(f.sessionId);
    assert.ok(pending?.confirmation?.deliveredAt, f.replies.join('\n'));
    assert.equal(pending.confirmation.subject.appointmentId, 'owned-row');
    await f.turn(confirm ? row.yes : row.no);
    assert.deepEqual(f.summaries.get(row.yes), undefined, 'an owned cancellation reply needs no model decision');
    if (confirm) {
      assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' });
      assert.deepEqual(f.actions, ['delete', 'verify_calendar', 'update_database', 'verify_calendar']);
    } else {
      assert.deepEqual(f.state(), { calendarExists: true, databaseStatus: 'booked' });
      assert.deepEqual(f.actions, []);
    }
    assert.equal(boundary.cancellationState(f.sessionId), null);
    const replies = f.replies.length;
    await f.turn(row.yes);
    if (confirm) assert.equal(f.replies.length, replies, 'completed confirmation is suppressed');
    assert.equal(f.actions.filter(action => action === 'delete').length, Number(confirm));
    assert.equal(f.summaries.has(row.reason), false, 'an owned cancellation reason needs no model decision');
  });
}

test('native Telegram cancellation rejects a confirmation from the prompt delivery second', async t => {
  const row = examples[0];
  const f = fixture(t, row, 'cancellation');
  await f.turn(row.reason);
  assert.ok(boundary.cancellationState(f.sessionId)?.confirmation?.deliveredAt);
  await f.turn(row.yes, 0);
  assert.deepEqual(f.actions, []);
  assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_confirmation');
  await f.turn(row.yes);
  assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' });
  assert.equal(f.actions.filter(action => action === 'delete').length, 1);
});

const cancellationReplies: Record<string, string> = {
  sv: 'Din bokning är nu avbokad. ✅',
  en: 'Your appointment has been cancelled. ✅',
  de: 'Ihr Termin wurde storniert. ✅',
  es: 'Tu cita ha sido cancelada. ✅',
  fa: 'رزرو شما با موفقیت لغو شد. ✅',
  ar: 'تم إلغاء موعدك. ✅',
};

async function reachRecentBookingCancellation(f: ReturnType<typeof fixture>, row: typeof examples[number],
  text: string, channel: IncidentChannel, recentBookingId = 'owned-row') {
  await f.turn(text);
  assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason');
  await f.turn(row.reason);
  assert.ok(boundary.cancellationState(f.sessionId)?.confirmation?.deliveredAt, f.replies.join('\n'));
  boundary.seedRecentCompletedBooking(f.sessionId, row.language, {
    ok: true, bookingId: recentBookingId, businessId: '77', serviceName: 'Frame fitting',
    startTime: '2026-07-02T15:00:00.000Z', customerName: 'Synthetic Name',
    customerPhone: '0700000031', sourceChannel: channel,
  }, 40);
}

for (const channel of incidentChannels) {
  for (const row of channel === 'telegram' ? examples : [examples[0]]) {
    test(`native ${channel}/${row.language} delivers verified cancellation with recent booking state`, async t => {
      const text = naturalRequests.find(([language]) => language === row.language)![1];
      const f = fixture(t, row, 'lookup', { text, intent: 'cancellation' }, channel);
      await reachRecentBookingCancellation(f, row, text, channel, row.language === 'en' ? 'another-owned-row' : 'owned-row');
      const replies = f.replies.length;
      await f.turn(row.yes);
      assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' });
      assert.deepEqual(f.replies.slice(replies), [cancellationReplies[row.language]]);
      assert.deepEqual(f.notifications, ['owner']);
      await f.turn(row.yes);
      assert.equal(f.replies.length, replies + 1, 'completed confirmation is suppressed');
      assert.deepEqual(f.actions, ['delete', 'verify_calendar', 'update_database', 'verify_calendar']);
    });
  }
}

for (const unverified of ['calendar', 'database'] as const) {
  test(`native Telegram reports no success when ${unverified} cancellation is unverified`, async t => {
    const row = examples[0];
    const text = naturalRequests[0][1];
    const f = fixture(t, row, 'lookup', { text, intent: 'cancellation' }, 'telegram', unverified);
    await reachRecentBookingCancellation(f, row, text, 'telegram');
    const replies = f.replies.length;
    await f.turn(row.yes);
    assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'booked' });
    assert.equal(f.replies.length, replies + 1);
    assert.match(f.replies.at(-1)!, /^Jag kan inte verifiera avbokningens slutliga status/u);
    assert.deepEqual(f.notifications, []);
    assert.deepEqual(f.actions, unverified === 'calendar'
      ? ['delete', 'verify_calendar']
      : ['delete', 'verify_calendar', 'update_database']);
  });
}

test('native Telegram Arabic: an owned cancellation reason outranks recently completed booking support', async t => {
  const row = { ...examples[5], reason: 'لدي ظرف شخصي ولن أتمكن من الحضور.' };
  const request = naturalRequests.find(([language]) => language === 'ar')![1];
  const f = fixture(t, row, 'lookup', { text: request, intent: 'cancellation', followUpIntent: 'booking_continuation' });
  await f.turn(request);
  assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason');
  boundary.seedRecentCompletedBooking(f.sessionId, row.language, {
    ok: true, bookingId: 'owned-row', businessId: '77', serviceName: 'Frame fitting',
    startTime: '2026-07-02T15:00:00.000Z', sourceChannel: 'telegram',
  });
  await f.turn(row.reason);
  assert.ok(boundary.cancellationState(f.sessionId)?.confirmation?.deliveredAt, f.replies.at(-1));
  assert.deepEqual(f.actions, []);
  await f.turn(row.yes);
  assert.equal(f.replies.at(-1), cancellationReplies.ar);
  await f.turn(row.yes);
  assert.deepEqual(f.actions, ['delete', 'verify_calendar', 'update_database', 'verify_calendar']);
});

const arabicApproveMove = 'نعم، من فضلك انقل موعدي إلى الساعة 18:15.';
const movedStart = '2026-07-02T16:15:00.000Z';
const oldStart = '2026-07-02T15:00:00.000Z';
const moveExamples = [
  ['ar', 'هل يمكنني تغيير موعدي إلى الساعة 18:15 غداً بدلاً من 17:00؟', arabicApproveMove, /تم نقل موعدك/u],
  ['sv', 'Kan du flytta min tid till 18:15 imorgon i stället för 17:00?', 'Ja, flytta min tid till kl. 18:15.', /nu ombokad/u],
  ['en', 'Can you move my appointment from 17:00 to 18:15 tomorrow?', 'Yes, please move my appointment to 18:15.', /has been rescheduled/u],
  ['de', 'Können Sie meinen Termin morgen auf 18:15 statt 17:00 verschieben?', 'Ja, bitte verschieben Sie meinen Termin auf 18:15 Uhr.', /wurde.*verschoben/u],
  ['es', '¿Puedes cambiar mi cita de las 17:00 a las 18:15 mañana?', 'Sí, por favor cambia mi cita a las 18:15.', /se ha cambiado/u],
  ['fa', 'می‌شود وقت من فردا به ساعت ۱۸:۱۵ به جای ۱۷:۰۰ تغییر کند؟', 'بله، لطفاً نوبتم رو به ساعت ۱۸:۱۵ منتقل کن.', /با موفقیت.*تغییر کرد/u],
] as const;

for (const [language, request, confirm, success] of moveExamples) {
  test(`native Telegram ${language}: a reschedule verifies the destination and suppresses repeated consent`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text: request, intent: 'reschedule', followUpIntent: 'reschedule' });
    boundary.seedRecentCompletedBooking(f.sessionId, language, {
      ok: true, bookingId: 'owned-row', businessId: '77', serviceName: 'Frame fitting',
      startTime: oldStart, sourceChannel: 'telegram',
    });
    await f.turn(request);
    assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
    assert.match(normalizeConversationText(f.replies.at(-1) || ''), /18:15/u);
    assert.deepEqual(f.actions, []);
    await f.turn(confirm);
    assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
    assert.match(f.replies.at(-1) || '', success);
    const replies = f.replies.length;
    await f.turn(confirm);
    await f.turn(row.yes);
    assert.equal(f.replies.length, replies);
    assert.deepEqual(f.actions, ['move_calendar', 'move_database']);
  });
}

for (const [language, request, confirm] of moveExamples) {
  for (const change of ['none', 'clock only', 'date only', 'date and clock', 'time'] as const) {
    const channels = language === 'en' && change === 'none' ? incidentChannels : ['telegram'] as const;
    for (const channel of channels) {
      test(`native ${channel}/${language}: a cross-date reschedule handles a ${change} confirmation edit`, async t => {
        const row = examples.find(example => example.language === language)!;
        const f = fixture(t, row, 'lookup', { text: request, intent: 'reschedule', followUpIntent: 'reschedule',
          originalDay: '2026-07-03' }, channel);
        await f.turn(request);
        assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
        const confirmation = {
          none: confirm,
          'clock only': '18:15',
          'date only': '2026-07-03',
          'date and clock': confirm.replace(/\.$/u, '') + ' 2026-07-03.',
          time: confirm.replace(/18:15|۱۸:۱۵/u, '18:30'),
        }[change];
        await f.turn(confirmation);
        if (change !== 'none') {
          assert.deepEqual(f.actions, []);
          assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
          await f.turn(row.yes);
        }
        const expected = change.startsWith('date') ? '2026-07-03T16:15:00.000Z' :
          change === 'time' ? '2026-07-02T16:30:00.000Z' : movedStart;
        assert.deepEqual(f.moved(), { calendarStart: expected, databaseStart: expected });
        assert.deepEqual(f.actions, ['move_calendar', 'move_database']);
      });
    }
  }
}

const namedTransfers = [
  ['sv', 'Kan du flytta min tid fredag 3 juli kl. 17:00 till torsdag 2 juli kl. 14:00?'],
  ['en', 'Can you move my appointment from Friday July 3 at 17:00 to Thursday July 2 at 14:00?'],
  ['de', 'Können Sie meinen Termin am Freitag 3. Juli um 17:00 Uhr auf Donnerstag den 2. Juli um 14:00 Uhr verschieben?'],
  ['es', '¿Puedes pasar mi cita del viernes 3 de julio a las 17:00 al jueves 2 de julio a las 14:00?'],
  ['fa', 'می‌خوام نوبت جمعه ۳ ژوئیه ساعت ۱۷:۰۰ رو به پنجشنبه ۲ ژوئیه ساعت ۱۴:۰۰ تغییر بدم. امکانش هست؟'],
  ['ar', 'هل يمكن نقل موعدي من الجمعة ٣ يوليو الساعة ١٧:٠٠ إلى الخميس ٢ يوليو الساعة ١٤:٠٠؟'],
] as const;

for (const [language, text] of namedTransfers) for (const channel of incidentChannels) {
  test(`native ${channel}/${language}: a move between named dates selects only the destination clock`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text, intent: 'reschedule', followUpIntent: 'reschedule', originalDay: '2026-07-03' }, channel);
    await f.turn(text);
    assert.deepEqual(f.actions, []);
    assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
    await f.turn(row.yes);
    assert.deepEqual(f.moved(), { calendarStart: '2026-07-02T12:00:00.000Z', databaseStart: '2026-07-02T12:00:00.000Z' });
    assert.deepEqual(f.actions, ['move_calendar', 'move_database']);
  });
}

test('native Persian Telegram: the earlier destination is distinct from the original weekday', async t => {
  const text = 'می‌خوام نوبت چهارشنبه ۲۳ دسامبر ساعت ۱۴:۰۰ رو به سه‌شنبه ۲۲ دسامبر ساعت ۱۵:۳۰ تغییر بدم. امکانش هست؟';
  const row = examples.find(example => example.language === 'fa')!;
  const f = fixture(t, row, 'lookup', { text, intent: 'reschedule', followUpIntent: 'reschedule',
    now: '2026-12-21T15:25:00Z', originalStart: '2026-12-23T13:00:00.000Z' });
  await f.turn(text);
  assert.deepEqual(f.actions, []);
  assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
  assert.match(normalizeConversationText(f.replies.at(-1) || ''), /22 دسامبر.*15:30/u);
  await f.turn(row.yes);
  assert.deepEqual(f.moved(), { calendarStart: '2026-12-22T14:30:00.000Z', databaseStart: '2026-12-22T14:30:00.000Z' });
});

test('native Telegram: a weekday that conflicts with the destination date still needs clarification', async t => {
  const text = 'Can you move my appointment from Friday July 3 at 17:00 to Wednesday July 2 at 14:00?';
  const row = examples.find(example => example.language === 'en')!;
  const f = fixture(t, row, 'lookup', { text, intent: 'reschedule', originalDay: '2026-07-03' });
  await f.turn(text);
  assert.match(f.replies.at(-1) || '', /Do you mean/u);
  assert.ok(boundary.pendingStateSnapshot(f.sessionId)?.dateConflictClarification);
  assert.deepEqual(f.actions, []);
});

test('native Persian Telegram: the December day number cannot become the requested hour', async t => {
  const text = 'می‌خوام نوبت سه‌شنبه ۲۲ دسامبر ساعت ۱۵:۳۰ رو به چهارشنبه ۲۳ دسامبر ساعت ۱۴:۰۰ تغییر بدم. امکانش هست؟';
  const row = examples.find(example => example.language === 'fa')!;
  const f = fixture(t, row, 'lookup', { text, intent: 'reschedule', followUpIntent: 'reschedule',
    now: '2026-12-21T11:17:00Z', originalStart: '2026-12-22T14:30:00.000Z' });
  await f.turn(text);
  assert.deepEqual(f.actions, []);
  assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
  assert.match(normalizeConversationText(f.replies.at(-1) || ''), /23 دسامبر.*14:00/u);
  await f.turn(row.yes);
  assert.deepEqual(f.moved(), { calendarStart: '2026-12-23T13:00:00.000Z', databaseStart: '2026-12-23T13:00:00.000Z' });
});

for (const [language, text, closed] of [
  ['sv', 'Flytta min tid till 3 juli kl. 22:00.', /stängt/u],
  ['en', 'Move my appointment to July 3 at 22:00.', /closed/u],
  ['de', 'Verschieben Sie meinen Termin auf den 3. Juli um 22:00 Uhr.', /geschlossen/u],
  ['es', 'Cambia mi cita al 3 de julio a las 22:00.', /cerrado/u],
  ['fa', 'نوبتم رو به ۳ ژوئیه ساعت ۲۲:۰۰ منتقل کن.', /تعطیل|بسته/u],
  ['ar', 'انقل موعدي إلى ٣ يوليو الساعة ٢٢:٠٠.', /مغلق/u],
] as const) {
  test(`native Telegram/${language}: verified working hours explain an outside-hours request`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text, intent: 'reschedule', followUpIntent: 'reschedule' });
    await f.turn(text);
    assert.match(f.replies.at(-1) || '', closed);
    assert.deepEqual(f.actions, []);
  });
}

test('native Telegram: default hours cannot support a claim that the business is closed', async t => {
  const text = 'Move my appointment to July 3 at 22:00.';
  const row = examples.find(example => example.language === 'en')!;
  const f = fixture(t, row, 'lookup', { text, intent: 'reschedule' });
  incidentConfig.workingHours = {};
  await f.turn(text);
  assert.ok(f.replies.length > 0);
  assert.doesNotMatch(f.replies.at(-1) || '', /closed/u);
  assert.deepEqual(f.actions, []);
});

for (const [language, , confirm] of moveExamples) {
  test(`native Telegram/${language}: standalone confirmation text cannot borrow the appointment date`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text: confirm, intent: 'reschedule', followUpIntent: 'reschedule',
      originalDay: '2026-07-03' });
    await f.turn(confirm);
    assert.deepEqual(f.actions, []);
    assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_target', f.replies.at(-1));
    await f.turn(row.yes);
    assert.deepEqual(f.actions, []);
    await f.turn('2026-07-02');
    assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
    assert.deepEqual(f.actions, []);
    await f.turn(row.yes);
    assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
    assert.deepEqual(f.actions, ['move_calendar', 'move_database']);
  });
}

for (const [language, request, confirm] of moveExamples) {
  test(`native Telegram/${language}: another worker restores the exact reschedule offer`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text: request, intent: 'reschedule', followUpIntent: 'reschedule',
      originalDay: '2026-07-03' });
    await f.turn(request);
    assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation');
    boundary.dropRescheduleSessionMemory(f.sessionId);
    await f.turn(confirm);
    assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart }, f.replies.at(-1));
    boundary.dropRescheduleSessionMemory(f.sessionId);
    await f.turn(row.yes + '.');
    assert.deepEqual(f.actions, ['move_calendar', 'move_database']);
  });
}

test('native Telegram: fresh consent can return to a previous destination without replaying the old move', async t => {
  const request = 'Can you move my appointment from 17:00 to 18:15 tomorrow?';
  const alternateRequest = 'Can you move my appointment to 17:00 tomorrow?';
  const row = examples.find(example => example.language === 'en')!;
  const f = fixture(t, row, 'lookup', { text: request, intent: 'reschedule', followUpIntent: 'reschedule', alternateRequest });
  await f.turn(request);
  await f.turn('yes.');
  assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
  await f.turn(alternateRequest);
  await f.turn('yes.');
  assert.deepEqual(f.moved(), { calendarStart: oldStart, databaseStart: oldStart });
  await f.turn(request);
  await f.turn('yes.');
  assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
  await f.turn('yes.');
  assert.deepEqual(f.actions, ['move_calendar', 'move_database', 'move_calendar', 'move_database', 'move_calendar', 'move_database']);
});

test('native Telegram Arabic: a different clock in an affirmative reply needs fresh confirmation', async t => {
  const change = 'نعم، من فضلك انقل موعدي إلى الساعة 18:30.';
  const row = examples[5];
  const f = fixture(t, row, 'reschedule', { text: change, intent: 'reschedule', selected: movedStart });
  await f.turn(change);
  assert.deepEqual(f.actions, []);
  assert.match(normalizeConversationText(f.replies.at(-1) || ''), /18:30/u);
  await f.turn(row.yes);
  assert.deepEqual(f.moved(), { calendarStart: '2026-07-02T16:30:00.000Z', databaseStart: '2026-07-02T16:30:00.000Z' });
  assert.match(f.replies.at(-1) || '', /تم نقل موعدك/u);
});

test('native Telegram Arabic: a verified reply requires both reschedule writes', async t => {
  const row = examples[5];
  const f = fixture(t, row, 'reschedule', { text: arabicApproveMove, intent: 'reschedule', selected: movedStart }, 'telegram', 'database');
  await f.turn(arabicApproveMove);
  assert.deepEqual(f.moved(), { calendarStart: oldStart, databaseStart: oldStart });
  assert.doesNotMatch(f.replies.at(-1) || '', /تم نقل موعدك/u);
  assert.deepEqual(f.actions, ['move_calendar', 'move_database', 'move_calendar']);
});

test('native Telegram Arabic: the same selected move accepts an affirmative with its clock time', async t => {
  const row = examples[5];
  const f = fixture(t, row, 'reschedule', { text: arabicApproveMove, intent: 'reschedule', selected: movedStart });
  await f.turn(arabicApproveMove);
  assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
  await f.turn(row.yes);
  assert.deepEqual(f.actions, ['move_calendar', 'move_database']);
});

for (const [language, conditional] of [
  ['en', 'Yes, please move my appointment to 18:15 if there is no fee.'],
  ['fa', 'بله، لطفاً نوبتم رو به ساعت ۱۸:۱۵ منتقل کن، اگر هزینه ندارد.'],
] as const) {
  test(`native Telegram/${language} requests explicit consent after a conditional reschedule reply`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'reschedule', { text: conditional, intent: 'reschedule', selected: movedStart });
    await f.turn(conditional);
    assert.deepEqual(f.moved(), { calendarStart: oldStart, databaseStart: oldStart });
    assert.deepEqual(f.actions, []);
  });
}

test('native Arabic cancellation retries a Telegram failure before a connection is established', async t => {
  const row = examples[5];
  const f = fixture(t, row, 'cancellation');
  await f.turn(row.reason);
  f.failReceipt('connect');
  f.failOwner();
  const replies = f.replies.length;
  await f.turn(row.yes);
  assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' });
  assert.deepEqual(f.notifications, ['owner']);
  assert.deepEqual(f.replies.slice(replies), [cancellationReplies.ar]);
  assert.equal(f.receiptAttempts(), 2);
  await f.turn(row.yes);
  assert.equal(f.receiptAttempts(), 2);
  assert.deepEqual(f.actions, ['delete', 'verify_calendar', 'update_database', 'verify_calendar']);
});

for (const failure of ['ambiguous', 'wrong_recipient'] as const) {
  test(`native Arabic cancellation can recover its receipt after ${failure} without repeating the mutation`, async t => {
    const row = examples[5];
    const f = fixture(t, row, 'cancellation');
    await f.turn(row.reason);
    f.failReceipt(failure);
    const replies = f.replies.length;
    await f.turn(row.yes);
    assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' });
    assert.deepEqual(f.notifications, ['owner']);
    assert.equal(f.receiptAttempts(), 1);
    assert.equal(f.replies.length, replies);
    await f.turn(failure === 'ambiguous' ? 'هل تم إلغاء موعدي؟' : row.yes);
    assert.deepEqual(f.replies.slice(replies), [cancellationReplies.ar]);
    assert.equal(f.receiptAttempts(), 2);
    await f.turn(row.yes);
    assert.equal(f.receiptAttempts(), 2);
    assert.deepEqual(f.notifications, ['owner']);
    assert.deepEqual(f.actions, ['delete', 'verify_calendar', 'update_database', 'verify_calendar']);
  });
}

const localizedBookings = [
  ['sv', 'Jag vill boka Frame fitting imorgon. Vilka tider är lediga?', 'Jag heter Elsa Lind och mitt nummer är 0700000051.'],
  ['en', 'I want to book Frame fitting tomorrow. What times are available?', 'My name is Mira Holt and my phone number is 0700000020.'],
  ['de', 'Ich möchte Frame fitting morgen buchen. Welche Zeiten sind frei?', 'Mein Name ist Lena Vogt und meine Nummer ist 0700000030.'],
  ['es', 'Quiero reservar Frame fitting mañana. ¿Qué horas están disponibles?', 'Me llamo Ana Ruiz y mi número es 0700000040.'],
  ['fa', 'می‌خواهم فردا Frame fitting رزرو کنم. چه ساعت‌هایی خالی است؟', 'اسم من مینا احمدی است و شماره تلفنم ۰۷۰۰۰۰۰۰۵۰ است.'],
  ['ar', 'أريد حجز Frame fitting غدا. ما المواعيد المتاحة؟', 'اسمي نور سالم ورقم هاتفي هو ٠٧٠٠٠٠٠٠٦٠.'],
] as const;

for (const [language, booking, contact] of localizedBookings) {
  test(`native Telegram/${language}: book, reschedule and cancel the same verified appointment`, async t => {
    const row = examples.find(example => example.language === language)!;
    const [, moveRequest, confirmMove, movedReply] = moveExamples.find(example => example[0] === language)!;
    const move = moveRequest.replace(/17:00|۱۷:۰۰/u, '14:15');
    const cancel = naturalRequests.find(([lang]) => lang === language)![1];
    const f = fixture(t, row, 'new_booking', undefined, 'telegram', undefined, { booking, move, cancel });
    await f.turn(booking);
    assert.equal(boundary.pendingStateSnapshot(f.sessionId)?.status, 'awaiting_time_selection', f.replies.at(-1));
    await f.turn('14:15');
    assert.equal(boundary.pendingStateSnapshot(f.sessionId)?.status, 'awaiting_confirmation', f.replies.at(-1));
    await f.turn(row.yes);
    assert.equal(boundary.pendingStateSnapshot(f.sessionId)?.status, 'awaiting_contact', f.replies.at(-1));
    await f.turn(contact);
    assert.deepEqual(f.actions, ['create_calendar', 'create_database'], f.replies.at(-1));
    assert.deepEqual(f.moved(), { calendarStart: '2026-07-02T12:15:00.000Z', databaseStart: '2026-07-02T12:15:00.000Z' });
    const original = boundary.slotReservationState({
      businessId: '77', calendarIdentity: createHash('sha256').update(`custom|${calendarId}`).digest('hex'),
      startTime: '2026-07-02T12:15:00.000Z', endTime: '2026-07-02T12:55:00.000Z',
      claimed: true, operationId: '', customerKey: `telegram:${recipient}`,
    });
    assert.equal(original?.status, 'settled');
    await f.turn(move);
    assert.equal(boundary.appointmentOperationState(f.sessionId).phase, 'awaiting_reschedule_confirmation', f.replies.at(-1));
    await f.turn(confirmMove);
    assert.match(f.replies.at(-1) || '', movedReply);
    assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
    if (language === 'en') {
      // Simulate an older process leaving the original interval settled.
      const legacy = await boundary.claimSlotReservation(original!);
      if (legacy.claimed) assert.ok(await boundary.settleSlotReservation(legacy));
      const first = { ...original!, operationId: 'fresh-claim-at-original-slot' };
      const second = { ...original!, operationId: 'competing-claim-at-original-slot' };
      const claims = await Promise.all([boundary.claimSlotReservation(first), boundary.claimSlotReservation(second)]);
      assert.equal(claims.filter(claim => claim.claimed).length, 1, 'a verified move frees the original interval for one claimant');
      assert.ok(await boundary.releaseSlotReservation(claims.find(claim => claim.claimed)!));
    } else {
      assert.equal(boundary.slotReservationState(original!)?.status, 'released');
    }
    await f.turn(cancel);
    assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason', f.replies.at(-1));
    await f.turn(row.reason);
    assert.ok(boundary.cancellationState(f.sessionId)?.confirmation?.deliveredAt, f.replies.at(-1));
    if (language === 'ar') f.failReceipt('connect');
    await f.turn(row.yes);
    assert.equal(f.replies.at(-1), cancellationReplies[language]);
    await f.turn(row.yes);
    assert.equal(f.receiptAttempts(), language === 'ar' ? 2 : 1);
    assert.deepEqual(f.notifications, ['owner']);
    assert.deepEqual(f.state(), { calendarExists: false, databaseStatus: 'cancelled' });
    assert.deepEqual(f.actions, ['create_calendar', 'create_database', 'move_calendar', 'move_database',
      'delete', 'verify_calendar', 'update_database', 'verify_calendar']);
    const endTime = '2026-07-02T16:55:00.000Z';
    const operationId = createHash('sha256').update([recipient, 'owned-row', 'owned-event', movedStart, endTime].join('|')).digest('hex');
    const calendarIdentity = createHash('sha256').update(`custom|${calendarId}`).digest('hex');
    const reservation = { businessId: '77', calendarIdentity, startTime: movedStart, endTime,
      customerKey: `telegram:${recipient}`, operationId };
    assert.equal(boundary.slotReservationState({ ...reservation, claimed: true })?.status, 'released');
    if (language === 'en') {
      // Re-create the settled row left by an older deployment. The original
      // receipt belongs to the booking, while this slot belongs to the move.
      const legacy = await boundary.claimSlotReservation(reservation);
      assert.ok(legacy.claimed && await boundary.settleSlotReservation(legacy));
      await f.turn(booking);
      await f.turn('Anything from 18:15?');
      assert.equal(boundary.pendingStateSnapshot(f.sessionId)?.status, 'awaiting_time_selection', f.replies.at(-1));
      await f.turn('۱۸:۱۵');
      assert.equal(boundary.pendingStateSnapshot(f.sessionId)?.status, 'awaiting_confirmation', f.replies.at(-1));
      await f.turn(row.yes);
      assert.equal(boundary.pendingStateSnapshot(f.sessionId)?.status, 'awaiting_contact', f.replies.at(-1));
      await f.turn(contact);
      assert.deepEqual(f.actions.slice(-2), ['create_calendar', 'create_database'], f.replies.at(-1));
      assert.deepEqual(f.moved(), { calendarStart: movedStart, databaseStart: movedStart });
      await f.turn(contact);
      assert.equal(f.actions.filter(action => action === 'create_calendar').length, 2);
    }

  });
}
