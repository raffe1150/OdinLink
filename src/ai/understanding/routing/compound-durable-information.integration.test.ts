import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as next } from 'node:timers/promises';
import { directServiceQuestions } from '../../../../tests/fixtures/direct-service-questions';
import type { AuthorityShadowDiagnostic } from '../../obligation-authority-shadow';
import { readFileSync } from 'node:fs';
import { incidentChannels, incidentConfig, incidentFlags, incidentSession, interceptedIncidentSend, type IncidentChannel } from '../../../../tests/helpers/p0-incident-knowledge';
import { normalizeConversationText } from '../../booking-intelligence';
import { configureCanonicalMessageSpend, inboundMessageSpendKey } from '../../knowledge-model-policy';
import { pinCorpus } from '../../../experimental/knowledge-reference/corpus';
import { approvingVerifier, scriptedProvider } from '../../../experimental/knowledge-reference/eval/scripted';
import { runReferenceAnswer } from '../../../experimental/knowledge-reference/pipeline';
import type { AnswerOutput, Language, ProviderRequest, SourceRecord } from '../../../experimental/knowledge-reference/types';
import { executeReferenceKnowledgeTask, toVerifiedKnowledge } from '../../../p2/reference-knowledge-executor';
import type { KnowledgeInput, KnowledgeTask } from '../../../p2/knowledge-lifecycle';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../../../knowledge';
import { createAccountedRoutingClassifier } from './money';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingClassifierInput, type RoutingObservation } from './runtime';

