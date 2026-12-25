import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { KnowledgeRunner } from '../p2/knowledge-runner';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../tests/helpers/fake-knowledge-lifecycle';
import { safeUnavailableKnowledge, type KnowledgeTask } from '../p2/knowledge-lifecycle';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { InMemoryKnowledgeStorage, KnowledgeService, type KnowledgeSource } from '../../knowledge';
import { incidentChannels, incidentConfig, incidentFlags, incidentInbound, interceptedIncidentSend, type IncidentChannel } from '../../tests/helpers/p0-incident-knowledge';
import { ACCEPTANCE_ROWS, type AcceptanceLanguage } from '../../tests/helpers/first-visit-acceptance-cases';
import { formatBusinessSupportVerificationUnavailable } from './business-information';
import { configureKnowledgeBudgetOwner, executeKnowledgeGeneration } from './knowledge-model-policy';
import { ScriptedKnowledgeBudgetOwner } from '../../tests/helpers/knowledge-budget-owner';
import { AiReliabilityError } from './reliability';
import { contextualKnowledgeFallback } from './knowledge-fallback';

// P0 2026-11-17 (Telegram, fa): a context sentence followed by two coordinated
// questions was collapsed into ONE literal obligation, and the turn-wide GUARD_12
// then denied every verified partial. OFFLINE end-to-end: real native adapters,
// planning, inventory, citation, coverage, GUARD_12 and publication. Provider
// stages are deterministic mocks. The verifier mock applies the source-exhaustive
// contract per obligation (it never marks a requirement complete from an
// optional/advisory fact, and never marks a compound obligation complete when
// any requested aspect is unestablished). No paid provider, network, DB or send.
// Production verifier protocol is source-exhaustive-v2; the -v2 wrapper file runs
// the same matrix under plain v2 (CONTEXTUAL_COMPOUND_PROTOCOL=v2).
const PROTOCOL = process.env.CONTEXTUAL_COMPOUND_PROTOCOL === 'v2' ? 'v2' : 'source-exhaustive-v2';
const SOURCE_EXHAUSTIVE = PROTOCOL === 'source-exhaustive-v2';
incidentFlags();
Object.assign(process.env, {
  OPENAI_API_KEY: 'synthetic-offline-only', ODINLINK_KNOWLEDGE_TIMING_POLICY: 'accuracy-first-v1', ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS: '3',
  ODINLINK_KNOWLEDGE_VERIFIER_PROTOCOL: PROTOCOL, ODINLINK_KNOWLEDGE_COMPACT_VERIFICATION: 'false',
  ODINLINK_KNOWLEDGE_CONFIG_PROPOSITIONS: 'off', ODINLINK_KNOWLEDGE_MODEL_PROFILE: 'off', ODINLINK_HIERARCHICAL_SEARCH: 'off',
  KNOWLEDGE_DOCUMENT_UPLOADS_ENABLED: 'false',
});
Object.assign(incidentConfig, { id: 3, businessId: 3 });
const { priority1hUnifiedEngineTestBoundary: boundary, executeDurableKnowledgeTask } = await import('../../server');
const sources: KnowledgeSource[] = JSON.parse(readFileSync(new URL('../../tests/fixtures/admotion-mixed-inventory.json', import.meta.url), 'utf8')).sources
  .map((s: any) => ({ ...s, businessId: s.business_id, createdAt: s.created_at, updatedAt: s.updated_at }));
const ARRIVAL = /Kunder som besöker[^.]+cirka 10 minuter[^.]+\./u;
const CONFIRMATION = 'Ta gärna med din bokningsbekräftelse, digitalt eller på papper.';
const INSTRUCTIONS = /Om du har fått särskilda\s+förberedelseinstruktioner[^.]+\./u;
const FOOD = /Mat får inte förtäras[^.]+\./u;

type Row = { language: AcceptanceLanguage; question: string; arrival: string; bring: string; complete: string; canBring: string; notice: (label: string) => string; instructions: string; prohibited: string; unconditional: string; invented: string };
// Six-language equivalents of the exact incident message (fa is byte-for-byte).
const ROWS: readonly Row[] = [
  { language: 'fa', question: 'من برای اولین بار می‌خوام بیام. چند دقیقه قبل از وقت رزرو باید اونجا باشم و آیا لازم هست چیزی با خودم بیارم؟',
    arrival: 'چند دقیقه قبل از وقت رزرو باید اونجا باشم',
    bring: 'آیا لازم هست چیزی با خودم بیارم؟', complete: 'من برای اولین بار می‌خوام بیام. چند دقیقه قبل از وقت رزرو باید اونجا باشم و آیا می‌توانم تأییدیه رزرو را همراه داشته باشم؟',
    canBring: 'آیا می‌توانم تأییدیه رزرو را همراه داشته باشم؟', notice: t => `پاسخ کامل به «${t}» را نمی‌توان بر اساس اطلاعات موجود تأیید کرد.`,
    instructions: 'اگر دستورالعمل آماده‌سازی خاصی دریافت کرده‌اید، باید آن را رعایت کنید.',
    prohibited: 'خوردن غذا در اتاق‌های درمان یا کار مجاز نیست.', unconditional: 'باید دستورالعمل‌های آماده‌سازی خاص را رعایت کنید.', invented: 'باید کارت شناسایی همراه داشته باشید.' },
  { language: 'ar', question: 'سآتي لأول مرة. كم دقيقة قبل موعدي يجب أن أصل، وهل أحتاج إلى إحضار أي شيء معي؟',
    arrival: 'كم دقيقة قبل موعدي يجب أن أصل',
    bring: 'هل أحتاج إلى إحضار أي شيء معي؟', complete: 'سآتي لأول مرة. كم دقيقة قبل موعدي يجب أن أصل، وهل يمكنني إحضار تأكيد الحجز؟',
    canBring: 'هل يمكنني إحضار تأكيد الحجز؟', notice: t => `لا يمكن تأكيد الإجابة الكاملة عن «${t}» من المعلومات المتاحة.`,
    instructions: 'إذا تلقيت تعليمات تحضير خاصة، فيجب عليك اتباعها.',
    prohibited: 'لا يُسمح بتناول الطعام في غرف العلاج أو العمل.', unconditional: 'يجب عليك اتباع تعليمات التحضير الخاصة.', invented: 'يجب عليك إحضار بطاقة الهوية.' },
  { language: 'sv', question: 'Jag kommer för första gången. Hur många minuter före min bokade tid ska jag komma, och behöver jag ta med mig något?',
    arrival: 'Hur många minuter före min bokade tid ska jag komma',
    bring: 'behöver jag ta med mig något?', complete: 'Jag kommer för första gången. Hur många minuter före min bokade tid ska jag komma, och får jag ta med min bokningsbekräftelse?',
    canBring: 'får jag ta med min bokningsbekräftelse?', notice: t => `Det fullständiga svaret på ”${t}” kan inte bekräftas utifrån den tillgängliga informationen.`,
    instructions: 'Om du har fått särskilda förberedelseinstruktioner inför ditt besök ska du följa dessa.',
    prohibited: 'Mat får inte förtäras i behandlings- eller arbetsrummen.', unconditional: 'Du ska följa särskilda förberedelseinstruktioner.', invented: 'Du måste ta med legitimation.' },
  { language: 'en', question: "I'm coming for the first time. How many minutes before my appointment should I arrive, and do I need to bring anything with me?",
    arrival: 'How many minutes before my appointment should I arrive',
    bring: 'do I need to bring anything with me?', complete: "I'm coming for the first time. How many minutes before my appointment should I arrive, and can I bring my booking confirmation?",
    canBring: 'can I bring my booking confirmation?', notice: t => `The full answer to “${t}” cannot be confirmed from the available information.`,
    instructions: 'If you have received special preparation instructions for your visit, you must follow them.',
    prohibited: 'Food may not be eaten in the treatment or work rooms.', unconditional: 'You must follow special preparation instructions.', invented: 'You must bring photo ID.' },
  { language: 'de', question: 'Ich komme zum ersten Mal. Wie viele Minuten vor meinem Termin sollte ich da sein, und muss ich etwas mitbringen?',
    arrival: 'Wie viele Minuten vor meinem Termin sollte ich da sein',
    bring: 'muss ich etwas mitbringen?', complete: 'Ich komme zum ersten Mal. Wie viele Minuten vor meinem Termin sollte ich da sein, und darf ich meine Buchungsbestätigung mitbringen?',
    canBring: 'darf ich meine Buchungsbestätigung mitbringen?', notice: t => `Die vollständige Antwort auf „${t}“ kann anhand der verfügbaren Informationen nicht bestätigt werden.`,
    instructions: 'Wenn Sie besondere Vorbereitungshinweise erhalten haben, müssen Sie diese befolgen.',
    prohibited: 'In den Behandlungs- oder Arbeitsräumen darf nicht gegessen werden.', unconditional: 'Sie müssen besondere Vorbereitungshinweise befolgen.', invented: 'Sie müssen einen Lichtbildausweis mitbringen.' },
  { language: 'es', question: 'Voy a ir por primera vez. ¿Cuántos minutos antes de mi cita debo llegar y necesito llevar algo?',
    arrival: '¿Cuántos minutos antes de mi cita debo llegar',
    bring: 'necesito llevar algo?', complete: 'Voy a ir por primera vez. ¿Cuántos minutos antes de mi cita debo llegar y puedo llevar la confirmación de mi reserva?',
    canBring: 'puedo llevar la confirmación de mi reserva?', notice: t => `La respuesta completa a «${t}» no puede confirmarse con la información disponible.`,
    instructions: 'Si ha recibido instrucciones de preparación especiales, debe seguirlas.',
    prohibited: 'No se permite comer en las salas de tratamiento o de trabajo.', unconditional: 'Debe seguir instrucciones de preparación especiales.', invented: 'Debe traer un documento de identidad.' },
];
// Native intake normalizes Persian/Arabic question marks and ZWNJ before planning; labels are spans of that text.
const norm = (text: string) => text.replace(/\u200c/gu, ' ').replace(/؟/gu, '?');
const accepted = (row: Row) => ACCEPTANCE_ROWS.find(r => r.language === row.language)!;
const fallbackSubject = (row: Row) => accepted(row).fallbackSubject;

