/** Brain V2 Phase 2, Work Packages B and C: grounded-reasoning-v1 primitives, the routing-v4 premise contract and the sealed premise.
 * DETERMINISTIC and offline: no provider, network, database or messaging. Every premise proposal below is a SCRIPTED stand-in for Sol's
 * routing output; genuine multilingual provider validation is a separate, unperformed step (see the Phase 2 report). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildDurationApplicabilityFrame, conclusionQuantitiesValid, configuredDurationFact, decodePremiseProposal, deriveDurationFit,
  groundedConclusionIds, groundedReasoningEnabled, groundedWire, validateCustomerPremise, type PremiseProposal } from './grounded-reasoning';
import { configuredServiceEvidence } from './configured-service-evidence';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic, configuredSemanticShapeValid,
  type SemanticTurnIdentity } from './configured-service-semantics';
import { decodeRoutingUnderstanding, routingContractVersion, routingWireSchema, ROUTING_WIRE_SCHEMA_V3, ROUTING_WIRE_SCHEMA_V4 } from './understanding/routing/contract';
import { routingRequestBody, routingMaximumNanoUsd } from './understanding/routing/money';
import { captureInput } from '../p2/knowledge-lifecycle';
import { knowledgeSchemaOptionsFromWire, knowledgeStructuredOutput, EVIDENCE_INTEGRITY_CONTRACT } from './knowledge-answer-protocol';
import type { Evidence } from './business-information-answer-plan';

const CUT = '1b4e28ba-2fa1-41d2-883f-0016d3cca427', COLOR = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const catalog = (minutes: unknown = 15) => [
  { id: CUT, name: 'Classic Cut', price: 350, currency: 'SEK', durationMinutes: minutes, active: true },
  { id: COLOR, name: 'Color Treatment', price: 900, currency: 'SEK', durationMinutes: 90, active: true },
];
const evidenceFor = (minutes: unknown = 15): Evidence[] => [configuredServiceEvidence(3, catalog(minutes))!];
const premise = (quote: string, amount: number, extra: Partial<PremiseProposal> = {}): PremiseProposal =>
  ({ quote, role: 'available_time', amount, unit: 'minute', comparison: 'fits_within', certainty: 'stated', ...extra });

/** Six supported languages: the customer's own words, a stated available time and a fits-within question. */
const LANGUAGES = {
  en: { q: 'I only have 30 minutes. Is a Classic Cut enough time?', quote: '30 minutes' },
  sv: { q: 'Jag har bara 30 minuter. Hinner jag med en Classic Cut?', quote: '30 minuter' },
  de: { q: 'Ich habe nur 30 Minuten. Reicht die Zeit für einen Classic Cut?', quote: '30 Minuten' },
  es: { q: 'Solo tengo 30 minutos. ¿Me da tiempo para un Classic Cut?', quote: '30 minutos' },
  fa: { q: 'من فقط ۳۰ دقیقه وقت دارم. آیا برای Classic Cut کافی است؟', quote: '۳۰ دقیقه' },
  ar: { q: 'لدي ٣٠ دقيقة فقط. هل يكفي ذلك لـ Classic Cut؟', quote: '٣٠ دقيقة' },
} as const;
const frameFor = (q: string, p: unknown, minutes: unknown = 15, evidence = evidenceFor(minutes)) =>
  buildDurationApplicabilityFrame({ question: q, obligationId: 'o1', serviceName: 'Classic Cut', premise: p, evidence, businessId: 3 });

test('Examples A/B/C in six languages: WITHIN, EXCEEDS and EQUAL from the same premise, literal reading in every script', () => {
  for (const [language, { q, quote }] of Object.entries(LANGUAGES)) {
    for (const [minutes, relation, margin] of [[15, 'WITHIN', 15], [60, 'EXCEEDS', -30], [30, 'EQUAL', 0]] as const) {
      const f = frameFor(q, premise(quote, 30), minutes);
      assert.equal(f.conclusions.length, 1, `${language}/${minutes}`);
      const c = f.conclusions[0];
      assert.equal(c.relation, relation, `${language}/${minutes}`);
      assert.equal(c.normalized.marginMinutes, margin);
      assert.deepEqual(f.obligations, [{ obligationId: 'o1', kind: 'applicability', conclusionId: 'c1', factIds: ['a1'] }]);
      assert.equal(f.premises[0].interpretation, 'literal', language);
      // Example C: EQUAL never implies spare time (preparation, waiting) and no relation proves availability (Example F).
      assert.ok(c.limitations.includes('NOT_AVAILABILITY') && c.limitations.includes('SERVICE_DURATION_ONLY'));
      assert.equal(c.limitations.includes('NO_BUFFER'), relation === 'EQUAL');
    }
  }
});

