/** Brain V2 Phase 2, Work Package C: the configured-service numerical applicability adapter on the REAL verified answer path
 * (buildEvidenceFirstAnswer: extraction -> parse -> independent verification -> source-exhaustive coverage -> manifest).
 * SCRIPTED provider stand-ins only: the extraction and verification outputs below are authored test data, not genuine model output, and no
 * provider, network, database or messaging is used. Genuine multilingual validation remains a separate, unperformed step. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEvidenceFirstAnswer, InformationBudget, parseRequestedFacets, type Evidence } from './business-information-answer-plan';
import { runAccuracyFirstNative, nativeKnowledgeTiming } from './knowledge-timing-policy';
import { configuredServiceEvidence } from './configured-service-evidence';
import { knowledgeSchemaOptionsFromWire, knowledgeStructuredOutput } from './knowledge-answer-protocol';
import type { PremiseProposal } from './grounded-reasoning';

const CUT = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const catalog = (name: string, minutes: number) => [{ id: CUT, name, price: 350, currency: 'SEK', durationMinutes: minutes, active: true },
  { id: '6fa459ea-ee8a-4ca4-894e-db77e160355e', name: 'Color Treatment', price: 900, currency: 'SEK', durationMinutes: 90, active: true }];
const premise = (quote: string, amount: number, unit: 'minute' | 'hour' = 'minute'): PremiseProposal =>
  ({ quote, role: 'available_time', amount, unit, comparison: 'fits_within', certainty: 'stated' });

type Lang = 'en' | 'sv' | 'de' | 'es' | 'fa' | 'ar';
const Q: Record<Lang, { q: string; quote: string }> = {
  en: { q: 'I only have 30 minutes. Is a Classic Cut enough time?', quote: '30 minutes' },
  sv: { q: 'Jag har bara 30 minuter. Hinner jag med en Classic Cut?', quote: '30 minuter' },
  de: { q: 'Ich habe nur 30 Minuten. Reicht die Zeit für einen Classic Cut?', quote: '30 Minuten' },
  es: { q: 'Solo tengo 30 minutos. ¿Me da tiempo para un Classic Cut?', quote: '30 minutos' },
  fa: { q: 'من فقط ۳۰ دقیقه وقت دارم. آیا برای Classic Cut کافی است؟', quote: '۳۰ دقیقه' },
  ar: { q: 'لدي ٣٠ دقيقة فقط. هل يكفي ذلك لـ Classic Cut؟', quote: '٣٠ دقيقة' },
};
/** Scripted, natural conclusion sentences (what a compliant extractor is instructed to write). */
const SAY: Record<Lang, { fact: (n: string, m: number) => string; WITHIN: (n: string, m: number, a: number) => string;
  EQUAL: (n: string, m: number, a: number) => string; EXCEEDS: (n: string, m: number, a: number) => string }> = {
  en: { fact: (n, m) => `The ${n} takes ${m} minutes.`, WITHIN: (n, m, a) => `Yes, the ${n} takes ${m} minutes, so it fits within your ${a} minutes.`,
    EQUAL: (n, m, a) => `The ${n} takes ${m} minutes, exactly the ${a} minutes you have, with no time to spare.`,
    EXCEEDS: (n, m, a) => `No, the ${n} takes ${m} minutes, which is longer than your ${a} minutes.` },
  sv: { fact: (n, m) => `${n} tar ${m} minuter.`, WITHIN: (n, m, a) => `Ja, ${n} tar ${m} minuter och ryms inom dina ${a} minuter.`,
    EQUAL: (n, m, a) => `${n} tar ${m} minuter, alltså exakt dina ${a} minuter utan marginal.`,
    EXCEEDS: (n, m, a) => `Nej, ${n} tar ${m} minuter, vilket är längre än dina ${a} minuter.` },
  de: { fact: (n, m) => `Der ${n} dauert ${m} Minuten.`, WITHIN: (n, m, a) => `Ja, der ${n} dauert ${m} Minuten und passt in Ihre ${a} Minuten.`,
    EQUAL: (n, m, a) => `Der ${n} dauert ${m} Minuten, also genau Ihre ${a} Minuten ohne Puffer.`,
    EXCEEDS: (n, m, a) => `Nein, der ${n} dauert ${m} Minuten und damit länger als Ihre ${a} Minuten.` },
  es: { fact: (n, m) => `El ${n} dura ${m} minutos.`, WITHIN: (n, m, a) => `Sí, el ${n} dura ${m} minutos, así que cabe en sus ${a} minutos.`,
    EQUAL: (n, m, a) => `El ${n} dura ${m} minutos, exactamente sus ${a} minutos, sin margen.`,
    EXCEEDS: (n, m, a) => `No, el ${n} dura ${m} minutos, más que sus ${a} minutos.` },
  fa: { fact: (n, m) => `${n} ${m} دقیقه طول می‌کشد.`, WITHIN: (n, m, a) => `بله، ${n} ${m} دقیقه طول می‌کشد و در ${a} دقیقه شما جا می‌شود.`,
    EQUAL: (n, m, a) => `${n} ${m} دقیقه طول می‌کشد، یعنی دقیقاً ${a} دقیقه شما و بدون وقت اضافه.`,
    EXCEEDS: (n, m, a) => `خیر، ${n} ${m} دقیقه طول می‌کشد که بیشتر از ${a} دقیقه شماست.` },
  ar: { fact: (n, m) => `تستغرق خدمة ${n} ${m} دقيقة.`, WITHIN: (n, m, a) => `نعم، تستغرق خدمة ${n} ${m} دقيقة، لذا تتسع لها ${a} دقيقة لديك.`,
    EQUAL: (n, m, a) => `تستغرق خدمة ${n} ${m} دقيقة، أي ${a} دقيقة لديك تماماً دون وقت إضافي.`,
    EXCEEDS: (n, m, a) => `لا، تستغرق خدمة ${n} ${m} دقيقة، وهذا أطول من ${a} دقيقة لديك.` },
};

