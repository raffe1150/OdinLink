/** Brain V2 Phase 2: grounded applicability through the REAL durable worker entry (executeDurableKnowledgeTask) for every native channel
 * (Telegram, WhatsApp, Instagram, Messenger) and all six languages: sealed configured-semantic contract with a routing-v4 premise ->
 * execution-entry validation -> bound configured plan -> evidence capture -> extraction -> independent verification -> source-exhaustive
 * coverage -> durable publication-v2 result. SCRIPTED provider stand-ins (Gemini adapter seam); no provider, network or database. */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../tests/helpers/fake-knowledge-lifecycle';
import { bindConfiguredSemantic, sealConfiguredSemantic } from '../ai/configured-service-semantics';
Object.assign(process.env, { NODE_ENV: 'test', AI_PROVIDER: 'gemini', GEMINI_API_KEY: 'synthetic-only', P2_CONVERSATION_KEY_SECRET: 'synthetic-grounded-secret',
  ODINLINK_EVIDENCE_FIRST_KNOWLEDGE: 'true', ODINLINK_KNOWLEDGE_VERIFIER_PROTOCOL: 'source-exhaustive-v2', ODINLINK_KNOWLEDGE_EXTRACTION_PROTOCOL: 'v2',
  ODINLINK_GROUNDED_NATURAL_RESPONSES: 'false', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'off' });
const { executeDurableKnowledgeTask, priority1hUnifiedEngineTestBoundary: b } = await import('../../server');
afterEach(() => b.reset());

const CUT = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const services = [{ id: CUT, name: 'Classic Cut', price: 350, currency: 'SEK', durationMinutes: 15, active: true },
  { id: '6fa459ea-ee8a-4ca4-894e-db77e160355e', name: 'Color Treatment', price: 900, currency: 'SEK', durationMinutes: 90, active: true }];
const cases = {
  en: { q: 'I only have 30 minutes. Is a Classic Cut enough time?', quote: '30 minutes', say: 'Yes, the Classic Cut takes 15 minutes, so it fits within your 30 minutes.' , fact: 'The Classic Cut takes 15 minutes.', s: '15 minutes' },
  sv: { q: 'Jag har bara 30 minuter. Hinner jag med en Classic Cut?', quote: '30 minuter', say: 'Ja, Classic Cut tar 15 minuter och ryms inom dina 30 minuter.' , fact: 'Classic Cut tar 15 minuter.', s: '15 minuter' },
  de: { q: 'Ich habe nur 30 Minuten. Reicht die Zeit für einen Classic Cut?', quote: '30 Minuten', say: 'Ja, der Classic Cut dauert 15 Minuten und passt in Ihre 30 Minuten.' , fact: 'Der Classic Cut dauert 15 Minuten.', s: '15 Minuten' },
  es: { q: 'Solo tengo 30 minutos. ¿Me da tiempo para un Classic Cut?', quote: '30 minutos', say: 'Sí, el Classic Cut dura 15 minutos, así que cabe en sus 30 minutos.' , fact: 'El Classic Cut dura 15 minutos.', s: '15 minutos' },
  fa: { q: 'من فقط ۳۰ دقیقه وقت دارم. آیا برای Classic Cut کافی است؟', quote: '۳۰ دقیقه', say: 'بله، Classic Cut ۱۵ دقیقه طول می‌کشد و در ۳۰ دقیقه شما جا می‌شود.' , fact: 'Classic Cut ۱۵ دقیقه طول می‌کشد.', s: '۱۵ دقیقه' },
  ar: { q: 'لدي ٣٠ دقيقة فقط. هل يكفي ذلك لـ Classic Cut؟', quote: '٣٠ دقيقة', say: 'نعم، تستغرق خدمة Classic Cut ١٥ دقيقة، لذا تتسع لها ٣٠ دقيقة لديك.' , fact: 'تستغرق خدمة Classic Cut ١٥ دقيقة.', s: '١٥ دقيقة' },
} as const;
type Lang = keyof typeof cases;

