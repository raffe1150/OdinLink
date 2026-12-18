import assert from 'node:assert/strict';
import test from 'node:test';
import { incidentConfig, incidentFlags } from '../../../../tests/helpers/p0-incident-knowledge';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../../../tests/helpers/fake-knowledge-lifecycle';
import { configureDurablePublicationScope } from '../../../p2/durable-publication-scope';
import { safeUnavailableKnowledge, type KnowledgeAuthority, type KnowledgeInput, type KnowledgeScope, type VerifiedKnowledge } from '../../../p2/knowledge-lifecycle';
import { envelopeDigest, readStoredKnowledgeResult } from '../../../p2/configured-result-envelope';
import { groundedNumbers } from '../../../experimental/knowledge-reference/text-checks';
import { KnowledgeRunner, deliverKnowledge } from '../../../p2/knowledge-runner';
import type { NativeKnowledgeAdmission } from '../../../p2/native-knowledge-runtime';
import { NativeKnowledgeRuntime } from '../../../p2/native-knowledge-runtime';
import { executeReferenceKnowledgeTask } from '../../../p2/reference-knowledge-executor';
import { validateConfiguredSemantic } from '../../configured-service-semantics';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import { createAccountedRoutingClassifier, routingMaximumNanoUsd } from './money';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingObservation } from './runtime';