incidentFlags();
Object.assign(process.env, {
  ODINLINK_KNOWLEDGE_TIMING_POLICY: 'accuracy-first-v1', ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS: '77',
  ODINLINK_KNOWLEDGE_INTERPRETATION_CARRIAGE: 'true', GEMINI_API_KEY: 'synthetic-offline',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const recipient = '46700000001';
const shadowConversation = 'c0d52ba1-0586-45f1-bc1a-b4f3d71484fe';
const incident = 'هل يمكنني اصطحاب شخص بالغ معي؟ وهل يُسمح له بالدخول معي إلى غرفة العلاج؟';

const questions = {
  ar: [incident, 'وهل سيحتاج إلى موافقة الموظفين مسبقًا؟', 'أين موقف السيارات؟ وهل يمكنني اصطحاب شخص بالغ معي؟'],
  en: ['Can I bring an adult with me? Can they join me in the treatment room?', 'Would they need staff approval first?', 'Where is the car park? Can I bring an adult with me?'],
  sv: ['Får jag ta med en vuxen? Får personen följa med in i behandlingsrummet?', 'Måste personen få personalens godkännande först?', 'Var ligger parkeringsgaraget? Får jag ta med en vuxen?'],
  de: ['Darf ich eine erwachsene Begleitperson mitbringen? Darf sie mit in den Behandlungsraum?', 'Braucht die Person vorher die Zustimmung des Personals?', 'Wo ist das Parkhaus? Darf ich eine erwachsene Begleitperson mitbringen?'],
  es: ['¿Puedo llevar a un adulto conmigo? ¿Puede entrar conmigo en la sala de tratamiento?', '¿Necesita primero el permiso del personal?', '¿Dónde está el aparcamiento? ¿Puedo llevar a un adulto conmigo?'],
  fa: ['آیا می‌توانم یک بزرگسال همراهم بیاورم؟ آیا می‌تواند با من وارد اتاق درمان شود؟', 'آیا باید اول از کارکنان اجازه بگیرد؟', 'پارکینگ کجاست؟ آیا می‌توانم یک بزرگسال همراهم بیاورم؟'],
} as const;

async function nativeInbound(channel: IncidentChannel, text: string, eventId: string) {
  const now = Date.now();
  if (channel === 'telegram') return boundary.telegramInbound({ update_id: eventId, message: { chat: { id: recipient }, text, date: Math.floor(now / 1000) } }, incidentConfig);
  if (channel === 'whatsapp') return boundary.whatsappInbound({ id: eventId, from: recipient, text: { body: text }, type: 'text', timestamp: String(Math.floor(now / 1000)) },
    { phone_number_id: '10001' }, incidentConfig);
  const event = { sender: { id: recipient }, recipient: { id: channel === 'instagram' ? '30001' : '40001' }, timestamp: now, message: { mid: eventId, text } };
  return channel === 'instagram' ? boundary.instagramInbound(event, incidentConfig) : boundary.messengerInbound(event, incidentConfig);
}

function fixture(t: TestContext, channel: IncidentChannel, language: Language) {
  boundary.reset();
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null); });
  const attached: KnowledgeInput[] = [], originalText: string[] = [], sends: string[] = [];
  const requests: RoutingClassifierInput[] = [], reservations: unknown[] = [], settlements: unknown[] = [], forbiddenCalls: string[] = [];
  const observations: RoutingObservation[] = [];
  const scopes = new Map<string, { businessId: number; channel: IncidentChannel; account: string; eventId: string }>();
  let routeLanguage = language;
  let followUp: { history: KnowledgeInput['history']; interpretation: string } | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string, opts: RequestInit) => {
    sends.push(interceptedIncidentSend(input, opts));
    return Response.json({ ok: true, result: { message_id: 1 }, message_id: 'm', messages: [{ id: 'wamid.x' }] });
  });
  const runtime = {
    admissionEnabled: true, admissionEnabledFor: () => true,
    beginIntake: async (scope: { businessId: number; channel: IncidentChannel; account: string; eventId: string }, context: string) => {
      const run = !scopes.has(scope.eventId);
      if (run) { scopes.set(scope.eventId, scope); originalText.push(context); }
      return { run, admission: { scope: { businessId: scope.businessId, channel, providerAccount: scope.account, conversationId: 'test-conversation' },
        eventId: scope.eventId, order: null, result: { mayAttach: true, acceptance: { identity: { turnId: 'turn-' + scope.eventId, acceptedAt: Date.now() } } } } };
    },
    finishIntake: async () => {},
    history: async (_admission: unknown, history: KnowledgeInput['history']) => followUp?.history ?? history,
    attach: async (_admission: unknown, input: KnowledgeInput) => { attached.push(input); return { attached: true }; },
  };
  const forbidden = async () => { forbiddenCalls.push('calendar, booking row, or foreground generation'); throw Error('Unexpected foreground effect'); };
  boundary.configure({
    nativeKnowledgeRuntime: runtime as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'ai-money-entitlements' }),
      tenantAuthorized: id => id === incidentConfig.id,
      observe: observation => observations.push(observation),
      classifier: createAccountedRoutingClassifier({
        authority: id => id === incidentConfig.id ? {
          id: 'owner', approvalReference: 'test', providerProjectId: 'proj_test', maximumRequestNanoUsd: 100_000_000, maximumTurnNanoUsd: 900_000_000,
          transition: async (command, payload) => {
            if (command === 'reserve') { reservations.push(payload.quote); return { id: 'hold' }; }
            assert.equal(command, 'settle');
            settlements.push(payload.quote);
            return { settled: true };
          },
        } : undefined,
        transport: async body => {
          const input: RoutingClassifierInput = JSON.parse(String(body.input));
          requests.push(input);
          const output = {
            primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.99, requestsMutation: false, asksInformation: true,
            confirmation: 'none', continuesActiveBooking: false, language: routeLanguage,
            // A shortened interpretation must never substitute for the full latest message.
            resolvedQuestion: followUp?.interpretation ?? input.message.split(/(?<=\?)\s+/u).at(-1),
            referencesResolved: Boolean(followUp), languageSwitch: routeLanguage !== language,
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
            bookingRequest: { serviceMention: '', affirmative: false },
            evidence: [{ quote: input.message.slice(0, 180), intent: 'business_information' }],
          };
          return { status: 200, json: { id: 'resp_test', status: 'completed', usage: { input_tokens: 300, output_tokens: 100 },
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }] } };
        },
      }),
    }),
    semanticLanguageResolver: async () => ({ language: routeLanguage, confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }), knowledgeSearch: forbidden,
    semanticKnowledgeSearch: forbidden, openaiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => 's', getEvents: forbidden, checkSlots: forbidden, insertAppointment: forbidden,
      cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden,
  } as Parameters<typeof boundary.configure>[0]);
  return { attached, originalText, sends, requests, reservations, settlements, scopes, forbiddenCalls, observations,
    setFollowUp: (nextLanguage: Language, next: NonNullable<typeof followUp>) => { routeLanguage = nextLanguage; followUp = next; } };
}