async function execute(t: any, channel: 'telegram' | 'whatsapp' | 'instagram' | 'messenger', language: Lang, o: { grounded?: boolean; premises?: boolean;
  tamper?: (semantic: any) => any; checks?: boolean; factualOnly?: boolean; semanticReadback?: number | null } = {}) {
  const saved = process.env.ODINLINK_KNOWLEDGE_GROUNDED_REASONING;
  process.env.ODINLINK_KNOWLEDGE_GROUNDED_REASONING = o.grounded === false ? 'false' : 'true';
  t.after(() => { if (saved === undefined) delete process.env.ODINLINK_KNOWLEDGE_GROUNDED_REASONING; else process.env.ODINLINK_KNOWLEDGE_GROUNDED_REASONING = saved; });
  const logs: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) t.mock.method(console, level, () => {});
  t.mock.method(console, 'info', (label: string, payload: string) => { logs.push(`${label} ${payload}`); });
  const equality = o.semanticReadback !== undefined;
  const serviceName = equality ? 'video for tiktok' : 'Classic Cut';
  const catalog = equality ? [{ ...services[0], name: serviceName }, services[1]] : services;
  const { q, quote, say, fact, s } = equality ? {
    q: 'اگه دقیقاً یک ربع وقت داشته باشم، برای انجام سرویس video for tiktok کافیه؟',
    quote: 'یک ربع',
    say: 'video for tiktok دقیقاً ۱۵ دقیقه طول می‌کشد، یعنی همان ۱۵ دقیقه که وقت دارید و بدون زمان اضافه.',
    fact: 'video for tiktok ۱۵ دقیقه طول می‌کشد.',
    s: '۱۵ دقیقه',
  } : cases[language];
  const scope = { businessId: 77, channel, providerAccount: 'account-' + channel, conversationId: randomUUID() }, eventId = randomUUID();
  const input = { question: o.factualOnly ? 'How long is a Classic Cut?' : q, language, history: [] as { role: 'user' | 'assistant'; content: string }[] };
  const bound = bindConfiguredSemantic(input, { serviceMention: serviceName, attributes: ['duration'], otherNeeds: false,
    ...(o.factualOnly ? {} : { premise: { quote, role: 'available_time', amount: equality ? 15 : 30, unit: 'minute', comparison: 'fits_within', certainty: 'stated' } as const }) }, 77, catalog,
    { premises: o.premises !== false });
  assert.ok(bound.ok, JSON.stringify(bound));
  let semantic: any = sealConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, { businessId: 77, channel, account: scope.providerAccount,
    conversationId: scope.conversationId, eventId }, input, (bound as any).contract);
  if (o.tamper) semantic = o.tamper(semantic);
  const repo = new FakeKnowledgeLifecycle(new FakeKnowledgeDatabase(), Date.now, async () => true);
  const accepted = await repo.accept(scope, eventId, { ...input, semantic } as never, { executionMs: 75_000 });
  const stages: string[] = [], wires: any[] = [];
  const forbidden = async () => assert.fail('No Booking or calendar effect');
  b.configure({ knowledgeSearch: async () => [], semanticKnowledgeSearch: async () => [], validateKnowledgeMatches: async (_id, m) => m,
    knowledgeServiceCatalog: async () => catalog,
    geminiGenerate: async (p: any) => {
      const instruction: string = p.config.systemInstruction, data = JSON.parse(p.contents[0].parts[0].text);
      if (instruction.includes('UNIT EXTRACTION')) {
        stages.push('extraction'); wires.push(data);
        const entry = JSON.stringify(JSON.parse(data.evidence.find((e: any) => e.id === 'configured-services').text).services.find((s: any) => s.name === serviceName));
        const unit = (text: string, conclusionIds: string[]) => ({ facetIds: [data.facets[0].id], subject: serviceName, predicate: 'configured duration',
          value: '15 minutes', modality: 'descriptive', negation: false, scope: 'configured service only', qualifiers: [], language, text,
          evidenceRefs: [{ evidenceId: 'configured-services', exactQuote: entry }], conclusionIds,
          ...(data.groundedReasoning ? { quantities: conclusionIds.length ? [{ role: 'service_duration', amount: 15, unit: 'minute', surface: s },
            { role: 'available_time', amount: equality ? 15 : 30, unit: 'minute', surface: equality ? '۱۵ دقیقه' : quote }] : [] } : {}) });
        const units = data.groundedReasoning ? [unit(say, ['c1']), unit(fact, [])] : [unit(fact, [])];
        return { text: JSON.stringify({ oversized: false, units }) };
      }
      if (instruction.includes('BATCH ENTAILMENT')) {
        stages.push('verification'); wires.push(data);
        const ids = data.units.map((u: any) => u.id);
        return { text: JSON.stringify({ decisions: data.units.map((u: any) => ({ unitId: u.id, relation: 'ENTAILED', facetIds: u.facetIds, meaningPreserved: true,
            modalityPreserved: true, qualifiersPreserved: true, relevant: true, languageCorrect: true, negativeAbsence: false, explicitAbsenceEvidence: false })),
          coverage: data.facets.map((f: any) => ({ facetId: f.id, requestAligned: true, materialFactsComplete: true, incompletenessReason: 'NONE', materialUnitIds: ids,
            obligations: f.obligations.map((ob: any) => ({ obligationId: ob.id, status: 'COVERED', unitIds: ids })) })),
          sourceCoverage: { protocol: 'source-exhaustive-v2', requestAligned: true, availableMaterialFactsComplete: true, conditionsPreserved: true, conflictsAbsent: true,
            evidenceIdsReviewed: data.evidence.map((e: any) => e.id), acceptedUnitIdsReviewed: ids,
            obligations: data.facets.flatMap((f: any) => f.obligations.map((ob: any) => ({ facetId: f.id, obligationId: ob.id, state: 'COMPLETE' }))) },
          ...(data.groundedReasoning ? { groundedChecks: [{ conclusionId: 'c1', unitId: data.units.find((u: any) => u.conclusionIds?.includes('c1'))?.id ?? 'u1',
            premiseReadingCorrect: o.checks !== false, comparisonMatchesQuestion: true, conclusionFaithful: true, limitationsRespected: true,
            ...(equality ? { independentlyReadMinutes: o.semanticReadback } : {}) }] } : {}) }) };
      }
      assert.fail(`Unexpected model stage: ${instruction.slice(0, 80)}`);
    },
    calendarAdapter: { getCalendarId: () => 'unused', getEvents: forbidden, insertAppointment: forbidden, cancelAppointment: forbidden,
      updateAppointment: forbidden, checkSlots: forbidden } as never,
  });
  const task = { ...accepted.task!, publicationV2: true };
  const result = await executeDurableKnowledgeTask(task as never, { signal: new AbortController().signal, expiresAt: task.expiresAt,
    checkpoint: async () => {}, reserveModelAttempt: async () => {}, progress: () => {}, ownsLease: async () => true } as never,
    { id: 77, businessId: 77, businessName: 'Synthetic salon', language, services: catalog }, async () => true);
  return { result: result as any, stages, wires, logs, scope };
}