type Scenario = 'partial' | 'complete' | 'omitted' | 'contradicted' | 'required_beside_gap' | 'negated_beside_gap' |
  'prohibited_beside_gap' | 'condition_dropped' | 'unsupported_beside_gap' | 'unbound_citation' |
  'no_units' | 'extraction_timeout';
type Outcome = { replies: string[]; stages: string[]; plannerCalls: number; facets: any[]; guards: unknown[]; publications: string[]; errors: unknown[];
  task?: KnowledgeTask; presentation: any[]; compatibility: any[]; composer: any[]; composerCalls: any[]; repliesAtFirstComposerCall: number | null; budgetLog: BudgetLogEntry[] };

type Planner = (question: string) => unknown[];
type ComposerMock = (request: any, out: Outcome) => Promise<any>;
async function run(t: TestContext, channel: IncidentChannel, row: Row, scenario: Scenario, turns = 1,
  opts: { durable?: { priorAttempts?: number; money?: ScriptedKnowledgeBudgetOwner['mode'] }; question?: string | string[]; planner?: Planner; composer?: ComposerMock; budget?: (log: BudgetLogEntry[]) => NaturalComposerBudget | undefined } = {}): Promise<Outcome> {
  boundary.reset(); t.after(() => boundary.reset());
  for (const m of ['log', 'warn', 'error'] as const) t.mock.method(console, m, () => {});
  const storage = new InMemoryKnowledgeStorage();
  for (const s of sources) await storage.create(structuredClone(s));
  const service = new KnowledgeService(storage, storage, null);
  const owner = new ScriptedKnowledgeBudgetOwner(); owner.businessIds = [3];
  owner.mode = opts.durable?.money ?? 'ok';
  const previousModel = process.env.ODINLINK_AI_DEFAULT_MODEL;
  process.env.ODINLINK_AI_DEFAULT_MODEL = 'gpt-6.1-sol'; configureKnowledgeBudgetOwner(owner);
  t.after(() => { if (previousModel === undefined) delete process.env.ODINLINK_AI_DEFAULT_MODEL; else process.env.ODINLINK_AI_DEFAULT_MODEL = previousModel; configureKnowledgeBudgetOwner(); });
  const out: Outcome = { replies: [], stages: [], plannerCalls: 0, facets: [], guards: [], publications: [], errors: [], presentation: [], compatibility: [],
    composer: [], composerCalls: [], repliesAtFirstComposerCall: null, budgetLog: [] };
  t.mock.method(console, 'info', (label: unknown, value: any) => {
    if (label === '[EvidenceFirstDecision]') { const e = JSON.parse(value); (out as any).events = [...((out as any).events ?? []), [e.stage, e.reason, e.facetId, e.unitId, e.sourceCoverage?.guard, e.sourceCoverage?.failedChecks]]; if (e.stage === 'verification' && e.reason === 'INVALID_COVERAGE' && e.sourceCoverage) out.guards.push(e.sourceCoverage.guard); }
    if (label === '[KnowledgeModelRouting]') out.publications.push(JSON.parse(value).publication);
    if (label === '[KnowledgePresentation]') out.presentation.push(JSON.parse(value));
    if (label === '[KnowledgeNaturalCompatibility]') out.compatibility.push(JSON.parse(value));
    if (label === '[KnowledgeNaturalComposer]') out.composer.push(JSON.parse(value));
  });
  t.mock.method(globalThis, 'fetch', async (input: any, options: any) => {
    out.replies.push(interceptedIncidentSend(input, options));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 }, messages: [{ id: 'offline' }] }));
  });
  const forbidden = async () => { out.errors.push('unexpected action'); throw Error('offline'); };
  const a = accepted(row);
  const questions = Array.isArray(opts.question) ? opts.question : null;
  const question: string = (questions ? questions[0] : opts.question as string | undefined) ?? (scenario === 'complete' ? row.complete : row.question);
  boundary.configure({
    offlineAi: true, structuredUnderstandingAdoptionRuntime: null, postProcess: async () => {},
    incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
    semanticLanguageResolver: async () => ({ language: row.language, confidence: 1 }),
    // Plain v2 declines the complete-inventory read by design (it requires a
    // source-exhaustive protocol). Offline search cannot cross languages, so v2
    // runs supply the same tenant's complete current corpus (perfect retrieval).
    knowledgeSearch: SOURCE_EXHAUSTIVE && !opts.durable ? forbidden : async (id: number) => (await service.completeSmallCorpus(id, [], undefined, 'native-documentary')) ?? [],
    semanticKnowledgeSearchQueries: SOURCE_EXHAUSTIVE ? forbidden : async () => [],
    completeKnowledgeCorpus: (id: number, anchors: any, options: any, mode: any, decline: any) => service.completeSmallCorpus(id, anchors, options, mode, decline),
    knowledgeSourceLanguages: async () => [],
    validateKnowledgeMatches: (id: number, matches: any) => service.validateMatches(id, matches, { strictSources: true, requireCompleteDocumentContext: true }),
    aiGenerate: async (request: any) => {
      const respond = async () => {
        if (request.systemInstruction.includes('retrieval query planner')) {
          out.plannerCalls++;
          if (!opts.planner) throw Error('planner must not be needed');
          const asked = JSON.parse(request.messages[0].content).question;
          return { text: JSON.stringify({ requestKind: 'BUSINESS_INFORMATION', canonicalMeaning: 'first visit arrival time and items to bring',
            referenceResolution: 'NOT_REQUIRED', queries: [asked.slice(0, 120)], queryLanguages: [{ query: asked.slice(0, 120), language: row.language }],
            requestedFacets: opts.planner(asked) }) };
        }
        const data = JSON.parse(request.messages[0].content);
        if (request.systemInstruction.includes('VERIFIED-UNIT PRESENTATION')) {
          out.stages.push('composition');
          return { text: JSON.stringify({ unitIds: data.units.map((u: any) => u.id), prefix: 'none', addition: false }) };
        }
        assert.ok(data.evidence.every((e: any) => e.businessId === 3), 'only same-tenant evidence reaches a provider');
        if (request.systemInstruction.includes('UNIT EXTRACTION')) {
          out.stages.push('extraction'); out.facets = data.facets;
          if (scenario === 'extraction_timeout') throw new AiReliabilityError('TIMEOUT', 'Synthetic extraction timeout');
          if (scenario === 'no_units') return { text: JSON.stringify({ oversized: false, units: [] }) };
          const [arrivalFacet, bringFacet = data.facets[0]] = data.facets;
          const find = (p: (text: string) => boolean) => data.evidence.find((e: any) => p(e.text));
          const arrivalItem = find(text => ARRIVAL.test(text)), confirmationItem = find(text => text.includes(CONFIRMATION));
          const unit = (facet: any, predicate: string, modality: string, text: string, evidenceId: string, quote: string, negation = false) => ({
            facetIds: [facet.id], subject: 'first-time visitors', predicate, value: quote, modality, negation, scope: 'first visit', qualifiers: [],
            language: row.language, text, evidenceRefs: [{ evidenceId, exactQuote: quote }] });
          const units = [unit(arrivalFacet, 'arrival timing', 'recommended', scenario === 'contradicted' ? a.wrong : a.digit, arrivalItem.id, arrivalItem.text.match(ARRIVAL)[0])];
          if (scenario !== 'omitted') units.push(unit(bringFacet, 'bringing booking confirmation', 'recommended', a.confirmation, confirmationItem.id, CONFIRMATION));
          if (scenario === 'required_beside_gap') { const item = find(text => INSTRUCTIONS.test(text)); units.push(unit(bringFacet, 'special preparation instructions', 'required', row.instructions, item.id, item.text.match(INSTRUCTIONS)[0])); }
          if (scenario === 'negated_beside_gap') units[1] = { ...units[1], negation: true };
          if (scenario === 'prohibited_beside_gap') { const item = find(text => FOOD.test(text)); units.push(unit(bringFacet, 'food in treatment rooms', 'prohibited', row.prohibited, item.id, item.text.match(FOOD)[0])); }
          // Condition omitted: the unit states the requirement without "if you have received …".
          if (scenario === 'condition_dropped') { const item = find(text => INSTRUCTIONS.test(text)); units.push(unit(bringFacet, 'special preparation instructions (unconditional)', 'required', row.unconditional, item.id, item.text.match(INSTRUCTIONS)[0])); }
          // Invented item: cites a real sentence that does not state it.
          if (scenario === 'unsupported_beside_gap') units.push(unit(bringFacet, 'photo ID', 'required', row.invented, confirmationItem.id, CONFIRMATION));
          // Citation not present in the bound source.
          if (scenario === 'unbound_citation') units.push(unit(bringFacet, 'photo ID', 'required', row.invented, confirmationItem.id, 'Ta med legitimation.'));
          return { text: JSON.stringify({ oversized: false, units }) };
        }
        assert.match(request.systemInstruction, /BATCH ENTAILMENT/u);
        out.stages.push('verification');
        // Per-unit entailment: only the faithful source wording is ENTAILED.
        const relation = (u: any) => u.text === a.wrong ? 'CONTRADICTED' : u.predicate === 'photo ID' ? 'UNKNOWN' : 'ENTAILED';
        const conditionsKept = (u: any) => u.predicate !== 'special preparation instructions (unconditional)';
        const entailed = (u: any) => relation(u) === 'ENTAILED' && conditionsKept(u);
        const decisions = data.units.map((u: any) => ({ unitId: u.id, facetIds: u.facetIds, relation: relation(u),
          meaningPreserved: relation(u) === 'ENTAILED', modalityPreserved: relation(u) === 'ENTAILED', qualifiersPreserved: conditionsKept(u), relevant: true, languageCorrect: true,
          negativeAbsence: false, explicitAbsenceEvidence: false }));
        const accepted = data.units.filter(entailed);
        // Per-obligation coverage by the source-exhaustive contract.
        const rows = data.facets.flatMap((f: any) => f.obligations.map((o: any) => {
          const inFacet = accepted.filter((u: any) => u.facetIds.includes(f.id));
          const bringingAspect = inFacet.length === 0 && data.units.some((u: any) => u.facetIds.includes(f.id)) ? false : true;
          // The source has a material "booking confirmation" proposition for the item facet.
          const omitted = f.id === data.facets[1].id && !inFacet.some((u: any) => /confirmation/u.test(u.predicate));
          if (omitted) return { f, o, state: 'AVAILABLE_SOURCE_FACT_OMITTED', units: inFacet };
          if (o.questionType === 'requirement') {
            const required = inFacet.filter((u: any) => u.modality === 'required');
            // A requirement is answered only by a source requirement about the asked item; none exists for "anything to bring".
            return { f, o, state: 'UNRESOLVED_REQUIREMENT', units: inFacet, cited: [] as any[], required };
          }
          return { f, o, state: inFacet.length && bringingAspect ? 'COMPLETE' : 'REQUESTED_INFORMATION_NOT_VERIFIED', units: inFacet, cited: inFacet };
        }));
        const ids = accepted.map((u: any) => u.id);
        return { text: JSON.stringify({ decisions,
          coverage: data.facets.map((f: any) => {
            const own = rows.filter((r: any) => r.f.id === f.id), complete = own.every((r: any) => r.state === 'COMPLETE');
            return { facetId: f.id, requestAligned: true, materialFactsComplete: complete,
              incompletenessReason: complete ? 'NONE' : own.some((r: any) => r.state === 'AVAILABLE_SOURCE_FACT_OMITTED') ? 'MISSING_RELEVANT_FACT' : 'UNRESOLVED',
              materialUnitIds: own[0].units.map((u: any) => u.id),
              obligations: own.map((r: any) => ({ obligationId: r.o.id, status: r.state === 'COMPLETE' ? 'COVERED' : 'UNRESOLVED', unitIds: (r.cited ?? []).map((u: any) => u.id) })) };
          }),
          sourceCoverage: { protocol: 'source-exhaustive-v2', requestAligned: true,
            availableMaterialFactsComplete: !rows.some((r: any) => r.state === 'AVAILABLE_SOURCE_FACT_OMITTED'), conditionsPreserved: true, conflictsAbsent: true,
            evidenceIdsReviewed: data.evidence.map((e: any) => e.id), acceptedUnitIdsReviewed: ids,
            obligations: rows.map((r: any) => ({ facetId: r.f.id, obligationId: r.o.id, state: r.state })) } }) };
      };
      try {
        if (!request.knowledgeExecution) return { functionCalls: [], ...await respond() };
        const { response, usage } = await executeKnowledgeGeneration(request, { model: 'gpt-6.1-sol', reasoning: { effort: 'low' }, instructions: request.systemInstruction,
          input: [{ role: 'user', content: request.messages[0].content }], text: { format: { type: 'json_schema', ...request.structuredOutput } } },
          async () => ({ ...await respond(), model: 'gpt-6.1-sol', service_tier: 'default', reasoning: { effort: 'low' }, prompt_cache_options: { mode: 'implicit', ttl: '30m' },
            usage: { input_tokens: 200, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } } }));
        return { text: response.text, knowledgeUsage: usage, functionCalls: [] };
      } catch (error) { if (!(scenario === 'extraction_timeout' && error instanceof AiReliabilityError)) out.errors.push(error); throw error; }
    },
    calendarAdapter: { getCalendarId: () => 'offline', getEvents: forbidden, checkSlots: forbidden, insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden,
    // Tier B: the only provider the shadow may use in tests (deterministic mock).
    naturalComposerGenerate: async (request: any) => {
      out.composerCalls.push(request);
      if (out.repliesAtFirstComposerCall === null) out.repliesAtFirstComposerCall = out.replies.length;
      if (!opts.composer) throw Error('composer must not be called');
      return opts.composer(request, out);
    },
    // Tier B money: an offline in-memory ledger (never a real one).
    naturalComposerBudget: opts.budget ? opts.budget(out.budgetLog) : recordingNaturalBudget(out.budgetLog),
  });
  if (opts.durable) {
    const db = new FakeKnowledgeDatabase(), repo = new FakeKnowledgeLifecycle(db, Date.now, async () => true);
    const scope = { businessId: 3, channel, providerAccount: 'offline', conversationId: randomUUID() };
    const task = (await repo.accept(scope, randomUUID(), { question, language: row.language, history: [] },
      { executionMs: 75_000, maxModelAttempts: 5 })).task!;
    const priorAttempts = opts.durable.priorAttempts ?? 0;
    for (let i = 0; i < priorAttempts; i++) {
      const initial = i === 0 ? (await repo.claim(scope, task.id, 'first-run', 15_000))! : (await repo.get(scope, task.id))!;
      assert.ok(await repo.reserveModelAttempt(scope, { taskId: task.id, owner: 'first-run', fence: initial.fence }));
    }
    // Advance the fake clock only for a simulated prior worker lease.
    if (priorAttempts) {
      const stored = db.rows.tasks.get(task.id)!;
      db.rows.tasks.set(task.id, { ...stored, lease: { ...stored.lease!, until: Date.now() - 1 } });
    }
    const stored = db.rows.tasks.get(task.id)!;
    db.rows.tasks.set(task.id, { ...stored, publicationV2: true });
    const runner = new KnowledgeRunner(repo, (claimed, ctx) =>
      executeDurableKnowledgeTask(claimed, ctx, incidentConfig, async () => true), 'offline-worker');
    const delivery = await runner.run(scope, task.id);
    out.task = (await repo.get(scope, task.id))!;
    if (delivery) out.replies.push(delivery.text);
  } else for (let i = 0; i < turns; i++) await incidentInbound(boundary, channel, questions ? questions[i] : question);
  return out;
}