const captured = JSON.parse(readFileSync(new URL('../../../../tests/fixtures/admotion-current-production-20261112.json', import.meta.url), 'utf8')).sources[0];
const source: SourceRecord = { ...captured, businessId: incidentConfig.id, updatedAt: captured.updated_at };
const arReplies = [
  'يمكنك اصطحاب شخص بالغ إلى غرفة الانتظار في الاستقبال.',
  'دخول المرافق إلى غرفة العلاج يتطلب موافقة منفصلة من الموظفين.',
] as const;

async function verifyIncident(input: KnowledgeInput, omitAdult = false) {
  const { corpus } = pinCorpus(source.businessId, [source]);
  assert.ok(corpus);
  const passages = corpus.evidence.passages;
  const accompanying = passages.find(p => p.text.includes('en vuxen medföljande person till receptionens väntrum'))!;
  const treatment = passages.find(p => p.text.includes('inte automatiskt följa med in i behandlings- eller arbetsrummet'))!;
  const approval = passages.find(p => p.text.includes('måste godkännas separat av personalen'))!;
  const facts = [
    { id: 'adult', description: 'adult companion in the reception waiting room', text: arReplies[0], modality: 'permitted' as const, refs: [accompanying.ref] },
    { id: 'room', description: 'separate staff approval for access to the treatment room', text: arReplies[1], modality: 'required' as const, refs: [treatment.ref, approval.ref] },
  ].filter(fact => fact.id !== 'adult' || (input.question.startsWith('هل يمكنني') && !omitAdult));
  const answer: AnswerOutput = {
    language: 'ar', draft: '', obligations: facts.map(f => ({ id: f.id, description: f.description, status: 'answered' })),
    units: facts.map(f => ({ id: f.id, text: f.text, modality: f.modality, conditions: [], citations: [], evidence: f.refs, addresses: [f.id] })),
  };
  const obligations = input.question.startsWith('هل يمكنني') ? ['adult', 'room'] : ['room'];
  const calls: ProviderRequest[] = [];
  const provider = scriptedProvider({ answer, verifier: approvingVerifier(sent => obligations.map(id => ({
    id, description: id, kind: 'information', availableInSources: true, sourcesConflict: false,
    status: sent.some(u => u.id === id) ? 'complete' : 'not_addressed', coveredByUnits: sent.filter(u => u.id === id).map(u => u.id),
    missingInformation: sent.some(u => u.id === id) ? [] : ['one adult can wait in reception'],
  }))) }, calls);
  const result = await runReferenceAnswer({ ...input, businessId: source.businessId, language: 'ar', sources: [source] },
    { provider, timeouts: { answerMs: 1000, verifierMs: 1000 }, revalidate: async () => new Map(corpus.sources.map(s => [s.id, s.revision])) });
  for (const call of calls) assert.ok(call.input.includes(`Customer's latest message: ${JSON.stringify(input.question)}`));
  assert.deepEqual(calls.map(c => c.role), ['answer', 'verifier']);
  return { result, verified: toVerifiedKnowledge(result, corpus.sources) };
}

