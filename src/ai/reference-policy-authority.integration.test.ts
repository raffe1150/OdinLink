import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentChannels, incidentFlags, incidentInbound } from '../../tests/helpers/p0-incident-knowledge';
import { directServiceQuestions, serviceQuestionLanguages } from '../../tests/fixtures/direct-service-questions';
import { configuredCancellationEvidence } from './configured-cancellation-evidence';
import { configureCanonicalMessageSpend, inboundMessageSpendKey } from './knowledge-model-policy';
import { decodeRoutingUnderstanding, type RoutingIntent } from './understanding/routing/contract';
import { decideRoute } from './understanding/routing/policy';
import { readSemanticRoutingConfig, SemanticRoutingRuntime } from './understanding/routing/runtime';
import { executeReferenceKnowledgeTask, type ReferenceExecutorDeps } from '../p2/reference-knowledge-executor';
import type { KnowledgeTask } from '../p2/knowledge-lifecycle';
import { approvingVerifier, currentRevalidation, scriptedProvider } from '../experimental/knowledge-reference/eval/scripted';
import { runReferenceAnswer } from '../experimental/knowledge-reference/pipeline';
import type { AnswerOutput, ProviderRequest } from '../experimental/knowledge-reference/types';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const config = { id: 3, allowCancellation: true, cancellationFeeEnabled: true, cancellationDeadlineMinutes: 1440,
  cancellationFeeAmount: 300, cancellationFeeCurrency: 'SEK' };
const quote = 'Vid en försening på mer än 15 minuter kan studion behöva bedöma om besöket kan genomföras. Besöket avbokas inte automatiskt. Personalen behöver först bedöma situationen. Om du riskerar att komma för sent bör du kontakta studion så snart som möjligt.';
const source: KnowledgeSource = {
  id: 'synthetic-visit-policy', businessId: 3, type: 'document', title: 'Synthetic visit policy',
  status: 'ready', content: quote, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  metadata: { segments: [{ start: 0, end: quote.length }] },
};
const cases = [
  ['en', 'If I arrive 20 minutes late, will my appointment be automatically cancelled?',
    'If you are more than 15 minutes late, the studio may need to reassess whether the appointment can go ahead.',
    'Your appointment is not automatically cancelled. Staff must assess the situation first.',
    'If you might be late, the studio recommends contacting them as soon as possible.'],
  ['sv', 'Om jag kommer 20 minuter sent, blir min bokade tid automatiskt avbokad?',
    'Vid mer än 15 minuters försening kan studion behöva bedöma om besöket kan genomföras.',
    'Besöket avbokas inte automatiskt. Personalen behöver först bedöma situationen.',
    'Om du riskerar att komma för sent rekommenderar studion att du kontaktar dem så snart som möjligt.'],
  ['de', 'Wenn ich 20 Minuten zu spät ankomme, wird mein Termin automatisch abgesagt?',
    'Bei mehr als 15 Minuten Verspätung muss das Studio möglicherweise prüfen, ob der Termin stattfinden kann.',
    'Der Termin wird nicht automatisch abgesagt. Das Personal muss die Situation zuerst beurteilen.',
    'Wenn Sie sich verspäten könnten, empfiehlt das Studio, so bald wie möglich Kontakt aufzunehmen.'],
  ['es', '¿Si llego 20 minutos tarde, se cancela automáticamente mi cita?',
    'Si llegas más de 15 minutos tarde, es posible que el estudio deba evaluar si la cita puede realizarse.',
    'La cita no se cancela automáticamente. El personal debe evaluar primero la situación.',
    'Si crees que puedes llegar tarde, el estudio recomienda que te pongas en contacto lo antes posible.'],
  ['ar', 'إذا وصلت متأخراً ٢٠ دقيقة، هل سيتم إلغاء موعدي تلقائياً؟',
    'إذا تأخرت أكثر من ١٥ دقيقة، فقد يحتاج الاستوديو إلى تقييم إمكانية عقد الموعد.',
    'لا يُلغى الموعد تلقائياً. يجب على الموظفين تقييم الوضع أولاً.',
    'إذا كان من المحتمل أن تتأخر، يوصي الاستوديو بالتواصل معه في أقرب وقت ممكن.'],
  ['fa', 'اگر ۲۰ دقیقه دیر برسم، نوبتم خودکار لغو میشه؟',
    'اگر بیش از ۱۵ دقیقه دیر برسید، ممکن است استودیو نیاز داشته باشد دوباره بررسی کند که آیا نوبت طبق برنامه انجام می‌شود.',
    'نوبت شما خودکار لغو نمی‌شود. کارکنان باید ابتدا وضعیت را بررسی کنند.',
    'اگر احتمال دارد دیر برسید، استودیو توصیه می‌کند هرچه زودتر تماس بگیرید.'],
] as const;

