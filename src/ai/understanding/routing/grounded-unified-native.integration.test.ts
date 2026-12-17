import assert from 'node:assert/strict';
import test from 'node:test';
import { incidentConfig, incidentFlags, incidentSession, interceptedIncidentSend } from '../../../../tests/helpers/p0-incident-knowledge';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../../../tests/helpers/fake-knowledge-lifecycle';
import { configureDurablePublicationScope } from '../../../p2/durable-publication-scope';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import type { KnowledgeInput, KnowledgeScope, KnowledgeTask } from '../../../p2/knowledge-lifecycle';
import { KnowledgeRunner } from '../../../p2/knowledge-runner';
import { NativeKnowledgeRuntime } from '../../../p2/native-knowledge-runtime';
import { executeReferenceKnowledgeTask } from '../../../p2/reference-knowledge-executor';
import type { AuditNeed, Calculation, Language } from '../../../experimental/grounded-draft/types';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './runtime';

incidentFlags();
Object.assign(process.env, {
  P2_CONVERSATION_KEY_SECRET: 'synthetic-only-unified-key',
  ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4',
  ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
  ODINLINK_GROUNDED_DRAFT_MIXED: '1',
  ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const recipient = '46700000001';
const conversationId = '4a42ea3a-12f0-4145-822a-6a996cb80c45';

const catalog = [
  { id: 'consultation', name: 'Video Consultation', active: true, price: 300, currency: 'SEK', durationMinutes: 60 },
  { id: 'instagram', name: 'Video for Instagram', active: true, price: 500, currency: 'SEK', durationMinutes: 1 },
];
const config = { ...incidentConfig, language: 'es', services: catalog };
const answer = (id: number, label: string, material: string[]): AuditNeed => ({
  id: 'A' + id, label, material, availability: 'available', coveredBy: [id], verdict: 'complete', missing: [], dependsOn: [],
});
const absent = (id: number, label: string): AuditNeed => ({
  ...answer(id, label, []), availability: 'absent', verdict: 'absent_disclosed',
});
type Example = {
  language: Language; question: string; reply: string; needs: AuditNeed[]; assigned?: Language;
  calculations?: Calculation[]; infoSpan?: string; bookingSpan?: string; bookingOnly?: boolean;
};
const operand = (ref: string, value: number, unit: string) => ({ ref, value, unit });
const examples: Example[] = [
  { language: 'es', question: '¿Cuánto cuesta Video Consultation y cuánto dura?', reply: 'Video Consultation cuesta 300 SEK. ⟦N1|S1⟧ Video Consultation dura 60 minutos. ⟦N2|S2⟧',
    needs: [answer(1, 'precio', ['S1']), answer(2, 'duración', ['S2'])] },
  { language: 'ar', assigned: 'es', question: 'كم تبلغ تكلفة Video Consultation وهل تتوفر هذه الخدمة عن بعد؟',
    reply: 'تبلغ تكلفة Video Consultation 300 SEK. ⟦N1|S1⟧ لا أستطيع تأكيد إمكانية تقديم الخدمة عن بعد. ⟦N2|⟧',
    needs: [answer(1, 'التكلفة', ['S1']), absent(2, 'الخدمة عن بعد')] },
  { language: 'en', assigned: 'sv', question: 'And what is the duration of that service?', reply: 'Video Consultation takes 60 minutes. ⟦N1|S2⟧',
    needs: [answer(1, 'duration', ['S2'])] },
  { language: 'de', question: 'Und wie viel kostet stattdessen Video for Instagram?', reply: 'Video for Instagram kostet 500 SEK. ⟦N1|S3⟧',
    needs: [answer(1, 'Preis', ['S3'])] },
  { language: 'fa', question: 'برای Video for Instagram چقدر زمان باید در نظر بگیرم؟',
    reply: 'مدت زمان Video for Instagram ۱ دقیقه است. ⟦N1|S4⟧', needs: [answer(1, 'مدت زمان', ['S4'])] },
  { language: 'sv', question: 'Vad kostar två Video Consultation och en Video for Instagram tillsammans, och hur lång blir tjänstetiden? Min budget är 1 000 SEK.',
    reply: 'Tillsammans kostar tjänsterna 1100 SEK. ⟦N1|C1,S1,S3⟧ Tjänstetiden blir 121 minuter. ⟦N2|C2,S2,S4⟧ Det är 100 SEK över budgeten på 1000 SEK. ⟦N3|C3,C1,S1,S3⟧',
    needs: [answer(1, 'totalpris', ['S1', 'S3']), answer(2, 'tjänstetid', ['S2', 'S4']), answer(3, 'budget', ['S1', 'S3'])],
    calculations: [
      { id: 'C1', operation: 'sum_products', operands: [operand('S1', 300, 'SEK'), operand('Q', 2, 'count'), operand('S3', 500, 'SEK'), operand('Q', 1, 'count')], result: 1100, unit: 'SEK' },
      { id: 'C2', operation: 'sum_products', operands: [operand('S2', 60, 'min'), operand('Q', 2, 'count'), operand('S4', 1, 'min'), operand('Q', 1, 'count')], result: 121, unit: 'min' },
      { id: 'C3', operation: 'budget_difference', operands: [operand('Q', 1000, 'SEK'), operand('C1', 1100, 'SEK')], result: -100, unit: 'SEK' },
    ] },
  { language: 'es', assigned: 'en', question: 'Please answer in Spanish. How much does Video for Instagram cost?',
    reply: 'Video for Instagram cuesta 500 SEK. ⟦N1|S3⟧', needs: [answer(1, 'precio', ['S3'])] },
  { language: 'en', question: 'I might buy Video for Instagram later. What do you charge for it?',
    reply: 'Video for Instagram costs 500 SEK. ⟦N1|S3⟧', needs: [answer(1, 'price', ['S3'])] },
  { language: 'en', question: 'Does Video Consultation cost 50 SEK? Please book Video Consultation.',
    infoSpan: 'Does Video Consultation cost 50 SEK?', bookingSpan: 'Please book Video Consultation.',
    reply: 'Video Consultation costs 300 SEK. ⟦N1|S1⟧ Would you like to continue with booking? ⟦-⟧',
    needs: [answer(1, 'price', ['S1'])] },
  { language: 'en', question: 'Please book Video Consultation.', bookingOnly: true, reply: '', needs: [] },
];

function routing(example: Example) {
  const hasBooking = !!(example.bookingOnly || example.bookingSpan);
  const primaryIntent = example.bookingOnly ? 'new_booking' : example.bookingSpan ? 'mixed' : 'business_information';
  return {
    primaryIntent, secondaryIntents: example.bookingSpan ? ['business_information', 'new_booking'] : [],
    confidence: 0.99, requestsMutation: hasBooking, asksInformation: !example.bookingOnly, confirmation: 'none',
    continuesActiveBooking: false, language: example.assigned ?? example.language, resolvedQuestion: example.question,
    referencesResolved: example.question.includes('that service'), languageSwitch: false,
    mixedParts: { informationSpan: example.infoSpan ?? '', bookingSpan: example.bookingSpan ?? '', informationQuestion: example.infoSpan ?? '' },
    bookingRequest: { serviceMention: hasBooking ? 'Video Consultation' : '', affirmative: hasBooking },
    clarificationCandidates: [],
    evidence: [...(!example.bookingOnly ? [{ quote: example.infoSpan ?? example.question, intent: 'business_information' }] : []),
      ...(hasBooking ? [{ quote: example.bookingSpan ?? example.question, intent: 'new_booking' }] : [])],
    informationRequest: { serviceMention: '', attributes: [], otherNeeds: false, premise: null, requirements: [] },
  };
}

for (const channel of ['telegram', 'whatsapp'] as const) test(`${channel} native intake and Grounded Draft worker`, async t => {
  boundary.reset();
  const scope = { businessId: config.id, channel, providerAccount: channel === 'telegram' ? '123456' : '10001', conversationId } as const;
  const ownerScope = `${scope.businessId}:${scope.channel}:${conversationId}`;
  const routingScope = `${scope.businessId}:${channel}:${recipient}`;
  const env = {
    ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: ownerScope,
    ODINLINK_KNOWLEDGE_INVENTORY_I1_OWNER_CONVERSATION: ownerScope,
    ODINLINK_KNOWLEDGE_INVENTORY_I2_OWNER_CONVERSATION: ownerScope,
    ...(channel === 'whatsapp' ? {
      ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${scope.businessId}:${channel}:${scope.providerAccount}:${recipient}:${conversationId}`,
      ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
      ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId), ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: routingScope,
      ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(scope.businessId),
      ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: ownerScope,
    } : {}),
  };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: id => id === scope.businessId });
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null); configureDurablePublicationScope(); });

  const fakeDb = new FakeKnowledgeDatabase();
  const repository = new FakeKnowledgeLifecycle(fakeDb, Date.now, async () => true);
  let attached: KnowledgeTask | undefined;
  let prepared: KnowledgeInput | undefined;
  let eventId = 9700;
  let example: Example;
  let history: KnowledgeInput['history'] = [];
  const sends: string[] = [];
  let forbiddenCalls = 0;
  const forbidden = async () => {
    forbiddenCalls++;
    assert.fail('Unexpected unmanaged call or booking mutation');
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    sends.push(interceptedIncidentSend(url, init));
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(recipient) } } });
  });
  const intake = {
    admissionEnabled: true, admissionEnabledFor: () => true, stopped: false, event: () => {},
    options: { controls: () => ({ admission: true }) },
    bindings: { resolve: async () => ({
      binding: { ...scope, account: scope.providerAccount, connectionId: 'offline', recipient, mac: 'offline' },
      connection: { id: 'offline', businessId: scope.businessId, provider: scope.channel, providerAccountId: scope.providerAccount,
        status: 'connected', credential: { accessToken: channel === 'telegram' ? config.telegramToken : config.whatsappAccessToken } },
    }) },
    beginIntake: async (inbound: { eventId: string; order: unknown }) => ({
      run: true,
      admission: { scope, eventId: inbound.eventId, order: inbound.order, intakeOwner: 'offline-owner', result: {
        mayAttach: true, disposition: 'ACCEPTED', acceptance: await repository.accept(scope, inbound.eventId, undefined, { executionMs: 75000, maxModelAttempts: 4 }),
      } },
    }),
    intakeStatus: async () => ({ state: 'ROUTING', owner: 'offline-owner' }),
    finishIntake: async () => ({ state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' }),
    history: async () => history,
    attach: NativeKnowledgeRuntime.prototype.attach,
    repository: {
      intake: async (ownedScope: KnowledgeScope, ownedEvent: string, _order: unknown, command: string, _owner: string,
        _context?: string, input?: KnowledgeInput) => {
        if (command === 'prepare') { prepared = input; return; }
        assert.ok(prepared);
        assert.deepEqual(ownedScope, scope);
        const accepted = await repository.accept(ownedScope, ownedEvent, prepared);
        fakeDb.rows.tasks.get(accepted.task!.id)!.publicationV2 = true;
        attached = { ...accepted.task!, publicationV2: true };
        return { result: { acceptance: accepted, mayAttach: true, disposition: 'ACCEPTED' } };
      },
    },
  };
  boundary.configure({
    nativeKnowledgeRuntime: intake as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: routingScope }),
      classifier: { classify: async () => ({ output: routing(example) }) },
    }),
    semanticLanguageResolver: async () => {
      assert.ok(example.bookingOnly, 'knowledge turns reuse the native routing language');
      return { language: 'en', confidence: 1 };
    },
    postProcess: async () => {}, incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    knowledgeSearch: forbidden, semanticKnowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => 'synthetic', getEvents: async () => [], checkSlots: async () => [],
      insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden,
  } as never);

  for (example of channel === 'telegram' ? examples : [examples[1]]) {
    attached = undefined;
    const before = sends.length;
    const event = String(++eventId);
    const timestamp = Math.floor(Date.now() / 1000);
    if (channel === 'telegram') await boundary.telegramInbound({ update_id: event, message: { chat: { id: recipient },
      text: example.question, date: timestamp } }, config);
    else await boundary.whatsappInbound({ id: event, from: recipient, text: { body: example.question }, type: 'text',
      timestamp: String(timestamp) }, { phone_number_id: scope.providerAccount }, config);
    assert.equal(forbiddenCalls, 0, 'neither information nor a booking start can mutate an appointment');
    if (example.bookingOnly) {
      assert.equal(attached, undefined);
      assert.equal(sends.length, before + 1);
      assert.match(sends.at(-1)!, /day|date|when|time/i);
      const pending = boundary.pendingStateSnapshot(incidentSession(boundary, channel, recipient));
      assert.equal(pending?.service, 'Video Consultation');
      assert.equal(pending?.serviceId, 'consultation');
      continue;
    }
    const task = attached as KnowledgeTask | undefined;
    assert.ok(task, example.question);
    assert.equal(sends.length, before, 'information owns the first reply, including a mixed intent');
    assert.equal(task.input.language, example.language, example.question);
    if (example.bookingSpan) assert.equal(task.input.question, example.question);
    if (example.question.includes('that service')) assert.ok(task.input.history.some(turn => turn.content.includes('Video Consultation')));

    const stages: string[] = [];
    let published = '';
    const runner = new KnowledgeRunner(repository, async (claimed, context) => {
      const result = await executeReferenceKnowledgeTask(claimed, context, async () => true, {
        listSources: forbidden, configuredPolicyAuthority: () => true, groundedUnified: () => true,
        mixedAuthority: { requirePartition: true, generation: async () => 1, services: async () => catalog,
          excluded: () => false, configuredPolicy: () => false, documents: async () => [] },
        owner: () => ({
          id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test', businessIds: [scope.businessId],
          maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 900_000_000,
          reserve: async q => ({ id: q.stage, reservationKey: q.reservationKey, maximumNanoUsd: q.maximumNanoUsd }),
          settle: async () => {}, retainUnknown: forbidden,
        }),
        remainingMs: () => 60000,
        transport: async raw => {
          const body = raw as { input: string; text: { format: { name: string } } };
          const compose = body.text.format.name.includes('compose');
          stages.push(compose ? 'compose' : 'audit');
          assert.match(body.input, new RegExp(`Response language: ${example.language} `));
          const calculations = example.calculations ?? [];
          const payload = compose
            ? { reply: example.reply, calculations, needs: example.needs.map((n, i) => ({ id: 'N' + (i + 1), status: n.availability === 'absent' ? 'absent' : 'answered' })) }
            : { needs: example.needs, reviewedNeeds: example.needs.length, reviewedSentences: example.needs.length + Number(!!example.bookingSpan),
                sentenceVerdicts: 'O'.repeat(example.needs.length) + (example.bookingSpan ? 'S' : ''), calculationVerdicts: 'O'.repeat(calculations.length),
                problems: [], misleadingAsWhole: false };
          return { status: 200, json: { id: `resp_${stages.length}`, status: 'completed', model: 'gpt-6.1-sol',
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(payload) }] }],
            usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3000 },
              output_tokens_details: { reasoning_tokens: 0 } } } };
        },
      });
      assert.ok(result.admitted && result.result, example.question);
      published = result.result.text;
      return result.result;
    }, 'offline-runner');
    await runner.run(scope, task.id);
    runner.stop();
    assert.deepEqual(stages, ['compose', 'audit']);
    assert.equal(forbiddenCalls, 0);
    assert.equal(published, example.reply.replace(/\s*⟦[^⟧]+⟧/gu, ''), example.question);
    history = [...history, { role: 'user' as const, content: example.question }, { role: 'assistant' as const, content: published }].slice(-4);
  }
});
