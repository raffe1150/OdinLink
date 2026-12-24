/** Phase 6C — booking-goal continuity through the shared Brain on all four native adapters (owner routing, SCRIPTED classifier:
 * mechanics and state transitions only, not model accuracy). An explicit booking goal that arrives together with a service-guidance
 * question is retained as `awaiting_service` (no service, date or slot selected, nothing reserved or confirmed); the customer may ask
 * questions while it is retained, continue it, or abandon it; information-only and non-affirmative turns never create one. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentConfig, incidentInbound, incidentSession, interceptedIncidentSend } from '../../../../tests/helpers/p0-incident-knowledge';
Object.assign(process.env, { NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', AI_PROVIDER: 'gemini', ODINLINK_EVIDENCE_FIRST_KNOWLEDGE: 'true',
  ODINLINK_KNOWLEDGE_TIMING_POLICY: 'accuracy-first-v1', ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS: '77', ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'false',
  ODINLINK_ASYNC_KNOWLEDGE_PROCESSING: 'false', ODINLINK_ASYNC_KNOWLEDGE_DELIVERY: 'false', ODINLINK_SMART_WAITING: 'false' });
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../../../server');
const { SemanticRoutingRuntime, readSemanticRoutingConfig } = await import('./runtime');
const { decodeRoutingUnderstanding } = await import('./contract');
const { decideRoute } = await import('./policy');

const R = '46700000001';
const CHANNELS = ['telegram', 'whatsapp', 'instagram', 'messenger'] as const;
type Channel = typeof CHANNELS[number];
const SERVICES = [
  { id: 'video', name: 'Video Consultation', durationMinutes: 60 },
  { id: 'k', name: 'Konsultation', durationMinutes: 30 },
  { id: 'inactive', name: 'Pausad tjänst', durationMinutes: 45, active: false },
];
/** One scripted Sol reading per customer turn (structured fields only; the customer's words are never interpreted by the test). */
type Reading = Readonly<{ primary: string; secondary?: string[]; mutation?: boolean; info?: boolean; continues?: boolean;
  mention?: string; affirmative?: boolean; language?: string }>;
const read = (m: string, r: Reading) => ({ primaryIntent: r.primary, secondaryIntents: r.secondary ?? [], confidence: 0.92,
  requestsMutation: r.mutation ?? false, asksInformation: r.info ?? false, confirmation: 'none', continuesActiveBooking: r.continues ?? false,
  language: r.language ?? 'sv', resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  bookingRequest: { serviceMention: r.mention ?? '', affirmative: r.affirmative ?? false },
  mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [{ quote: m, intent: r.primary }] });
/** Explicit booking goal + service-guidance information, the reading that lost the goal since 4e8ab9e. */
const GOAL_WITH_GUIDANCE: Reading = { primary: 'new_booking', secondary: ['business_information'], mutation: true, info: true, affirmative: true };
const CONTINUE: Reading = { primary: 'booking_continuation', continues: true, affirmative: true };
const INFORMATION: Reading = { primary: 'business_information', info: true };
const GENERAL: Reading = { primary: 'general_conversation' };

async function play(t: any, channel: Channel, turns: ReadonlyArray<readonly [string, Reading]>, language = 'sv') {
  b.reset(); const perTurn: string[][] = []; let actions = 0, classifications = 0, turn = -1;
  t.mock.method(globalThis, 'fetch', async (i: any, o: any) => { perTurn.at(-1)!.push(String(interceptedIncidentSend(i, o)));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 }, message_id: 'm', messages: [{ id: 'wamid.x' }] }), { status: 200 }); });
  const original = { ...incidentConfig }; Object.assign(incidentConfig, { language, services: SERVICES, defaultBookingService: undefined });
  const forbidden = async () => { actions++; throw Error('no mutation'); };
  const rt = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
    ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `77:${channel}:${R}` }),
    classifier: { classify: async (input: any) => { classifications++; return { output: read(input.message, turns[turn][1]) }; } } });
  b.configure({ semanticRoutingRuntime: rt as any, semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [],
    geminiGenerate: async () => ({ text: 'GENERATED' }),
    calendarAdapter: { getCalendarId: () => 's', getEvents: async () => [], checkSlots: async () => [], insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden } as any);
  const session = incidentSession(b, channel, R); const states: any[] = [];
  try {
    for (const [text] of turns) { turn++; perTurn.push([]); await incidentInbound(b, channel, text, R); states.push(b.pendingStateSnapshot(session)); }
    return { perTurn, states, actions, classifications };
  } finally { Object.assign(incidentConfig, original); b.reset(); }
}
/** The retained goal: a new-booking goal with nothing selected, offered, reserved or confirmed. */
function assertRetainedGoal(state: any, label: string) {
  assert.equal(state?.status, 'awaiting_service', label);
  assert.equal(state?.operation, 'new_booking', label);
  assert.equal(state?.service, 'Bokning', `${label}: no service selected (placeholder only)`);
  assert.equal(state?.dateTime ?? null, null, label);
  assert.equal(state?.selectedDate ?? null, null, label);
  assert.deepEqual(state?.offeredSlots ?? [], [], label);
  assert.deepEqual(state?.ownedOfferedSlots ?? [], [], label);
}