test('paraphrases and equivalent units: hours, half hours and quantities in words', () => {
  const hour = frameFor('I have 1 hour free, can I fit a Classic Cut?', premise('1 hour', 1, { unit: 'hour' }), 60);
  assert.equal(hour.conclusions[0].relation, 'EQUAL');
  assert.equal(hour.premises[0].value.minutes, 60);
  const half = frameFor('I have 0.5 hour, is a Classic Cut possible?', premise('0.5 hour', 0.5, { unit: 'hour' }), 15);
  assert.equal(half.conclusions[0].relation, 'WITHIN');
  // Words, not digits: accepted only as a semantic reading that the independent verifier must confirm.
  // The provisional value cannot be published without an independently matching duration.
  for (const [q, quote] of [['I have half an hour, will a Classic Cut fit?', 'half an hour'], ['Ich habe eine halbe Stunde, passt ein Classic Cut?', 'eine halbe Stunde'],
    ['Tengo media hora, ¿cabe un Classic Cut?', 'media hora'], ['من نیم ساعت وقت دارم، Classic Cut جا می‌شود؟', 'نیم ساعت'],
    ['لدي نصف ساعة، هل يكفي لـ Classic Cut؟', 'نصف ساعة']] as const) {
    const f = frameFor(q, premise(quote, 30), 15);
    assert.equal(f.conclusions[0]?.relation, 'WITHIN', q);
    assert.equal(f.premises[0].interpretation, 'semantic', q);
  }
  // Number words the shared grammar reads are literal, not semantic.
  const words = frameFor('Jag har trettio minuter, hinner jag en Classic Cut?', premise('trettio minuter', 30), 15);
  assert.equal(words.premises[0].interpretation, 'literal');
  const compound = validateCustomerPremise('Jag har en halvtimme. Hinner jag en Classic Cut?', premise('en halvtimme', 30));
  assert.ok(compound.ok && compound.premise.interpretation === 'semantic');
  const twoHours = frameFor('Jag har 2 timmar, hinner jag Color Treatment?', premise('2 timmar', 2, { unit: 'hour' }), 15, evidenceFor());
  assert.equal(twoHours.premises[0].value.minutes, 120);
});

test('Example D: several quantities: the anchored one is used; an anchor spanning two numbers or a wrong number is refused', () => {
  const q = 'I arrive at 3 pm and I have 30 minutes before work. Will a Classic Cut fit?';
  assert.equal(frameFor(q, premise('30 minutes', 30), 15).conclusions[0].relation, 'WITHIN');
  assert.equal((validateCustomerPremise(q, premise('3 pm and I have 30 minutes', 30)) as any).reason, 'MULTIPLE_QUANTITIES_IN_ANCHOR');
  // A model mislabelling '3 pm' as 3 minutes of available time is NOT a literal duration: it can only be a semantic reading, which the
  // independent verifier must confirm (premiseReadingCorrect) before any conclusion that depends on it can be published.
  // A time of day is not a duration: the shared grammar does not read '3 pm' as one, so the unit is not established (no guess, no
  // semantic fallback beside a digit), and it does not compete with the one real duration in the message.
  assert.equal((validateCustomerPremise(q, premise('3 pm', 3)) as any).reason, 'UNIT_NOT_ESTABLISHED');
  const tod = frameFor(q, premise('3 pm', 3, { role: 'desired_time', unit: 'hour' }), 15);
  assert.equal(tod.conclusions.length, 0);
  assert.deepEqual(tod.unknowns.map(u => u.reason), ['PREMISE_MISSING']);
  // Two competing durations: no premise is established, whichever one the router picks.
  for (const quote of ['30 minutes', '10 minutes'])
    assert.equal((validateCustomerPremise('I have 30 minutes but need 10 minutes to walk over. Will a Classic Cut fit?', premise(quote, Number.parseInt(quote))) as any).reason,
      'MULTIPLE_QUANTITIES_IN_QUESTION');
  // Ambiguous: Sol must say so; no conclusion, no guess.
  const amb = frameFor(q, premise('30 minutes', 30, { certainty: 'ambiguous' }), 15);
  assert.deepEqual([amb.conclusions.length, amb.unknowns[0].reason], [0, 'PREMISE_UNCERTAIN']);
});