for (const channel of incidentChannels) {
  test(`${channel}: exact inbound incident hands one complete question to Reference with no foreground fallback`, async t => {
    const f = fixture(t, channel, 'ar');
    await nativeInbound(channel, incident, '701');
    await nativeInbound(channel, incident, '701');

    assert.deepEqual(f.originalText, [incident]);
    assert.deepEqual(f.requests.map(r => r.message), [normalizeConversationText(incident)]);
    assert.deepEqual(f.observations.map(o => o.lane), ['knowledge']);
    assert.equal(f.attached.length, 1);
    const input = f.attached[0];
    const { result, verified } = await verifyIncident(input);
    assert.deepEqual({ question: input.question, foreground: f.sends, publication: result.publication, reasons: result.reasons,
      answer: verified?.text, complete: verified?.completeRequiredFacts, independentlyVerified: verified?.independentlyVerified },
    { question: incident, foreground: [], publication: 'complete_draft', reasons: [], answer: arReplies.join(' '),
      complete: true, independentlyVerified: true });
    const partial = await verifyIncident(input, true);
    assert.equal(partial.result.publication, 'partial_verified_recovery');
    assert.equal(partial.verified?.completeRequiredFacts, false);
    assert.ok(partial.result.reasons.some(r => r.code === 'AVAILABLE_SOURCE_FACT_OMITTED'));

    assert.equal(f.reservations.length, 1);
    assert.deepEqual(f.settlements, f.reservations);
    assert.equal((f.reservations[0] as { requestKey: string }).requestKey, inboundMessageSpendKey(f.scopes.get('701')!));
    assert.deepEqual(f.forbiddenCalls, []);
    assert.equal(boundary.pendingStateSnapshot(incidentSession(boundary, channel, recipient)), null);
  });
}

const retentionQuestion = 'How long do you normally keep lost property at the studio?';
const retentionAnswer = 'Lost property is normally kept for up to 21 days.';
const retentionQuote = 'Kvarglömda föremål förvaras normalt i upp till 21 dagar.';

