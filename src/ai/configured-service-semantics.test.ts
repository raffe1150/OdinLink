import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic, configuredSemanticCarriageEnabled,
  configuredSemanticShapeValid, type SemanticTurnIdentity } from './configured-service-semantics';
import { decodeRoutingUnderstanding, routingContractVersion, ROUTING_WIRE_SCHEMA, ROUTING_WIRE_SCHEMA_V3 } from './understanding/routing/contract';
import { routingRequestBody, routingMaximumNanoUsd } from './understanding/routing/money';
import { captureInput, type KnowledgeInput } from '../p2/knowledge-lifecycle';

const catalog = [
  { id: 'e87321e8-f67f-4fbe-9c58-fb5aace4e046', name: 'Video Consultation', price: 300, currency: 'SEK', durationMinutes: 60, active: true },
  { id: '9d7c7c98-5c82-4f86-b918-805cb7d92d2c', name: 'Golden video', price: 1500, currency: 'SEK', durationMinutes: 60, active: true },
  { id: '5a879086-2628-4294-85a3-d91a9d978da3', name: 'Reklam', price: 1200, currency: 'SEK', durationMinutes: 60, active: true },
  { id: '3897be1e-342f-4715-a271-db4ebdcbc0bf', name: 'video for tiktok', price: 900, currency: 'SEK', durationMinutes: 15, active: true },
];
const REKLAM = '5a879086-2628-4294-85a3-d91a9d978da3';
const KEY = 'unit-test-secret';
const id: SemanticTurnIdentity = { businessId: 3, channel: 'telegram', account: '8012345678', conversationId: 'c-1', eventId: 'evt-1' };
const incident = { question: 'Could you tell me the price of your Reklam service?', language: 'en',
  history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello!' }] };
const price = { serviceMention: 'Reklam', attributes: ['price'] as const, otherNeeds: false };

function sealed(input = incident, proposal = price, services: unknown = catalog) {
  const b = bindConfiguredSemantic(input, proposal, 3, services);
  assert.ok(b.ok, JSON.stringify(b));
  return sealConfiguredSemantic(KEY, id, input, (b as Extract<typeof b, { ok: true }>).contract);
}
const reason = (r: { ok: boolean }) => (r as { reason?: string }).reason ?? 'ok';

test('incident question binds to the Reklam stable id, the customer words and the current catalog revision', () => {
  const c = sealed();
  assert.equal(c.serviceId, REKLAM);
  assert.equal(c.anchorSource, 'question');
  assert.deepEqual(c.attributes, ['price']);
  assert.ok(configuredSemanticShapeValid(c));
  const v = validateConfiguredSemantic(KEY, id, incident, c, catalog);
  assert.deepEqual(v, { ok: true, request: { serviceId: REKLAM, serviceName: 'Reklam', attributes: ['price'], otherNeeds: false } });
});

test('bind refusals: never guesses identity, never trusts a model paraphrase or a foreign catalog', () => {
  const q = (question: string, history = incident.history) => ({ ...incident, question, history });
  assert.equal(reason(bindConfiguredSemantic(incident, null, 3, catalog)), 'NO_PROPOSAL');
  assert.equal(reason(bindConfiguredSemantic(incident, { ...price, attributes: [] }, 3, catalog)), 'NO_ATTRIBUTES');
  // Sol mention that is not in the customer's words (invented / translated) never binds.
  assert.equal(reason(bindConfiguredSemantic(incident, { ...price, serviceMention: 'Golden video' }, 3, catalog)), 'ANCHOR_NOT_CUSTOMER_WORDS');
  // Unknown and misspelt services do not bind.
  assert.equal(reason(bindConfiguredSemantic(q('How much is Reklamm?'), { ...price, serviceMention: 'Reklamm' }, 3, catalog)), 'UNKNOWN_SERVICE');
  assert.equal(reason(bindConfiguredSemantic(q('What does Massage cost?'), { ...price, serviceMention: 'Massage' }, 3, catalog)), 'UNKNOWN_SERVICE');
  // Two configured services named in the customer's words: ambiguous, regardless of which one Sol proposes.
  assert.equal(reason(bindConfiguredSemantic(q('Price of Reklam and Golden video?'), price, 3, catalog)), 'AMBIGUOUS_SERVICE');
  // Inactive service is not bindable.
  assert.equal(reason(bindConfiguredSemantic(incident, price, 3, catalog.map(s => s.id === REKLAM ? { ...s, active: false } : s))), 'UNKNOWN_SERVICE');
  // Cross-tenant row present: refuses the whole catalog.
  assert.equal(reason(bindConfiguredSemantic(incident, price, 3, [...catalog, { ...catalog[0], id: 'x', businessId: 4 }])), 'FOREIGN_CATALOG');
  assert.equal(reason(bindConfiguredSemantic(incident, price, 3, catalog.map(({ id: _i, ...s }) => s))), 'NO_STABLE_ID');
  assert.equal(reason(bindConfiguredSemantic(incident, price, 3, [])), 'NO_CATALOG');
  // An assistant turn never supplies identity, even for a referential follow-up.
  const assistantOnly = q('How much does it cost?', [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'We offer Reklam.' }]);
  assert.notEqual(reason(bindConfiguredSemantic(assistantOnly, price, 3, catalog)), 'ok');
});

