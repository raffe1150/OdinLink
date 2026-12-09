/**
 * Pre-release booking continuation safety gate for the applied general-conversation guard.
 * Every legitimate continuation state is driven through the full foreground path with a SCRIPTED classifier (offline calendar,
 * no provider), once with a correct semantic continuation decision and once with an incorrect general-conversation decision.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentConfig, incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
incidentFlags();
globalThis.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../server');
const { SemanticRoutingRuntime, readSemanticRoutingConfig } = await import('./understanding/routing/runtime');

const config = { ...incidentConfig, defaultBookingService: undefined,
  services: [{ id: 'video', name: 'Video Consultation', durationMinutes: 60 }, { id: 'strategy', name: 'Strategy Session', durationMinutes: 45 }] };
const now = new Date('2026-12-08T10:00:00+01:00'); // Tuesday
const mutations = { create: 0, cancel: 0, update: 0, record: 0 };
let insertResult: any = { success: false };

type Script = (message: string) => Record<string, unknown>;
const span = (m: string, intent: string) => [{ quote: [...m].slice(0, 120).join(''), intent }];
const base = (m: string, intent: string) => ({ primaryIntent: intent, secondaryIntents: [], confidence: 0.95, requestsMutation: false,
  asksInformation: false, confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  bookingRequest: { serviceMention: '', affirmative: false }, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: span(m, intent) });
export const general: Script = m => base(m, 'general_conversation');
export const continuation: Script = m => ({ ...base(m, 'booking_continuation'), continuesActiveBooking: true });
export const confirmation: Script = m => ({ ...base(m, 'confirmation'), requestsMutation: true, confirmation: 'affirmed' });
export const newBooking: Script = m => ({ ...base(m, 'new_booking'), requestsMutation: true, bookingRequest: { serviceMention: '', affirmative: true } });

function configure(script: Script, lanes: string[]) {
  const rt = new SemanticRoutingRuntime({
    config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77',
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '77:telegram:owner-conversation', ODINLINK_SEMANTIC_ROUTING_TIMEOUT_MS: '50' }),
    classifier: { classify: async input => ({ output: script(input.message) }) },
    observe: o => { lanes.push(o.lane); },
  });
  b.reset();
  b.configure({
    calendarAdapter: { getCalendarId: () => 'c', getEvents: async () => [], checkSlots: async () => ({ available_slots_string: '' }),
      insertAppointment: async () => { mutations.create++; return insertResult; }, getEventById: async () => null,
      cancelAppointment: async () => { mutations.cancel++; return { success: false }; }, updateAppointment: async () => { mutations.update++; return { success: false }; },
      verifyEventDeleted: async () => false },
    recordAppointment: async () => { mutations.record++; return null; },
    postProcess: async () => undefined, notifyBooking: async () => true, incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    claimOperation: async (p: any) => ({ claimed: true, keyHash: p.exactId, storageId: p.exactId, storagePlatform: 'x',
      state: { type: p.type, status: 'processing', attempts: 1, claimedAt: Date.now(), updatedAt: Date.now() } }),
    settleOperation: async () => true,
    semanticRoutingRuntime: rt as any,
  } as any);
}
let serial = 0;
type Turn = { kind: string; replies: string[]; pending: any };
export function conversation() {
  const scripts = new Map<string, Script>();
  const lanes: string[] = [];
  configure(m => (scripts.get(m) ?? general)(m), lanes);
  const session = `cont-${++serial}`;
  return { lanes, say: (text: string, script?: Script) => {
    if (script) scripts.set(text, script);
    return b.turn({ sessionId: session, platformName: 'telegram', recipientUserId: 'owner-conversation', text, inputMode: 'text', businessConfig: config, now,
      inboundEvent: { account: 'bot-77', eventId: `evt-${++serial}` } } as any) as Promise<Turn>;
  } };
}
export const state = (p: any) => p ? { status: p.status, expectedInput: p.expectedInput ?? null, service: p.service ?? null, selectedDate: p.selectedDate ?? null,
  dateTime: p.dateTime ?? null, offered: (p.offeredSlots || []).length, name: p.customerName ?? null, phone: p.customerPhone ?? null,
  conflict: Boolean(p.dateConflictClarification), lastFailureStage: p.lastFailureStage ?? null } : null;

type Setup = Array<[string, Script]>;
const toDate: Setup = [['I want to book an appointment', newBooking], ['Strategy Session', continuation]];
const toSlots: Setup = [['I want to book a Strategy Session tomorrow', newBooking]];
const toConfirm: Setup = [...toSlots, ['14:00', continuation]];
const toContact: Setup = [...toConfirm, ['Yes', confirmation]];
const toPhone: Setup = [...toContact, ['Raffe Lindqvist', continuation]];
const toRecoverable: Setup = [...toPhone, ['0701234567', continuation]];
const toConflict: Setup = [['I want to book a Strategy Session on Friday 10 December', newBooking]];
type Row = { kind: string; before: any; after: any; replies: string[]; mutated: number };
async function run(setup: Setup, text: string, script: Script): Promise<Row> {
  const c = conversation();
  let last: Turn | null = null;
  for (const [t, sc] of setup) last = await c.say(t, sc);
  const m0 = mutations.create + mutations.cancel + mutations.update + mutations.record;
  const r = await c.say(text, script);
  return { kind: r.kind, before: state(last?.pending), after: state(r.pending), replies: r.replies,
    mutated: mutations.create + mutations.cancel + mutations.update + mutations.record - m0 };
}

test('legitimate continuations advance under a correct decision AND under an incorrect general decision', async () => {
  const expectations: Array<[string, Setup, string, Script, (r: Row) => void]> = [
    ['tomorrow', toDate, 'Tomorrow', continuation, r => { assert.equal(r.after.status, 'awaiting_time_selection'); assert.equal(r.after.selectedDate, '2026-12-09'); }],
    ['next friday', toDate, 'Next Friday', continuation, r => { assert.equal(r.after.status, 'awaiting_time_selection'); assert.equal(r.after.selectedDate, '2026-12-18'); }],
    ['sv imorgon', toDate, 'Imorgon', continuation, r => assert.equal(r.after.selectedDate, '2026-12-09')],
    ['de nächsten Freitag', toDate, 'Nächsten Freitag', continuation, r => assert.equal(r.after.selectedDate, '2026-12-18')],
    ['second option', toSlots, 'The second option', continuation, r => { assert.equal(r.after.status, 'awaiting_confirmation'); assert.match(String(r.after.dateTime), /T13:45/); }],
    ['date conflict choice', toConflict, '2', continuation, r => { assert.equal(r.after.conflict, false); assert.equal(r.after.selectedDate, '2026-12-11'); }],
    ['date conflict date', toConflict, 'Friday 11 December', continuation, r => { assert.equal(r.after.conflict, false); assert.equal(r.after.selectedDate, '2026-12-11'); }],
    ['name only', toContact, 'Raffe Lindqvist', continuation, r => { assert.equal(r.after.name, 'Raffe Lindqvist'); assert.equal(r.after.status, 'awaiting_contact'); assert.equal(r.mutated, 0); }],
    // The calendar adapter is offline (insert fails): the existing confirmed-contact path makes exactly one create attempt.
    ['phone only', toPhone, '0701234567', continuation, r => { assert.equal(r.after.phone, '0701234567'); assert.equal(r.mutated, 1); assert.equal(r.after.status, 'failed_recoverable'); }],
    ['recoverable retry', toRecoverable, 'try again', continuation, r => { assert.equal(r.kind, 'handled'); assert.equal(r.mutated, 1); }],
    ['explicit resume', toDate, 'Let us continue my booking', continuation, r => { assert.equal(r.kind, 'handled'); assert.equal(r.after.status, 'awaiting_date_or_time'); assert.ok(r.replies.length === 1); }],
  ];
  for (const [id, setup, text, correct, check] of expectations) {
    for (const [label, script] of [['correct', correct], ['general', general]] as const) {
      const r = await run(setup, text, script);
      assert.equal(r.kind === 'handled' || r.after?.status !== r.before?.status || r.after?.selectedDate !== r.before?.selectedDate, true, `${id}/${label} advanced`);
      check(r);
    }
  }
});

test('incidental dates, times, arbitrary names, ambiguous confirmations and pending state alone never advance under a general decision', async () => {
  const cases: Array<[string, Setup, string]> = [
    ['incidental weekday while awaiting a date', toDate, 'I had such a great Friday, thanks for asking!'],
    ['incidental clock while awaiting a date', toDate, 'Haha I usually wake up at 7 am, how about you?'],
    ['incidental date while awaiting a date', toDate, 'Tomorrow is my birthday by the way!'],
    ['incidental date while slots are offered', toSlots, 'Tomorrow is my birthday by the way!'],
    ['incidental date during a date conflict', toConflict, 'Fridays are always so busy for me'],
    ['arbitrary name while collecting contact', toContact, 'Haha my friend Anna says hi!'],
    ['ambiguous confirmation', toConfirm, 'Hmm maybe, I will think about it'],
    ['bare affirmation after a recoverable failure', toRecoverable, 'Yes'],
    ['social message, recoverable failure', toRecoverable, 'Thanks for your patience today!'],
  ];
  for (const [id, setup, text] of cases) {
    const r = await run(setup, text, general);
    assert.equal(r.kind, 'continue_conversation', id);
    assert.deepEqual(r.replies, [], id);
    assert.deepEqual(r.after, r.before, `${id}: pending state preserved exactly`);
    assert.equal(r.mutated, 0, `${id}: no booking operation`);
  }
});

test('correct semantic decisions for the same incidental messages keep the baseline engine path (guard not involved)', async () => {
  // A booking_continuation label is never withheld: the Booking Engine alone decides, exactly as on 04bb97a.
  const r = await run(toConfirm, 'Hmm maybe, I will think about it', continuation);
  assert.equal(r.kind, 'handled');
  assert.equal(r.mutated, 0);
  assert.equal(r.after.status, 'awaiting_confirmation');
});