const UNIT_WORD: Record<Lang, string> = { en: 'minutes', sv: 'minuter', de: 'Minuten', es: 'minutos', fa: 'دقیقه', ar: 'دقيقة' };
type Options = {
  language?: Lang; question?: string; service?: string; minutes?: number; premise?: unknown; grounded?: boolean; readback?: number | null;
  /** Mutate the scripted extraction (units) or verifier output to model a fault. */
  extract?: (units: any[], data: any) => any[]; verify?: (out: any, data: any) => void;
  fresh?: (call: number, evidence: Evidence[]) => Evidence[];
};
async function run(t: any, o: Options = {}) {
  for (const n of ['log', 'info', 'warn']) t.mock.method(console, n, () => {});
  const saved = process.env.ODINLINK_KNOWLEDGE_MODEL_PROFILE; process.env.ODINLINK_KNOWLEDGE_MODEL_PROFILE = 'off';
  t.after(() => { if (saved === undefined) delete process.env.ODINLINK_KNOWLEDGE_MODEL_PROFILE; else process.env.ODINLINK_KNOWLEDGE_MODEL_PROFILE = saved; });
  const language = o.language ?? 'en', service = o.service ?? 'Classic Cut', minutes = o.minutes ?? 15;
  const question = o.question ?? Q[language].q;
  const evidence = [configuredServiceEvidence(3, catalog(service, minutes))!];
  const facets = parseRequestedFacets([{ subject: service, attribute: 'duration fit', questionType: 'description' }]).facets;
  const calls: { stage: string; instruction: string; data: any; schema: any; bytes: number }[] = [], events: any[] = [];
  let manifest: any, freshCalls = 0;
  await runAccuracyFirstNative(async () => {
    manifest = await buildEvidenceFirstAnswer({ businessId: 3, question, language, facets, evidence, foreground: true, extractionProtocol: 'v2',
      verificationProtocol: 'source-exhaustive-v2', authoritativeEvidence: JSON.stringify({ business_system_prompt: 'UNCITABLE-SYSTEM-PROMPT',
        structured_business_config: { services: catalog(service, minutes) }, verified_booking_state: null }), businessTone: {}, history: [],
      budget: new InformationBudget(undefined, nativeKnowledgeTiming()), current: async () => true,
      revalidateEvidence: async () => o.fresh ? o.fresh(++freshCalls, evidence) : evidence,
      ...(o.grounded === false ? {} : { groundedApplicability: { serviceName: service, premise: o.premise ?? premise(Q[language].quote, 30) } }),
      diagnostic: e => events.push(e),
      generate: async (stage, instruction, data: any) => {
        // The provider adapter and the spend policy both derive the schema from this exact wire data.
        const schema = knowledgeStructuredOutput(stage === 'verification' ? 'verification' : 'extraction', false,
          stage === 'verification' ? undefined : facets.map(f => f.id), 6, 'source-exhaustive-v2', 'v2', undefined,
          stage === 'verification' ? data.evidence.map((e: any) => e.id) : undefined, knowledgeSchemaOptionsFromWire(stage, data));
        calls.push({ stage, instruction, data, schema, bytes: Buffer.byteLength(JSON.stringify(data)) + Buffer.byteLength(instruction) });
        if (stage === 'extraction') {
          // The citable quote of the service's configured entry (identical to the frame's fact provenance when a frame exists).
          const quote = JSON.stringify(JSON.parse(evidence[0].text).services.find((s: any) => s.name === service));
          if (data.groundedReasoning) assert.equal(data.groundedReasoning.facts[0].exactQuote, quote);
          const c = data.groundedReasoning?.conclusions[0];
          // Role-bound quantities (grounded schema only): every number the conclusion text states, with its role and exact surface.
          const quantities = (conclusionIds?: string[]) => !data.groundedReasoning ? {} : { quantities: conclusionIds?.length && c ? [
            { role: 'service_duration', amount: c.serviceMinutes, unit: 'minute', surface: `${c.serviceMinutes} ${UNIT_WORD[language]}` },
            { role: 'available_time', amount: c.availableMinutes, unit: 'minute', surface: `${c.availableMinutes} ${UNIT_WORD[language]}` }] : [] };
          const unit = (text: string, conclusionIds?: string[]) => ({ facetIds: [facets[0].id], subject: service, predicate: 'configured duration',
            value: `${minutes} minutes`, modality: 'descriptive', negation: false, scope: 'configured service only', qualifiers: [], language, text,
            evidenceRefs: [{ evidenceId: 'configured-services', exactQuote: quote }], ...(conclusionIds ? { conclusionIds } : {}), ...quantities(conclusionIds) });
          let units: any[] = [unit(SAY[language].fact(service, minutes), [])];
          if (c) units.unshift(unit(SAY[language][c.relation as 'WITHIN'](service, c.serviceMinutes, c.availableMinutes), [c.id]));
          if (o.extract) units = o.extract(units, data);
          return { text: JSON.stringify({ oversized: false, units }) };
        }
        const ids = data.units.map((u: any) => u.id);
        const out: any = {
          decisions: data.units.map((u: any) => ({ unitId: u.id, facetIds: u.facetIds, relation: 'ENTAILED', meaningPreserved: true, modalityPreserved: true,
            qualifiersPreserved: true, relevant: true, languageCorrect: true, negativeAbsence: false, explicitAbsenceEvidence: false })),
          coverage: data.facets.map((f: any) => ({ facetId: f.id, requestAligned: true, materialFactsComplete: true, incompletenessReason: 'NONE',
            materialUnitIds: ids, obligations: f.obligations.map((ob: any) => ({ obligationId: ob.id, status: 'COVERED', unitIds: ids })) })),
          sourceCoverage: { protocol: 'source-exhaustive-v2', requestAligned: true, availableMaterialFactsComplete: true, conditionsPreserved: true,
            conflictsAbsent: true, evidenceIdsReviewed: data.evidence.map((e: any) => e.id), acceptedUnitIdsReviewed: ids,
            obligations: data.facets.flatMap((f: any) => f.obligations.map((ob: any) => ({ facetId: f.id, obligationId: ob.id, state: 'COMPLETE' }))) },
        };
        if (data.groundedReasoning) out.groundedChecks = data.groundedReasoning.conclusions.map((c: any) => ({ conclusionId: c.id,
          unitId: data.units.find((u: any) => u.conclusionIds?.includes(c.id))?.id ?? 'u1',
          premiseReadingCorrect: true, comparisonMatchesQuestion: true, conclusionFaithful: true, limitationsRespected: true,
          ...(o.readback !== undefined ? { independentlyReadMinutes: o.readback } : {}) }));
        o.verify?.(out, data);
        return { text: JSON.stringify(out) };
      } } as any);
  }, async () => assert.fail('unexpected native timeout'));
  const grounded = events.filter(e => e.grounded);
  return { manifest, calls, events, grounded, stages: calls.map(c => c.stage) };
}
const published = (m: any) => m.units.length > 0 && !m.fallbackReason;