const GOAL = 'Jag behöver boka en tid, men jag vet inte vilken tjänst som passar.';

for (const channel of CHANNELS) {
  test(`${channel}: explicit booking goal + service guidance retains the goal and presents the catalog once`, async t => {
    const r = await play(t, channel, [[GOAL, GOAL_WITH_GUIDANCE]]);
    assertRetainedGoal(r.states[0], 'goal retained');
    assert.equal(r.perTurn[0].length, 1);
    assert.match(r.perTurn[0][0], /Video Consultation — 60 minuter/u);
    assert.match(r.perTurn[0][0], /Konsultation — 30 minuter/u);
    assert.doesNotMatch(r.perTurn[0][0], /Pausad tjänst/u, 'inactive services are never offered');
    assert.equal(r.actions, 0);
  });

  test(`${channel}: continuation after the guidance selects the service and asks for a date (no slot, nothing confirmed)`, async t => {
    const r = await play(t, channel, [[GOAL, GOAL_WITH_GUIDANCE], ['Konsultation', { ...CONTINUE, mention: 'Konsultation' }]]);
    assert.equal(r.states[1]?.status, 'awaiting_date_or_time');
    assert.equal(r.states[1]?.service, 'Konsultation');
    assert.equal(r.states[1]?.dateTime ?? null, null);
    assert.equal(r.actions, 0);
  });

  test(`${channel}: information-only question never creates a booking goal`, async t => {
    const r = await play(t, channel, [['Vilka tjänster erbjuder ni?', INFORMATION]]);
    assert.equal(r.states[0], null);
    assert.equal(r.actions, 0);
  });

  test(`${channel}: a non-affirmative (conditional or hypothetical) booking with information never creates a goal`, async t => {
    const r = await play(t, channel, [['Om jag skulle boka, vilken tjänst skulle passa?', { ...GOAL_WITH_GUIDANCE, affirmative: false }]]);
    assert.equal(r.states[0], null);
    assert.equal(r.perTurn[0].length, 1, 'one clarification, as before');
    assert.equal(r.actions, 0);
  });

  test(`${channel}: a named service with information stays a clarification (no premature service selection)`, async t => {
    const r = await play(t, channel, [['Jag vill boka video, men vilken passar bäst?', { ...GOAL_WITH_GUIDANCE, mention: 'video' }]]);
    assert.equal(r.states[0], null);
    assert.equal(r.actions, 0);
  });

  test(`${channel}: a follow-up question while the goal is retained is answered once; the goal survives (paused) and a bare service reply does not silently resume it`, async t => {
    const r = await play(t, channel, [[GOAL, GOAL_WITH_GUIDANCE], ['Var ligger ni?', INFORMATION], ['Konsultation', { ...CONTINUE, mention: 'Konsultation' }]]);
    assertRetainedGoal(r.states[0], 'goal retained');
    assertRetainedGoal(r.states[1], 'the goal survives the question');
    assert.equal(r.states[1]?.continuationPaused, true, 'existing engine semantics: an information turn pauses the booking');
    assert.equal(r.perTurn[1].length, 1, 'the question receives one reply');
    // Owner-approved 2026-12-24: a booking that waited only for an answered question goes on when Sol reads the reply as its continuation.
    assert.ok(!r.states[2]?.continuationPaused);
    assert.equal(r.states[2]?.status, 'awaiting_date_or_time', 'the reply chose the service');
    assert.equal(r.states[2]?.service, 'Konsultation');
    assert.equal(r.states[2]?.dateTime ?? null, null);
    assert.equal(r.actions, 0);
  });

  test(`${channel}: changed intent after the guidance (general conversation) keeps the goal with nothing selected, offered or confirmed`, async t => {
    const r = await play(t, channel, [[GOAL, GOAL_WITH_GUIDANCE], ['Tack, jag hör av mig senare.', GENERAL]]);
    assertRetainedGoal(r.states[1], 'goal unchanged');
    assert.equal(r.perTurn[1].length, 1);
    assert.equal(r.actions, 0);
  });
}