// Plain v2 renders its existing requirement-uncertainty copy instead of the scoped limitation.
const V2_REQUIREMENT: Record<AcceptanceLanguage, string> = {
  sv: 'Jag kan däremot inte bekräfta vilka krav som gäller.', en: 'However, I cannot confirm what is required.',
  de: 'Welche Anforderungen gelten, kann ich allerdings nicht bestätigen.', es: 'Sin embargo, no puedo confirmar qué se exige.',
  fa: 'با این حال، نمی‌توانم تأیید کنم چه الزاماتی وجود دارد.', ar: 'لكن لا أستطيع تأكيد المتطلبات.',
};
// RTL: the echoed fa/ar span keeps its Arabic-script question mark.
const echoed = (row: Row, label: string) => ['fa', 'ar'].includes(row.language) ? norm(label).replace(/\?/gu, '؟') : norm(label);
// A single unresolved requirement uses the fixed, question-independent copy (no quoted request span).
const limitation = (row: Row, _label: string | null) => SOURCE_EXHAUSTIVE ? unconfirmedRequirement[row.language] : V2_REQUIREMENT[row.language];
const partialAnswer = (row: Row, label: string | null = row.bring) => `${accepted(row).digit} ${accepted(row).confirmation}\n\n${limitation(row, label)}`;
const unavailable = (row: Row) => formatBusinessSupportVerificationUnavailable(row.language, fallbackSubject(row));