test('structured cancellation evidence covers chat automation and the optional fee window', () => {
  const evidence = configuredCancellationEvidence(3, config);
  assert.ok(evidence);
  assert.deepEqual(JSON.parse(evidence.text).facts, {
    automaticCancellationEnabled: true, lateFeeEnabled: true, freeCancellationDeadlineMinutes: 1440,
    lateFeeAmount: 300, lateFeeCurrency: 'SEK',
  });
});

function proposal(question: string, language: string, intent: RoutingIntent = 'booking_policy_question') {
  const asksInformation = intent === 'booking_policy_question' || intent === 'business_information';
  return { primaryIntent: intent, secondaryIntents: [], confidence: 0.99, requestsMutation: !asksInformation,
    asksInformation, confirmation: intent === 'confirmation' ? 'affirmed' : 'none', continuesActiveBooking: false, language,
    resolvedQuestion: question, referencesResolved: false, languageSwitch: false,
    evidence: [{ quote: question, intent }], bookingRequest: { serviceMention: '', affirmative: !asksInformation },
    mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' } };
}

function taskFor(question: string, language: string): KnowledgeTask {
  return { id: 'test-task', turnId: 'test-turn', eventId: 'event-' + language, scope: { businessId: 3,
    channel: 'telegram', providerAccount: '77', conversationId: 'synthetic' }, acceptedAt: 1, expiresAt: 75001,
    input: { question, language, history: [] }, sequence: 1, state: 'RUNNING', revision: 1, fence: 1, lease: null,
    runAttempts: 1, maxRunAttempts: 3, modelAttempts: 0, maxModelAttempts: 4, publicationV2: true,
    checkpoint: null, result: null, resultDigest: null };
}

for (const [language, question, threshold, consequence, recommendation] of cases) {
  test(`${language}: documented lateness proceeds from semantic intake through independent Reference verification`, async () => {
    const decoded = decodeRoutingUnderstanding(proposal(question, language), question);
    assert.ok(decoded.ok, JSON.stringify(decoded));
    const route = decideRoute({ kind: 'ok', value: decoded.value }, {
      activeBooking: { phase: 'awaiting_slot_confirmation', awaitingConfirmation: true },
    }, { knowledgeAdmitted: false, explicitAction: false });
    assert.equal(route.lane, 'knowledge');
    assert.equal(route.preserveBookingState, true);
    assert.equal(boundary.inspectDurableHandoffEligibilityForTest(question, config, route), true);

    const approved = approvingVerifier(sent => [{
      id: 'v1', description: 'documented consequence of arriving late', kind: 'information', availableInSources: true,
      sourcesConflict: false, status: 'complete', coveredByUnits: sent.map(unit => unit.id), missingInformation: [],
    }]);
    const [notAutomaticallyCancelled, staffReview] = consequence.split(/(?<=\.)\s+/u);
    const answer: AnswerOutput = { language, draft: '', obligations: [{ id: 'a1', description: 'lateness outcome', status: 'answered' }],
      units: [
        { id: 'u1', text: threshold, modality: 'descriptive', conditions: ['more than 15 minutes late'] },
        { id: 'u2', text: notAutomaticallyCancelled, modality: 'descriptive', conditions: [] },
        { id: 'u3', text: staffReview, modality: 'required', conditions: [] },
        { id: 'u4', text: recommendation, modality: 'recommended', conditions: ['possible lateness'] },
      ].map(unit => ({ ...unit, modality: unit.modality as 'descriptive' | 'required' | 'recommended', citations: [{ sourceId: source.id, revision: knowledgeSourceRevision(source), quote }], addresses: ['a1'] })),
    };
    const calls: string[] = [];
    const scripted = scriptedProvider({ answer, verifier: approved });
    const signal = new AbortController().signal;
    const task = taskFor(question, language);
    const requestKey = inboundMessageSpendKey({ businessId: 3, channel: 'telegram', account: '77', eventId: task.eventId });
    const reservations = new Set<string>();
    configureCanonicalMessageSpend({ legacyTenant: 3, allTenantsFromMs: null });
    try {
      const context = { signal, expiresAt: task.expiresAt, reserveModelAttempt: async () => {}, checkpoint: async () => {} };
      const deps: ReferenceExecutorDeps = {
        configuredPolicyAuthority: t => [t.input.question, t.input.interpretation || '']
          .some(text => boundary.configuredPolicyQuestionForTest(text, config)),
        now: () => 1, remainingMs: () => 60_000, listSources: async () => [source],
        owner: () => ({ id: 'synthetic', approvalReference: 'synthetic', providerProjectId: 'proj_synthetic', businessIds: [3],
          maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 700_000_000,
          reserve: async q => {
            assert.equal(q.requestKey, requestKey);
            assert.ok(!reservations.has(q.stage));
            reservations.add(q.stage);
            return { id: q.stage, reservationKey: q.reservationKey, maximumNanoUsd: q.maximumNanoUsd };
          }, settle: async stage => { calls.push(`settled:${stage}`); }, retainUnknown: async () => assert.fail('unexpected unknown hold'),
        }),
        transport: async (body, providerSignal) => {
          const wire = body as { text: { format: { name: string; schema: Readonly<Record<string, unknown>> } }; input: string; instructions: string; max_output_tokens: number };
          const role = wire.text.format.name.includes('answer') ? 'answer' : 'verifier';
          calls.push(role);
          const response = await scripted({ role, input: wire.input, instructions: wire.instructions, schemaName: wire.text.format.name,
            schema: wire.text.format.schema, maxOutputTokens: wire.max_output_tokens, signal: providerSignal });
          return { status: 200, json: { id: `resp_${role}`, status: 'completed', model: 'gpt-6.1-sol',
            output: [{ content: [{ type: 'output_text', text: response.text }] }], usage: { input_tokens: 500, output_tokens: 200 } } };
        },
      };
      const result = await executeReferenceKnowledgeTask(task, context, async () => true, deps);
      assert.ok(result.admitted && result.result, JSON.stringify({ result, calls }));
      assert.equal(result.result.protocol, 'evidence-first-v2');
      assert.equal(result.result.independentlyVerified, true);
      assert.equal(result.result.text, [threshold, consequence, recommendation].join(' '));
      assert.deepEqual(await executeReferenceKnowledgeTask({ ...task, modelAttempts: 2 }, context, async () => true, deps),
        { admitted: true, result: null });
      assert.deepEqual([...reservations], ['extraction', 'verification']);
      assert.deepEqual(calls, ['answer', 'settled:extraction', 'verifier', 'settled:verification']);
    } finally {
      configureCanonicalMessageSpend(null);
    }
  });
}

test('a passive lateness question with the consequence before the condition is documentary', () => {
  const question = 'Will my appointment be automatically cancelled if I arrive 20 minutes late?';
  assert.equal(boundary.configuredPolicyQuestionForTest(question, config), false);
});

const service = { name: 'Video Consultation', durationMinutes: 45, price: 300, currency: 'SEK', businessId: config.id };
const catalogConfig = { ...config, defaultBookingService: service.name, services: [service] };
const documentaryDuration = {
  en: ['How long do you retain visitor records?', 'How long before my first visit should I arrive?'],
  sv: ['Hur länge sparar ni besöksuppgifter?', 'Hur lång tid före mitt första besök bör jag komma?'],
  de: ['Wie lange speichern Sie Besucherdaten?', 'Wie lange vor meinem ersten Besuch soll ich ankommen?'],
  es: ['¿Cuánto dura el plazo de conservación de registros?', '¿Con cuánta antelación debo llegar a mi primera visita?'],
  fa: ['مدت نگهداری سوابق چقدر است؟', 'چند دقیقه قبل از اولین مراجعه باید برسم؟'],
  ar: ['كم مدة الاحتفاظ بسجلات الزوار؟', 'قبل كم دقيقة ينبغي أن أصل في زيارتي الأولى؟'],
} as const;

for (const language of serviceQuestionLanguages) {
  test(`${language}: configured duration requires an exact service obligation in a standalone or compound request`, () => {
    const [price, duration, combined] = directServiceQuestions[language](service.name);
    const [retention, arrival] = documentaryDuration[language];
    for (const question of [retention, arrival, `${retention} ${arrival}`]) {
      assert.equal(boundary.configuredPolicyQuestionForTest(question, catalogConfig), false, question);
    }
    for (const question of [price, duration, combined, duration.slice(0, -1), `${duration} ${arrival}`, `${arrival} ${duration}`]) {
      assert.equal(boundary.configuredPolicyQuestionForTest(question, catalogConfig), true, question);
    }
  });
}

test('documentary duration, unclear service, and missing or inapplicable catalog evidence do not claim duration authority', () => {
  for (const question of [
    'How long do you normally keep lost property at the studio?',
    'How long do you retain records for Video Consultation?',
    'How long is the records retention period for Video Consultation?',
    'How long does it last?',
    'How long does a consultation last?',
    'How long does Video Consultation or Remote Assessment last?',
  ]) assert.equal(boundary.configuredPolicyQuestionForTest(question, {
    ...catalogConfig, services: [service, { ...service, name: 'Remote Assessment' }],
  }), false, question);

  const duration = directServiceQuestions.en(service.name)[1];
  for (const services of [
    [], [service, { ...service }], [{ ...service, durationMinutes: 0 }],
    [{ ...service, durationMinutes: undefined }], [{ ...service, active: false }], [{ ...service, businessId: config.id + 1 }],
  ]) assert.equal(boundary.configuredPolicyQuestionForTest(duration, { ...catalogConfig, services }), false, JSON.stringify(services));
  assert.equal(boundary.configuredPolicyQuestionForTest(duration, {
    ...catalogConfig, services: [{ name: service.name, duration_minutes: 45 }],
  }), true);
});

test('genuine configured hours, catalog and mixed-source information keep configured authority', () => {
  for (const question of [
    'How long is a Video Consultation?',
    'How long does the Video Consultation last?',
    'What are your opening hours?',
    'What services do you offer?',
    'What is the configured price and duration of Video Consultation? Explain the documented purpose and limits of the Accessibility Guide.',
  ]) assert.equal(boundary.configuredPolicyQuestionForTest(question, catalogConfig), true, question);
});

test('structured and compound cancellation questions preserve configuration precedence over uploaded claims', async () => {
  const questions = [
    'Can I cancel my appointment for free?',
    'If I arrive late, will my appointment be automatically cancelled through chat?',
    'If I arrive late, will my appointment be automatically cancelled, or can I cancel it myself?',
    'If I arrive late, will my appointment be automatically cancelled and do I pay a fee?',
    'If I arrive late, will my appointment be automatically cancelled? How much notice do I need?',
  ];
  const conflictingDocument = { ...source, type: 'text' as const, content: 'Cancellation through chat is disabled. The cancellation fee is 900 SEK.' };
  const forbidden = async () => assert.fail('a structured policy must never consult the Reference corpus or start a paid stage');
  for (const question of questions) {
    const task = taskFor(question, 'en');
    const context = { reserveModelAttempt: forbidden } as unknown as Parameters<typeof executeReferenceKnowledgeTask>[1];
    const deps: ReferenceExecutorDeps = {
      configuredPolicyAuthority: t => boundary.configuredPolicyQuestionForTest(t.input.question, config),
      listSources: async () => { await forbidden(); return [conflictingDocument]; },
      transport: forbidden, owner: () => { throw Error('unexpected money lookup'); }, remainingMs: () => 60_000,
    };
    assert.deepEqual(await executeReferenceKnowledgeTask(task, context, async () => true, deps),
      { admitted: false, refusal: 'CONFIGURED_POLICY_AUTHORITY' }, question);
  }
});

test('genuine cancellation, rescheduling and a pending confirmation remain on the Booking Engine path', () => {
  for (const [question, intent] of [
    ['Please cancel my appointment.', 'cancellation'], ['Please reschedule my appointment.', 'reschedule'], ['Yes, confirm it.', 'confirmation'],
  ] as const) {
    const decoded = decodeRoutingUnderstanding(proposal(question, 'en', intent), question);
    assert.ok(decoded.ok, JSON.stringify(decoded));
    const route = decideRoute({ kind: 'ok', value: decoded.value }, {
      activeBooking: { phase: 'awaiting_slot_confirmation', awaitingConfirmation: true },
    }, { knowledgeAdmitted: false, explicitAction: true });
    assert.equal(route.lane, 'booking', question);
    assert.equal(boundary.inspectDurableHandoffEligibilityForTest(question, config, route), false, question);
  }
});

for (const channel of incidentChannels) {
  test(channel + ': read-only lateness enters the durable handoff once without a foreground model, send or mutation', async t => {
    boundary.reset();
    const [language, question] = cases[0];
    const attached: string[] = [];
    let routes = 0;
    const sideEffects: string[] = [];
    const forbidden = (label: string) => async () => { sideEffects.push(label); throw Error('unexpected ' + label); };
    t.mock.method(globalThis, 'fetch', forbidden('send'));
    const runtime = {
      admissionEnabled: false, admissionEnabledFor: () => false,
      accept: async (event: { eventId: string }) => ({ eventId: event.eventId, order: null,
        result: { disposition: 'ACCEPTED', mayAttach: true, acceptance: { identity: { turnId: 'offline' } } } }),
      history: async (_admission: unknown, history: unknown[]) => history,
      attach: async (_admission: unknown, input: { question: string }) => { attached.push(input.question); return { attached: true }; },
    };
    const semanticRoutingRuntime = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({
      ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '77',
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '77:' + channel + ':46700000001',
    }), classifier: { classify: async ({ message }) => { routes++; return { output: proposal(message, language) }; } } });
    boundary.configure({ nativeKnowledgeRuntime: runtime, semanticRoutingRuntime,
      semanticLanguageResolver: async () => ({ language, confidence: 1 }),
      incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
      aiGenerate: forbidden('model'), recordAppointment: forbidden('booking'),
      updateAppointmentRow: forbidden('reschedule'), cancelAppointmentRow: forbidden('cancellation'),
      calendarAdapter: { getCalendarId: () => 'synthetic', getEvents: async () => [], checkSlots: async () => [],
        insertAppointment: forbidden('booking'), cancelAppointment: forbidden('cancellation'), updateAppointment: forbidden('reschedule') },
    } as unknown as Parameters<typeof boundary.configure>[0]);
    try {
      await incidentInbound(boundary, channel, question);
      assert.equal(routes, 1);
      assert.deepEqual(attached, [question]);
      assert.deepEqual(sideEffects, []);
    } finally {
      boundary.reset();
    }
  });
}