test('wrong roles, unsupported comparisons and hedged quantities never produce a conclusion', () => {
  const late = 'I will be 10 minutes late, can I still have the Classic Cut?', claim = 'Is the Classic Cut really only 15 minutes?';
  for (const [q, p, reason] of [
    [late, premise('10 minutes', 10, { role: 'arrival_delay' }), 'PREMISE_ROLE_UNSUPPORTED'],
    [claim, premise('15 minutes', 15, { role: 'service_duration_claim' }), 'PREMISE_ROLE_UNSUPPORTED'],
    [late, premise('10 minutes', 10, { role: 'other' }), 'PREMISE_ROLE_UNSUPPORTED'],
    [late, premise('10 minutes', 10, { comparison: 'none' }), 'COMPARISON_UNSUPPORTED'],
    [late, premise('10 minutes', 10, { certainty: 'hedged' }), 'PREMISE_UNCERTAIN'],
  ] as const) {
    const f = frameFor(q, p, 15);
    assert.equal(f.conclusions.length, 0, JSON.stringify(p));
    assert.deepEqual(f.unknowns.map(u => u.reason), [reason]);
    assert.equal(f.obligations[0].kind, 'factual');
  }
});

test('invalid anchors and manipulated values are refused with exact reasons; a number is never accepted because it merely appears', () => {
  const q = LANGUAGES.en.q;
  const reason = (p: unknown, question: string = q, service?: string) => { const r = validateCustomerPremise(question, p, service); return r.ok ? 'ok' : (r as any).reason; };
  assert.equal(reason(premise('30 minutes', 30)), 'ok');
  assert.equal(reason(premise('45 minutes', 45)), 'ANCHOR_NOT_CUSTOMER_WORDS', 'paraphrase or invented words');
  assert.equal(reason(premise('30 minutes', 45)), 'VALUE_MISMATCH', 'manipulated amount');
  assert.equal(reason(premise('30 minutes', 30, { unit: 'hour' })), 'MALFORMED', '30 hours exceeds the bounded premise range');
  assert.equal(reason(premise('30 minutes', 0.5, { unit: 'hour' })), 'ok', 'equivalent units');
  assert.equal(reason(premise('30 minutes', 0.75, { unit: 'hour' })), 'VALUE_MISMATCH', 'unit manipulation');
  assert.equal(reason(premise('30', 30), 'I only have 30. Is a Classic Cut enough time?'), 'UNIT_NOT_ESTABLISHED', 'a bare number has no established unit');
  // Release-audit F-2: an anchor that does not itself express the quantity is refused, wherever the real number is.
  assert.equal(reason(premise('I only have', 30)), 'ANCHOR_NOT_QUANTITY', 'clause without the quantity, digits elsewhere');
  assert.equal(reason(premise('minutes', 30)), 'ANCHOR_NOT_QUANTITY', 'unit word without its number beside a digit duration');
  assert.equal(reason(premise('half', 30), 'I only have a half-day. Is a Classic Cut enough time?'), 'ok', 'only a provisional semantic reading');
  assert.equal(reason(premise('alf', 30), 'I only have half an hour. Is a Classic Cut enough time?'), 'ANCHOR_NOT_CUSTOMER_WORDS', 'no substring of a word');
  assert.equal(reason(premise('5 hours', 5, { unit: 'hour' }), 'I have 1.5 hours for a Classic Cut.'), 'ANCHOR_NOT_CUSTOMER_WORDS');
  assert.equal(reason(premise('4 hours', 4, { unit: 'hour' }), 'I have 3/4 hours for a Classic Cut.'), 'ANCHOR_NOT_CUSTOMER_WORDS');
  assert.equal(reason(premise('5 hours', 5, { unit: 'hour' }), 'I have − 5 hours for a Classic Cut.'), 'ANCHOR_NOT_CUSTOMER_WORDS');
  assert.equal(reason(premise('−5 hours', 5, { unit: 'hour' }), 'I have −5 hours for a Classic Cut.'), 'VALUE_MISMATCH');
  assert.equal(reason(premise('hal fan', 30), 'I only have half an hour. Is a Classic Cut enough time?'), 'ANCHOR_NOT_CUSTOMER_WORDS', 'no resegmented quote');
  assert.equal(reason(premise('half an hour today', 30), 'I only have half an hour today. Is a Classic Cut ok?'), 'ok', 'short duration expression: semantic');
  assert.equal(reason(premise('I really only have half an hour today', 30), 'I really only have half an hour today. Is a Classic Cut ok?'), 'ANCHOR_NOT_QUANTITY', 'a clause, not a quantity expression');
  assert.equal(reason(premise('30 minutes', 30), 'I have 30 minutes, or maybe 30 minutes, is a Classic Cut ok?'), 'ANCHOR_NOT_UNIQUE');
  assert.equal(reason(premise('Cut', 30), q, 'Classic Cut'), 'ANCHOR_IN_SERVICE_NAME');
  assert.equal(reason(premise('Express 30', 30), 'Is Express 30 enough?', 'Express 30'), 'ANCHOR_IN_SERVICE_NAME');
  assert.equal(reason(premise('३० मिनट', 30), 'मेरे पास ३० मिनट हैं, Classic Cut?'), 'UNSUPPORTED_DIGITS');
  for (const bad of [null, {}, { ...premise('30 minutes', 30), extra: 1 }, premise('30 minutes', -30), premise('30 minutes', Number.NaN),
    premise(' 30 minutes', 30), premise('x'.repeat(121), 30), { ...premise('30 minutes', 30), role: 'boss' }, premise('30 minutes', 30, { unit: 'second' as never })])
    assert.equal(decodePremiseProposal(bad), null, JSON.stringify(bad));
});

