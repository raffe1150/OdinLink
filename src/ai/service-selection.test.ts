/**
 * Closed-set semantic service selection v1: DETERMINISTIC validation tests.
 *
 * Every Sol output below is SCRIPTED (a mocked proposal). These tests prove what the application does with a proposal: membership,
 * tenant, revision, anchoring, ambiguity, truncation, sealing, revalidation, routing request shape and default-off compatibility.
 * They do NOT measure whether the real model selects the right service for a native expression; that is genuine semantic performance and
 * needs the owner-run real-Sol canary (see the Phase 6A report).
 *
 * Catalog names/prices/durations mirror the read-only tenant-3 capture tests/fixtures/business-information-tenant3.json (2026-09-30,
 * six active services, no aliases, no ids in the capture). Stable ids here are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindConfiguredSemantic, sealConfiguredSemantic, validateConfiguredSemantic, type SemanticTurnIdentity } from './configured-service-semantics';
import { configuredSemanticShapeValid } from './configured-semantic-shape';
import { buildServiceInventory, decodeServiceSelection, serviceClarificationNames, serviceClarificationReply, serviceInventoryWire,
  serviceSelectionDecision, serviceSelectionOwnerScoped, SERVICE_INVENTORY_LIMITS, SERVICE_SELECTION_INSTRUCTION, SERVICE_SELECTION_VERIFIER_INSTRUCTION,
  type ServiceInventory } from './service-selection';
import { decodeRoutingUnderstanding, routingWireSchema } from './understanding/routing/contract';
import { routingMaximumNanoUsd, routingRequestBody } from './understanding/routing/money';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, type RoutingClassifierInput } from './understanding/routing/runtime';
import { decideRoute } from './understanding/routing/policy';
import { prepareMixedAuthority } from '../p2/mixed-reference-authority';

const ID = { consult: 'svc-0001-consultation', test: 'svc-0002-test', tiktok: 'svc-0003-tiktok', golden: 'svc-0004-golden', reklam: 'svc-0005-reklam',
  instagram: 'svc-0006-instagram' };
const catalog = [
  { id: ID.consult, name: 'Video Consultation', price: 300, currency: 'SEK', durationMinutes: 60, active: true },
  { id: ID.test, name: 'test', price: 150, currency: 'SEK', durationMinutes: 40, active: true },
  { id: ID.tiktok, name: 'video for tiktok', price: 900, currency: 'SEK', durationMinutes: 15, active: true },
  { id: ID.golden, name: 'Golden video', price: 1500, currency: 'SEK', durationMinutes: 60, active: true },
  { id: ID.reklam, name: 'Reklam', price: 1200, currency: 'SEK', durationMinutes: 60, active: true },
  { id: ID.instagram, name: 'video for Instagram', price: 500, currency: 'SEK', durationMinutes: 1, active: true },
];
const KEY = 'unit-test-secret';
const turn: SemanticTurnIdentity = { businessId: 3, channel: 'telegram', account: '8012345678', conversationId: 'c-1', eventId: 'evt-1' };
const ref = (inventory: ServiceInventory, serviceId: string) => inventory.entries.find(e => e.serviceId === serviceId)!.ref;
const reason = (r: { ok: boolean }) => (r as { reason?: string }).reason ?? 'ok';
const input = (question: string, language = 'sv', history: { role: string; content: string }[] = []) => ({ question, language, history });
type Span = { kind: 'price' | 'duration' | 'documentary'; start: number; end: number };
const spans = (q: string, parts: [Span['kind'], string][]): Span[] => {
  let at = 0;
  return parts.map(([kind, p]) => { const start = q.indexOf(p, at); assert.ok(start >= 0, p); at = start + p.length; return { kind, start, end: start + p.length }; });
};

// The exact incidents.
const SV = 'Hej! Jag funderar på att boka en video för TikTok. Vad kostar det, hur lång tid behöver jag avsätta och finns det något jag behöver tänka på inför mitt första besök?';
const SV_SPANS = spans(SV, [['price', 'Hej! Jag funderar på att boka en video för TikTok. Vad kostar det'], ['duration', 'hur lång tid behöver jag avsätta'],
  ['documentary', 'och finns det något jag behöver tänka på inför mitt första besök']]);
const EN = 'hi,How much does a Video Consultation cost, how long does it take, and which entrance should I use when I arrive?';
const EN_SPANS = spans(EN, [['price', 'hi,How much does a Video Consultation cost'], ['duration', 'how long does it take'],
  ['documentary', 'and which entrance should I use when I arrive']]);

function selected(question: string, mention: string, serviceId: string, opts: { requirements?: Span[]; history?: { role: string; content: string }[];
  services?: unknown; inventory?: ServiceInventory; status?: 'selected' | 'multiple' | 'ambiguous' | 'unknown' | 'none'; refs?: string[]; language?: string } = {}) {
  const services = opts.services ?? catalog;
  const inventory = opts.inventory ?? buildServiceInventory(3, services, question)!;
  const status = opts.status ?? 'selected';
  const refs = opts.refs ?? (status === 'selected' ? [ref(inventory, serviceId)] : []);
  const proposal = { serviceMention: mention, attributes: ['price', 'duration'] as const, otherNeeds: !!opts.requirements,
    ...(opts.requirements ? { requirements: opts.requirements } : {}), serviceSelection: { status, refs } };
  const words = input(question, opts.language ?? 'sv', opts.history ?? []);
  return { words, inventory, services, bound: bindConfiguredSemantic(words, proposal, 3, services, { selection: inventory }),
    legacy: bindConfiguredSemantic(words, proposal, 3, services) };
}

test('activation is default-off and pinned to exactly one tenant:channel:durable conversation', () => {
  const scope = { businessId: 3, channel: 'telegram', conversationId: 'a1b2c3d4-0000-4000-8000-000000000001' };
  assert.equal(serviceSelectionOwnerScoped(scope, {}), false);
  for (const value of ['3:telegram:a1b2c3d4-0000-4000-8000-000000000002', '4:telegram:a1b2c3d4-0000-4000-8000-000000000001',
    '3:whatsapp:a1b2c3d4-0000-4000-8000-000000000001', `3:telegram:${scope.conversationId},3:telegram:x`, '3:web:x', 'true', ' '])
    assert.equal(serviceSelectionOwnerScoped(scope, { ODINLINK_SEMANTIC_SERVICE_SELECTION_OWNER_CONVERSATION: value }), false, value);
  assert.equal(serviceSelectionOwnerScoped(scope, { ODINLINK_SEMANTIC_SERVICE_SELECTION_OWNER_CONVERSATION: `3:telegram:${scope.conversationId}` }), true);
});

test('default-off routing request: without an inventory the body, schema name and schema are byte-identical to before', () => {
  for (const mixed of [undefined, true, 'indexed-v1'] as const) {
    const base: RoutingClassifierInput = { message: SV, history: [], booking: null, conversationLanguage: null, pendingClarification: null,
      ...(mixed ? { mixedRequirements: mixed } : {}) };
    const before = routingRequestBody(base, 'routing-v4');
    assert.deepEqual(routingRequestBody({ ...base, serviceInventory: undefined }, 'routing-v4'), before);
    assert.doesNotMatch(JSON.stringify(before), /serviceSelection|servicesComplete|service_selection/u);
    assert.deepEqual(routingWireSchema('routing-v4', mixed ?? false, []), routingWireSchema('routing-v4', mixed ?? false));
    // routing-v2/v3 never carry selection even if an inventory is supplied.
    const inv = serviceInventoryWire(buildServiceInventory(3, catalog, SV)!);
    assert.deepEqual(routingRequestBody({ ...base, mixedRequirements: undefined, serviceInventory: inv }, 'routing-v3'),
      routingRequestBody({ ...base, mixedRequirements: undefined }, 'routing-v3'));
  }
});

test('inventory: tenant-scoped catalog projection with temporary references; no ids, prices or durations reach the wire', () => {
  const inventory = buildServiceInventory(3, catalog, SV)!;
  assert.equal(inventory.complete, true);
  assert.deepEqual(inventory.entries.map(e => e.ref), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  assert.equal(buildServiceInventory(3, catalog, 'another message')!.hash, inventory.hash, 'complete inventories do not depend on the message');
  const wire = JSON.stringify(serviceInventoryWire(inventory));
  for (const forbidden of [...Object.values(ID), '900', '1500', 'SEK', 'durationMinutes', 'price']) assert.ok(!wire.includes(forbidden), forbidden);
  // Fail closed: foreign rows, duplicate ids, no catalog, no tenant.
  assert.equal(buildServiceInventory(3, [...catalog, { id: 'x', name: 'Foreign', business_id: 4 }], SV), null);
  assert.equal(buildServiceInventory(3, [...catalog, { ...catalog[0] }], SV), null);
  assert.equal(buildServiceInventory(3, [], SV), null);
  assert.equal(buildServiceInventory(0, catalog, SV), null);
  // Inactive services are never offered; a service without a stable id makes the inventory incomplete.
  assert.ok(!buildServiceInventory(3, catalog.map(s => s.id === ID.tiktok ? { ...s, active: false } : s), SV)!.entries.some(e => e.serviceId === ID.tiktok));
  assert.equal(buildServiceInventory(3, [...catalog, { name: 'No id service', price: 1, currency: 'SEK', durationMinutes: 1 }], SV)!.complete, false);
  // Labels are data: control characters are flattened, descriptions are bounded, aliases are offered.
  const odd = buildServiceInventory(3, [{ id: 'a', name: 'Line\nbreak', description: 'x'.repeat(500), aliases: ['Alias one', 'y'.repeat(200)] }], 'q')!;
  assert.deepEqual(odd.entries[0].labels, ['Line break', 'Alias one']);
  assert.equal(odd.entries[0].description!.length, SERVICE_INVENTORY_LIMITS.descriptionChars);
});

test('inventory hash binds tenant, revision, offered ids and labels (alias or id change is detected even when the revision is not)', () => {
  const inventory = buildServiceInventory(3, catalog, SV)!;
  assert.notEqual(buildServiceInventory(3, catalog.map(s => s.id === ID.tiktok ? { ...s, aliases: ['TikTok-video'] } : s), SV)!.hash, inventory.hash);
  assert.notEqual(buildServiceInventory(3, catalog.map(s => s.id === ID.tiktok ? { ...s, id: 'svc-new' } : s), SV)!.hash, inventory.hash);
  assert.notEqual(buildServiceInventory(3, catalog.map(s => s.id === ID.tiktok ? { ...s, price: 950 } : s), SV)!.hash, inventory.hash);
  assert.notEqual(buildServiceInventory(5, catalog, SV)!.hash, inventory.hash);
});

test('truncated inventory: bounded, marked incomplete, exact customer mentions offered first', () => {
  const many = Array.from({ length: 45 }, (_, i) => ({ id: `svc-${i}`, name: `Service number ${i}`, price: 100 + i, currency: 'SEK', durationMinutes: 30 }));
  const inventory = buildServiceInventory(3, many, 'What does Service number 44 cost?')!;
  assert.equal(inventory.complete, false);
  assert.equal(inventory.entries.length, SERVICE_INVENTORY_LIMITS.services);
  assert.equal(inventory.entries[0].serviceId, 'svc-44');
  assert.ok(Buffer.byteLength(JSON.stringify(serviceInventoryWire(inventory))) <= SERVICE_INVENTORY_LIMITS.wireBytes + 200);
});

test('routing request with an inventory: data payload, closed enum of references, instruction, schema variant, bounded reservation', () => {
  const inventory = buildServiceInventory(3, catalog, SV)!;
  const base: RoutingClassifierInput = { message: SV, history: [], booking: null, conversationLanguage: null, pendingClarification: null, mixedRequirements: 'indexed-v1' };
  const before = routingRequestBody(base, 'routing-v4'), after = routingRequestBody({ ...base, serviceInventory: serviceInventoryWire(inventory) }, 'routing-v4');
  const payload = JSON.parse(after.input as string);
  assert.deepEqual(payload.services.map((s: { ref: string }) => s.ref), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  assert.equal(payload.servicesComplete, true);
  assert.ok((after.instructions as string).endsWith(SERVICE_SELECTION_INSTRUCTION));
  assert.ok((after.instructions as string).startsWith(before.instructions as string));
  const format = (after.text as { format: { name: string; schema: any } }).format;
  assert.equal(format.name, 'odinlink_semantic_routing_v4_mixed_indexed_v1_service_selection_v1');
  assert.deepEqual(format.schema.properties.informationRequest.properties.serviceSelection.properties.refs.items.enum, ['S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  assert.ok(format.schema.properties.informationRequest.required.includes('serviceSelection'));
  // Same model, effort, output limit and money stage; reservation grows only with the request bytes (no extra call).
  for (const k of ['model', 'reasoning', 'max_output_tokens', 'store'] as const) assert.deepEqual(after[k], before[k]);
  const size = (b: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(b));
  const delta = size(after) - size(before);
  assert.ok(delta > 0 && delta < 4_000, `request delta ${delta} bytes`);
  assert.ok(routingMaximumNanoUsd(size(after)) - routingMaximumNanoUsd(size(before)) < 10_000_000, 'reservation delta under $0.01');
  console.log('[Phase6A measurement]', JSON.stringify({ requestBytesBefore: size(before), requestBytesAfter: size(after), deltaBytes: delta,
    reservationNanoBefore: routingMaximumNanoUsd(size(before)), reservationNanoAfter: routingMaximumNanoUsd(size(after)) }));
});

const v4 = (informationRequest: Record<string, unknown>, o: Record<string, unknown> = {}) => ({ primaryIntent: 'business_information', secondaryIntents: [],
  confidence: 0.95, requestsMutation: false, asksInformation: true, confirmation: 'none', continuesActiveBooking: false, language: 'sv',
  resolvedQuestion: SV, referencesResolved: false, languageSwitch: false, bookingRequest: { serviceMention: '', affirmative: false },
  mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' }, evidence: [], clarificationCandidates: [], informationRequest, ...o });
const info = (serviceSelection?: unknown) => ({ serviceMention: 'video för TikTok', attributes: ['price', 'duration'], otherNeeds: false, premise: null,
  ...(serviceSelection === undefined ? {} : { serviceSelection }) });

test('decode: a valid selection is carried; malformed, foreign or contradictory selections are absent and never fail the route', () => {
  const refs = ['S1', 'S2', 'S3'];
  const decoded = (sel: unknown) => {
    const d = decodeRoutingUnderstanding(v4(info(sel)), SV, 'routing-v4', false, undefined, refs);
    assert.ok(d.ok);
    return (d as any).value.informationRequest;
  };
  assert.deepEqual(decoded({ status: 'selected', refs: ['S3'] }).serviceSelection, { status: 'selected', refs: ['S3'] });
  for (const bad of [{ status: 'selected', refs: ['S9'] }, { status: 'selected', refs: ['S1', 'S2'] }, { status: 'ambiguous', refs: ['S1'] },
    { status: 'unknown', refs: ['S1'] }, { status: 'guess', refs: [] }, { status: 'selected', refs: ['S3'], extra: 1 }, null]) {
    const request = decoded(bad);
    assert.ok(request, JSON.stringify(bad));
    assert.equal(request.serviceSelection, undefined, JSON.stringify(bad));
  }
  assert.equal(decodeServiceSelection({ status: 'multiple', refs: ['S1', 'S1'] }, refs), undefined);
  // Without an offered inventory the field stays unexpected exactly as before.
  const legacy = decodeRoutingUnderstanding(v4(info({ status: 'selected', refs: ['S3'] })), SV, 'routing-v4');
  assert.ok(legacy.ok);
  assert.equal((legacy as any).value.informationRequest, null);
});

test('exact Swedish incident: BEFORE lexical binding refuses; AFTER the selected stable id binds with the customer words and indexed spans', () => {
  const { bound, legacy, words, services } = selected(SV, 'video för TikTok', ID.tiktok, { requirements: SV_SPANS });
  assert.equal(reason(legacy), 'UNKNOWN_SERVICE');
  assert.ok(bound.ok, JSON.stringify(bound));
  const c = (bound as any).contract;
  assert.equal(c.serviceId, ID.tiktok);
  assert.equal(c.anchor, 'video för TikTok');
  assert.equal(c.anchorSource, 'question');
  assert.deepEqual(c.requirements, SV_SPANS);
  assert.equal(c.selection.v, 'closed-set-v1');
  const sealed = sealConfiguredSemantic(KEY, turn, words, c);
  assert.ok(configuredSemanticShapeValid(sealed));
  assert.ok(Buffer.byteLength(JSON.stringify(sealed)) <= 2048);
  const v = validateConfiguredSemantic(KEY, turn, words, sealed, services);
  assert.ok(v.ok, JSON.stringify(v));
  assert.deepEqual((v as any).request, { serviceId: ID.tiktok, serviceName: 'video for tiktok', attributes: ['price', 'duration'], otherNeeds: true,
    selection: 'closed-set-v1', requirements: SV_SPANS });
});

test('English control: identical stable identity through selection and through the unchanged lexical path', () => {
  const { bound, legacy } = selected(EN, 'Video Consultation', ID.consult, { requirements: EN_SPANS, language: 'en' });
  assert.equal((legacy as any).contract.serviceId, ID.consult);
  assert.equal((bound as any).contract.serviceId, ID.consult);
  assert.equal((legacy as any).contract.selection, undefined, 'lexical contracts carry no selection and keep their seal material');
});

test('native expressions in all six languages bind the intended service (no English catalog name in the customer text)', () => {
  const cases: [string, string, string, string][] = [
    ['en', 'What does one of your TikTok clips cost and how long is it?', 'TikTok clips', ID.tiktok],
    ['en', 'How much is the consultation over a video call, and how long?', 'consultation over a video call', ID.consult],
    ['sv', 'Vad kostar en TikTok-video och hur lång tid tar den?', 'TikTok-video', ID.tiktok],
    ['sv', 'Vad kostar er guldvideo och hur lång är den?', 'guldvideo', ID.golden],
    ['sv', 'Vad kostar en tiktok vidoe, hur länge håller ni på?', 'tiktok vidoe', ID.tiktok],
    ['de', 'Was kostet ein Video für TikTok und wie lange dauert es?', 'Video für TikTok', ID.tiktok],
    ['de', 'Was kostet eine Videoberatung und wie lange dauert sie?', 'Videoberatung', ID.consult],
    ['es', '¿Cuánto cuesta un vídeo para TikTok y cuánto dura?', 'vídeo para TikTok', ID.tiktok],
    ['es', '¿Cuánto cuesta el video dorado y cuánto dura?', 'video dorado', ID.golden],
    ['fa', 'هزینه ویدیو برای تیک‌تاک چقدر است و چقدر طول می‌کشد؟', 'ویدیو برای تیک‌تاک', ID.tiktok],
    ['fa', 'قیمت ویدیوی تبلیغاتی چقدر است و چقدر طول می‌کشد؟', 'ویدیوی تبلیغاتی', ID.reklam],
    ['ar', 'كم سعر فيديو تيك توك وكم يستغرق؟', 'فيديو تيك توك', ID.tiktok],
    ['ar', 'كم تكلفة فيديو إنستغرام وكم مدته؟', 'فيديو إنستغرام', ID.instagram],
  ];
  for (const [language, question, mention, serviceId] of cases) {
    const { bound, legacy } = selected(question, mention, serviceId, { language });
    assert.notEqual(reason(legacy), 'ok', `${language}: lexical binding cannot bind ${mention}`);
    assert.ok(bound.ok, `${language} ${question}: ${JSON.stringify(bound)}`);
    assert.equal((bound as any).contract.serviceId, serviceId);
    assert.equal((bound as any).contract.anchor, mention);
  }
});

test('multiple, ambiguous, unknown and documentary-only proposals never bind an identity', () => {
  const inventory = buildServiceInventory(3, catalog, 'q')!;
  const r = (status: any, refs: string[]) => reason(selected('Vad kostar en video och hur lång tid tar det?', 'video', ID.tiktok, { status, refs, inventory }).bound);
  assert.equal(r('multiple', [ref(inventory, ID.tiktok), ref(inventory, ID.instagram)]), 'MULTIPLE_SERVICES');
  assert.equal(r('ambiguous', [ref(inventory, ID.tiktok), ref(inventory, ID.instagram), ref(inventory, ID.golden)]), 'AMBIGUOUS_SERVICE');
  assert.equal(r('unknown', []), 'UNKNOWN_SERVICE');
  assert.equal(r('none', []), 'NO_SERVICE');
  // Documentary-only: no configured attributes, nothing to bind.
  const doc = bindConfiguredSemantic(input('Finns det parkering?'), { serviceMention: 'parkering', attributes: [], otherNeeds: true,
    serviceSelection: { status: 'none', refs: [] } }, 3, catalog, { selection: inventory });
  assert.equal(reason(doc), 'NO_ATTRIBUTES');
});

test('clarification: ambiguous asks with the catalog names; unknown lists the short complete catalog; only on the information lane', () => {
  const inventory = buildServiceInventory(3, catalog, 'q')!;
  const ambiguous = { status: 'ambiguous' as const, refs: [ref(inventory, ID.tiktok), ref(inventory, ID.instagram)] };
  assert.deepEqual(serviceClarificationNames(inventory, ambiguous), ['video for tiktok', 'video for Instagram']);
  assert.equal(serviceClarificationNames(inventory, { status: 'unknown', refs: [] })!.length, 6);
  assert.equal(serviceClarificationNames(inventory, { status: 'selected', refs: ['S1'] }), null);
  const replies = Object.fromEntries(['en', 'sv', 'de', 'es', 'fa', 'ar'].map(l => [l, serviceClarificationReply(l, ['video for tiktok', 'video for Instagram'])]));
  assert.equal(replies.sv, 'Vilken tjänst menar du: ”video for tiktok” eller ”video for Instagram”?');
  assert.equal(replies.en, 'Which service do you mean: “video for tiktok” or “video for Instagram”?');
  for (const [l, text] of Object.entries(replies)) assert.ok(text.includes('video for tiktok') && text.includes('video for Instagram'), l);
  assert.equal(serviceClarificationReply('sv', []), 'Vilken av våra tjänster menar du?');
  // The decision conversion: information lane only, never booking, never a selected or absent proposal.
  const knowledge = decideRoute({ kind: 'ok', value: (decodeRoutingUnderstanding(v4(info(ambiguous)), SV, 'routing-v4', false, undefined,
    inventory.entries.map(e => e.ref)) as any).value }, { activeBooking: null }, { knowledgeAdmitted: true, explicitAction: false });
  assert.equal(knowledge.lane, 'knowledge');
  const clarify = serviceSelectionDecision(knowledge, inventory)!;
  assert.equal(clarify.lane, 'clarify');
  assert.equal(clarify.knowledge, 'deny');
  assert.deepEqual(clarify.serviceClarification, ['video for tiktok', 'video for Instagram']);
  assert.equal(serviceSelectionDecision(knowledge, undefined), knowledge, 'no inventory (feature off) → unchanged');
  const booking = Object.freeze({ ...knowledge, lane: 'booking' as const, knowledge: 'deny' as const });
  assert.equal(serviceSelectionDecision(booking, inventory), booking);
  const chosen = Object.freeze({ ...knowledge, information: { ...knowledge.information!, serviceSelection: { status: 'selected' as const, refs: ['S3'] } } });
  assert.equal(serviceSelectionDecision(chosen, inventory), chosen);
});

test('a valid but WRONG model reference binds deterministically, is marked for the verifier, and an exact contrary mention refuses it', () => {
  // Deterministic code cannot know that "video för TikTok" is not "Golden video": membership is proven, meaning is not.
  const wrong = selected(SV, 'video för TikTok', ID.golden, { requirements: SV_SPANS });
  assert.ok(wrong.bound.ok);
  assert.equal((wrong.bound as any).contract.selection.v, 'closed-set-v1');
  // The mixed plan then tells the independent verifier to confirm the identity against the original words (service issue otherwise).
  const sealed = sealConfiguredSemantic(KEY, turn, wrong.words, (wrong.bound as any).contract);
  const request = (validateConfiguredSemantic(KEY, turn, wrong.words, sealed, catalog) as any).request;
  const task: any = { turnId: 't', eventId: 'evt-1', scope: { businessId: 3, channel: 'telegram', providerAccount: 'a', conversationId: 'c-1' },
    input: { question: SV, language: 'sv', history: [], semantic: sealed } };
  const reader: any = { requirePartition: true, excluded: () => false, configuredRequest: () => request };
  const plan = prepareMixedAuthority(task, catalog, 1, reader, false);
  assert.ok(plan, 'mixed plan is prepared for the bound identity');
  assert.equal((plan as any).serviceSelected, true);
  assert.match(SERVICE_SELECTION_VERIFIER_INSTRUCTION, /Independently confirm/u);
  // Lexical contracts never carry the marker (unchanged verifier instructions).
  const lexical = selected(EN, 'Video Consultation', ID.consult, { requirements: EN_SPANS, language: 'en' });
  const lexicalSealed = sealConfiguredSemantic(KEY, turn, lexical.words, (lexical.legacy as any).contract);
  const lexicalRequest = (validateConfiguredSemantic(KEY, turn, lexical.words, lexicalSealed, catalog) as any).request;
  const lexicalPlan = prepareMixedAuthority({ ...task, input: { question: EN, language: 'en', history: [], semantic: lexicalSealed } }, catalog, 1,
    { ...reader, configuredRequest: () => lexicalRequest }, false);
  assert.ok(lexicalPlan);
  assert.equal((lexicalPlan as any).serviceSelected, undefined);
  // The customer names a different catalog service exactly: the model choice is refused.
  assert.equal(reason(selected('Vad kostar Reklam och hur lång tid tar det?', 'Reklam', ID.tiktok).bound), 'AMBIGUOUS_SERVICE');
  // A sub-label inside the selected label is not contrary ("video" in "video for tiktok" is not another service here).
  assert.ok(selected('Vad kostar video for tiktok egentligen och hur länge?', 'video for tiktok', ID.tiktok).bound.ok);
});

test('forged, foreign, cross-tenant and stale references are refused at binding and at execution', () => {
  const inventory = buildServiceInventory(3, catalog, SV)!;
  // A reference that was never offered.
  assert.equal(reason(selected(SV, 'video för TikTok', ID.tiktok, { refs: ['S99'] }).bound), 'SELECTION_INVALID');
  // An inventory from another tenant, or one built before a catalog change.
  const foreign = buildServiceInventory(4, catalog, SV)!;
  assert.equal(reason(selected(SV, 'video för TikTok', ID.tiktok, { inventory: foreign, refs: ['S3'] }).bound), 'STALE_INVENTORY');
  const changed = catalog.map(s => s.id === ID.tiktok ? { ...s, price: 950 } : s);
  assert.equal(reason(selected(SV, 'video för TikTok', ID.tiktok, { inventory, refs: [ref(inventory, ID.tiktok)], services: changed }).bound), 'STALE_INVENTORY');
  // Execution: tampered contracts, another tenant, catalog updates between routing and execution.
  const ok = selected(SV, 'video för TikTok', ID.tiktok, { requirements: SV_SPANS });
  const sealed = sealConfiguredSemantic(KEY, turn, ok.words, (ok.bound as any).contract);
  const check = (value: unknown, services: unknown = catalog, id = turn) => reason(validateConfiguredSemantic(KEY, id, ok.words, value, services));
  assert.equal(check(sealed), 'ok');
  assert.equal(check({ ...sealed, serviceId: ID.golden }), 'SEAL');
  assert.equal(check({ ...sealed, selection: { v: 'closed-set-v1', inventory: 'f'.repeat(64) } }), 'SEAL');
  assert.equal(check({ ...sealed, selection: { v: 'closed-set-v2', inventory: sealed.selection!.inventory } }), 'MALFORMED');
  const { selection: _dropped, ...withoutSelection } = sealed;
  assert.equal(check(withoutSelection), 'SEAL', 'stripping the selection marker breaks the seal');
  assert.equal(check(sealed, catalog, { ...turn, businessId: 4 }), 'SEAL');
  assert.equal(check(sealed, changed), 'STALE_CATALOG');
  assert.equal(check(sealed, catalog.map(s => s.id === ID.tiktok ? { ...s, aliases: ['TikTok-video'] } : s)), 'STALE_CATALOG', 'alias change');
  assert.equal(check(sealed, catalog.map(s => s.id === ID.tiktok ? { ...s, active: false } : s)), 'STALE_CATALOG', 'deactivated');
  assert.equal(check(sealed, catalog.filter(s => s.id !== ID.tiktok)), 'STALE_CATALOG', 'deleted');
  assert.equal(check(sealed, [...catalog, { id: 'x', name: 'Foreign', business_id: 4 }]), 'STALE_CATALOG', 'foreign row');
});

test('truncated inventory: a selection is never accepted only because the candidate was visible', () => {
  const many = [...Array.from({ length: 44 }, (_, i) => ({ id: `svc-${i}`, name: `Paket ${i}`, price: 100, currency: 'SEK', durationMinutes: 30 })),
    ...catalog];
  const question = 'Vad kostar en video för TikTok och hur lång tid tar det?';
  const inventory = buildServiceInventory(3, many, question)!;
  assert.equal(inventory.complete, false);
  const visible = inventory.entries[0].serviceId;
  assert.equal(reason(selected(question, 'video för TikTok', visible, { services: many, inventory }).bound), 'INVENTORY_INCOMPLETE');
  // Exact customer words naming a visible service still bind (lexical agreement).
  const exact = 'Vad kostar Paket 3 och hur lång tid tar det?';
  const exactInventory = buildServiceInventory(3, many, exact)!;
  assert.ok(selected(exact, 'Paket 3', 'svc-3', { services: many, inventory: exactInventory }).bound.ok);
});

test('conversation-context reference: the earlier customer words anchor the identity; assistant words never do', () => {
  const history = [{ role: 'user', content: 'Jag är intresserad av en video för TikTok.' }, { role: 'assistant', content: 'Vad roligt! Vi gör video for tiktok.' }];
  const { bound, words } = selected('Vad kostar den och hur lång tid tar det?', 'video för TikTok', ID.tiktok, { history });
  assert.ok(bound.ok, JSON.stringify(bound));
  assert.equal((bound as any).contract.anchorSource, 'history');
  const sealed = sealConfiguredSemantic(KEY, turn, words, (bound as any).contract);
  assert.equal(reason(validateConfiguredSemantic(KEY, turn, words, sealed, catalog)), 'ok');
  // Words only the assistant wrote are not customer words.
  assert.equal(reason(selected('Vad kostar den och hur länge?', 'video for tiktok', ID.tiktok, { history }).bound), 'ANCHOR_NOT_CUSTOMER_WORDS');
  // The latest message names another service exactly: never re-anchored to history.
  assert.equal(reason(selected('Och Reklam, vad kostar den och hur länge?', 'video för TikTok', ID.tiktok, { history }).bound), 'AMBIGUOUS_SERVICE');
});

test('booking intent separation: an action request never carries a configured contract, whatever was selected', () => {
  const { bound } = selected('Jag vill boka en video för TikTok imorgon kl 10, vad kostar det och hur länge tar det?', 'video för TikTok', ID.tiktok);
  assert.equal(reason(bound), 'OPERATIONAL');
});

test('runtime: the inventory reaches the classifier only as references and labels, decodes with them, and is observed content-free', async () => {
  const previous = process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT;
  process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT = 'routing-v4';
  try {
    const inventory = buildServiceInventory(3, catalog, SV)!;
    const inputs: RoutingClassifierInput[] = [], observed: any[] = [];
    const runtime = (mode: string) => new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: mode,
      ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '3:telegram:c1' }),
      observe: o => observed.push(o),
      classifier: { classify: async (i: RoutingClassifierInput) => { inputs.push(i); return { output: v4(info({ status: 'selected', refs: [ref(inventory, ID.tiktok)] })) }; } } });
    const routeTurn = (key: string, o: Record<string, unknown> = {}) => ({ businessId: 3, channel: 'telegram', conversationId: 'c1', turnKey: key,
      spendKey: 'b'.repeat(64), message: SV, context: { activeBooking: null }, legacy: { knowledgeAdmitted: true, explicitAction: false }, ...o });
    const result = await runtime('owner').route(routeTurn('k1', { serviceInventory: inventory }));
    assert.equal(result.applied?.lane, 'knowledge');
    assert.deepEqual(result.applied?.information?.serviceSelection, { status: 'selected', refs: ['S3'] });
    const wire = JSON.stringify(inputs[0].serviceInventory);
    assert.ok(wire.includes('video for tiktok') && !wire.includes(ID.tiktok));
    assert.deepEqual(observed[0].serviceSelection, { offered: 6, complete: true, status: 'selected' });
    // Without an inventory, or with one for another tenant: nothing is offered and the field is not decoded.
    await runtime('owner').route(routeTurn('k2'));
    assert.equal(inputs[1].serviceInventory, undefined);
    await runtime('owner').route(routeTurn('k3', { serviceInventory: buildServiceInventory(4, catalog, SV)! }));
    assert.equal(inputs[2].serviceInventory, undefined);
    assert.equal(observed.at(-1).serviceSelection, undefined);
  } finally {
    if (previous === undefined) delete process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT; else process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT = previous;
  }
});

test('default-off binding: a proposal without the offered inventory takes exactly the unchanged lexical path', () => {
  const words = input(SV);
  const proposal = { serviceMention: 'video för TikTok', attributes: ['price', 'duration'] as const, otherNeeds: true, requirements: SV_SPANS };
  const plain = bindConfiguredSemantic(words, proposal, 3, catalog);
  const withSelection = bindConfiguredSemantic(words, { ...proposal, serviceSelection: { status: 'selected', refs: ['S3'] } }, 3, catalog);
  assert.deepEqual(withSelection, plain);
  assert.equal(reason(plain), 'UNKNOWN_SERVICE');
});