test('six languages x Examples A/B/C: one verified conclusion leads a direct, natural, published answer', async t => {
  for (const language of Object.keys(Q) as Lang[]) {
    for (const [minutes, relation] of [[15, 'WITHIN'], [60, 'EXCEEDS'], [30, 'EQUAL']] as const) {
      const r = await run(t, { language, minutes });
      assert.ok(published(r.manifest), `${language}/${minutes}: ${r.manifest.fallbackReason}`);
      const [first] = r.manifest.units;
      assert.deepEqual(first.conclusionIds, ['c1'], `${language}/${minutes}`);
      assert.equal(first.text, SAY[language][relation]('Classic Cut', minutes, 30));
      assert.ok(r.manifest.text.startsWith(first.text), 'the conclusion answers first');
      assert.equal(r.manifest.units.length, 2, 'the atomic configured fact is still verified and published');
      assert.deepEqual(r.stages, ['extraction', 'verification'], 'no new paid stage, no retry');
      assert.ok(r.grounded.some(e => e.grounded.relation === relation && e.grounded.obligation === 'applicability'));
      assert.ok(r.events.some(e => e.reason === 'SOURCE_COVERAGE_ACCEPTED'));
    }
  }
});

test('the frame rides on the existing extraction and verification calls; schemas bind it; no uncitable context becomes citable', async t => {
  const r = await run(t, { language: 'sv' });
  const [extraction, verification] = r.calls;
  assert.match(extraction.instruction, /GROUNDED REASONING grounded-reasoning-v1/);
  assert.match(verification.instruction, /GROUNDED REASONING grounded-reasoning-v1/);
  assert.match(verification.instruction, /evidence-integrity-v1/);
  assert.equal(verification.data.evidenceContract, 'evidence-integrity-v1');
  assert.deepEqual(extraction.data.groundedReasoning, verification.data.groundedReasoning);
  assert.ok(extraction.schema.schema.properties.units.items.required.includes('conclusionIds'));
  assert.ok(verification.schema.schema.required.includes('groundedChecks'));
  const wire = JSON.stringify(verification.data.groundedReasoning);
  assert.ok(!wire.includes('UNCITABLE-SYSTEM-PROMPT') && !wire.includes('Color Treatment'));
  assert.deepEqual(verification.data.units[0].conclusionIds, ['c1']);
  assert.equal(verification.data.units[0].evidenceRefs[0].evidenceId, 'configured-services');
});

