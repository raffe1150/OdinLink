import assert from 'node:assert/strict';
import test from 'node:test';
import { incidentConfig, incidentFlags } from '../../../../tests/helpers/p0-incident-knowledge';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../../../tests/helpers/fake-knowledge-lifecycle';
import { configureDurablePublicationScope } from '../../../p2/durable-publication-scope';
import { safeUnavailableKnowledge, type KnowledgeInput, type KnowledgeScope } from '../../../p2/knowledge-lifecycle';
import { KnowledgeRunner, deliverKnowledge } from '../../../p2/knowledge-runner';
import type { NativeKnowledgeAdmission } from '../../../p2/native-knowledge-runtime';
import { NativeKnowledgeRuntime } from '../../../p2/native-knowledge-runtime';
import { executeReferenceKnowledgeTask } from '../../../p2/reference-knowledge-executor';
import { validateConfiguredSemantic } from '../../configured-service-semantics';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import { createAccountedRoutingClassifier } from './money';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingObservation } from './runtime';

incidentFlags();
Object.assign(process.env, {
  P2_CONVERSATION_KEY_SECRET: 'synthetic-only-partition-key',
  ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4',
  ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const service = { id: 'synthetic-only-service-id', name: 'Video Consultation', active: true, price: 300, currency: 'SEK', durationMinutes: 60 };
const config = { ...incidentConfig, services: [service] };
const scope = { businessId: config.id, channel: 'telegram', providerAccount: '123456',
  conversationId: '4a42ea3a-12f0-4145-822a-6a996cb80c45' } as const;
const recipient = '46700000001';
const accountSecret = process.env.P2_CONVERSATION_KEY_SECRET!;
const price = { kind: 'price', quote: 'How much does a Video Consultation cost' };
const duration = { kind: 'duration', quote: 'how long does it take' };
const entrance = { kind: 'documentary', quote: 'and which entrance should I use when I arrive?' };
const valid = [price, duration, entrance];
const english = [price.quote, duration.quote, entrance.quote].join(', ');
const arabic = [
  { kind: 'price', quote: 'كم سعر Video Consultation' },
  { kind: 'duration', quote: 'وكم تستغرق' },
  { kind: 'documentary', quote: 'وأي مدخل أستخدم عند الوصول؟' },
];
const arabicQuestion = arabic.map(r => r.quote).join('، ');
const conditional = english.replace('?', ' if I arrive after dark?');

type Case = {
  label: string; detail?: string; wire?: unknown; question?: string; language?: string; count?: number; expected?: string;
  worker?: 'PARTITION_MISSING' | 'INACTIVE_SCOPE' | 'AUTHORITY_SNAPSHOT_FAILED' | 'CONFIGURED_POLICY_REFUSED' | 'ADMITTED';
};
const greeted = { ...price, quote: 'hi,' + price.quote };
const incident = 'hi,' + english;
const greetings = [
  ['en', greeted.quote, duration.quote, entrance.quote],
  ['sv', 'Hej! Vad kostar Video Consultation', 'hur lång tid tar det', 'och vilken ingång ska jag använda?'],
  ['de', 'Hallo! Was kostet Video Consultation', 'wie lange dauert es', 'und welchen Eingang nehme ich?'],
  ['es', '¡Hola! ¿Cuánto cuesta Video Consultation', 'cuánto dura', 'y qué entrada debo usar?'],
  ['fa', 'سلام، هزینه Video Consultation چقدر است', 'چقدر طول می‌کشد', 'و از کدام ورودی وارد شوم؟'],
  ['ar', 'مرحبًا، كم سعر Video Consultation', 'وكم تستغرق', 'وأي مدخل أستخدم؟'],
];
const cases: Case[] = [
  ...greetings.flatMap(([language, first, second, third]): Case[] => {
    const question = [first, second, third].join(['ar', 'fa'].includes(language) ? '، ' : ', ');
    const wire = [{ ...price, quote: first }, { ...duration, quote: second }, { ...entrance, quote: third }];
    return [
      { label: language + ' greeting', language, question, wire, count: 3, expected: 'VALID_PARTITION', worker: 'ADMITTED' },
      { label: language + ' leading space', language, question, wire: [wire[0], { ...duration, quote: ' ' + second }, wire[2]],
        count: 3, expected: 'INVALID_SHAPE', detail: 'EDGE_WHITESPACE' },
    ];
  }),
  { label: 'omitted greeting', question: incident, wire: valid, count: 3, expected: 'UNCOVERED_TEXT' },
  ...([
    ['EMPTY_QUOTE', { ...duration, quote: '' }],
    ['NO_WORD', { ...duration, quote: ',' }],
    ['EDGE_WHITESPACE', { ...duration, quote: duration.quote + ', ' }],
    ['INVALID_KIND', { ...duration, kind: 'time' }],
    ['ROW_KEYS', { ...duration, extra: true }],
  ] as const).map(([detail, row]) => ({ label: detail, question: incident, wire: [greeted, row, entrance],
    count: 3, expected: 'INVALID_SHAPE', detail })),
  { label: 'missing', count: 0, expected: 'FIELD_MISSING' },
  { label: 'empty', wire: [], count: 0, expected: 'EMPTY_PARTITION' },
  { label: 'malformed', detail: 'QUOTE_TYPE', wire: [price, { kind: 'documentary', quote: 42 }], count: 2, expected: 'INVALID_SHAPE' },
  { label: 'nonarray with private text', detail: 'NOT_ARRAY', wire: 'synthetic-private-output', count: 0, expected: 'INVALID_SHAPE' },
  { label: 'count limited', wire: Array(12).fill(price), count: 9, expected: 'LIMIT_EXCEEDED' },
  { label: 'quote limited', wire: [price, duration, { ...entrance, quote: 'x'.repeat(146) }], count: 3, expected: 'LIMIT_EXCEEDED' },
  { label: 'paraphrase', wire: [price, { ...duration, quote: 'how long is it' }, entrance], count: 3, expected: 'QUOTE_NOT_FOUND' },
  { label: 'uncovered connector', wire: [price, duration, { ...entrance, quote: entrance.quote.slice(4) }], count: 3, expected: 'UNCOVERED_TEXT' },
  { label: 'uncovered condition', question: conditional, wire: [price, duration, { ...entrance, quote: entrance.quote.slice(0, -1) }],
    count: 3, expected: 'UNCOVERED_TEXT' },
  { label: 'known authority misassigned', wire: [price, { ...duration, kind: 'documentary' }, entrance], count: 3, expected: 'AUTHORITY_MISMATCH' },
  { label: 'overlapping', wire: [price, { ...duration, quote: 'cost, ' + duration.quote }, entrance], count: 3, expected: 'ORDER_OR_OVERLAP' },
  { label: 'reordered', wire: [duration, price, entrance], count: 3, expected: 'ORDER_OR_OVERLAP' },
  { label: 'word split', wire: [{ ...price, quote: price.quote.slice(0, -2) }, { ...duration, quote: 'st, ' + duration.quote }, entrance],
    count: 3, expected: 'WORD_BOUNDARY' },
  { label: 'complete English', wire: valid, count: 3, expected: 'VALID_PARTITION', worker: 'ADMITTED' },
  { label: 'complete Arabic', wire: arabic, question: arabicQuestion, language: 'ar', count: 3, expected: 'VALID_PARTITION', worker: 'ADMITTED' },
  { label: 'invalid Arabic', wire: [arabic[0], arabic[1], { ...arabic[2], quote: arabic[2].quote.slice(1) }],
    question: arabicQuestion, language: 'ar', count: 3, expected: 'UNCOVERED_TEXT' },
  { label: 'inactive owner scope', worker: 'INACTIVE_SCOPE' },
  { label: 'unavailable generation', wire: valid, count: 3, expected: 'VALID_PARTITION', worker: 'AUTHORITY_SNAPSHOT_FAILED' },
  { label: 'configured policy refusal', wire: valid, count: 3, expected: 'VALID_PARTITION', worker: 'CONFIGURED_POLICY_REFUSED' },
];

let serial = 9200;
for (const sample of cases) test(`partition observability — ${sample.label}`, async t => {
  const priorScope = process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
  if (sample.worker === 'INACTIVE_SCOPE') delete process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
  else process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION = `${scope.businessId}:telegram:${scope.conversationId}`;
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: id => id === scope.businessId });
  boundary.reset();
  t.after(() => {
    boundary.reset();
    configureCanonicalMessageSpend(null);
    configureDurablePublicationScope();
    if (priorScope === undefined) delete process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
    else process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION = priorScope;
  });

  const routing: RoutingObservation[] = [];
  const diagnostics: Record<string, unknown>[] = [];
  const commands: string[] = [];
  const mockDb = new FakeKnowledgeDatabase();
  const repo = new FakeKnowledgeLifecycle(mockDb, Date.now, async () => true);
  let attached: Awaited<ReturnType<typeof repo.accept>> | undefined;
  let prepared: KnowledgeInput | undefined;
  let generationReads = 0, answerReservations = 0;
  const question = sample.question ?? english;
  const language = sample.language ?? 'en';
  const eventId = String(++serial);
  const inactive = sample.worker === 'INACTIVE_SCOPE';
  const workerOutcome = sample.worker ?? 'PARTITION_MISSING';
  const baseline = process.env.ODIN_OFFLINE_PARTITION_BASELINE === '1';

  t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected outbound fetch'));
  t.mock.method(console, 'info', (prefix: string, value: string) => {
    if (prefix === '[ConfiguredSemantic]' || prefix === '[DurableKnowledgeTiming]')
      diagnostics.push(JSON.parse(value));
  });
  const intakeRuntime = {
    admissionEnabled: true, admissionEnabledFor: () => true,
    options: { controls: () => ({ admission: true }) }, stopped: false, event: () => {},
    beginIntake: async (inbound: { businessId: number; channel: string; account: string; eventId: string }) => {
      assert.deepEqual(inbound.eventId, eventId);
      assert.equal(inbound.account, scope.providerAccount);
      const acceptance = await repo.accept(scope, eventId, undefined, { executionMs: 75000, maxModelAttempts: 4 });
      const admission: NativeKnowledgeAdmission = { scope, eventId, order: null, intakeOwner: 'offline-owner',
        result: { mayAttach: true, disposition: 'ACCEPTED', acceptance } };
      return { run: true, admission };
    },
    finishIntake: async () => {},
    history: async (_admission: unknown, history: KnowledgeInput['history']) => history,
    attach: NativeKnowledgeRuntime.prototype.attach,
    repository: {
      intake: async (ownedScope: KnowledgeScope, ownedEvent: string, _order: unknown, command: string,
        _owner: string, _context?: string, input?: KnowledgeInput) => {
        if (command === 'prepare') { prepared = input; return; }
        assert.equal(command, 'reconcile');
        assert.ok(prepared);
        const accepted = await repo.accept(ownedScope, ownedEvent, prepared);
        assert.ok(accepted.task);
        mockDb.rows.tasks.get(accepted.task.id)!.publicationV2 = true;
        attached = { ...accepted, task: { ...accepted.task, publicationV2: true } };
        return { result: { acceptance: attached, mayAttach: true, disposition: 'ACCEPTED' } };
      },
    },
  };
  const forbidden = async () => assert.fail('Unexpected unmanaged call');
  boundary.configure({
    nativeKnowledgeRuntime: intakeRuntime as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
        ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${scope.businessId}:telegram:${recipient}` }),
      observe: event => routing.push(event),
      classifier: createAccountedRoutingClassifier({
        authority: () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test',
          maximumRequestNanoUsd: 100_000_000, maximumTurnNanoUsd: 900_000_000,
          transition: async (command, payload) => {
            commands.push(command);
            return command === 'reserve' ? { id: 'hold', reservationKey: (payload.quote as any).reservationKey,
              maximumNanoUsd: (payload.quote as any).maximumNanoUsd } : { settled: true };
          } }),
        transport: async body => {
          commands.push('dispatch');
          assert.equal(body.model, 'gpt-6.1-sol');
          assert.equal(body.store, false);
          const format = (body.text as any).format;
          assert.equal(format.strict, true);
          assert.equal(String(body.instructions).includes('no leading or trailing whitespace'), !inactive);
          assert.equal(format.name, inactive ? 'odinlink_semantic_routing_v4' : 'odinlink_semantic_routing_v4_mixed');
          assert.equal(format.schema.properties.informationRequest.required.includes('requirements'), !inactive);
          const message = JSON.parse(String(body.input)).message;
          const output = { primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.99,
            requestsMutation: false, asksInformation: true, confirmation: 'none', continuesActiveBooking: false,
            language, resolvedQuestion: message, referencesResolved: false, languageSwitch: false,
            mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
            bookingRequest: { serviceMention: '', affirmative: false }, clarificationCandidates: [],
            evidence: [{ quote: message, intent: 'business_information' }],
            informationRequest: { serviceMention: service.name, attributes: ['price', 'duration'], otherNeeds: true, premise: null,
              ...(sample.wire === undefined ? {} : { requirements: sample.wire }) },
          };
          return { status: 200, json: { id: 'resp_test', status: 'completed', usage: { input_tokens: 300, output_tokens: 90 },
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(output) }] }] } };
        },
      }),
    }),
    semanticLanguageResolver: async () => ({ language, confidence: 1 }), postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    knowledgeSearch: forbidden, semanticKnowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden,
  });
  await boundary.telegramInbound({ update_id: eventId, message: { chat: { id: recipient }, text: question,
    date: Math.floor(Date.now() / 1000) } }, config);

  assert.deepEqual(commands, ['reserve', 'dispatch', 'settle']);
  assert.ok(attached?.task);
  const task = attached.task;
  const expectedCount = sample.expected === 'VALID_PARTITION' ? 3 : 0;
  assert.equal(task.input.question, question);
  assert.equal(task.input.semantic?.requirements?.length ?? 0, expectedCount);
  assert.deepEqual(task.input.semantic?.attributes, ['price', 'duration']);
  assert.equal(task.input.semantic?.otherNeeds, true);
  assert.equal(routing.length, 1);
  assert.equal(routing[0].lane, 'knowledge');
  assert.equal(routing[0].turnId, task.turnId);
  if (!baseline) {
    assert.equal(routing[0].routingSchema, inactive ? 'routing-v4' : 'routing-v4-mixed');
    assert.equal(routing[0].mixedOwnerScope, inactive ? 'inactive' : 'selected');
    assert.deepEqual(routing[0].partition, inactive ? undefined : {
      fieldPresent: sample.wire !== undefined, fieldCount: sample.count, outcome: sample.expected, decodedCount: expectedCount,
      ...(sample.detail ? { shapeDetail: sample.detail } : {}),
    });
    const binding = diagnostics.find(event => event.stage === 'bind');
    assert.equal(binding?.turnId, task.turnId);
    assert.equal(binding?.decodedRequirementCount, expectedCount);
    assert.equal(binding?.boundRequirementCount, expectedCount);
    const carriage = diagnostics.find(event => event.phase === 'attachment');
    assert.equal(carriage?.turnId, task.turnId);
    assert.equal(carriage?.carriedRequirementCount, expectedCount);
  }

  const worker = new KnowledgeRunner(repo, async (claimed, context) => {
    const source = { id: 'local-doc', businessId: scope.businessId, type: 'text' as const, title: 'Entrance', status: 'ready' as const,
      content: 'Use the gate marked Aurora 7.', updatedAt: '', createdAt: '', metadata: {} };
    const result = await executeReferenceKnowledgeTask(claimed, context, async () => true, {
      listSources: async () => [source],
      owner: () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test', businessIds: [scope.businessId],
        maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 900_000_000,
        reserve: async () => { answerReservations++; return null; }, settle: forbidden, retainUnknown: forbidden }),
      transport: forbidden, remainingMs: () => 60000, configuredPolicyAuthority: () => true,
      diagnostic: event => diagnostics.push(event),
      ...(inactive ? {} : { mixedAuthority: { requirePartition: true, generation: async () => {
        generationReads++;
        return workerOutcome === 'AUTHORITY_SNAPSHOT_FAILED' ? null : 1;
      }, services: async () => [service], excluded: () => false, configuredPolicy: () => false,
      configuredRequest: (candidate, catalog) => {
        if (workerOutcome === 'CONFIGURED_POLICY_REFUSED') return null;
        const checked = validateConfiguredSemantic(accountSecret, { ...scope, account: scope.providerAccount, eventId },
          candidate.input, candidate.input.semantic, catalog);
        return checked.ok ? checked.request : null;
      } } }),
    });
    assert.equal(result.admitted, workerOutcome === 'ADMITTED');
    if (result.admitted === false) assert.equal(result.refusal, 'CONFIGURED_POLICY_AUTHORITY');
    return result.admitted ? result.result : null;
  }, 'offline-runner');
  t.after(() => worker.stop());
  const delivery = await worker.run(scope, task.id);
  assert.equal(generationReads === 0, ['PARTITION_MISSING', 'INACTIVE_SCOPE'].includes(workerOutcome));
  assert.equal(answerReservations, workerOutcome === 'ADMITTED' ? 1 : 0);
  assert.ok(delivery);
  const persisted = await repo.get(scope, task.id);
  assert.equal(persisted?.result?.protocol, 'safe-unavailable-v1');
  assert.equal(persisted?.result?.independentlyVerified, false);
  assert.equal(delivery.text, safeUnavailableKnowledge(language).text);
  const sent: string[] = [];
  const send = () => deliverKnowledge(repo, {
    authorize: async () => true, resolve: async () => ({ recipient, channel: scope.channel, providerAccount: scope.providerAccount }),
    eligible: async () => true, send: async (_target, text) => { sent.push(text); return { kind: 'API_ACCEPTED', providerMessageId: 'offline-ack' }; },
  }, scope, task.id, delivery.id, 'offline-delivery');
  assert.equal((await send())?.outcome.kind, 'API_ACCEPTED');
  assert.equal(await send(), null);
  assert.deepEqual(sent, [safeUnavailableKnowledge(language).text]);
  if (!baseline) assert.equal(diagnostics.find(event => 'mixedAdmission' in event)?.mixedAdmission, workerOutcome);
  const logged = JSON.stringify([routing, diagnostics]);
  for (const privateValue of [question, service.name, service.id, scope.conversationId, accountSecret, 'synthetic-private-output'])
    assert.ok(!logged.includes(privateValue));
  assert.doesNotMatch(logged, /"seal"|"quote":/u);
});