for (const channel of incidentChannels) {
  test(`${channel}: lost-property duration reaches Reference and verifies the documentary retention period`, async t => {
    const run = async (enabled: boolean) => {
      const f = fixture(t, channel, 'en');
      await nativeInbound(channel, retentionQuestion, '710');
      await nativeInbound(channel, retentionQuestion, '710');

      assert.deepEqual(f.originalText, [retentionQuestion]);
      assert.deepEqual(f.observations.map(o => o.lane), ['knowledge']);
      assert.equal(f.attached.length, 1);
      assert.deepEqual(f.attached[0], { question: retentionQuestion, language: 'en', history: [] });
      assert.deepEqual(f.sends, []);
      assert.deepEqual(f.forbiddenCalls, []);

      const uploaded: KnowledgeSource = {
        ...captured, businessId: incidentConfig.id, updatedAt: captured.updated_at, createdAt: captured.created_at,
      };
      assert.ok(uploaded.content.includes(retentionQuote));
      const { businessId, account, eventId } = f.scopes.get('710')!;
      const task: KnowledgeTask = {
        id: 'test-task', turnId: 'turn-' + eventId, eventId,
        scope: { businessId, channel, providerAccount: account, conversationId: shadowConversation },
        input: f.attached[0], acceptedAt: 1, expiresAt: 75_001, publicationV2: true,
        sequence: 1, state: 'RUNNING', revision: 1, fence: 1, lease: null, runAttempts: 1,
        maxRunAttempts: 3, modelAttempts: 0, maxModelAttempts: 4, checkpoint: null, result: null, resultDigest: null,
      };
      const calls: ProviderRequest[] = [];
      const answer: AnswerOutput = {
        language: 'en', draft: '', obligations: [{ id: 'retention', description: 'lost-property retention period', status: 'answered' }],
        units: [{ id: 'period', text: retentionAnswer, modality: 'descriptive', conditions: ['normally'],
          citations: [{ sourceId: uploaded.id, revision: knowledgeSourceRevision(uploaded), quote: retentionQuote }], addresses: ['retention'] }],
      };
      const provider = scriptedProvider({ answer, verifier: approvingVerifier(sent => [{
        id: 'v1', description: 'usual maximum retention period for lost property', kind: 'information', availableInSources: true,
        sourcesConflict: false, status: 'complete', coveredByUnits: sent.filter(u => u.id === 'period').map(u => u.id), missingInformation: [],
      }]) }, calls);
      const reserved: string[] = [], settled: string[] = [];
      let attempts = 0;
      const diagnostics: Readonly<Record<string, unknown>>[] = [];
      const shadowEvents: AuthorityShadowDiagnostic[] = [];
      const result = await executeReferenceKnowledgeTask(task, {
        signal: new AbortController().signal, expiresAt: task.expiresAt, reserveModelAttempt: async () => { attempts++; }, checkpoint: async () => {},
      }, async () => true, {
        configuredPolicyAuthority: t => boundary.referenceConfiguredPolicyDecisionForTest(t, incidentConfig,
          enabled ? `${businessId}:${channel}:${shadowConversation}` : undefined, event => shadowEvents.push(event)),
        now: () => 1, remainingMs: () => 60_000, listSources: async id => { assert.equal(id, businessId); return [uploaded]; },
        diagnostic: event => diagnostics.push(event),
        owner: () => ({
          id: 'synthetic', approvalReference: 'test', providerProjectId: 'proj_test', businessIds: [businessId],
          maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 900_000_000,
          reserve: async q => {
            assert.equal(q.requestKey, inboundMessageSpendKey({ businessId, channel, account, eventId }));
            reserved.push(q.stage);
            return { id: q.stage, maximumNanoUsd: q.maximumNanoUsd, reservationKey: q.reservationKey };
          },
          settle: async id => { settled.push(id); }, retainUnknown: async () => assert.fail('unexpected uncertain hold'),
        }),
        transport: async (body, signal, _project, deadlineAt) => {
          assert.equal(deadlineAt, 20_001);
          const wire = body as { input: string; instructions: string; max_output_tokens: number;
            text: { format: { name: string; schema: Readonly<Record<string, unknown>> } } };
          const role = wire.text.format.name.includes('answer') ? 'answer' : 'verifier';
          const reply = await provider({ role, input: wire.input, instructions: wire.instructions, schemaName: wire.text.format.name,
            schema: wire.text.format.schema, maxOutputTokens: wire.max_output_tokens, signal, deadlineAt });
          return { status: 200, json: { id: 'resp_' + role, status: 'completed', model: 'gpt-6.1-sol',
            output: [{ content: [{ type: 'output_text', text: reply.text }] }], usage: { input_tokens: 300, output_tokens: 100 } } };
        },
      });

      assert.ok(result.admitted && result.result, JSON.stringify({ result, diagnostics }));
      assert.equal(result.result.text, retentionAnswer);
      assert.equal(result.result.completeRequiredFacts, true);
      assert.equal(result.result.independentlyVerified, true);
      assert.ok(result.result.sources.some(s => s.id === uploaded.id && s.revision === knowledgeSourceRevision(uploaded)));
      assert.deepEqual(calls.map(c => c.role), ['answer', 'verifier']);
      for (const call of calls) assert.ok(call.input.includes(`Customer's latest message: ${JSON.stringify(retentionQuestion)}`));
      assert.deepEqual(reserved, ['extraction', 'verification']);
      assert.deepEqual(settled, reserved);
      assert.equal(attempts, 2);
      assert.equal(f.reservations.length, 1, 'one routing reservation despite replay');
      await next();
      assert.equal(shadowEvents.length, enabled ? 1 : 0);
      return { result, attempts, reserved, settled, requests: f.requests, reservations: f.reservations,
        routingSettlements: f.settlements, sends: f.sends, forbiddenCalls: f.forbiddenCalls };
    };
    const off = await run(false);
    t.mock.restoreAll();
    assert.deepEqual(await run(true), off, 'shadow leaves the verified artifact, dispatch, spend and adapter behavior identical');
  });
}