test('verifier independence: each of the four grounded checks, a missing row, a duplicate row or a wrong unit binding rejects the conclusion', async t => {
  const faults: Record<string, (out: any) => void> = {
    premiseReadingCorrect: o => { o.groundedChecks[0].premiseReadingCorrect = false; },
    comparisonMatchesQuestion: o => { o.groundedChecks[0].comparisonMatchesQuestion = false; },
    conclusionFaithful: o => { o.groundedChecks[0].conclusionFaithful = false; },
    limitationsRespected: o => { o.groundedChecks[0].limitationsRespected = false; },
    missingRow: o => { o.groundedChecks = []; },
    duplicateRow: o => { o.groundedChecks.push({ ...o.groundedChecks[0] }); },
    wrongUnit: o => { o.groundedChecks[0].unitId = 'u2'; },
    nonBoolean: o => { o.groundedChecks[0].conclusionFaithful = 'yes'; },
    absent: o => { delete o.groundedChecks; },
    notEntailed: o => { o.decisions[0].relation = 'UNKNOWN'; },
  };
  for (const [name, fault] of Object.entries(faults)) {
    const r = await run(t, { language: 'de', verify: fault });
    assert.ok(!published(r.manifest), name);
    assert.equal(r.manifest.fallbackReason, 'INVALID_COVERAGE', name);
    if (name !== 'notEntailed') assert.ok(r.events.some(e => e.stage === 'verification' && e.reason === 'GROUNDED_CONCLUSION_REJECTED'), name);
    assert.deepEqual(r.stages, ['extraction', 'verification'], `${name}: no automatic retry`);
  }
});

test('coverage integrity: the typed obligation needs a verified conclusion bound to it; the fact alone never satisfies it', async t => {
  // The retest shape: only the factual unit, and the verifier records the missing comparison as a DERIVED_CONCLUSION omission.
  const derived = await run(t, { language: 'fa', extract: units => units.slice(1), verify: (o, data) => {
    o.sourceCoverage.availableMaterialFactsComplete = false;
    o.sourceCoverage.obligations[0].state = 'AVAILABLE_SOURCE_FACT_OMITTED';
    o.sourceCoverage.omissions = { complete: true, records: [{ obligationId: data.facets[0].obligations[0].id, requestedAspect: 'آیا برای Classic Cut کافی است؟',
      evidenceId: 'NONE', exactQuote: 'آیا برای Classic Cut کافی است؟', classification: 'LINKED', affectedUnitIds: ['u1'], basis: 'DERIVED_CONCLUSION' }] };
  } });
  assert.equal(derived.manifest.fallbackReason, 'INVALID_COVERAGE');
  const denial = derived.events.find(e => e.reason === 'INVALID_COVERAGE' && e.sourceCoverage);
  assert.equal(denial.sourceCoverage.omissions.records[0].referenceClass, 'DERIVED_CONCLUSION');
  // Even a COMPLETE certificate cannot publish the fact alone as the answer to the applicability question.
  const factOnly = await run(t, { language: 'fa', extract: units => units.slice(1) });
  assert.equal(factOnly.manifest.fallbackReason, 'INVALID_COVERAGE');
  const veto = factOnly.events.find(e => e.grounded?.rejection);
  assert.equal(veto.grounded.rejection, 'CONCLUSION_MISSING');
  assert.equal(veto.sourceCoverage.callerVeto, 'GROUNDED_CONCLUSION_REQUIRED');
  // The legacy coverage must tie the conclusion unit to the obligation.
  const unbound = await run(t, { language: 'es', verify: o => { o.coverage[0].obligations[0].unitIds = ['u2']; o.coverage[0].materialUnitIds = ['u2']; } });
  assert.equal(unbound.manifest.fallbackReason, 'INVALID_COVERAGE');
  assert.equal(unbound.events.find(e => e.grounded?.rejection).grounded.rejection, 'OBLIGATION_NOT_BOUND');
});