test('operational and cancellation messages never bind or validate (Booking / cancellation authority unchanged)', () => {
  for (const question of ['Cancel my Reklam booking, how much was it?', 'What does it cost to cancel Reklam?', 'Vad kostar avbokning av Reklam?',
    'Book Reklam tomorrow, how much is it?'])
    assert.equal(reason(bindConfiguredSemantic({ ...incident, question }, price, 3, catalog)), 'OPERATIONAL', question);
  // A validly sealed contract replayed against an operational question of the same turn is refused (seal first, then authority).
  const operational = { ...incident, question: 'Cancel my Reklam booking, how much was it?' };
  const forced = sealConfiguredSemantic(KEY, id, operational, { ...sealed(), seal: undefined } as never);
  assert.equal(reason(validateConfiguredSemantic(KEY, id, operational, forced, catalog)), 'OPERATIONAL');
  // Persian "هزینه" (cost) is not a cancellation topic: it still binds.
  assert.equal(reason(bindConfiguredSemantic({ ...incident, question: 'هزینه خدمت Reklam چقدر است؟', language: 'fa' }, price, 3, catalog)), 'ok');
});

test('referential follow-up binds only to the latest prior customer turn', () => {
  const follow = { question: 'And how long does it take?', language: 'en', history: [{ role: 'user', content: 'How much is Reklam?' },
    { role: 'assistant', content: 'Reklam costs 1200 SEK.' }] };
  const b = bindConfiguredSemantic(follow, { serviceMention: 'Reklam', attributes: ['duration'], otherNeeds: false }, 3, catalog);
  assert.ok(b.ok);
  assert.equal((b as Extract<typeof b, { ok: true }>).contract.anchorSource, 'history');
  // Without a conversation reference the history is never consulted.
  const noRef = { ...follow, question: 'How long is a session?' };
  assert.notEqual(reason(bindConfiguredSemantic(noRef, { serviceMention: 'Reklam', attributes: ['duration'], otherNeeds: false }, 3, catalog)), 'ok');
});

test('seal binds the contract to tenant, channel, account, conversation, event, exact input and catalog revision', () => {
  const c = sealed();
  for (const [field, value] of [['businessId', 4], ['channel', 'whatsapp'], ['account', '1'], ['conversationId', 'c-2'], ['eventId', 'evt-2']] as const)
    assert.equal(reason(validateConfiguredSemantic(KEY, { ...id, [field]: value }, incident, c, catalog)), 'SEAL', field);
  assert.equal(reason(validateConfiguredSemantic(KEY, id, { ...incident, question: incident.question + ' ' }, c, catalog)), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, { ...incident, language: 'sv' }, c, catalog)), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, { ...incident, history: [] }, c, catalog)), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic('other-key', id, incident, c, catalog)), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic('', id, incident, c, catalog)), 'SEAL');
  // Forged fields with the original seal.
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, { ...c, serviceId: catalog[1].id }, catalog)), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, { ...c, attributes: ['price', 'duration'] }, catalog)), 'SEAL');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, { ...c, extra: 1 }, catalog)), 'MALFORMED');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, { ...c, v: 2 }, catalog)), 'MALFORMED');
  assert.throws(() => sealConfiguredSemantic('', id, incident, c), /configured_semantic_key_missing/u);
});