let nextEvent = 750;
for (const channel of incidentChannels) for (const [language, [two, third, unrelated]] of Object.entries(questions) as [Language, (typeof questions)[Language]][]) {
  test(`${channel}/${language}: two and three related questions and two unrelated questions attach intact`, async t => {
    const f = fixture(t, channel, language);
    const messages = [two, `${two} ${third}`, unrelated];
    for (const message of messages) await nativeInbound(channel, message, String(nextEvent++));
    assert.deepEqual(f.attached.map(i => [i.question, i.language]), messages.map(m => [m, language]));
    assert.deepEqual(f.sends, []);
    assert.deepEqual(f.forbiddenCalls, []);
    assert.equal(f.reservations.length, messages.length);
  });
}

test('contextual follow-up switches language and carries published history and interpretation', async t => {
  const f = fixture(t, 'telegram', 'en');
  await nativeInbound('telegram', questions.en[0], String(nextEvent++));
  const history: KnowledgeInput['history'] = [{ role: 'user', content: questions.en[0] },
    { role: 'assistant', content: 'One adult may wait in reception. Staff must approve access to the treatment room.' }];
  const interpretation = '¿Puede mi acompañante pedir permiso al personal por adelantado?';
  f.setFollowUp('es', { history, interpretation });
  const followUp = '¿Puede pedirlo por adelantado?';
  await nativeInbound('telegram', followUp, String(nextEvent++));
  assert.deepEqual(f.attached[1], { question: followUp, language: 'es', history, interpretation });
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.forbiddenCalls, []);
});

test('contextual duration follow-ups retain the latest wording and resolve authority by subject', async t => {
  const f = fixture(t, 'telegram', 'en');
  const followUp = 'How long does it last?';
  const cases: { prior: string; interpretation: string; configured: boolean }[] = [
    { prior: 'Tell me about Video Consultation.', interpretation: 'How long does Video Consultation last?', configured: true },
    { prior: 'Tell me about your visitor-record retention policy.', interpretation: 'How long do you retain visitor records?', configured: false },
  ];

  for (const { prior, interpretation, configured } of cases) {
    const history: KnowledgeInput['history'] = [{ role: 'user', content: prior }];
    f.setFollowUp('en', { history, interpretation });
    await nativeInbound('telegram', followUp, String(nextEvent++));
    assert.deepEqual(f.attached.at(-1), { question: followUp, language: 'en', history, interpretation });
    assert.equal(boundary.configuredPolicyQuestionForTest(followUp, incidentConfig), false);
    assert.equal(boundary.configuredPolicyQuestionForTest(interpretation, incidentConfig), configured);
  }

  assert.equal(f.attached.length, cases.length);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.forbiddenCalls, []);
});