for (const row of ROWS) for (const channel of incidentChannels) {
  test(`${row.language}/${channel}: verified arrival + preparation fact, requirement stays explicitly unconfirmed`, async t => {
    const r = await run(t, channel, row, 'partial');
    assert.deepEqual(r.errors, []); assert.equal(r.plannerCalls, 0);
    assert.deepEqual(r.facets.map(f => [f.questionType, f.obligations.map((o: any) => [o.questionType, o.description])]),
      [['description', [['description', norm(row.arrival)]]], ['requirement', [['requirement', norm(row.bring)]]]]);
    assert.ok(r.facets.every(f => f.subject === norm(row.question.slice(0, row.question.indexOf('.') + 1))), 'shared context is preserved on every facet');
    assert.deepEqual(r.replies, [partialAnswer(row)]);
    assert.deepEqual(r.stages, ['extraction', 'verification']);
    assert.deepEqual(r.guards, []);
  });
  test(`${row.language}/${channel}: both questions independently complete -> complete answer`, async t => {
    const r = await run(t, channel, row, 'complete');
    assert.deepEqual(r.errors, []); assert.equal(r.plannerCalls, 0);
    assert.deepEqual(r.facets.map(f => f.questionType), ['description', 'description']);
    assert.deepEqual(r.replies, [`${accepted(row).digit} ${accepted(row).confirmation}`]);
  });
}

// Fail-closed outcomes stay byte-identical to the existing safe fallback; no partial leaks.
const closed: Record<Exclude<Scenario, 'partial' | 'complete' | 'required_beside_gap' | 'no_units' | 'extraction_timeout'>, string> = {
  omitted: 'GUARD_04', contradicted: 'PRECONDITION', negated_beside_gap: 'GUARD_12', prohibited_beside_gap: 'GUARD_12',
  condition_dropped: 'PRECONDITION', unsupported_beside_gap: 'PRECONDITION', unbound_citation: 'PRECONDITION',
};
// A verified conditional requirement ("if you received special instructions you
// must follow them") is published as itself beside the unresolved "anything to
// bring?" question; it never answers it, and the limitation is always rendered.
for (const row of ROWS) for (const channel of ['telegram', 'whatsapp'] as const)
  test(`${row.language}/${channel}/required_beside_gap: verified conditional requirement published as itself, gap stays explicit`, async t => {
    const r = await run(t, channel, row, 'required_beside_gap');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.replies, [`${accepted(row).digit} ${accepted(row).confirmation} ${row.instructions}\n\n${limitation(row, row.bring)}`]);
    assert.deepEqual(r.guards, []);
  });
for (const row of ROWS) for (const [scenario, guard] of Object.entries(closed) as [Scenario, string][]) for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`${row.language}/${channel}/${scenario}: safe fallback, no partial publication (${guard})`, async t => {
    const r = await run(t, channel, row, scenario);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.replies, [unavailable(row)]);
    for (const text of [accepted(row).digit, accepted(row).confirmation, accepted(row).wrong, row.instructions, row.prohibited, row.unconditional, row.invented])
      assert.ok(!r.replies[0].includes(text), text);
    if (SOURCE_EXHAUSTIVE && guard !== 'PRECONDITION') assert.deepEqual(r.guards, [guard]);
    const rejected = ((r as any).events ?? []).filter((e: any[]) => e[3] && ['extraction', 'verification'].includes(e[0]) && e[1] !== 'ACCEPTED').map((e: any[]) => `${e[0]}:${e[1]}`);
    if (process.env.CONTEXTUAL_COMPOUND_TRACE) process.stderr.write(`TRACE ${row.language} ${scenario} ${JSON.stringify(rejected)}\n`);
    // The injected unit is rejected at unit level by the expected gate (not by an unrelated failure).
    const expectedRejection: Partial<Record<Scenario, string>> = { contradicted: 'extraction:NUMERICAL_CONSTRAINT',
      condition_dropped: 'verification:QUALIFIERS_CHANGED', unsupported_beside_gap: 'verification:UNKNOWN', unbound_citation: 'extraction:INVALID_CITATION' };
    if (expectedRejection[scenario]) assert.ok(rejected.length > 0 && rejected.every((x: string) => x === expectedRejection[scenario]), JSON.stringify(rejected));
  });
}

test('fa/telegram: repeating the exact incident message gives the same grounded answer and no booking action', async t => {
  const row = ROWS[0];
  const r = await run(t, 'telegram', row, 'partial', 2);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.replies, [partialAnswer(row), partialAnswer(row)]);
  assert.deepEqual(r.stages, ['extraction', 'verification', 'extraction', 'verification']);
});

test('fa: published answer never claims that nothing is required', async t => {
  const r = await run(t, 'telegram', ROWS[0], 'partial');
  assert.doesNotMatch(r.replies[0], /نیازی نیست|لازم نیست|لازم نمی|الزامی نیست|چیز دیگری لازم/u);
  assert.match(r.replies[0], /۱۰ دقیقه/u);
  assert.match(r.replies[0], SOURCE_EXHAUSTIVE ? /نمی‌توانم تأیید کنم که آیا چیزی الزامی است یا نه\./u : /نمی‌توانم تأیید کنم چه الزاماتی/u);
  assert.doesNotMatch(r.replies[0], /«/u, 'no quoted question span');
});