test('language independence: in English the goal reading retains the same goal and gives the same reply as an explicit booking', async t => {
  const text = 'I need to book an appointment but I do not know which service fits.';
  const goal = await play(t, 'telegram', [[text, { ...GOAL_WITH_GUIDANCE, language: 'en' }]], 'en');
  const booking = await play(t, 'telegram', [[text, { primary: 'new_booking', mutation: true, affirmative: true, language: 'en' }]], 'en');
  assertRetainedGoal(goal.states[0], 'goal retained');
  assert.deepEqual(goal.perTurn, booking.perTurn, 'identical to the Booking Engine path an explicit booking takes');
  assert.equal(goal.actions, 0);
});

for (const channel of CHANNELS) test(`${channel}: abandonment — "I don't want to book after all" pauses the goal, selects nothing and mutates nothing`, async t => {
  const r = await play(t, channel, [[GOAL, GOAL_WITH_GUIDANCE], ['Jag vill inte boka ändå, glöm det.', { primary: 'cancellation', mutation: true, affirmative: true }]]);
  assertRetainedGoal(r.states[0], 'goal retained');
  assertRetainedGoal(r.states[1], 'nothing selected after abandonment');
  assert.equal(r.states[1]?.continuationPaused, true, 'existing engine semantics: the abandoned goal is paused, not progressed');
  assert.equal(r.perTurn[1].length, 1, 'one acknowledgement');
  assert.equal(r.actions, 0, 'no appointment is cancelled, booked or changed');
});

test('policy: the goal-retaining booking route applies only to its exact semantic conditions; every other booking+information reading clarifies', () => {
  const text = GOAL;
  const route = (r: Reading, active: any = null, overrides: Record<string, unknown> = {}) => {
    const decoded = decodeRoutingUnderstanding({ ...read(text, r), ...overrides }, text);
    assert.ok(decoded.ok, JSON.stringify(decoded));
    return decideRoute({ kind: 'ok', value: decoded.value }, { activeBooking: active }, { knowledgeAdmitted: false, explicitAction: true });
  };
  const goal = route(GOAL_WITH_GUIDANCE);
  assert.deepEqual([goal.lane, goal.knowledge, goal.reason, goal.preserveBookingState], ['booking', 'deny', 'booking_goal_with_service_guidance', true]);
  assert.deepEqual(goal.order, ['booking']);
  assert.equal(goal.booking?.serviceMention, null);
  const clarifies = (label: string, d: ReturnType<typeof route>) => assert.equal(d.lane, 'clarify', label);
  clarifies('a booking already in progress', route(GOAL_WITH_GUIDANCE, { phase: 'awaiting_date_or_time', awaitingConfirmation: false }));
  clarifies('non-affirmative (conditional, negated, hypothetical)', route({ ...GOAL_WITH_GUIDANCE, affirmative: false }));
  clarifies('a named service (verbatim customer words)', route({ ...GOAL_WITH_GUIDANCE, mention: 'tjänst' }));
  clarifies('no requested action', route({ ...GOAL_WITH_GUIDANCE, mutation: false }));
  clarifies('a confirmation signal', route(GOAL_WITH_GUIDANCE, null, { confirmation: 'affirmed' }));
  clarifies('claims to continue a booking', route({ ...GOAL_WITH_GUIDANCE, continues: true }));
  clarifies('another booking operation', route({ ...GOAL_WITH_GUIDANCE, primary: 'cancellation' }));
  assert.equal(route({ ...GOAL_WITH_GUIDANCE, secondary: [], info: false }).reason, 'booking_engine', 'plain booking unchanged');
  assert.equal(route(INFORMATION).lane, 'knowledge', 'information-only unchanged');
});