const parkingQuestions: Record<Language, string> = {
  en: 'Where is the car park?', sv: 'Var kan jag parkera?', de: 'Wo kann ich parken?',
  es: '¿Dónde está el aparcamiento?', fa: 'پارکینگ کجاست؟', ar: 'أين موقف السيارات؟',
};
for (const channel of incidentChannels) for (const language of Object.keys(questions) as Language[]) {
  test(`${channel}/${language}: configured-plus-documentary shadow leaves the native handoff and Reference veto identical`, async t => {
    const run = async (enabled: boolean) => {
      const f = fixture(t, channel, language);
      const service = { name: 'Initial Assessment', price: 700, currency: 'SEK', durationMinutes: 45 };
      const [price] = directServiceQuestions[language](service.name);
      const question = `${price} ${parkingQuestions[language]}`;
      const eventId = String(nextEvent);
      await nativeInbound(channel, question, eventId);
      await nativeInbound(channel, question, eventId);
      assert.equal(f.attached.length, 1);
      assert.equal(f.attached[0].question, question);
      const task = { scope: { businessId: incidentConfig.id, channel, providerAccount: f.scopes.get(eventId)!.account,
        conversationId: shadowConversation }, input: f.attached[0] } as KnowledgeTask;
      const events: AuthorityShadowDiagnostic[] = [];
      const config = { ...incidentConfig, services: [service] };
      const forbidden = () => assert.fail('veto must precede owner/source lookup, attempts, or Reference dispatch');
      const reference = await executeReferenceKnowledgeTask({ ...task, modelAttempts: 0 }, {
        expiresAt: 75_001, signal: new AbortController().signal, reserveModelAttempt: forbidden, checkpoint: forbidden,
      }, async () => true, {
        configuredPolicyAuthority: candidate => boundary.referenceConfiguredPolicyDecisionForTest(candidate, config,
          enabled ? `${incidentConfig.id}:${channel}:${shadowConversation}` : undefined, event => events.push(event)),
        owner: forbidden, listSources: forbidden, transport: forbidden, remainingMs: forbidden,
      });
      await next();
      assert.deepEqual(reference, { admitted: false, refusal: 'CONFIGURED_POLICY_AUTHORITY' });
      assert.equal(events.length, enabled ? 1 : 0);
      if (enabled) {
        assert.equal(events[0].language, language);
        assert.equal(events[0].channel, channel);
        assert.equal(events[0].coverage, 'unresolved');
        assert.equal(events[0].price, 1);
        assert.equal(events[0].currency, 1);
        assert.equal(events[0].documentaryCandidates, 1);
        assert.equal(events[0].comparison, 'possible_scope_disagreement');
      }
      assert.equal(f.reservations.length, 1);
      assert.equal(f.settlements.length, 1);
      assert.deepEqual(f.sends, []);
      assert.deepEqual(f.forbiddenCalls, []);
      return { reference, attached: f.attached, requests: f.requests, reservations: f.reservations,
        settlements: f.settlements, sends: f.sends, forbiddenCalls: f.forbiddenCalls };
    };
    const off = await run(false);
    t.mock.restoreAll();
    assert.deepEqual(await run(true), off);
    nextEvent++;
  });
}