// Context-free form of the incident (no introductory sentence). Before the fix the
// arrival-lead-time clause was not recognized as business information and the turn
// was routed to Booking ("Video Consultation ... which date?"). It now reaches the
// model planner (Knowledge), never a booking prompt or calendar action.
const CONTEXT_FREE = 'چند دقیقه قبل از وقت رزرو باید اونجا باشم؟ آیا لازم هست چیزی با خودم بیارم؟';
const spanPlanner: Planner = q => q.trim().split(/(?<=[?؟])\s+/u).map((span, i) => ({ subject: 'first visit', attribute: i ? 'items to bring' : 'arrival time',
  questionType: i ? 'requirement' : 'description', obligations: [{ description: span, questionType: i ? 'requirement' : 'description' }] }));
for (const channel of incidentChannels) test(`fa/${channel}: context-free incident question routes to Knowledge, not Booking`, async t => {
  const row = ROWS[0];
  const r = await run(t, channel, row, 'partial', 1, { question: CONTEXT_FREE, planner: spanPlanner });
  assert.deepEqual(r.errors, []);
  assert.equal(r.plannerCalls, 1);
  assert.deepEqual(r.stages, ['extraction', 'verification']);
  assert.doesNotMatch(r.replies[0], /قابل رزرو|برای چه تاریخی|رزرو کنید/u);
  assert.deepEqual(r.replies, [partialAnswer(row, 'آیا لازم هست چیزی با خودم بیارم؟')]);
});


// Model-planned forms (no introductory sentence, or a deictic "there" that needs
// reference resolution). A realistic planner paraphrases its labels; they are never
// echoed. The unresolved requirement gets fixed, fact-free copy instead.
const paraphrasePlanner: Planner = () => [
  { subject: 'first visit', attribute: 'recommended arrival time', questionType: 'description', obligations: [{ description: 'how early to arrive before the appointment', questionType: 'description' }] },
  { subject: 'first visit', attribute: 'items to bring', questionType: 'requirement', obligations: [{ description: 'whether anything must be brought', questionType: 'requirement' }] }];
const unconfirmedRequirement: Record<AcceptanceLanguage, string> = {
  en: 'I cannot confirm from the available information what, if anything, is required.',
  sv: 'Utifrån den tillgängliga informationen kan jag inte bekräfta om något krävs, och i så fall vad.',
  de: 'Anhand der verfügbaren Informationen kann ich nicht bestätigen, ob und was erforderlich ist.',
  es: 'Con la información disponible no puedo confirmar si se exige algo ni, en su caso, qué.',
  fa: 'بر اساس اطلاعات موجود نمی‌توانم تأیید کنم که آیا چیزی الزامی است یا نه.',
  ar: 'لا أستطيع أن أؤكد من المعلومات المتاحة ما إذا كان هناك أي شيء مطلوب.',
};
const THERE: Partial<Record<AcceptanceLanguage, string>> = {
  en: "I'm coming for the first time. How many minutes before my appointment should I be there, and do I need to bring anything with me?",
  sv: 'Jag kommer hit för första gången. Hur många minuter före min bokade tid ska jag vara där, och behöver jag ta med mig något?',
  es: 'Voy a ir por primera vez. ¿Cuántos minutos antes de mi cita debo estar allí y necesito llevar algo?',
  ar: 'سآتي لأول مرة. كم دقيقة قبل موعدي يجب أن أكون هناك، وهل أحتاج إلى إحضار أي شيء معي؟',
};
for (const row of ROWS) for (const channel of incidentChannels) {
  const forms = [['context-free', row.question.replace(/^[^.]+\.\s*/u, '')], ...(THERE[row.language] ? [['there', THERE[row.language]!]] : [])];
  for (const [form, question] of forms) test(`${row.language}/${channel}/${form}: model-planned compound question publishes verified facts with fixed requirement notice`, async t => {
    const r = await run(t, channel, row, 'partial', 1, { question, planner: paraphrasePlanner });
    assert.deepEqual(r.errors, []); assert.equal(r.plannerCalls, 1);
    assert.deepEqual(r.stages, ['extraction', 'verification']);
    assert.deepEqual(r.replies, [partialAnswer(row, null)]);
    assert.ok(!r.replies[0].includes('whether anything must be brought'), 'model-authored labels are never echoed');
  });
}

// The exception never asserts that nothing else is required, in any language/protocol.
const NOTHING_ELSE = /nothing else|no other|not required|no (?:further|additional)|inget annat|inga andra|krävs inte|nichts (?:anderes|weiter)|keine weiteren|nicht erforderlich|nada más|ningún otro|no se (?:exige|requiere)|چیز دیگری|لازم نیست|الزامی نیست|لا شيء آخر|غير مطلوب|لا يلزم/iu;
for (const row of ROWS) test(`${row.language}: no published partial claims that nothing else is required`, async t => {
  for (const scenario of ['partial', 'required_beside_gap'] as const) {
    const r = await run(t, 'telegram', row, scenario);
    assert.doesNotMatch(r.replies[0], NOTHING_ELSE);
    assert.ok(r.replies[0].includes(limitation(row, row.bring)), 'the requirement limitation is always rendered');
  }
});


// ---------------------------------------------------------------------------
// S0 / S1 / S2 (natural response integration, 2026-11-17). All offline, zero paid
// calls. Flags are read per turn, so each test sets and restores its own env.
function withEnv(t: TestContext, values: Record<string, string | undefined>) {
  const saved = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
}
const TRANSITION: Record<AcceptanceLanguage, string> = { en: 'On your other question:', sv: 'Om din andra fråga:', de: 'Zu Ihrer anderen Frage:',
  es: 'Sobre tu otra pregunta:', fa: 'دربارهٔ سؤال دیگرتان:', ar: 'بخصوص سؤالك الآخر:' };
const presented = (row: Row, extra: string[] = []) =>
  `${accepted(row).digit}\n\n${TRANSITION[row.language]} ${[accepted(row).confirmation, ...extra].join(' ')} ${limitation(row, row.bring)}`;

for (const row of ROWS) for (const channel of incidentChannels) {
  test(`S2 shadow/${row.language}/${channel}: customer text unchanged, one content-free record, zero extra model calls`, async t => {
    withEnv(t, { ODINLINK_KNOWLEDGE_PRESENTATION: 'shadow', ODINLINK_KNOWLEDGE_PRESENTATION_TENANTS: '3' });
    const r = await run(t, channel, row, 'partial');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.replies, [partialAnswer(row)]);
    assert.deepEqual(r.stages, ['extraction', 'verification']);
    assert.equal(r.presentation.length, 1);
    const [rec] = r.presentation;
    assert.deepEqual([rec.schema, rec.tier, rec.mode, rec.outcome, rec.reason, rec.modelCalls, rec.businessId, rec.channel],
      ['knowledge-presentation-v1', 'A', 'shadow', 'shadow_would_apply', 'APPLIED', 0, 3, channel]);
    const json = JSON.stringify(rec);
    for (const text of [accepted(row).digit, accepted(row).confirmation, row.question, row.bring]) assert.ok(!json.includes(text), 'record is content-free');
  });
  test(`S2 active/${row.language}/${channel}: facts regrouped per question, verified texts byte-identical`, async t => {
    withEnv(t, { ODINLINK_KNOWLEDGE_PRESENTATION: 'active', ODINLINK_KNOWLEDGE_PRESENTATION_TENANTS: '3' });
    const r = await run(t, channel, row, 'partial');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.replies, [presented(row)]);
    assert.deepEqual(r.stages, ['extraction', 'verification']);
    assert.deepEqual(r.presentation.map(x => [x.outcome, x.reason, x.modelCalls]), [['applied', 'APPLIED', 0]]);
  });
}
for (const row of ROWS) for (const channel of ['telegram', 'whatsapp'] as const) {
  test(`S2 active/${row.language}/${channel}: complete answer and verified conditional requirement`, async t => {
    withEnv(t, { ODINLINK_KNOWLEDGE_PRESENTATION: 'active', ODINLINK_KNOWLEDGE_PRESENTATION_TENANTS: '3' });
    const complete = await run(t, channel, row, 'complete');
    assert.deepEqual(complete.replies, [`${accepted(row).digit}\n\n${TRANSITION[row.language]} ${accepted(row).confirmation}`]);
    const required = await run(t, channel, row, 'required_beside_gap');
    assert.deepEqual(required.replies, [presented(row, [row.instructions])]);
  });
  test(`S2 active/${row.language}/${channel}: tenant not allowlisted -> canonical, no record`, async t => {
    withEnv(t, { ODINLINK_KNOWLEDGE_PRESENTATION: 'active', ODINLINK_KNOWLEDGE_PRESENTATION_TENANTS: '4' });
    const r = await run(t, channel, row, 'partial');
    assert.deepEqual(r.replies, [partialAnswer(row)]);
    assert.deepEqual(r.presentation, []);
  });
  for (const scenario of ['omitted', 'contradicted', 'negated_beside_gap', 'prohibited_beside_gap', 'condition_dropped', 'unsupported_beside_gap', 'unbound_citation'] as const)
    test(`S2 active/${row.language}/${channel}/${scenario}: unpublishable turns are never presented`, async t => {
      withEnv(t, { ODINLINK_KNOWLEDGE_PRESENTATION: 'active', ODINLINK_KNOWLEDGE_PRESENTATION_TENANTS: '3' });
      const r = await run(t, channel, row, scenario);
      assert.deepEqual(r.replies, [unavailable(row)]);
      assert.deepEqual(r.presentation, []);
    });
}