test('Example E: missing, conflicting, malformed or stale duration facts give no conclusion', () => {
  const { q, quote } = LANGUAGES.en, p = premise(quote, 30);
  assert.deepEqual(frameFor(q, p, null).unknowns.map(u => u.reason), ['FACT_MISSING']);
  assert.deepEqual(frameFor(q, p, 15.5).unknowns.map(u => u.reason), ['FACT_MISSING']);
  const other = buildDurationApplicabilityFrame({ question: q, obligationId: 'o1', serviceName: 'Beard Trim', premise: p, evidence: evidenceFor(), businessId: 3 });
  assert.deepEqual(other.unknowns.map(u => u.reason), ['FACT_MISSING']);
  const dup = configuredServiceEvidence(3, [...catalog(), { ...catalog()[0], id: COLOR.replace('6', '7') }])!;
  assert.equal((configuredDurationFact([dup], 'Classic Cut', 3) as any).reason, 'FACT_CONFLICT');
  const e = evidenceFor()[0];
  assert.equal((configuredDurationFact([e, { ...e, version: 'other' }], 'Classic Cut', 3) as any).reason, 'FACT_CONFLICT');
  assert.equal((configuredDurationFact([{ ...e, text: '{not json' }], 'Classic Cut', 3) as any).reason, 'FACT_MALFORMED');
  assert.equal((configuredDurationFact([{ ...e, sourceId: 'configured-services:4' }], 'Classic Cut', 3) as any).reason, 'FACT_CONFLICT', 'foreign tenant source');
  assert.deepEqual(frameFor(q, p, 15, []).unknowns.map(u => u.reason), ['FACT_MISSING']);
  // Staleness: the fact binds the catalog revision; a different revision is a different frame digest and provenance.
  const a = frameFor(q, p, 15), b = frameFor(q, p, 20);
  assert.notEqual(a.facts[0].provenance.revision, b.facts[0].provenance.revision);
  assert.notEqual(a.digest, b.digest);
  assert.equal(frameFor(q, p, 15).digest, a.digest, 'deterministic');
});