incidentFlags();
Object.assign(process.env, {
  P2_CONVERSATION_KEY_SECRET: 'synthetic-only-partition-key',
  ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4',
  ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const defaultService = { id: 'synthetic-only-service-id', name: 'Video Consultation', active: true, price: 300, currency: 'SEK', durationMinutes: 60 };
const defaultConfig = { ...incidentConfig, services: [defaultService] };
const telegramScope = { businessId: defaultConfig.id, channel: 'telegram', providerAccount: '123456',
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
  indexed?: true | 'mismatch'; expectedParts?: string[];
  adaptive?: 'telegram' | 'whatsapp' | 'mismatch'; label: string; detail?: string; wire?: unknown; question?: string; language?: string; count?: number; expected?: string;
  channel?: 'whatsapp';
  correction?: { projectedForAudit?: string[]; service: typeof defaultService; reply: string; expected: string[]; rejected: string[]; document?: string;
    auditRejects?: number; omitLastAuditNeed?: boolean; changeBeforeDelivery?: boolean };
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
// Hand-labelled inclusive boundaries, independent of the production segmenter.
const ends = [[7,12,21],[4,9,15],[4,8,13],[4,6,11],[5,8,14],[4,6,9]];
const ranges = ([a,b,c]:number[]) => [
  {kind:'price',firstSegment:0,lastSegment:a}, {kind:'duration',firstSegment:a+1,lastSegment:b},
  {kind:'documentary',firstSegment:b+1,lastSegment:c},
];
const cases: Case[] = [
  ...greetings.flatMap(([language,first,second,third],i): Case[] => {
    const comma = ['ar','fa'].includes(language) ? '،' : ',';
    const expectedParts = [first+comma,(language === 'sv' ? second.replace(' ','\u00a0') : second)+comma,third];
    return (['telegram','whatsapp'] as const).map(adaptive => ({
      label: 'indexed '+language+' '+adaptive, language, adaptive, indexed:true, expectedParts,
      question:expectedParts.join(language === 'fa' ? '\u2003' : ' '), wire:ranges(ends[i]), count:3, expected:'VALID_PARTITION', worker:'ADMITTED',
    }));
  }),
  { label:'indexed independent of timing', indexed:true, question:incident, wire:ranges(ends[0]), count:3,
    expected:'VALID_PARTITION', worker:'ADMITTED' },
  { label:'indexed scope mismatch', indexed:'mismatch', wire:valid, count:3, expected:'VALID_PARTITION', worker:'ADMITTED' },
  { label:'indexed cannot reuse quotes', indexed:true, wire:valid, count:3, expected:'INVALID_SHAPE', detail:'ROW_KEYS' },
  { label:'indexed missing condition', indexed:true, question:incident+' Unless I arrive after 8?', wire:ranges(ends[0]),
    count:3, expected:'UNCOVERED_TEXT' },
  { label:'indexed overlap', indexed:true, adaptive:'whatsapp', question:incident,
    wire:[ranges(ends[0])[0],{...ranges(ends[0])[1],firstSegment:7},ranges(ends[0])[2]],count:3,expected:'ORDER_OR_OVERLAP' },
  ...(['telegram','whatsapp','mismatch'] as const).map(adaptive => ({
    label: 'timing opt-in '+adaptive, adaptive, wire: valid, count: 3, expected: 'VALID_PARTITION', worker: 'ADMITTED' as const,
  })),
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

const audioSession = { ...defaultService, name: 'Audio Session', price: 725.5, currency: 'AED', durationMinutes: 45 };
const arabicCorrection = [
  'هل سعر Audio Session هو ٥٩٠ درهم،',
  'وهل تستغرق ٢٥ دقيقة،',
  'وأي مدخل أستخدم؟',
];
const endsFor = (parts: string[]) => parts.map((_, index) =>
  parts.slice(0, index + 1).join(' ').split(/\s+/u).length - 1);
const arCorrectionReply = 'سعر Audio Session هو ٧٢٥٫٥٠ AED وليس ٥٩٠ AED. ⟦N1|S1⟧ مدة Audio Session هي ٤٥ دقيقة وليست ٢٥ دقيقة. ⟦N2|S2⟧ لا أستطيع تأكيد المدخل المناسب. ⟦N3|⟧';
function correctionCase(label: string, language: string, parts: string[], correction: NonNullable<Case['correction']>, channel?: 'whatsapp'): Case {
  return { label: 'indexed correction ' + label, language, channel, indexed: true, expectedParts: parts, question: parts.join(' '),
    wire: ranges(endsFor(parts)), count: 3, expected: 'VALID_PARTITION', worker: 'ADMITTED', correction };
}
cases.push(
  correctionCase('sv indexed audit omits unresolved preparation', 'sv', [
    'Kostar Colour Match 180 SEK,', 'och tar det 25 minuter,', 'och behöver jag förbereda mig?',
  ], {
    service: { ...defaultService, name: 'Colour Match', price: 286, currency: 'SEK', durationMinutes: 54 },
    reply: '[[fact]] ⟦N1|S1⟧ [[fact]] ⟦N2|S2⟧ Jag kan inte bekräfta hur du ska förbereda dig. ⟦N3|⟧',
    expected: ['286 SEK', '54 min', 'resten av din fråga'], rejected: ['180', '25'], omitLastAuditNeed: true,
  }),
  correctionCase('ar Telegram', 'ar', arabicCorrection, {
    service: audioSession, reply: arCorrectionReply,
    expected: ['٧٢٥٫٥ AED', '٤٥ دقيقة'], rejected: ['٥٩٠', '٢٥'], projectedForAudit: ['٧٢٥٫٥ AED', '٤٥ دقيقة'],
  }),
  correctionCase('ar WhatsApp', 'ar', arabicCorrection, {
    service: audioSession, reply: arCorrectionReply,
    expected: ['٧٢٥٫٥ AED', '٤٥ دقيقة'], rejected: ['٥٩٠', '٢٥'], projectedForAudit: ['٧٢٥٫٥ AED', '٤٥ دقيقة'],
  }, 'whatsapp'),
  correctionCase('fa', 'fa', ['آیا هزینه Frame Scan حدود ۹۰۰ یورو است،', 'و آیا ۳۰ دقیقه طول می‌کشد،', 'و از کدام ورودی وارد شوم؟'], {
    service: { ...defaultService, name: 'Frame Scan', price: 1340.75, currency: 'EUR', durationMinutes: 55 },
    reply: 'هزینه Frame Scan برابر با ۱٬۳۴۰٫۷۵ EUR است، نه ۹۰۰ EUR. ⟦N1|S1⟧ مدت Frame Scan برابر با ۵۵ دقیقه است، نه ۳۰ دقیقه. ⟦N2|S2⟧ نمی‌توانم ورودی مناسب را تأیید کنم. ⟦N3|⟧',
    expected: ['۱۳۴۰٫۷۵ EUR', '۵۵ دقیقه'], rejected: ['۹۰۰', '۳۰'],
  }),
  correctionCase('en', 'en', ['Is the price of Lens Fitting 160 USD,', 'does it take 15 minutes,', 'and which entrance should I use?'], {
    service: { ...defaultService, name: 'Lens Fitting', price: 210, currency: 'USD', durationMinutes: 28 },
    reply: 'Lens Fitting costs 210 USD, not 160 USD. ⟦N1|S1⟧ Lens Fitting takes 28 minutes, not 15 minutes. ⟦N2|S2⟧ I cannot confirm the entrance. ⟦N3|⟧',
    expected: ['210 USD', '28 min'], rejected: ['160', '15'],
  }),
  correctionCase('sv', 'sv', ['Kostar Frame Fit 160 SEK,', 'tar det 15 minuter,', 'och vilken ingång ska jag använda?'], {
    service: { ...defaultService, name: 'Frame Fit', price: 214, currency: 'SEK', durationMinutes: 38 },
    reply: 'Frame Fit kostar 214 SEK i stället för 160 SEK. ⟦N1|S1⟧ Frame Fit tar 38 minuter i stället för 15 minuter. ⟦N2|S2⟧ Jag kan inte bekräfta vilken ingång ni ska använda. ⟦N3|⟧',
    expected: ['214 SEK', '38 min'], rejected: ['160', '15'],
  }),
  correctionCase('de', 'de', ['Kostet Sound Check 37 EUR,', 'dauert er 21 Minuten,', 'und welchen Eingang soll ich benutzen?'], {
    service: { ...defaultService, name: 'Sound Check', price: 92.5, currency: 'EUR', durationMinutes: 46 },
    reply: 'Sound Check kostet 92,50 EUR und nicht 37 EUR. ⟦N1|S1⟧ Sound Check dauert 46 Minuten und nicht 21 Minuten. ⟦N2|S2⟧ Ich kann den richtigen Eingang nicht bestätigen. ⟦N3|⟧',
    expected: ['92,5 EUR', '46 Min'], rejected: ['37', '21'],
  }),
  correctionCase('es', 'es', ['¿Cuesta Studio Edit 380 EUR,', 'dura 32 minutos,', 'y qué entrada debo usar?'], {
    service: { ...defaultService, name: 'Studio Edit', price: 418.75, currency: 'EUR', durationMinutes: 63 },
    reply: 'Studio Edit cuesta 418,75 EUR en lugar de 380 EUR. ⟦N1|S1⟧ Studio Edit dura 63 minutos en lugar de 32 minutos. ⟦N2|S2⟧ No puedo confirmar la entrada. ⟦N3|⟧',
    expected: ['418,75 EUR', '63 min'], rejected: ['380', '32'],
  }),
  correctionCase('ar source-bound slots in the indexed worker', 'ar', arabicCorrection, {
    service: audioSession,
    reply: '[[fact]] ⟦N1|S1⟧ [[fact]] ⟦N2|S2⟧ لا أستطيع تأكيد المدخل المناسب. ⟦N3|⟧',
    projectedForAudit: ['٧٢٥٫٥ AED', '٤٥ دقيقة'],
    expected: ['٧٢٥٫٥ AED', '٤٥ دقيقة'], rejected: ['٥٩٠', '٢٥'],
  }),
  correctionCase('ar catalog generation changes after finalize', 'ar', arabicCorrection, {
    service: audioSession,
    reply: '[[fact]] ⟦N1|S1⟧ [[fact]] ⟦N2|S2⟧ لا أستطيع تأكيد المدخل المناسب. ⟦N3|⟧',
    expected: ['٧٢٥٫٥ AED', '٤٥ دقيقة'], rejected: ['٥٩٠', '٢٥'], changeBeforeDelivery: true,
  }),
  correctionCase('ar retains an already grounded price sentence', 'ar', arabicCorrection, {
    service: audioSession, reply: arCorrectionReply.replace(' وليس ٥٩٠ AED', ''),
    expected: ['سعر Audio Session هو ٧٢٥٫٥٠ AED.', '٤٥ دقيقة'], rejected: ['٥٩٠', '٢٥'],
  }),
  correctionCase('ar with an unrelated number in the price clause', 'ar', arabicCorrection, {
    service: audioSession, reply: arCorrectionReply.replace('٥٩٠ AED.', '٢٥ AED.'),
    expected: ['٤٥ دقيقة'], rejected: ['٢٥', '٧٢٥٫٥'],
  }),
  correctionCase('ar independent audit can reject a rebuilt price', 'ar', arabicCorrection, {
    service: audioSession, auditRejects: 1, document: 'Visitors should use the east entrance.',
    reply: arCorrectionReply.replace('لا أستطيع تأكيد المدخل المناسب. ⟦N3|⟧', 'استخدم المدخل الشرقي عند وصولك. ⟦N3|E1⟧'),
    projectedForAudit: ['٧٢٥٫٥ AED', '٤٥ دقيقة'],
    expected: ['٤٥ دقيقة', 'استخدم المدخل الشرقي عند وصولك.'], rejected: ['٧٢٥٫٥', '٥٩٠', '٢٥'],
  }),
);

let serial = 9200;
for (const sample of cases) test(`partition observability — ${sample.label}`, async t => {
  const service = sample.correction?.service ?? defaultService;
  const config = { ...defaultConfig, services: [service] };
  const scope = (sample.adaptive === 'whatsapp' || sample.channel === 'whatsapp') ? { ...telegramScope, channel:'whatsapp' as const, providerAccount:'10001' } : telegramScope;
  if (scope.channel === 'whatsapp') {
    const meta = {
      ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${scope.businessId}:whatsapp:${scope.providerAccount}:${recipient}:${scope.conversationId}`,
      ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
      ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
      ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${scope.businessId}:whatsapp:${recipient}`,
      ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(scope.businessId),
      ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `${scope.businessId}:whatsapp:${scope.conversationId}`,
    };
    for (const [key,value] of Object.entries(meta)) {
      const prior = process.env[key];
      process.env[key] = value;
      t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    }
  }
  const indexed = sample.indexed === true;
  const key = 'ODINLINK_SEMANTIC_ROUTING_INDEXED_V1_OWNER_CONVERSATION';
  const previous = process.env[key];
  if (sample.indexed) process.env[key] = `${scope.businessId}:${scope.channel}:${indexed ? scope.conversationId : 'other'}`;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  const priorTiming = process.env.ODINLINK_SEMANTIC_ROUTING_ADAPTIVE_OWNER_CONVERSATION;
  if (sample.adaptive) process.env.ODINLINK_SEMANTIC_ROUTING_ADAPTIVE_OWNER_CONVERSATION =
    `${scope.businessId}:${scope.channel}:${sample.adaptive === 'mismatch' ? 'different' : scope.conversationId}`;
  const priorScope = process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
  if (sample.worker === 'INACTIVE_SCOPE') delete process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
  else process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION = `${scope.businessId}:${scope.channel}:${scope.conversationId}`;
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: id => id === scope.businessId });
  boundary.reset();
  t.after(() => {
    boundary.reset();
    configureCanonicalMessageSpend(null);
    configureDurablePublicationScope();
    if (priorTiming === undefined) delete process.env.ODINLINK_SEMANTIC_ROUTING_ADAPTIVE_OWNER_CONVERSATION;
    else process.env.ODINLINK_SEMANTIC_ROUTING_ADAPTIVE_OWNER_CONVERSATION = priorTiming;
    if (priorScope === undefined) delete process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
    else process.env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION = priorScope;
  });

  const routing: RoutingObservation[] = [];
  const diagnostics: Record<string, unknown>[] = [];
  const commands: string[] = [];
  let reserved = 0;
  const mockDb = new FakeKnowledgeDatabase();
  let generation = 1;
  const authorize: KnowledgeAuthority = async candidate =>
    candidate.result?.protocol !== 'configured-evidence-v1' || candidate.result.inventory.generation === generation;
  const repo = new FakeKnowledgeLifecycle(mockDb, Date.now, authorize, sample.correction ? {
    // The test repository's legacy type predates typed mixed results. Use the production storage codec and digest.
    capture: result => readStoredKnowledgeResult(result) as VerifiedKnowledge,
    digest: envelopeDigest, canWithdraw: () => sample.correction?.changeBeforeDelivery === true, commitCurrent: () => true,
  } : undefined);
  let attached: Awaited<ReturnType<typeof repo.accept>> | undefined;
  let prepared: KnowledgeInput | undefined;
  let generationReads = 0, answerReservations = 0;
  const modelCalls: string[] = [];
  let auditedReply = '';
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
    bindings: { resolve: async () => ({
      binding: { ...scope, account:scope.providerAccount, connectionId:'fake', recipient, mac:'synthetic' },
      connection: { id:'fake', businessId:scope.businessId, provider:scope.channel, providerAccountId:scope.providerAccount,
        credential:{accessToken:'synthetic'} },
    }) },
    beginIntake: async (inbound: { order:NativeKnowledgeAdmission['order']; businessId: number; channel: string; account: string; eventId: string }) => {
      assert.deepEqual(inbound.eventId, eventId);
      assert.equal(inbound.account, scope.providerAccount);
      const acceptance = await repo.accept(scope, eventId, undefined, { executionMs: 75000, maxModelAttempts: 4 });
      const admission: NativeKnowledgeAdmission = { scope, eventId, order: inbound.order, intakeOwner: 'offline-owner',
        result: { mayAttach: true, disposition: 'ACCEPTED', acceptance } };
      return { run: true, admission };
    },
    intakeStatus: async () => ({ state:'ROUTING', owner:'offline-owner' }),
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
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `${scope.businessId}:${scope.channel}:${recipient}` }),
      observe: event => routing.push(event),
      classifier: createAccountedRoutingClassifier({
        authority: () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test',
          maximumRequestNanoUsd: 100_000_000, maximumTurnNanoUsd: 900_000_000,
          transition: async (command, payload) => {
            commands.push(command);
            if (command === 'reserve') reserved = (payload.quote as {maximumNanoUsd:number}).maximumNanoUsd;
            return command === 'reserve' ? { id: 'hold', reservationKey: (payload.quote as any).reservationKey,
              maximumNanoUsd: (payload.quote as any).maximumNanoUsd } : { settled: true };
          } }),
        transport: async body => {
          commands.push('dispatch');
          assert.equal(reserved,routingMaximumNanoUsd(Buffer.byteLength(JSON.stringify(body))));
          assert.ok(reserved <= 100_000_000);
          assert.equal(body.model, 'gpt-6.1-sol');
          assert.equal(body.store, false);
          const format = (body.text as any).format;
          assert.equal(format.strict, true);
          assert.equal(String(body.instructions).includes('no leading or trailing whitespace'), !inactive && !indexed);
          assert.equal(format.name, indexed ? 'odinlink_semantic_routing_v4_mixed_indexed_v1' : inactive ? 'odinlink_semantic_routing_v4' : 'odinlink_semantic_routing_v4_mixed');
          assert.equal(format.schema.properties.informationRequest.required.includes('requirements'), !inactive);
          const {message,segments} = JSON.parse(String(body.input));
          assert.equal(message,question);
          assert.equal(segments !== undefined,indexed);
          if (indexed) {
            assert.deepEqual(format.schema.properties.informationRequest.properties.requirements.items.required,
              ['kind','firstSegment','lastSegment']);
            assert.equal(segments.map((pair:[number,string],i:number) => {
              assert.equal(pair[0],i);
              return pair[1];
            }).join(''),question.replace(/\s/gu,''));
          }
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
  if (scope.channel === 'whatsapp') await boundary.whatsappInbound({ id:eventId, from:recipient, text:{body:question},
    type:'text', timestamp:String(Math.floor(Date.now()/1000)) }, { phone_number_id:scope.providerAccount }, config);
  else await boundary.telegramInbound({ update_id: eventId, message: { chat: { id: recipient }, text: question,
    date: Math.floor(Date.now() / 1000) } }, config);

  assert.deepEqual(commands, ['reserve', 'dispatch', 'settle']);
  assert.ok(attached?.task);
  const task = attached.task;
  const expectedCount = sample.expected === 'VALID_PARTITION' ? 3 : 0;
  assert.equal(task.input.question, question);
  if (sample.expectedParts) assert.deepEqual(task.input.semantic?.requirements?.map(s=>question.slice(s.start,s.end)),sample.expectedParts);
  assert.equal(task.input.semantic?.requirements?.length ?? 0, expectedCount);
  assert.deepEqual(task.input.semantic?.attributes, ['price', 'duration']);
  assert.equal(task.input.semantic?.otherNeeds, true);
  assert.equal(routing.length, 1);
  if (sample.adaptive === scope.channel) assert.ok(routing[0].mixedTransportMs! > 6000 && routing[0].mixedTransportMs! <= 10000);
  else assert.equal(routing[0].mixedTransportMs, undefined);
  assert.equal(routing[0].lane, 'knowledge');
  assert.equal(routing[0].turnId, task.turnId);
  if (!baseline) {
    assert.equal(routing[0].routingSchema, indexed ? 'routing-v4-mixed-indexed-v1' : inactive ? 'routing-v4' : 'routing-v4-mixed');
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
      content: sample.correction
        ? sample.correction.document ?? 'Visitors should ask reception for arrival information.'
        : 'Use the gate marked Aurora 7.', updatedAt: '', createdAt: '', metadata: {} };
    const result = await executeReferenceKnowledgeTask(claimed, context, async () => true, {
      listSources: async () => [source],
      owner: () => ({ id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test', businessIds: [scope.businessId],
        maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 900_000_000,
        reserve: async q => { answerReservations++; return sample.correction ? {
          id: q.stage, reservationKey: q.reservationKey, maximumNanoUsd: q.maximumNanoUsd,
        } : null; }, settle: sample.correction ? async () => {} : forbidden, retainUnknown: forbidden }),
      ...(sample.correction ? {
        inventoryKey: accountSecret, inventoryVersion: () => 'i2' as const, groundedDraft: () => true,
      } : {}),
      transport: sample.correction ? async raw => {
        const body = raw as { input: string; text: { format: { name: string } } };
        const compose = body.text.format.name.includes('compose');
        modelCalls.push(compose ? 'compose' : 'audit');
        if (!compose) {
          assert.match(body.input, /Host-validated request spans/);
          auditedReply = body.input.split('Reply sentences to audit')[1]?.split('Calculations:')[0] ?? '';
        }
        const auditRejects = sample.correction!.auditRejects;
        const diagnosticLabels = ['price', 'duration', 'entrance'];
        const knownDocument = !!sample.correction!.document;
        const payload = compose ? {
          reply: sample.correction!.reply, calculations: [],
          needs: ['answered', 'answered', knownDocument ? 'answered' : 'absent'].map((status, i) => ({ id: 'N' + (i + 1), status })),
        } : {
          needs: diagnosticLabels.slice(0, sample.correction!.omitLastAuditNeed ? -1 : undefined).map((label, i) => ({ id: 'A' + (i + 1), label,
            material: i < 2 ? ['S' + (i + 1)] : knownDocument ? ['E1'] : [], availability: i < 2 || knownDocument ? 'available' : 'absent',
            coveredBy: [i + 1], verdict: i < 2 || knownDocument ? 'complete' : 'absent_disclosed', missing: [], dependsOn: [],
          })),
          reviewedNeeds: sample.correction!.omitLastAuditNeed ? 2 : 3, reviewedSentences: 3, sentenceVerdicts: auditRejects ? 'XOO' : 'OOO', calculationVerdicts: '',
          problems: auditRejects ? [{ sentence: auditRejects, type: 'scope', note: 'Cannot verify scope' }] : [], misleadingAsWhole: false,
        };
        return { status: 200, json: { id: `resp_${modelCalls.length}`, status: 'completed', model: 'gpt-6.1-sol',
          output: [{ content: [{ type: 'output_text', text: JSON.stringify(payload) }] }],
          usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3000 },
            output_tokens_details: { reasoning_tokens: 0 } } } };
      } : forbidden, remainingMs: () => 60000, configuredPolicyAuthority: () => true,
      diagnostic: event => diagnostics.push(event),
      ...(inactive ? {} : { mixedAuthority: { requirePartition: true, generation: async () => {
        generationReads++;
        return workerOutcome === 'AUTHORITY_SNAPSHOT_FAILED' ? null : generation;
      }, services: async () => [service], ...(sample.correction ? { documents: async () => [source] } : {}), excluded: () => false, configuredPolicy: () => false,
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
  if (sample.correction) {
    assert.equal(diagnostics.find(event => 'mixedAdmission' in event)?.mixedAdmission, 'ADMITTED');
    assert.deepEqual(modelCalls, ['compose', 'audit']);
    assert.equal(answerReservations, 2);
    const persisted = await repo.get(scope, task.id);
    const result = persisted?.result && readStoredKnowledgeResult(persisted.result);
    assert.equal(result?.protocol, 'configured-evidence-v1',
      JSON.stringify(diagnostics.find(event => event.stage === 'grounded_draft' && event.phase === 'result')));
    for (const text of sample.correction.projectedForAudit ?? [])
      assert.ok(auditedReply.includes(text), text);
    for (const known of sample.correction.expected) assert.ok(result.text.includes(known), known);
    const shown = groundedNumbers(result.text);
    for (const rejected of sample.correction.rejected)
      for (const number of groundedNumbers(rejected)) assert.ok(!shown.has(number), rejected);
    if (sample.correction.changeBeforeDelivery) {
      assert.ok(delivery);
      generation++;
      const sent: string[] = [];
      const delivered = await deliverKnowledge(repo, {
        authorize, resolve: async () => ({ recipient, channel: scope.channel, providerAccount: scope.providerAccount }),
        eligible: async () => true,
        send: async (_target, text) => { sent.push(text); return { kind: 'API_ACCEPTED', providerMessageId: 'offline-ack' }; },
      }, scope, task.id, delivery.id, 'offline-delivery');
      assert.equal(delivered?.outcome.kind, 'API_ACCEPTED');
      assert.deepEqual(sent, [safeUnavailableKnowledge(language).text]);
    }
    return;
  }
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