test('parking and a contextual arrival follow-up keep the verified Reference path', async () => {
  const parking = 'Is there parking near the studio?';
  const parkingAnswer = 'Visitor parking is in the courtyard.';
  const arrival = 'And how early should I get there for my first visit?';
  const arrivalAnswer = 'For a first visit, the studio recommends arriving about 10 minutes early.';
  const sources = [
    { ...source, type: 'text' as const, id: 'parking', content: parkingAnswer },
    { ...source, type: 'text' as const, id: 'arrival', content: arrivalAnswer },
  ];
  for (const [question, evidence, modality] of [
    [parking, sources[0], 'descriptive'], [arrival, sources[1], 'recommended'],
  ] as const) {
    assert.equal(boundary.configuredPolicyQuestionForTest(question, config), false);
    const calls: ProviderRequest[] = [];
    const answer: AnswerOutput = { language: 'en', draft: '', obligations: [{ id: 'a1', description: 'visitor information', status: 'answered' }],
      units: [{ id: 'u1', text: evidence.content, modality, conditions: [],
        citations: [{ sourceId: evidence.id, revision: knowledgeSourceRevision(evidence), quote: evidence.content }], addresses: ['a1'] }] };
    const result = await runReferenceAnswer({ businessId: 3, language: 'en', question, sources,
      history: question === arrival ? [{ role: 'user', content: parking }, { role: 'assistant', content: parkingAnswer }] : [],
    }, { provider: scriptedProvider({ answer, verifier: approvingVerifier(sent => [{
      id: 'v1', description: 'visitor information', kind: 'information', availableInSources: true, sourcesConflict: false,
      status: 'complete', coveredByUnits: sent.map(unit => unit.id), missingInformation: [],
    }]) }, calls), revalidate: currentRevalidation(sources), timeouts: { answerMs: 2000, verifierMs: 2000 } });
    assert.equal(result.publication, 'complete_draft');
    assert.equal(result.text, evidence.content);
    assert.deepEqual(calls.map(call => call.role), ['answer', 'verifier']);
    if (question === arrival) assert.ok(calls[0].input.includes(parkingAnswer), 'published history reaches the answer stage');
  }
});