test('derivation is pure arithmetic over normalized minutes and its quantities are the only ones a conclusion sentence may state', () => {
  const f = frameFor(LANGUAGES.en.q, premise('30 minutes', 30), 15);
  const fact = f.facts[0], prem = f.premises[0];
  assert.deepEqual(deriveDurationFit(fact, prem).ok && (deriveDurationFit(fact, prem) as any).conclusion, f.conclusions[0]);
  assert.ok(conclusionQuantitiesValid('Yes, the Classic Cut takes 15 minutes, so it fits within your 30 minutes.', f, 'c1'));
  assert.ok(conclusionQuantitiesValid('Ja, Classic Cut tar 15 minuter och ryms inom dina 30 minuter (15 minuter över).', f, 'c1'));
  assert.ok(conclusionQuantitiesValid('بله، Classic Cut ۱۵ دقیقه طول می‌کشد و در ۳۰ دقیقه شما جا می‌شود.', f, 'c1'));
  assert.ok(!conclusionQuantitiesValid('It takes 15 minutes plus 10 minutes of preparation.', f, 'c1'), 'invented quantity');
  assert.ok(!conclusionQuantitiesValid('It takes 20 minutes, within your 30 minutes.', f, 'c1'), 'manipulated fact value');
  assert.ok(!conclusionQuantitiesValid('It takes 15 minutes.', f, 'c2'), 'unknown conclusion');
  assert.deepEqual(groundedConclusionIds(f), ['c1']);
  assert.deepEqual(groundedConclusionIds(undefined), []);
});

test('the wire projection carries frame values, the customer anchor and the citable fact quote only; no uncitable context', () => {
  const f = frameFor(LANGUAGES.sv.q, premise('30 minuter', 30), 15);
  const wire = groundedWire(f), json = JSON.stringify(wire);
  assert.equal(wire.facts[0].evidenceId, 'configured-services');
  assert.equal(evidenceFor()[0].text.includes(wire.facts[0].exactQuote), true);
  assert.equal(wire.premises[0].customerWords, '30 minuter');
  assert.equal(wire.conclusions[0].relation, 'WITHIN');
  for (const forbidden of ['business_system_prompt', 'structured_business_config', 'verified_booking_state', 'Color Treatment'])
    assert.ok(!json.includes(forbidden), forbidden);
  assert.ok(Buffer.byteLength(json) < 1024, `wire ${Buffer.byteLength(json)} bytes`);
});