for (const channel of incidentChannels) test(`${channel}: actual native intake reaches the owner-gated mixed Reference producer once`,async t=>{
  const {mixedReferenceSelected,prepareMixedAuthority} = await import('../../../p2/mixed-reference-authority');
  const f = fixture(t,channel,'en');
  const service = {id:'initial',name:'Initial Assessment',active:true,price:700,currency:'SEK',durationMinutes:45};
  const config = {...incidentConfig,services:[service]};
  const eventId = String(nextEvent++);
  const question = 'How much does Initial Assessment cost? Where can I park?';
  await nativeInbound(channel,question,eventId);
  await nativeInbound(channel,question,eventId);
  assert.equal(f.attached.length,1);
  assert.equal(f.attached[0].question,question);
  const scope = {businessId:incidentConfig.id,channel,providerAccount:f.scopes.get(eventId)!.account,conversationId:shadowConversation};
  const task: KnowledgeTask = {id:'fixture-task',turnId:'fixture-turn',eventId,scope,input:f.attached[0],acceptedAt:1,expiresAt:75_001,
    state:'RUNNING',publicationV2:true,revision:1,sequence:1,fence:1,runAttempts:1,modelAttempts:0,maxRunAttempts:3,maxModelAttempts:4,
    checkpoint:null,result:null,resultDigest:null,lease:null};
  const reader = {generation:async()=>2,services:async()=>[service],excluded:()=>false,
    configuredPolicy:(q:string)=>boundary.configuredPolicyQuestionForTest(q,config)};
  assert.equal(mixedReferenceSelected(task,`${scope.businessId}:${channel}:${shadowConversation}`),true);
  const plan=prepareMixedAuthority(task,[service],2,reader);
  assert.ok(plan);
  const document: KnowledgeSource = {id:'parking',businessId:scope.businessId,type:'text',title:'Parking',status:'ready',
    content:'Parking is in the north garage.',metadata:{},createdAt:'',updatedAt:''};
  const corpus = pinCorpus(scope.businessId,[{...document,revision:knowledgeSourceRevision(document)},...plan.sources]).corpus!;
  const texts = ['The Initial Assessment costs 700 SEK.','You can park in the north garage.'];
  const descriptions = [...plan.configuredIdentities,JSON.stringify([0,'Where can I park?','location',[]])];
  const answers: AnswerOutput = {language:'en',draft:'',obligations:descriptions.map((description,i)=>({id:'o'+i,description,status:'answered'})),
    units:texts.map((text,i)=>({id:'u'+i,text,modality:'descriptive',conditions:[],citations:[],addresses:['o'+i],
      evidence:[corpus.evidence.passages.find(p=>p.sourceId===(i===0?plan.sources[0].id:document.id))!.ref]}))};
  const calls: ProviderRequest[] = [];
  const provider = scriptedProvider({answer:answers,verifier:approvingVerifier(sent=>descriptions.map((description,i)=>({
    id:'v'+i,description,kind:'information',availableInSources:true,sourcesConflict:false,status:'complete',
    coveredByUnits:sent.slice(i,i+1).map(u=>u.id),missingInformation:[],
  })))},calls);
  const moneyStages:string[]=[];
  const result=await executeReferenceKnowledgeTask(task,{signal:new AbortController().signal,expiresAt:task.expiresAt,
    reserveModelAttempt:async()=>{},checkpoint:async()=>{}},async()=>true,{
    mixedAuthority:reader,configuredPolicyAuthority:t=>boundary.referenceConfiguredPolicyDecisionForTest(t,config,undefined,()=>{}),
    listSources:async()=>[document],remainingMs:()=>60_000,now:()=>1,
    owner:()=>({id:'fixture',approvalReference:'test',providerProjectId:'proj_test',businessIds:[scope.businessId],
      maximumRequestNanoUsd:300_000_000,maximumTurnNanoUsd:900_000_000,reserve:async q=>{
        assert.equal(q.requestKey,inboundMessageSpendKey({businessId:scope.businessId,channel,account:scope.providerAccount,eventId}));
        moneyStages.push(q.stage);return {id:q.stage,reservationKey:q.reservationKey,maximumNanoUsd:q.maximumNanoUsd};
      },settle:async()=>{},retainUnknown:async()=>assert.fail('unexpected uncertain hold')}),
    transport:async (value,signal,_project,deadlineAt)=>{
      assert.equal(deadlineAt,20_001);
      const body=value as {input:string;instructions:string;max_output_tokens:number;text:{format:{name:string;schema:Record<string,unknown>}}};
      const role=body.text.format.name.includes('answer')?'answer':'verifier';
      const response=await provider({role,signal,deadlineAt,input:body.input,instructions:body.instructions,
        schemaName:body.text.format.name,schema:body.text.format.schema,maxOutputTokens:body.max_output_tokens});
      return {status:200,json:{id:'resp_'+role,model:'gpt-6.1-sol',status:'completed',output:[{content:[{type:'output_text',text:response.text}]}],
        usage:{input_tokens:300,output_tokens:100}}};
    },
  });
  assert.ok(result.admitted && result.result?.protocol==='configured-evidence-v1');
  assert.match(result.result.text,/700 SEK/);
  assert.match(result.result.text,/north garage/);
  assert.equal(calls.length,2);
  assert.equal(f.reservations.length,1);
  assert.deepEqual(moneyStages,['extraction','verification']);
  assert.deepEqual(f.sends,[]);
  assert.deepEqual(f.forbiddenCalls,[]);
});