test('manipulated conclusion units are rejected before any verification spend (fail closed, no retry)', async t => {
  const swap = (change: (u: any) => void) => (units: any[]) => { const copy = structuredClone(units); change(copy[0]); return copy; };
  const cases: Record<string, (units: any[], data: any) => any[]> = {
    inventedQuantity: swap(u => { u.text = 'Yes, the Classic Cut takes 15 minutes plus 10 minutes of preparation, within your 30 minutes.'; }),
    manipulatedFact: swap(u => { u.text = 'Yes, the Classic Cut takes 20 minutes, so it fits within your 30 minutes.'; }),
    unknownConclusion: swap(u => { u.conclusionIds = ['c2']; }),
    twoConclusions: swap(u => { u.conclusionIds = ['c1', 'c1']; }),
    otherCitation: (units, data) => { const copy = structuredClone(units); const services = JSON.parse(data.evidence[0].text).services;
      copy[0].evidenceRefs = [{ evidenceId: 'configured-services', exactQuote: JSON.stringify(services.find((s: any) => s.name === 'Color Treatment')) }]; return copy; },
    twoCitations: swap(u => { u.evidenceRefs = [u.evidenceRefs[0], u.evidenceRefs[0]]; }),
    negated: swap(u => { u.negation = true; }),
    bookingClaim: swap(u => { u.text = 'Your Classic Cut appointment is booked and confirmed.'; }),
  };
  for (const [name, change] of Object.entries(cases)) {
    const r = await run(t, { extract: change });
    assert.ok(!published(r.manifest), name);
    assert.deepEqual(r.stages, ['extraction'], `${name}: early stop before paid verification`);
    assert.equal(r.manifest.fallbackReason, 'INVALID_COVERAGE', name);
  }
});

test('Example E and default-off: without a derivable conclusion no frame is sent and conclusion units are refused', async t => {
  const control = await run(t, {});
  assert.ok(control.calls[0].data.groundedReasoning, 'control: a frame exists for the valid case');
  for (const [name, given] of Object.entries({
    invalidPremise: { premise: premise('45 minutes', 45) },
    wrongRole: { premise: { ...premise('30 minutes', 30), role: 'arrival_delay' } },
    hedged: { premise: { ...premise('30 minutes', 30), certainty: 'hedged' } },
    defaultOff: { grounded: false },
  } as Record<string, Options>)) {
    let o = given;
    // Swedish phrasing: it passes the pre-existing lexical business-information gate, so the flag-off turn reaches the model stages too.
    o = { language: 'sv', ...o, ...(o.premise ? { premise: { ...(o.premise as any), quote: (o.premise as any).quote.replace('minutes', 'minuter') } } : {}) };
    const r = await run(t, o);
    assert.equal(r.calls[0].data.groundedReasoning, undefined, name);
    assert.ok(!/GROUNDED REASONING/.test(r.calls[0].instruction), name);
    assert.equal(r.calls[0].schema.schema.properties.units.items.properties.conclusionIds, undefined, name);
    // A model that invents a conclusion ID without a frame is refused at parse.
    const forged = await run(t, { ...o, extract: units => [{ ...units[0], conclusionIds: ['c1'] }] });
    assert.ok(forged.events.some(e => e.reason === 'GROUNDED_CONCLUSION_REJECTED'), name);
    assert.ok(!published(forged.manifest), name);
  }
});

test('default-off is byte-identical on the wire: no grounded fields, no integrity contract, unchanged instructions and schemas', async t => {
  const off = await run(t, { grounded: false, language: 'sv' });
  const again = await run(t, { grounded: false, language: 'sv' });
  assert.equal(off.calls.length, again.calls.length);
  for (const [i, call] of off.calls.entries()) {
    assert.equal(call.instruction, again.calls[i].instruction);
    assert.ok(!('groundedReasoning' in call.data) && !('evidenceContract' in call.data));
    assert.ok(!/evidence-integrity-v1|GROUNDED REASONING/.test(call.instruction));
  }
  // Factual regression: the plain duration question publishes the verified configured fact exactly as before.
  assert.ok(published(off.manifest), off.manifest.fallbackReason);
  assert.equal(off.manifest.units[0].conclusionIds, undefined);
  assert.equal(off.manifest.units[0].text, 'Classic Cut tar 15 minuter.');
  // Pre-existing behaviour, unchanged with the flag off: the lexical gate refuses this English phrasing before any model call.
  const english = await run(t, { grounded: false, language: 'en' });
  assert.deepEqual([english.stages, english.manifest.fallbackReason], [[], 'CONTEXT_INVALID']);
});