test('default-off: grounded reasoning and routing-v4 require explicit opt-in', () => {
  assert.equal(groundedReasoningEnabled({}), false);
  assert.equal(groundedReasoningEnabled({ ODINLINK_KNOWLEDGE_GROUNDED_REASONING: '1' }), false);
  assert.equal(groundedReasoningEnabled({ ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true' }), true);
  assert.equal(routingContractVersion({}), 'routing-v2');
  assert.equal(routingContractVersion({ ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3' }), 'routing-v3');
  assert.equal(routingContractVersion({ ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4' }), 'routing-v4');
});

// ---- routing-v4 contract ----
const routingBase = (question: string) => ({ primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.95, requestsMutation: false,
  asksInformation: true, confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: question, referencesResolved: false,
  languageSwitch: false, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, bookingRequest: { serviceMention: '', affirmative: false },
  evidence: [{ quote: question, intent: 'business_information' }] });

test('routing-v4: premise decodes; malformed premise is absent (never a routing failure); v3 and v2 bodies and decoding are unchanged', () => {
  const q = LANGUAGES.en.q, info = { serviceMention: 'Classic Cut', attributes: ['duration'], otherNeeds: false };
  const good = decodeRoutingUnderstanding({ ...routingBase(q), informationRequest: { ...info, premise: premise('30 minutes', 30) } }, q, 'routing-v4');
  assert.ok(good.ok);
  assert.deepEqual((good as any).value.informationRequest.premise, premise('30 minutes', 30));
  const none = decodeRoutingUnderstanding({ ...routingBase(q), informationRequest: { ...info, premise: null } }, q, 'routing-v4');
  assert.ok(none.ok); assert.equal((none as any).value.informationRequest.premise, undefined);
  for (const bad of ['x', { ...premise('30 minutes', 30), amount: 'thirty' }, { quote: '30 minutes' }]) {
    const r = decodeRoutingUnderstanding({ ...routingBase(q), informationRequest: { ...info, premise: bad } }, q, 'routing-v4');
    assert.ok(r.ok, JSON.stringify(bad));
    assert.equal((r as any).value.informationRequest?.premise, undefined);
  }
  // v3 never accepts the v4 field; a v4 decoder requires the premise key (strict schema).
  const v3 = decodeRoutingUnderstanding({ ...routingBase(q), informationRequest: { ...info, premise: null } }, q, 'routing-v3');
  assert.ok(!v3.ok || (v3 as any).value.informationRequest === null);
  assert.equal(routingWireSchema('routing-v3'), ROUTING_WIRE_SCHEMA_V3);
  assert.equal(routingWireSchema('routing-v4'), ROUTING_WIRE_SCHEMA_V4);
  const input = { message: q, history: [], services: ['Classic Cut'], activeBooking: null } as never;
  const v3Body = routingRequestBody(input, 'routing-v3'), v4Body = routingRequestBody(input, 'routing-v4');
  assert.notEqual((v3Body as any).text?.format?.name, (v4Body as any).text?.format?.name);
  // Request size and the conservative routing money bound (deliverable 13).
  const v3Bytes = Buffer.byteLength(JSON.stringify(v3Body)), v4Bytes = Buffer.byteLength(JSON.stringify(v4Body));
  assert.ok(v4Bytes > v3Bytes && v4Bytes - v3Bytes < 3000, `${v3Bytes} -> ${v4Bytes}`);
  assert.ok(routingMaximumNanoUsd(v4Bytes) > routingMaximumNanoUsd(v3Bytes));
  console.info('[Phase2Measure]', JSON.stringify({ routingBody: { v3Bytes, v4Bytes, deltaBytes: v4Bytes - v3Bytes,
    v3MaxNanoUsd: routingMaximumNanoUsd(v3Bytes), v4MaxNanoUsd: routingMaximumNanoUsd(v4Bytes) } }));
});

// ---- sealed premise ----
const KEY = 'unit-test-secret';
const id: SemanticTurnIdentity = { businessId: 3, channel: 'telegram', account: '8012345678', conversationId: 'c-1', eventId: 'evt-1' };
const turn = { question: LANGUAGES.en.q, language: 'en', history: [] as { role: string; content: string }[] };
const proposal = { serviceMention: 'Classic Cut', attributes: ['duration'] as const, otherNeeds: false, premise: premise('30 minutes', 30) };

function sealedWith(premises: boolean, input = turn, p: any = proposal, identity = id) {
  const b = bindConfiguredSemantic(input, p, 3, catalog(), { premises });
  assert.ok(b.ok, JSON.stringify(b));
  return { bound: b as any, contract: sealConfiguredSemantic(KEY, identity, input, (b as any).contract) };
}

test('premise carriage is default-off and leaves the pre-Phase-2 contract and seal byte-identical', () => {
  const off = sealedWith(false), legacy = sealedWith(false, turn, { ...proposal, premise: undefined });
  assert.equal('premise' in off.contract, false);
  assert.equal(off.bound.premise, undefined);
  assert.deepEqual(off.contract, legacy.contract, 'an ignored premise proposal changes nothing');
  const v = validateConfiguredSemantic(KEY, id, turn, off.contract, catalog());
  assert.deepEqual(v, { ok: true, request: { serviceId: CUT, serviceName: 'Classic Cut', attributes: ['duration'], otherNeeds: false } });
});

test('premise carriage on: sealed, size-bounded, re-validated; stale, tampered, cross-tenant and cross-conversation contracts are refused', () => {
  const on = sealedWith(true);
  assert.equal(on.bound.premise, 'bound');
  assert.deepEqual(on.contract.premise, premise('30 minutes', 30));
  assert.ok(configuredSemanticShapeValid(on.contract));
  assert.ok(Buffer.byteLength(JSON.stringify(on.contract)) <= 2048);
  const ok = validateConfiguredSemantic(KEY, id, turn, on.contract, catalog());
  assert.ok(ok.ok); assert.deepEqual((ok as any).request.premise, premise('30 minutes', 30));
  const reason = (r: any) => r.ok ? 'ok' : r.reason;
  // Tampering with any premise field breaks the HMAC.
  for (const change of [{ amount: 60 }, { role: 'desired_time' }, { quote: '30' }, { certainty: 'hedged' }, { unit: 'hour', amount: 0.5 }])
    assert.equal(reason(validateConfiguredSemantic(KEY, id, turn, { ...on.contract, premise: { ...on.contract.premise, ...change } }, catalog())), 'SEAL', JSON.stringify(change));
  const { premise: _dropped, ...stripped } = on.contract;
  assert.equal(reason(validateConfiguredSemantic(KEY, id, turn, stripped, catalog())), 'SEAL', 'a premise cannot be silently removed either');
  for (const other of [{ ...id, businessId: 4 }, { ...id, conversationId: 'c-2' }, { ...id, channel: 'whatsapp' }, { ...id, account: '1' }, { ...id, eventId: 'evt-2' }])
    assert.equal(reason(validateConfiguredSemantic(KEY, other, turn, on.contract, catalog())), 'SEAL', JSON.stringify(other));
  assert.equal(reason(validateConfiguredSemantic(KEY, id, { ...turn, question: 'I only have 45 minutes. Is a Classic Cut enough time?' }, on.contract, catalog())), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, turn, on.contract, catalog(20))), 'STALE_CATALOG');
  assert.equal(reason(validateConfiguredSemantic('another-key', id, turn, on.contract, catalog())), 'SEAL');
  // Malformed or oversize premise payloads fail the durable shape check before any seal work.
  assert.equal(reason(validateConfiguredSemantic(KEY, id, turn, { ...on.contract, premise: { ...on.contract.premise, extra: 1 } }, catalog())), 'MALFORMED');
  assert.equal(configuredSemanticShapeValid({ ...on.contract, premise: { ...on.contract.premise, quote: 'x'.repeat(121) } }), false);
  // Durable capture carries only the allowlisted shape.
  const captured = captureInput({ question: turn.question, language: 'en', history: [], semantic: on.contract } as never) as any;
  assert.deepEqual(captured.semantic.premise, premise('30 minutes', 30));
});

test('premise binding: only a duration request anchored in the latest message, with a valid premise, carries one', () => {
  const status = (input: any, p: any) => (bindConfiguredSemantic(input, p, 3, catalog(), { premises: true }) as any).premise;
  assert.equal(status(turn, { ...proposal, attributes: ['price'] }), 'NOT_APPLICABLE');
  assert.equal(status(turn, { ...proposal, premise: undefined }), 'NOT_APPLICABLE');
  assert.equal(status(turn, { ...proposal, premise: premise('45 minutes', 45) }), 'ANCHOR_NOT_CUSTOMER_WORDS');
  assert.equal(status(turn, { ...proposal, premise: premise('30 minutes', 60) }), 'VALUE_MISMATCH');
  const followUp = { question: 'I only have 30 minutes, is that enough for it?', language: 'en', history: [{ role: 'user', content: 'Tell me about the Classic Cut' }] };
  assert.equal(status(followUp, proposal), 'NOT_APPLICABLE', 'history-anchored service: premises are not enabled for history provenance');
  const b = bindConfiguredSemantic(turn, { ...proposal, premise: premise('45 minutes', 45) }, 3, catalog(), { premises: true }) as any;
  assert.ok(b.ok); assert.equal('premise' in b.contract, false, 'an invalid premise is not carried; the request itself still binds');
});

// ---- wire-derived schemas (adapter and spend policy rebuild the same bytes) ----
test('schema options: absent wire fields keep every existing schema byte-identical; present fields are derived identically', () => {
  const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const ids = ['e1', 'configured-services'];
  for (const protocol of ['v2', 'source-exhaustive-v1', 'source-exhaustive-v2'] as const) {
    const before = knowledgeStructuredOutput('verification', false, undefined, 6, protocol, undefined, undefined, protocol === 'source-exhaustive-v2' ? ids : undefined);
    const after = knowledgeStructuredOutput('verification', false, undefined, 6, protocol, undefined, undefined, protocol === 'source-exhaustive-v2' ? ids : undefined,
      knowledgeSchemaOptionsFromWire('verification', { question: 'q', evidence: [] }));
    assert.equal(hash(after), hash(before), protocol);
  }
  const extractionBefore = knowledgeStructuredOutput('extraction', false, ['f1'], 6, 'v2');
  assert.equal(hash(knowledgeStructuredOutput('extraction', false, ['f1'], 6, 'v2', undefined, undefined, undefined, {})), hash(extractionBefore));

  const f = frameFor(LANGUAGES.en.q, premise('30 minutes', 30), 15);
  const verificationWire = { evidence: [], evidenceContract: EVIDENCE_INTEGRITY_CONTRACT, groundedReasoning: groundedWire(f) };
  const vOptions = knowledgeSchemaOptionsFromWire('verification', verificationWire);
  assert.deepEqual(vOptions, { evidenceIntegrity: true, groundedConclusionIds: ['c1'] });
  const v = knowledgeStructuredOutput('verification', false, undefined, 6, 'source-exhaustive-v2', undefined, undefined, ids, vOptions).schema as any;
  assert.deepEqual(v.properties.sourceCoverage.properties.omissions.properties.records.items.properties.evidenceId.enum, [...ids, 'NONE']);
  assert.deepEqual(v.properties.sourceCoverage.properties.omissions.properties.records.items.properties.basis.enum,
    ['CITED_EVIDENCE', 'UNCITABLE_CONTEXT', 'DERIVED_CONCLUSION']);
  assert.ok(v.required.includes('groundedChecks'));
  assert.deepEqual(v.properties.groundedChecks.items.properties.conclusionId.enum, ['c1']);
  const eOptions = knowledgeSchemaOptionsFromWire('extraction', { groundedReasoning: groundedWire(f), evidenceContract: EVIDENCE_INTEGRITY_CONTRACT });
  assert.deepEqual(eOptions, { groundedConclusionIds: ['c1'] }, 'integrity is a verification-stage contract only');
  const e = knowledgeStructuredOutput('extraction', false, ['f1'], 6, 'v2', undefined, undefined, undefined, eOptions).schema as any;
  assert.deepEqual(e.properties.units.items.properties.conclusionIds, { type: 'array', items: { type: 'string', enum: ['c1'] }, maxItems: 1 });
  assert.ok(e.properties.units.items.required.includes('conclusionIds'));
  // Hostile wire values never widen the schema.
  for (const hostile of [{ groundedReasoning: { conclusions: [{ id: 'c1' }, { id: 'c2' }] } }, { groundedReasoning: { conclusions: [{ id: 'evil"' }] } },
    { groundedReasoning: 'x' }, { evidenceContract: 'evidence-integrity-v2' }, null, []])
    assert.deepEqual(knowledgeSchemaOptionsFromWire('verification', hostile), {}, JSON.stringify(hostile));
  // Grounded schemas are only defined for the plain v2 extraction and source-exhaustive verification.
  assert.throws(() => knowledgeStructuredOutput('verification', false, undefined, 6, 'v2', undefined, undefined, undefined, { groundedConclusionIds: ['c1'] }));
  assert.throws(() => knowledgeStructuredOutput('extraction', true, ['f1'], 6, 'v2', undefined, undefined, undefined, { groundedConclusionIds: ['c1'] }));
  assert.throws(() => knowledgeStructuredOutput('extraction', false, ['f1'], 6, undefined, 'literal-evidence-v1', undefined, undefined, { groundedConclusionIds: ['c1'] }));
});