// S0: enabling the legacy natural flag never turns a valid answer into UNAVAILABLE.
for (const row of ROWS) for (const channel of incidentChannels)
  test(`S0/${row.language}/${channel}: legacy natural flag ON`, async t => {
    withEnv(t, { ODINLINK_GROUNDED_NATURAL_RESPONSES: 'true', ODINLINK_GROUNDED_NATURAL_SINGLE_PARTIAL: 'true' });
    const r = await run(t, channel, row, 'partial');
    if (SOURCE_EXHAUSTIVE) {
      assert.deepEqual(r.errors, []);
      assert.deepEqual(r.replies, [partialAnswer(row)], 'canonical verified answer preserved');
      assert.deepEqual(r.compatibility.map(c => [c.schema, c.outcome, c.reason, c.businessId, c.channel]),
        [['knowledge-natural-compatibility-v1', 'legacy_natural_bypassed', 'SOURCE_EXHAUSTIVE_PROTOCOL', 3, channel]]);
    } else {
      assert.deepEqual(r.compatibility, [], 'v2 keeps the existing natural path');
    }
  });

// S1: contextual, deterministic fallback with the customer's own short question.
const SHORT: Record<AcceptanceLanguage, string> = {
  fa: 'چند دقیقه قبل از نوبتم باید برسم؟', ar: 'كم دقيقة قبل موعدي يجب أن أصل؟', sv: 'Hur tidigt före min bokade tid ska jag komma?',
  en: 'How many minutes before my appointment should I arrive?', de: 'Wie früh vor meinem Termin sollte ich da sein?', es: '¿Con cuánta antelación a mi cita debo llegar?',
};
const singlePlanner: Planner = q => [{ subject: 'first visit', attribute: 'arrival time', questionType: 'description', obligations: [{ description: q.trim(), questionType: 'description' }] }];
for (const row of ROWS) for (const channel of incidentChannels) {
  test(`S1/${row.language}/${channel}: verification failure names the question; repeat gets the next step, no loop`, async t => {
    const r = await run(t, channel, row, 'no_units', 3, { question: SHORT[row.language], planner: singlePlanner });
    assert.deepEqual(r.errors, []);
    const first = contextualKnowledgeFallback({ language: row.language, question: SHORT[row.language], category: 'VERIFICATION' });
    const again = contextualKnowledgeFallback({ language: row.language, question: SHORT[row.language], category: 'VERIFICATION', previousAssistantReply: first.text });
    assert.equal(first.quoted, true); assert.equal(again.repeated, true);
    assert.deepEqual(r.replies, [first.text, again.text, again.text]);
    assert.notEqual(first.text, unavailable(row));
  });
  test(`S1/${row.language}/${channel}: timeout is reported as a timeout, never as missing information`, async t => {
    const r = await run(t, channel, row, 'extraction_timeout', 1, { question: SHORT[row.language], planner: singlePlanner });
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.replies, [contextualKnowledgeFallback({ language: row.language, question: SHORT[row.language], category: 'TIMEOUT' }).text]);
  });
}


// ---------------------------------------------------------------------------
// Tier B natural composer (SHADOW ONLY, 2026-11-17). Provider calls are
// deterministic mocks; the validator mock is rule-based (digits kept, no
// strengthened modality), never an automatic approval. Nothing is a genuine
// model result.
import { NATURAL_FLAGS } from './grounded-knowledge-composition';
import { resetNaturalComposerBounds } from './natural-composer-shadow';
import type { NaturalComposerBudget } from './natural-composer-budget';
import { recordingNaturalBudget, type BudgetLogEntry } from '../../tests/helpers/natural-composer-test-budget';
const settle = async (out: Outcome, n: number) => { for (let i = 0; i < 200 && out.composer.length < n; i++) await new Promise(r => setTimeout(r, 5)); };
const REPHRASED_CONFIRMATION: Record<AcceptanceLanguage, string> = {
  en: 'Bringing your booking confirmation, on your phone or printed, is a good idea.',
  sv: 'Ta gärna med bokningsbekräftelsen, i mobilen eller utskriven.',
  de: 'Am besten bringen Sie Ihre Buchungsbestätigung mit, digital oder ausgedruckt.',
  es: 'Conviene llevar la confirmación de la reserva, en el móvil o en papel.',
  fa: 'بهتر است تأییدیه رزرو را به‌صورت دیجیتال یا کاغذی همراه داشته باشید.',
  ar: 'من الأفضل إحضار تأكيد الحجز، رقميًا أو ورقيًا.',
};
const MANDATORY_CONFIRMATION: Record<AcceptanceLanguage, string> = {
  en: 'You must bring your booking confirmation.', sv: 'Du måste ta med bokningsbekräftelsen.', de: 'Sie müssen Ihre Buchungsbestätigung mitbringen.',
  es: 'Debe llevar la confirmación de la reserva.', fa: 'باید تأییدیه رزرو را همراه داشته باشید.', ar: 'يجب عليك إحضار تأكيد الحجز.',
};
function composerMock(row: Row, variant: 'faithful' | 'mandatory' | 'quantity' | 'tool' | 'malformed' | 'timeout' | 'reject'): ComposerMock {
  return async (request) => {
    const data = JSON.parse(request.messages[0].content);
    if (request.structuredOutput.name === 'odinlink_tierb_composer_v1') {
      if (variant === 'tool') return { text: '{}', functionCalls: [{ id: 'x', function: { name: 'book_appointment', arguments: '{}' } }] };
      if (variant === 'malformed') return { text: 'Sure! Here is a reply.', functionCalls: [] };
      if (variant === 'timeout') throw Object.assign(new Error('deadline'), { name: 'TimeoutError' });
      const [arrival, ...rest] = data.units;
      const blocks: any[] = [{ kind: 'fact', text: variant === 'quantity' ? accepted(row).relative.replace(/10|۱۰/u, '15') : accepted(row).relative, proposedUnitOrdinals: [arrival.ordinal], obligationIds: [] }];
      for (const u of rest) blocks.push({ kind: 'fact', text: u.text === accepted(row).confirmation
        ? (variant === 'mandatory' ? MANDATORY_CONFIRMATION : REPHRASED_CONFIRMATION)[row.language] : u.text, proposedUnitOrdinals: [u.ordinal], obligationIds: [] });
      for (const n of data.notices) blocks.push({ kind: 'uncertainty', text: n.text, proposedUnitOrdinals: [], obligationIds: n.obligationIds });
      return { text: JSON.stringify({ blocks }), functionCalls: [], usage: { inputTokens: 900, outputTokens: 250 } };
    }
    const { proposal, contract } = data, pass = variant !== 'reject';
    return { text: JSON.stringify({ contractHash: data.contractHash, proposalHash: data.proposalHash,
      blocks: proposal.blocks.map((b: any) => ({ blockId: b.id, relation: pass ? 'ENTAILED' : 'UNKNOWN', noUnsupportedFacts: pass, meaningPreserved: pass, uncertaintyAccurate: true })),
      unitCoverage: contract.units.map((u: any) => ({ unitId: u.id, blockIds: proposal.blocks.filter((b: any) => b.unitIds.includes(u.id)).map((b: any) => b.id), complete: true })),
      obligationCoverage: contract.outcomes.flatMap((o: any) => o.obligations.filter((d: any) => d.status === 'UNRESOLVED')).map((d: any) => ({ obligationId: d.obligationId,
        blockIds: proposal.blocks.filter((b: any) => b.obligationIds.includes(d.obligationId)).map((b: any) => b.id), accurate: true })),
      flags: Object.fromEntries(NATURAL_FLAGS.map(f => [f, pass])) }), functionCalls: [], usage: { inputTokens: 1400, outputTokens: 300 } };
  };
}
const TIER_B_KEYS = ['ODINLINK_KNOWLEDGE_NATURAL_COMPOSER', 'ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_TENANTS', 'ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_KILL'];
const tierB = (t: TestContext, tenants = '3', extra: Record<string, string | undefined> = {}) => {
  resetNaturalComposerBounds();
  withEnv(t, { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'shadow', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_TENANTS: tenants, ...extra });
};