test('freshness: a catalog revision change after extraction invalidates the conclusion (stale revision, no publication)', async t => {
  const r = await run(t, { fresh: (call, evidence) => call === 1 ? evidence : [configuredServiceEvidence(3, catalog('Classic Cut', 45))!] });
  assert.ok(!published(r.manifest));
  assert.ok(['SOURCE_INVALID', 'INVALID_COVERAGE'].includes(r.manifest.fallbackReason), r.manifest.fallbackReason);
});

test('Example F: a duration comparison never proves availability; the verifier must reject any availability or booking claim', async t => {
  const r = await run(t, { extract: units => { const c = structuredClone(units); c[0].text = 'Yes, the Classic Cut takes 15 minutes, so it fits within your 30 minutes and there is a free slot today.'; return c; },
    verify: o => { o.groundedChecks[0].limitationsRespected = false; } });
  assert.ok(!published(r.manifest));
  assert.ok(r.events.some(e => e.reason === 'GROUNDED_CONCLUSION_REJECTED' && e.grounded?.checks?.limitationsRespected === false));
});

test('HOLDOUT (scripted inputs authored after implementation, never used to tune it): other service, other values, other phrasing', async t => {
  const holdouts: { language: Lang; question: string; service: string; minutes: number; p: PremiseProposal; relation: 'WITHIN' | 'EQUAL' | 'EXCEEDS' }[] = [
    { language: 'en', question: 'Between meetings I have exactly 45 minutes - could I squeeze in a Deep Tissue Massage?', service: 'Deep Tissue Massage', minutes: 75, p: premise('45 minutes', 45), relation: 'EXCEEDS' },
    { language: 'sv', question: 'Har 1 timme på lunchen, räcker det för Deep Tissue Massage?', service: 'Deep Tissue Massage', minutes: 60, p: premise('1 timme', 1, 'hour'), relation: 'EQUAL' },
    { language: 'de', question: 'Mir bleiben 90 Minuten. Schaffe ich die Deep Tissue Massage?', service: 'Deep Tissue Massage', minutes: 75, p: premise('90 Minuten', 90), relation: 'WITHIN' },
    { language: 'es', question: 'Tengo 20 minutos libres, ¿alcanza para un Deep Tissue Massage?', service: 'Deep Tissue Massage', minutes: 75, p: premise('20 minutos', 20), relation: 'EXCEEDS' },
    { language: 'fa', question: 'یک ساعت و نیم وقت دارم، Deep Tissue Massage تمام می‌شود؟', service: 'Deep Tissue Massage', minutes: 75, p: premise('یک ساعت و نیم', 1.5, 'hour'), relation: 'WITHIN' },
    { language: 'ar', question: 'عندي ٧٥ دقيقة، هل تكفي لـ Deep Tissue Massage؟', service: 'Deep Tissue Massage', minutes: 75, p: premise('٧٥ دقيقة', 75), relation: 'EQUAL' },
  ];
  for (const h of holdouts) {
    const r = await run(t, { language: h.language, question: h.question, service: h.service, minutes: h.minutes, premise: h.p, ...(h.language === 'fa' ? { readback: 90 } : {}) });
    assert.ok(published(r.manifest), `${h.language}: ${r.manifest.fallbackReason}`);
    assert.ok(r.grounded.some(e => e.grounded.relation === h.relation), `${h.language}: ${JSON.stringify(r.grounded.map(e => e.grounded))}`);
    assert.deepEqual(r.manifest.units[0].conclusionIds, ['c1']);
  }
});

