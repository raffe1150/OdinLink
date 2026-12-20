import assert from 'node:assert/strict';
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
  operation: 'lookup' | 'cancellation', initialRequest?: { text: string; intent: 'cancellation' | 'booking_policy_question' | 'general_conversation' },
  channel: IncidentChannel = 'telegram', unverified?: 'calendar' | 'database') {
  boundary.reset();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-07-01T10:00:00Z') });
  const saved = { ...incidentConfig };
  const config = Object.assign(incidentConfig, {
    language: row.language, googleCalendarId: calendarId, allowCancellation: true, cancellationDeadlineMinutes: 45,
    cancellationFeeEnabled: false, cancellationFeeAmount: 0, cancellationFeeCurrency: 'SEK',
  });
  t.after(() => {
    for (const key of Object.keys(incidentConfig)) delete (incidentConfig as Record<string, unknown>)[key];
    Object.assign(incidentConfig, saved);
    boundary.reset();
  });

  const sessionId = incidentSession(boundary, channel, recipient);
  const appointment = {
    id: 'owned-row', calendarEventId: 'owned-event', source: 'appointments_table', customerName: 'Synthetic Name',
    phone: '0700000031', platform: channel, userId: recipient, businessId: '77',
    service: 'Frame fitting', start: '2026-07-02T15:00:00.000Z', end: '2026-07-02T15:40:00.000Z', status: 'booked',
  };
  const event = { id: appointment.calendarEventId, etag: '"exact-version"', status: 'confirmed',
    start: { dateTime: appointment.start }, end: { dateTime: appointment.end },
    extendedProperties: { private: { platform: channel, userId: recipient, businessId: '77' } },
  };
  let calendarExists = true;
  let databaseStatus = 'booked';
  const actions: string[] = [];
  const replies: string[] = [];
  const notifications: string[] = [];
  const summaries = new Map<string, RoutingBookingSummary | null>();
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    replies.push(interceptedIncidentSend(input, options));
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
        const initial = initialRequest && normalizeConversationText(message) === normalizeConversationText(initialRequest.text);
        const isReason = !initial && message !== row.yes && message !== row.no;
        const primaryIntent = initial ? initialRequest.intent : isReason ? 'cancellation'
          : message === row.yes ? 'confirmation' : 'clarification';
        const actionable = primaryIntent === 'cancellation';
        return { output: { primaryIntent, secondaryIntents: [], confidence: 0.99,
          requestsMutation: actionable, asksInformation: primaryIntent === 'booking_policy_question', confirmation: message === row.yes ? 'affirmed' : 'none',
          continuesActiveBooking: false, language: row.language, resolvedQuestion: message,
          referencesResolved: false, languageSwitch: false, bookingRequest: { serviceMention: '', affirmative: !!initial && actionable },
          mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
          evidence: [{ quote: message, intent: primaryIntent }] } };
      } },
    }),
    semanticLanguageResolver: async () => ({ language: row.language, confidence: 1 }),
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    postProcess: async () => {},
    notifyCancellation: async () => { notifications.push('owner'); return true; },
    knowledgeSearch: initialRequest?.intent === 'booking_policy_question' ? async () => [] : forbidden,
    aiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => calendarId, getEvents: async () => calendarExists ? [event] : [],
      getEventById: async () => calendarExists ? event : null, checkSlots: forbidden, insertAppointment: forbidden,
      updateAppointment: forbidden, cancelAppointment: async (id: string, conditions: { ifMatch: string }) => {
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
    validateAppointment: async () => ({ ...appointment, status: databaseStatus }),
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
  boundary.seedOwnedAppointment({ sessionId, platform: channel, userId: recipient, businessConfig: config, appointment, operation });
  const turn = async (text: string, elapsed = 2000) => {
    t.mock.timers.tick(elapsed);
    await incidentInbound(boundary, channel, text);
  };
  return { turn, sessionId, replies, notifications, summaries, actions, state: () => ({ calendarExists, databaseStatus }) };
}

for (const [language, text] of naturalRequests) {
  test(`native natural cancellation request (${language}): ${text.split('\n')[0]}`, async t => {
    const row = examples.find(example => example.language === language)!;
    const f = fixture(t, row, 'lookup', { text, intent: 'cancellation' });
    await f.turn(text);
    assert.equal(boundary.cancellationState(f.sessionId)?.lastOperation, 'awaiting_reason', f.replies.join('\n'));
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.state(), { calendarExists: true, databaseStatus: 'booked' });
  });
}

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
    assert.deepEqual([...f.summaries.values()][0], {
      phase: 'awaiting_cancellation_reason', operation: 'cancellation', knownFields: [], awaitingConfirmation: false,
    });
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