for (const row of ROWS) for (const channel of incidentChannels) {
  test(`Tier B/${row.language}/${channel}: shadow validates a natural rephrasing; customer gets the canonical answer first and unchanged`, async t => {
    tierB(t);
    const r = await run(t, channel, row, 'partial', 1, { composer: composerMock(row, 'faithful') });
    await settle(r, 1);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.replies, [partialAnswer(row)], 'canonical customer reply unchanged');
    assert.equal(r.repliesAtFirstComposerCall, 1, 'the composer runs only after the reply was sent');
    assert.deepEqual(r.stages, ['extraction', 'verification'], 'no extra Knowledge provider stages');
    assert.deepEqual(r.composer.map(x => [x.schema, x.mode, x.publication, x.outcome, x.reason, x.modelCalls, x.model, x.businessId, x.channel]),
      [['tierb-natural-composer-v1', 'shadow', 'never_published', 'validated', 'VALIDATED', 2, 'gpt-6.1-sol', 3, channel]]);
    assert.deepEqual(r.composerCalls.map(c => [c.model, c.routingStage, c.maxOutputTokens, c.tools.length, !!c.naturalComposerAdmission]),
      [['gpt-6.1-sol', 'knowledge_natural_composition', 2000, 0, true], ['gpt-5.6-luna', 'knowledge_natural_validation', 1200, 0, true]]);
    assert.deepEqual(r.budgetLog.map(e => e.op), ['reserve', 'settle', 'reserve', 'settle'], 'reserved before each dispatch, settled after');
    assert.deepEqual([r.composer[0].reservations, r.composer[0].unknownRetainedNanoUsd, r.composer[0].validatorModel], [2, 0, 'gpt-5.6-luna']);
    // Composer: verified meanings only (no evidence, quotes, source IDs or other business data).
    const composerSent = JSON.stringify(r.composerCalls.filter(c => c.structuredOutput.name === 'odinlink_tierb_composer_v1').map(c => JSON.parse(c.messages[0].content)));
    for (const forbidden of ['Kunder som besöker', 'evidenceRefs', 'sourceId', 'AdMotion', 'exactQuote']) assert.ok(!composerSent.includes(forbidden), forbidden);
    // Validator: the existing same-tenant natural contract, with exact quotations stripped.
    const validatorSent = JSON.stringify(r.composerCalls.filter(c => c.structuredOutput.name === 'odinlink_natural_validation_v1').map(c => JSON.parse(c.messages[0].content)));
    assert.ok(!validatorSent.includes('exactQuote') && JSON.parse(validatorSent).every((d: any) => d.contract.scope.businessId === 3));
    const record = JSON.stringify(r.composer);
    for (const text of [accepted(row).digit, accepted(row).confirmation, row.question]) assert.ok(!record.includes(text), 'record is content-free');
  });
}
for (const row of ROWS) for (const channel of ['telegram', 'whatsapp'] as const) {
  for (const [variant, outcome, reason] of [['mandatory', 'rejected', 'MODALITY_ESCALATION'], ['quantity', 'rejected', 'QUANTITY_CHANGED'],
    ['tool', 'error', 'TOOL_OUTPUT'], ['malformed', 'rejected', 'MALFORMED_PROPOSAL'], ['timeout', 'error', 'TIMEOUT'], ['reject', 'rejected', 'NATURAL_SEMANTIC_REJECTION']] as const)
    test(`Tier B/${row.language}/${channel}/${variant}: recorded as ${reason}; canonical reply unchanged`, async t => {
      tierB(t);
      const r = await run(t, channel, row, 'partial', 1, { composer: composerMock(row, variant) });
      await settle(r, 1);
      assert.deepEqual(r.replies, [partialAnswer(row)]);
      assert.deepEqual(r.composer.map(x => [x.outcome, x.reason]), [[outcome, reason]]);
      // Timeout and a tool reply without usage both keep the full reservation as unknown exposure.
      if (variant === 'timeout' || variant === 'tool') assert.deepEqual(r.budgetLog.map(e => [e.op, e.reason]),
        [['reserve', undefined], ['unknown', variant === 'timeout' ? 'DISPATCH_OUTCOME_UNKNOWN' : 'USAGE_MISSING']]);
    });
  test(`Tier B/${row.language}/${channel}: complete answer validated; zero verified facts and fail-closed turns never reach the composer`, async t => {
    tierB(t);
    const complete = await run(t, channel, row, 'complete', 1, { composer: composerMock(row, 'faithful') });
    await settle(complete, 1);
    assert.deepEqual(complete.composer.map(x => [x.outcome, x.notices]), [['validated', 0]]);
    for (const scenario of ['no_units', 'omitted', 'contradicted', 'negated_beside_gap', 'unbound_citation'] as const) {
      const r = await run(t, channel, row, scenario, 1, { composer: composerMock(row, 'faithful'), ...(scenario === 'no_units' ? { question: SHORT[row.language], planner: singlePlanner } : {}) });
      await new Promise(res => setTimeout(res, 30));
      assert.deepEqual([r.composer, r.composerCalls.length], [[], 0], scenario);
    }
  });
  test(`Tier B/${row.language}/${channel}: OFF by default, kill switch, non-allowlisted tenant -> no calls, no records`, async t => {
    withEnv(t, Object.fromEntries(TIER_B_KEYS.map(k => [k, undefined])));  // single restore after the loop
    for (const env of [{}, { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'active', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_TENANTS: '3' },
      { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'shadow', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_TENANTS: '3', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_KILL: 'true' },
      { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'shadow', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_TENANTS: '4' }]) {
      resetNaturalComposerBounds();
      for (const k of TIER_B_KEYS) delete process.env[k];
      Object.assign(process.env, env);
      const r = await run(t, channel, row, 'partial', 1, { composer: composerMock(row, 'faithful') });
      await new Promise(res => setTimeout(res, 30));
      assert.deepEqual([r.replies, r.composer, r.composerCalls.length], [[partialAnswer(row)], [], 0], JSON.stringify(env));
    }
  });
}
test('Tier B/fa/telegram: multi-turn continuity uses only the previous customer message; one shadow per turn', async t => {
  tierB(t);
  const row = ROWS[0];
  const r = await run(t, 'telegram', row, 'partial', 2, { question: [row.question, row.complete], composer: composerMock(row, 'faithful') });
  await settle(r, 2);
  assert.equal(r.replies.length, 2);
  assert.deepEqual(r.composer.map(x => [x.outcome, x.contextTurns]), [['validated', 0], ['validated', 1]]);
  const second = JSON.parse(r.composerCalls[2].messages[0].content);
  assert.equal(second.previousCustomerMessage, row.question);
  // The first reply's limitation notice exists only in the previous ASSISTANT message
  // (the second turn is a complete answer with no notices), so it must not appear.
  assert.ok(!JSON.stringify(second).includes(limitation(row, row.bring)), 'previous assistant text is never forwarded as context');
  assert.deepEqual(second.notices, []);
});
test('Tier B/fa/telegram: Tier A active and Tier B shadow are independent; Tier B never alters the presented text', async t => {
  tierB(t, '3', { ODINLINK_KNOWLEDGE_PRESENTATION: 'active', ODINLINK_KNOWLEDGE_PRESENTATION_TENANTS: '3' });
  const row = ROWS[0];
  const r = await run(t, 'telegram', row, 'partial', 1, { composer: composerMock(row, 'faithful') });
  await settle(r, 1);
  assert.deepEqual(r.replies, [presented(row)]);
  assert.deepEqual(r.composer.map(x => x.outcome), ['validated']);
});