test('holdout: six source-language implicit or fractional durations require independent numeric agreement', async t => {
  const cases = [
    { language: 'fa', question: 'تا جلسه‌ام سه ربع وقت دارم، برای Classic Cut کافی است؟', quote: 'سه ربع', available: 45, configured: 45, relation: 'EQUAL' },
    { language: 'en', question: 'My train is at 6. With three quarters of an hour free, can I fit in a Classic Cut?', quote: 'three quarters of an hour', available: 45, configured: 30, relation: 'WITHIN' },
    { language: 'sv', question: 'Jag har en kvart på mig, hinner jag klippa mig med Classic Cut?', quote: 'en kvart', available: 15, configured: 20, relation: 'EXCEEDS' },
    { language: 'ar', question: 'عندي ثلث ساعة قبل الاجتماع، هل تكفي لخدمة Classic Cut؟', quote: 'ثلث ساعة', available: 20, configured: 20, relation: 'EQUAL' },
    { language: 'de', question: 'Mir bleibt eine Dreiviertelstunde. Schaffe ich noch einen Classic Cut?', quote: 'eine Dreiviertelstunde', available: 45, configured: 30, relation: 'WITHIN' },
    { language: 'es', question: 'Dispongo de tres cuartos de hora. ¿Me da tiempo para un Classic Cut?', quote: 'tres cuartos de hora', available: 45, configured: 60, relation: 'EXCEEDS' },
  ] as const;
  for (const h of cases) {
    const proposal = h.available === 45 ? premise(h.quote, 0.75, 'hour') : premise(h.quote, h.available);
    const r = await run(t, { language: h.language, question: h.question, minutes: h.configured, premise: proposal, readback: h.available });
    assert.deepEqual(r.stages, ['extraction', 'verification'], h.language);
    const [extraction, verification] = r.calls;
    assert.equal(extraction.data.groundedReasoning.premises[0].interpretation, 'semantic', h.language);
    assert.equal(extraction.data.groundedReasoning.conclusions[0].relation, h.relation, h.language);
    const check = verification.schema.schema.properties.groundedChecks.items;
    assert.equal(new Set(check.required).size, check.required.length);
    assert.ok(check.required.includes('independentlyReadMinutes'));
    assert.deepEqual(check.properties.independentlyReadMinutes.anyOf.map((part: { type: string }) => part.type), ['integer', 'null']);
    assert.ok(published(r.manifest), `${h.language}: ${r.manifest.fallbackReason}`);
  }
});

test('semantic readback withholds conclusions on wrong amount, omitted or malformed readings, and false semantic agreement', async t => {
  const question = 'Can I squeeze in a Classic Cut? I have a quarter of an hour free.';
  for (const [name, o] of Object.entries({
    wrongRouterAmount: { premise: premise('a quarter of an hour', 30), readback: 15 },
    missingReadback: {},
    invalidReadback: { verify: (o: any) => { o.groundedChecks[0].independentlyReadMinutes = '15'; } },
    ambiguous: { question: 'I may have a quarter of an hour or half an hour. Can I fit in a Classic Cut?', readback: null },
    falseAgreement: { readback: 15, verify: (o: any) => { o.groundedChecks[0].premiseReadingCorrect = false; } },
    ungroundedInterpretation: { question: 'I only have a break. Can I fit in a Classic Cut?', premise: premise('a break', 15), readback: null },
    arrivalDelay: { question: 'I am a quarter of an hour late. Can I still have the Classic Cut?', readback: null },
  } satisfies Record<string, Options>)) {
    const r = await run(t, { question, premise: premise('a quarter of an hour', 15), ...o });
    assert.deepEqual(r.stages, ['extraction', 'verification'], name);
    assert.ok(!published(r.manifest), name);
    assert.ok(r.events.some(e => e.reason === 'GROUNDED_CONCLUSION_REJECTED'), name);
  }
  const literal = await run(t);
  assert.ok(!literal.calls[1].schema.schema.properties.groundedChecks.items.required.includes('independentlyReadMinutes'));
});

test('measurement: incremental extraction and verification request size for a grounded turn (deliverable 13)', async t => {
  const on = await run(t, { language: 'sv' }), off = await run(t, { language: 'sv', grounded: false });
  const row = (r: any, stage: string) => r.calls.find((c: any) => c.stage === stage).bytes;
  const schema = (r: any, stage: string) => Buffer.byteLength(JSON.stringify(r.calls.find((c: any) => c.stage === stage).schema));
  const m = { extraction: { offBytes: row(off, 'extraction'), onBytes: row(on, 'extraction'), offSchema: schema(off, 'extraction'), onSchema: schema(on, 'extraction') },
    verification: { offBytes: row(off, 'verification'), onBytes: row(on, 'verification'), offSchema: schema(off, 'verification'), onSchema: schema(on, 'verification') } };
  for (const stage of ['extraction', 'verification'] as const) assert.ok(m[stage].onBytes > m[stage].offBytes && m[stage].onBytes - m[stage].offBytes < 8000, JSON.stringify(m));
  process.stdout.write(`[Phase2Measure] ${JSON.stringify(m)}\n`);
});