for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'] as const) {
  for (const language of Object.keys(cases) as Lang[]) {
    test(`${channel}/${language}: sealed premise -> verified grounded conclusion published by the durable worker`, async t => {
      const r = await execute(t, channel, language);
      assert.deepEqual(r.stages, ['extraction', 'verification'], JSON.stringify(r.logs.filter(l => /Knowledge|Semantic|Coverage/u.test(l)).slice(-6)));
      assert.ok(r.result, JSON.stringify(r.logs.slice(-8)));
      assert.ok(String(r.result.text).startsWith(cases[language].say), r.result.text);
      assert.equal(r.wires[0].groundedReasoning.conclusions[0].relation, 'WITHIN');
      assert.equal(r.wires[1].evidenceContract, 'evidence-integrity-v1');
      assert.ok(r.logs.some(l => l.startsWith('[ConfiguredSemantic]') && l.includes('"premise":"carried"')));
    });
  }
  test(`${channel}: flag off at execution -> the same sealed contract runs the unchanged path (no frame on any wire)`, async t => {
    const r = await execute(t, channel, 'sv', { grounded: false });
    assert.deepEqual(r.stages, ['extraction', 'verification']);
    assert.ok(r.wires.every(w => !('groundedReasoning' in w) && !('evidenceContract' in w)));
    assert.equal(r.result?.text, cases.sv.fact, 'factual regression: the verified configured fact, as before');
  });
  test(`${channel}: a tampered premise is refused at execution entry before any model call`, async t => {
    const r = await execute(t, channel, 'en', { tamper: s => ({ ...s, premise: { ...s.premise, amount: 60 } }) });
    assert.equal(r.result, null); assert.deepEqual(r.stages, []);
    assert.ok(r.logs.some(l => l.includes('"reason":"SEMANTIC_CONTRACT"')), JSON.stringify(r.logs.slice(-4)));
  });
  test(`${channel}: the verifier's premise-reading rejection gives the safe fallback, never the conclusion`, async t => {
    const r = await execute(t, channel, 'fa', { checks: false });
    assert.deepEqual(r.stages, ['extraction', 'verification']);
    assert.ok(!r.result || !String(r.result.text).includes(cases.fa.say), r.result?.text);
  });
}

test('the verified catalog fact survives durable execution with a configured binding and no validated premise', async t => {
  const r = await execute(t, 'telegram', 'en', { factualOnly: true });
  assert.deepEqual(r.stages, ['extraction', 'verification']);
  assert.ok(r.wires.every(w => !('groundedReasoning' in w) && w.evidence.some((e: any) => e.id === 'configured-services')));
  assert.equal(r.result?.text, cases.en.fact);
});

test('the exact Persian equality turn reaches the durable worker and publishes only on independent agreement', async t => {
  const agreed = await execute(t, 'telegram', 'fa', { semanticReadback: 15 });
  assert.deepEqual(agreed.stages, ['extraction', 'verification']);
  assert.equal(agreed.wires[0].groundedReasoning.conclusions[0].relation, 'EQUAL');
  assert.equal(agreed.wires[1].groundedReasoning.premises[0].customerWords, 'یک ربع');
  assert.ok(agreed.result?.text.includes('بدون زمان اضافه'), agreed.result?.text);
  const refused = await execute(t, 'telegram', 'fa', { semanticReadback: null });
  assert.deepEqual(refused.stages, ['extraction', 'verification']);
  assert.ok(!refused.result?.text.includes('بدون زمان اضافه'));
  assert.ok(refused.logs.some(l => l.includes('GROUNDED_CONCLUSION_REJECTED')));
});