// Tier B financial admission end to end (offline ledger mocks only).
const TIER_B_MODEL_KEYS = ['ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_MODEL', 'ODINLINK_KNOWLEDGE_NATURAL_VALIDATOR_MODEL', 'ODINLINK_KNOWLEDGE_NATURAL_VALIDATOR_ALLOW_SAME_MODEL'];
/** One restore per test (registered once), then direct per-iteration env: no cross-test leakage. */
const tierBScope = (t: TestContext) => withEnv(t, Object.fromEntries([...TIER_B_KEYS, ...TIER_B_MODEL_KEYS].map(k => [k, undefined])));
const tierBSet = (extra: Record<string, string> = {}) => {
  resetNaturalComposerBounds();
  for (const k of [...TIER_B_KEYS, ...TIER_B_MODEL_KEYS]) delete process.env[k];
  Object.assign(process.env, { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'shadow', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_TENANTS: '3', ...extra });
};
for (const row of ROWS) for (const channel of incidentChannels) {
  test(`Tier B/${row.language}/${channel}: no ledger, denial or exhausted budget -> zero model calls; canonical reply unchanged`, async t => {
    tierBScope(t);
    for (const [name, budget, reason] of [
      ['no ledger', () => undefined, 'LEDGER_UNAVAILABLE'],
      ['denied', (log: BudgetLogEntry[]) => recordingNaturalBudget(log, { deny: () => true }), 'BUDGET_DENIED'],
      ['exhausted', (log: BudgetLogEntry[]) => recordingNaturalBudget(log, { historicalNanoUsd: 3_999_000_000 }), 'BUDGET_DENIED'],
    ] as const) {
      tierBSet();
      const r = await run(t, channel, row, 'partial', 1, { composer: composerMock(row, 'faithful'), budget });
      await settle(r, 1);
      assert.deepEqual([r.replies, r.composer.map(x => [x.outcome, x.reason, x.modelCalls]), r.composerCalls.length],
        [[partialAnswer(row)], [['skipped', reason, 0]], 0], name);
    }
  });
}
for (const row of ROWS) {
  test(`Tier B/${row.language}/telegram: explicit Luna composer validated by Sol; unknown model fails closed with zero calls`, async t => {
    tierBScope(t);
    tierBSet({ ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_MODEL: 'gpt-5.6-luna' });
    const luna = await run(t, 'telegram', row, 'partial', 1, { composer: composerMock(row, 'faithful') });
    await settle(luna, 1);
    assert.deepEqual(luna.composerCalls.map(c => c.model), ['gpt-5.6-luna', 'gpt-6.1-sol']);
    assert.deepEqual(luna.composer.map(x => [x.outcome, x.model, x.validatorModel]), [['validated', 'gpt-5.6-luna', 'gpt-6.1-sol']]);
    for (const extra of [{ ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_MODEL: 'gpt-5.6-terra' }, { ODINLINK_KNOWLEDGE_NATURAL_VALIDATOR_MODEL: 'gpt-6.1-sol', ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_MODEL: 'gpt-6.1-sol' }]) {
      tierBSet(extra);
      const r = await run(t, 'telegram', row, 'partial', 1, { composer: composerMock(row, 'faithful') });
      await settle(r, 1);
      assert.deepEqual([r.replies, r.composer.map(x => [x.outcome, x.reason]), r.composerCalls.length, r.budgetLog],
        [[partialAnswer(row)], [['skipped', extra.ODINLINK_KNOWLEDGE_NATURAL_COMPOSER_MODEL === 'gpt-5.6-terra' ? 'MODEL_NOT_APPROVED' : 'VALIDATOR_NOT_INDEPENDENT']], 0, []]);
    }
  });
}

for (const row of ROWS) for (const channel of incidentChannels)
  test('durable partial publication ' + channel + '/' + row.language + ' preserves uncertainty through Tier B', async t => {
    tierB(t, '3', { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'active' });
    const variant = { durable: {}, composer: composerMock(row, 'faithful') };
    const partial = await run(t, channel, row, 'partial', 1, variant);
    assert.deepEqual(partial.errors, []);
    assert.equal(partial.task?.result?.completeRequiredFacts, false);
    assert.equal(partial.task?.result?.protocol, 'evidence-first-partial-v1');
    assert.equal(partial.task?.modelAttempts, 4);
    assert.equal(partial.composer[0]?.publication, 'published_validated');
    assert.ok(partial.replies[0]?.includes(limitation(row, row.bring)));
    assert.ok(partial.replies[0]?.includes(REPHRASED_CONFIRMATION[row.language]));
    assert.deepEqual(partial.budgetLog.map(x => x.op), ['reserve', 'settle', 'reserve', 'settle']);
  });

test('a worker that takes over after an uncertain paid attempt never repeats it, in any language or channel', async t => {
  tierB(t, '3', { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'active' });
  for (const row of ROWS) for (const channel of incidentChannels) for (const priorAttempts of [1, 2]) {
    const r = await run(t, channel, row, 'partial', 1, { durable: { priorAttempts } });
    assert.deepEqual([r.errors, r.stages, r.composer, r.budgetLog], [[], [], [], []], `${channel}/${row.language}`);
    assert.equal(r.task?.modelAttempts, priorAttempts, 'no further paid attempt');
    assert.deepEqual(r.task?.result, safeUnavailableKnowledge(row.language));
    assert.deepEqual(r.replies, [safeUnavailableKnowledge(row.language).text]);
  }
});

test('durable pre-verification financial denial publishes the fixed unavailable result', async t => {
  const row = ROWS.find(r => r.language === 'en')!;
  const r = await run(t, 'telegram', row, 'partial', 1, { durable: { money: 'deny' } });
  assert.deepEqual(r.stages, []);
  assert.equal(r.task?.modelAttempts, 1);
  assert.deepEqual(r.task?.result, safeUnavailableKnowledge('en'));
  assert.deepEqual(r.replies, [safeUnavailableKnowledge('en').text]);
});

test('durable validator settlement failure retains unknown exposure and publishes canonical partial', async t => {
  const row = ROWS.find(r => r.language === 'en')!;
  tierB(t, '3', { ODINLINK_KNOWLEDGE_NATURAL_COMPOSER: 'active' });
  const r = await run(t, 'telegram', row, 'partial', 1, {
    durable: {}, composer: composerMock(row, 'faithful'),
    budget: log => {
      const ledger = recordingNaturalBudget(log);
      return { ...ledger, async settle(id, quote, actual) {
        if (quote.role === 'validator') throw new Error('synthetic ambiguous settlement');
        return ledger.settle(id, quote, actual);
      }};
    },
  });
  assert.deepEqual(r.replies, [partialAnswer(row)]);
  assert.equal(r.composer[0]?.reason, 'SETTLEMENT_UNKNOWN');
  assert.equal(r.task?.modelAttempts, 4);
  assert.deepEqual(r.budgetLog.map(x => x.op), ['reserve', 'settle', 'reserve', 'unknown']);
});