test('execution revalidates against the live catalog: stale, removed, renamed, value missing', () => {
  const c = sealed();
  const edit = (patch: object) => catalog.map(s => s.id === REKLAM ? { ...s, ...patch } : s);
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, c, edit({ price: 1300 }))), 'STALE_CATALOG');
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, c, catalog.filter(s => s.id !== REKLAM))), 'STALE_CATALOG');
  // Missing configured value: the seal is valid for that very catalog, but no value can be published.
  const noPrice = edit({ price: null });
  const c2 = sealed(incident, price, noPrice);
  assert.equal(reason(validateConfiguredSemantic(KEY, id, incident, c2, noPrice)), 'VALUE_MISSING');
});

test('routing-v3 is opt-in; routing-v2 body and decoding are unchanged', () => {
  assert.equal(routingContractVersion({}), 'routing-v2');
  assert.equal(routingContractVersion({ ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v9' }), 'routing-v2');
  // Phase 2: routing-v4 is now a real, separately opt-in contract (premise proposal); see grounded-reasoning.test.ts.
  assert.equal(routingContractVersion({ ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4' }), 'routing-v4');
  assert.equal(routingContractVersion({ ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3' }), 'routing-v3');
  const input = { message: incident.question, history: [], services: ['Reklam'], activeBooking: null } as never;
  const v2 = JSON.stringify(routingRequestBody(input, 'routing-v2'));
  // Recorded from the live revision 52ea182 (identical input): the flag-off request is byte-identical.
  assert.equal(createHash('sha256').update(v2).digest('hex'), '9f9cbc06564b1689f8a32764aefc80ebdc07449c36d593a9df48ccea64898602');
  const v3 = routingRequestBody(input, 'routing-v3') as any;
  assert.equal(v3.model, (routingRequestBody(input, 'routing-v2') as any).model);
  assert.deepEqual(v3.reasoning, (routingRequestBody(input, 'routing-v2') as any).reasoning);
  assert.equal(v3.max_output_tokens, (routingRequestBody(input, 'routing-v2') as any).max_output_tokens);
  assert.ok(!('informationRequest' in ROUTING_WIRE_SCHEMA.properties));
  assert.ok('informationRequest' in ROUTING_WIRE_SCHEMA_V3.properties);
  // The larger body stays within the existing per-request routing allowance (100M nano-USD).
  assert.ok(routingMaximumNanoUsd(Buffer.byteLength(JSON.stringify(v3))) < 100_000_000);
});

test('routing-v3 decode: malformed proposal is absent, never a routing failure; v2 rejects the field', () => {
  const base = { primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.95, requestsMutation: false, asksInformation: true,
    confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: incident.question, referencesResolved: false,
    languageSwitch: false, mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, bookingRequest: { serviceMention: '', affirmative: false },
    evidence: [{ quote: incident.question, intent: 'business_information' }] };
  const good = decodeRoutingUnderstanding({ ...base, informationRequest: price }, incident.question, 'routing-v3');
  assert.ok(good.ok);
  assert.deepEqual((good as any).value.informationRequest, price);
  for (const bad of [null, 'x', { ...price, attributes: ['cost'] }, { ...price, attributes: ['price', 'price'] }, { ...price, extra: 1 },
    { ...price, serviceMention: ' ' }, { ...price, attributes: [] }]) {
    const r = decodeRoutingUnderstanding({ ...base, informationRequest: bad }, incident.question, 'routing-v3');
    assert.ok(r.ok, JSON.stringify(bad));
    assert.equal((r as any).value.informationRequest, null);
  }
  assert.equal(reason(decodeRoutingUnderstanding(base, incident.question, 'routing-v3')), 'unexpected_field');
  assert.equal(reason(decodeRoutingUnderstanding({ ...base, informationRequest: price }, incident.question, 'routing-v2')), 'unexpected_field');
  const v2 = decodeRoutingUnderstanding(base, incident.question);
  assert.ok(v2.ok);
  assert.ok(!('informationRequest' in (v2 as any).value));
});

test('durable capture keeps only the allowlisted semantic shape', () => {
  const c = sealed();
  const captured = captureInput({ ...incident, semantic: c } as KnowledgeInput);
  assert.deepEqual(captured.semantic, c);
  assert.deepEqual(captureInput(incident as KnowledgeInput), incident);
  assert.throws(() => captureInput({ ...incident, semantic: { ...c, extra: 1 } } as never), /knowledge_invalid_input/u);
  assert.throws(() => captureInput({ ...incident, semantic: { ...c, seal: 'zz' } } as never), /knowledge_invalid_input/u);
  assert.equal(configuredSemanticCarriageEnabled({}), false);
  assert.equal(configuredSemanticCarriageEnabled({ ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true' }), true);
});