// ---- Phase 2 corrective hardening (release-audit F-2, F-3, F-4) ----
test('admission boundary: only a validated, derivable premise replaces the lexical check; every other premise keeps the pre-Phase-2 gate', async t => {
  // English phrasing that the pre-existing lexical gate refuses (see the default-off test): the bypass is the only way in.
  const admitted = await run(t, {});
  assert.deepEqual(admitted.stages, ['extraction', 'verification']);
  assert.ok(published(admitted.manifest));
  const base = premise('30 minutes', 30);
  for (const [name, p] of Object.entries({
    arrivalDelay: { ...base, role: 'arrival_delay' }, desiredTime: { ...base, role: 'desired_time' }, serviceClaim: { ...base, role: 'service_duration_claim' },
    other: { ...base, role: 'other' }, hedged: { ...base, certainty: 'hedged' }, ambiguous: { ...base, certainty: 'ambiguous' },
    noComparison: { ...base, comparison: 'none' }, anchorWithoutQuantity: premise('I only have', 30), manipulatedAmount: premise('30 minutes', 45),
    malformed: { ...base, extra: true },
  })) {
    const r = await run(t, { premise: p });
    assert.deepEqual([r.stages, r.manifest.fallbackReason], [[], 'CONTEXT_INVALID'], `${name}: identical to the flag-off gate, no paid stage`);
  }
  // Booking authority: an explicit booking request never enters, even with a perfectly derivable premise.
  const booking = await run(t, { question: 'Book me a Classic Cut right now, I only have 30 minutes.' });
  assert.deepEqual([booking.stages, booking.manifest.fallbackReason], [[], 'CONTEXT_INVALID']);
  // Ordinary factual requests (lexically admitted) keep the unchanged factual path when the premise is not derivable: no frame, no conclusion.
  const factual = await run(t, { language: 'sv', premise: { ...premise('30 minuter', 30), role: 'arrival_delay' } });
  assert.equal(factual.calls[0].data.groundedReasoning, undefined);
  assert.ok(published(factual.manifest)); assert.equal(factual.manifest.units[0].text, 'Classic Cut tar 15 minuter.');
});

test('role-bound numerical correspondence: wrong unit, mislabelled value, undeclared or missing quantities stop before verification', async t => {
  const edit = (change: (u: any) => void) => (units: any[]) => { const copy = structuredClone(units); change(copy[0]); return copy; };
  const cases: Record<string, (units: any[]) => any[]> = {
    unitInflated: edit(u => { u.text = u.text.replace('15 minutes', '15 hours'); u.quantities[0].surface = '15 hours'; }),
    declaredHoursForMinutes: edit(u => { u.quantities[0] = { ...u.quantities[0], unit: 'hour' }; }),
    serviceValueSwappedInDeclaration: edit(u => { u.quantities[0] = { ...u.quantities[0], amount: 30, surface: '30 minutes' }; }),
    availableValueSwappedInDeclaration: edit(u => { u.quantities[1] = { ...u.quantities[1], amount: 15, surface: '15 minutes' }; }),
    undeclaredNumber: edit(u => { u.text = u.text.replace('.', ', plus 5 minutes to settle in.'); }),
    surfaceNotInText: edit(u => { u.quantities[1].surface = 'thirty minutes'; }),
    missingQuantities: edit(u => { delete u.quantities; }),
    duplicateRole: edit(u => { u.quantities[1] = { ...u.quantities[0] }; }),
    onlyOneRole: edit(u => { u.quantities = [u.quantities[0]]; }),
    factualUnitWithQuantities: (units: any[]) => { const copy = structuredClone(units); copy[1].quantities = copy[0].quantities; return copy; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const r = await run(t, { extract: change });
    assert.ok(!published(r.manifest), name);
    assert.deepEqual(r.stages, ['extraction'], `${name}: deterministic early stop before paid verification`);
  }
  const rejection = (await run(t, { extract: cases.serviceValueSwappedInDeclaration })).grounded.find(e => e.grounded.rejection)?.grounded.rejection;
  assert.equal(rejection, 'ROLE_VALUE_MISMATCH');
});

test('documented limit: a positional role swap with truthful declarations is not decidable without language parsing; the verifier decides', async t => {
  // Text swaps the roles of the two numbers; the declarations are truthful values. No phrase matching can decide which number the grammar
  // attaches to which role in six languages, so the deterministic layer admits it to verification, where conclusionFaithful is mandatory.
  const swapped = (units: any[]) => { const c = structuredClone(units); c[0].text = 'Yes, the Classic Cut takes 30 minutes, so it fits within your 15 minutes.'; return c; };
  const rejected = await run(t, { extract: swapped, verify: o => { o.groundedChecks[0].conclusionFaithful = false; } });
  assert.deepEqual(rejected.stages, ['extraction', 'verification']);
  assert.ok(!published(rejected.manifest));
  assert.ok(rejected.events.some(e => e.reason === 'GROUNDED_CONCLUSION_REJECTED' && e.grounded?.checks?.conclusionFaithful === false));
  // The verifier sees the role declarations it must confirm.
  assert.deepEqual(rejected.calls[1].data.units[0].quantities.map((q: any) => q.role), ['service_duration', 'available_time']);
});
