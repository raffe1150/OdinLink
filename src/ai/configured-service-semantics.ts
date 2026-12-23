/**
 * Configured-service semantic contract v1 (hybrid: Sol understands, deterministic code binds).
 *
 * Sol's existing routing stage (routing-v3 wire contract, same single call) proposes WHICH configured attributes the customer asks about and
 * the customer's exact words naming the service. That proposal is never authority. This module:
 *   1. binds the proposal deterministically to exactly one ACTIVE service of the CURRENT tenant catalog, by its stable id, only when the
 *      customer's own words (the latest message, or the latest prior customer turn for a referential follow-up) name that service;
 *   2. seals the bound contract to the durable turn identity (tenant, channel, account, conversation, inbound event), the exact
 *      customer input and the catalog revision with a server-side HMAC, so a stored contract cannot be forged, replayed onto another turn or
 *      reused after the catalog changed;
 *   3. re-validates it at execution against the live catalog.
 * It never supplies a configured value (values come only from the current catalog evidence the existing answer path captures and pins),
 * never replaces the customer's words, and never authorizes publication: extraction, entailment verification, completeness and
 * finalization authority are unchanged.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { requirementSpansMatch, type RequirementSpan } from './mixed-requirement-partition';
import { hasServiceName } from './source-aware-service-proposal';
import { configuredServiceEvidence } from './configured-service-evidence';
import { hasConversationReference } from './conversation-intent-continuity';
import { normalizeForQuote, quoteIncluded } from './understanding/routing/contract';
import { hasCancellationInformationTopic } from './cancellation-information';
import { isExplicitBusinessActionRequest } from './business-information';
import { validateCustomerPremise, type PremiseProposal, type PremiseRefusal } from './grounded-reasoning';

import { buildServiceInventory, contraryServiceNamed, customerWordsNameService, resolveServiceSelection, SERVICE_SELECTION_VERSION,
  type ServiceInventory, type ServiceSelectionProposal } from './service-selection';
import { CONFIGURED_ATTRIBUTES, CONFIGURED_SEMANTIC_SELECTION_VERSION, CONFIGURED_SEMANTIC_VERSION, configuredSemanticShapeValid, type ConfiguredAttribute,
  type ConfiguredSemanticContract } from './configured-semantic-shape';
export { CONFIGURED_ATTRIBUTES, CONFIGURED_SEMANTIC_VERSION, configuredSemanticShapeValid, type ConfiguredAttribute, type ConfiguredSemanticContract };
/** Sol's proposal as decoded from the routing stage (untrusted). */
export type InformationProposal = Readonly<{ serviceMention: string; attributes: readonly ConfiguredAttribute[]; otherNeeds: boolean;
  /** routing-v4 customer-premise proposal (grounded-reasoning-v1); bound only when the caller enables premises. */
  premise?: PremiseProposal; requirements?: readonly RequirementSpan[];
  /** Closed-set service selection v1 proposal (untrusted); honoured only with the inventory it was offered from. */
  serviceSelection?: ServiceSelectionProposal }>;
/** The authenticated inbound message the durable task was accepted for (provider event within its tenant/channel/account/conversation).
 * Known identically at attachment and at execution; the database deduplicates on it, so one contract belongs to exactly one turn. */
export type SemanticTurnIdentity = Readonly<{ businessId: number; channel: string; account: string; conversationId: string; eventId: string }>;
type Input = Readonly<{ question: string; language: string; history: readonly Readonly<{ role: string; content: string }>[] }>;
type Service = Readonly<{ id?: unknown; name?: unknown; active?: unknown; price?: unknown; currency?: unknown;
  durationMinutes?: unknown; duration_minutes?: unknown; duration?: unknown; businessId?: unknown; business_id?: unknown; aliases?: unknown; serviceAliases?: unknown; service_aliases?: unknown }>;
export type BindRefusal = 'NO_PROPOSAL' | 'NO_ATTRIBUTES' | 'ANCHOR_NOT_CUSTOMER_WORDS' | 'UNKNOWN_SERVICE' | 'AMBIGUOUS_SERVICE' |
  'FOREIGN_CATALOG' | 'NO_STABLE_ID' | 'NO_CATALOG' | 'OPERATIONAL' |
  /** Closed-set selection v1 only. */
  'MULTIPLE_SERVICES' | 'NO_SERVICE' | 'STALE_INVENTORY' | 'INVENTORY_INCOMPLETE' | 'SELECTION_INVALID';
export type ValidationRefusal = 'MALFORMED' | 'SEAL' | 'STALE_CATALOG' | 'SERVICE_GONE' | 'ANCHOR' | 'VALUE_MISSING' | 'OPERATIONAL' | 'PREMISE' | 'REQUIREMENTS';
/** Booking/operational and cancellation authority stays with the deterministic engines that own it: a message containing an explicit
 * business action or a cancellation topic never carries (or honours) a configured-value contract, whatever Sol proposed. */
const operationalOrCancellation = (question: string) => isExplicitBusinessActionRequest(question) || hasCancellationInformationTopic(question);
export type BoundConfiguredRequest = Readonly<{ serviceId: string; serviceName: string; attributes: readonly ConfiguredAttribute[]; otherNeeds: boolean;
  /** Sealed, re-validated customer premise (grounded-reasoning-v1). Customer context only, never a business fact. */
  premise?: PremiseProposal; requirements?: readonly RequirementSpan[];
  /** Present only when the identity came from closed-set selection (the verifier is told to confirm it independently). */
  selection?: typeof SERVICE_SELECTION_VERSION;
  /** The service of the customer's booking in progress (sealed host state): it resolves "this session", never a business fact. */
  booking?: true }>;
/** A premise is carried only for the configured duration of a service named in the latest message (the customer's own current words). */
function premiseBindable(proposal: PremiseProposal | undefined, attributes: readonly ConfiguredAttribute[], anchorSource: 'question' | 'history',
  question: string, serviceName: string): { ok: true; premise: PremiseProposal } | { ok: false; reason: PremiseRefusal | 'NOT_APPLICABLE' } {
  if (!proposal || !attributes.includes('duration') || anchorSource !== 'question') return { ok: false, reason: 'NOT_APPLICABLE' };
  const checked = validateCustomerPremise(question, proposal, serviceName);
  return checked.ok ? { ok: true, premise: proposal } : { ok: false, reason: (checked as { reason: PremiseRefusal }).reason };
}

const ID = /^[A-Za-z0-9:_-]{1,160}$/u;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const frame = (values: readonly unknown[]) => values.map(v => { const s = String(v); return `${Buffer.byteLength(s)}:${s}`; }).join('');

function activeServices(businessId: number, services: unknown): Service[] | 'FOREIGN_CATALOG' | null {
  if (!Array.isArray(services)) return null;
  if (services.some(s => s && typeof s === 'object' && [(s as Service).businessId, (s as Service).business_id]
    .some(owner => owner != null && String(owner) !== String(businessId)))) return 'FOREIGN_CATALOG';
  return services.filter((s): s is Service => !!s && typeof s === 'object' && (s as Service).active !== false &&
    typeof (s as Service).name === 'string' && !!String((s as Service).name).trim() && String((s as Service).name).length <= 128);
}
/** The customer's own words that may supply the service anchor: the latest message, or (referential follow-up only) the latest prior
 * customer turn. Assistant turns and model restatements never supply identity. */
function anchorText(input: Input, source: 'question' | 'history'): string | null {
  if (source === 'question') return input.question;
  if (!hasConversationReference(input.question)) return null;
  return input.history.filter(h => h.role === 'user').at(-1)?.content ?? null;
}
/** Exactly one active service whose label is named in BOTH the anchored customer words and Sol's mention. */
function bindService(rows: readonly Service[], words: string, mention: string): Service | 'UNKNOWN_SERVICE' | 'AMBIGUOUS_SERVICE' {
  const named = rows.filter(s => hasServiceName(words, String(s.name)));
  const proposed = named.filter(s => hasServiceName(mention, String(s.name)));
  // A longer label containing a shorter one ("video for tiktok" vs a hypothetical "video") binds to the longest label only.
  const maximal = proposed.filter(s => !proposed.some(o => o !== s && String(o.name).length > String(s.name).length &&
    hasServiceName(String(o.name), String(s.name))));
  if (!maximal.length) return 'UNKNOWN_SERVICE';
  const others = named.filter(s => !maximal.includes(s) && !maximal.some(m => hasServiceName(String(m.name), String(s.name))));
  if (maximal.length > 1 || others.length) return 'AMBIGUOUS_SERVICE';
  return maximal[0];
}
function serviceLabels(service: Service): string[] {
  return [String(service.name), ...[service.aliases, service.serviceAliases, service.service_aliases]
    .flatMap(values => Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string' && !!value.trim()) : [])];
}

function bindMixedService(rows: readonly Service[], words: string, anchor: string): Service | 'UNKNOWN_SERVICE' | 'AMBIGUOUS_SERVICE' {
  const named = rows.filter(service => serviceLabels(service).some(label => hasServiceName(words, label)));
  if (named.length > 1) return 'AMBIGUOUS_SERVICE';
  return named.find(service => serviceLabels(service).some(label => hasServiceName(anchor, label) && hasServiceName(label, anchor))) ??
    'UNKNOWN_SERVICE';
}
const durationOf = (s: Service) => s.durationMinutes ?? s.duration_minutes ?? s.duration;
function valuePresent(s: Service, attribute: ConfiguredAttribute): boolean {
  if (attribute === 'price') return typeof s.price === 'number' && Number.isFinite(s.price) && s.price >= 0 &&
    typeof s.currency === 'string' && /^[A-Z]{3}$/u.test(s.currency);
  const d = durationOf(s);
  return typeof d === 'number' && Number.isFinite(d) && d > 0;
}
function sealOf(key: string, identity: SemanticTurnIdentity, input: Input, c: Omit<ConfiguredSemanticContract, 'seal'>): string {
  const material = frame([`odinlink-configured-semantic-v${c.v}`, identity.businessId, identity.channel, identity.account, identity.conversationId,
    identity.eventId, input.question, input.language,
    sha(frame(input.history.flatMap(h => [h.role, h.content]))), c.serviceId, c.anchor, c.anchorSource, c.attributes.join(','),
    c.otherNeeds ? 1 : 0, c.catalogRevision,
    // grounded-reasoning-v1: appended only when a premise is carried, so every existing seal is unchanged.
    ...(c.premise ? ['premise-v1', c.premise.quote, c.premise.role, c.premise.amount, c.premise.unit, c.premise.comparison, c.premise.certainty] : []),
    ...(c.requirements ? ['mixed-requirements-v1', ...c.requirements.flatMap(span => [span.kind, span.start, span.end])] : []),
    // closed-set-v1: appended only when selection is carried, so every existing seal is unchanged.
    ...(c.selection ? ['service-selection-v1', c.selection.v, c.selection.inventory] : []),
    ...(c.selection?.booking ? ['active-booking-v1'] : [])]);
  return createHmac('sha256', createHmac('sha256', key).update('odinlink-configured-semantic-key-v1').digest()).update(material).digest('hex');
}

/** Closed-set selection: the customer's own words that carry the service reference. The latest message, or the latest earlier customer turn
 * (a contextual reference the routing model resolved). Assistant turns and model restatements never supply identity. */
function selectedAnchorWords(input: Input, source: 'question' | 'history'): string | null {
  return source === 'question' ? input.question : input.history.filter(h => h.role === 'user').at(-1)?.content ?? null;
}
const wordsInclude = (words: string | null, anchor: string) => !!words && quoteIncluded(normalizeForQuote(words), normalizeForQuote(anchor));
/** Shared by binding and execution revalidation: deterministic checks a model-selected identity must still pass. */
function selectedIdentityHolds(input: Input, businessId: number, services: unknown, inventory: ServiceInventory, serviceId: string,
  anchor: string, source: 'question' | 'history', booking = false): 'ok' | 'ANCHOR' | 'CONTRARY' | 'INCOMPLETE' {
  // The booking itself names its service, so earlier turns need not: only an exact contrary mention in the latest message overrides it.
  if (booking && source === 'history') return contraryServiceNamed(businessId, services, input.question, serviceId) ? 'CONTRARY' : 'ok';
  const words = selectedAnchorWords(input, source);
  if (!words || !anchor.trim() || anchor.length > 128 || !wordsInclude(words, anchor)) return 'ANCHOR';
  // A model choice never overrides an exact contrary mention in the latest message (or in the anchored earlier turn).
  if (contraryServiceNamed(businessId, services, input.question, serviceId) ||
    source === 'history' && contraryServiceNamed(businessId, services, words, serviceId)) return 'CONTRARY';
  // A truncated inventory is never proof: the only visible candidate is not the only service.
  if (!inventory.complete && !customerWordsNameService(businessId, services, words, serviceId)) return 'INCOMPLETE';
  return 'ok';
}
function bindSelectedService(input: Input, proposal: InformationProposal & { serviceSelection: ServiceSelectionProposal }, offered: ServiceInventory,
  businessId: number, services: unknown, rows: readonly Service[], catalogRevision: string, attributes: readonly ConfiguredAttribute[],
  requirements: readonly RequirementSpan[] | undefined, premises: boolean | undefined, bookingServiceId?: string):
  { ok: true; contract: Omit<ConfiguredSemanticContract, 'seal'>; premise?: 'bound' | PremiseRefusal | 'NOT_APPLICABLE' } | { ok: false; reason: BindRefusal } {
  // The inventory Sol saw must be exactly the current one (tenant, revision, offered ids and labels).
  const inventory = buildServiceInventory(businessId, services, input.question);
  if (!inventory || inventory.hash !== offered.hash || inventory.businessId !== businessId || inventory.catalogRevision !== catalogRevision)
    return { ok: false, reason: 'STALE_INVENTORY' };
  const resolved = resolveServiceSelection(inventory, proposal.serviceSelection);
  if (resolved.outcome !== 'selected') return { ok: false, reason: resolved.outcome === 'invalid' ? 'SELECTION_INVALID'
    : resolved.outcome === 'multiple' ? 'MULTIPLE_SERVICES' : resolved.outcome === 'ambiguous' ? 'AMBIGUOUS_SERVICE'
    : resolved.outcome === 'unknown' ? 'UNKNOWN_SERVICE' : 'NO_SERVICE' };
  const bound = rows.filter(s => s.id === resolved.entry.serviceId);
  if (bound.length !== 1 || typeof bound[0].id !== 'string' || !ID.test(bound[0].id)) return { ok: false, reason: 'NO_STABLE_ID' };
  const mention = proposal.serviceMention.trim();
  const booking = !!bookingServiceId && bound[0].id === bookingServiceId;
  const source = wordsInclude(input.question, mention) ? 'question' as const
    : booking || wordsInclude(selectedAnchorWords(input, 'history'), mention) ? 'history' as const : null;
  const anchor = booking && source === 'history' ? String(bound[0].name) : mention;
  if (!source) return { ok: false, reason: 'ANCHOR_NOT_CUSTOMER_WORDS' };
  const held = selectedIdentityHolds(input, businessId, services, inventory, bound[0].id, anchor, source, booking);
  if (held !== 'ok') return { ok: false, reason: held === 'CONTRARY' ? 'AMBIGUOUS_SERVICE' : held === 'INCOMPLETE' ? 'INVENTORY_INCOMPLETE'
    : 'ANCHOR_NOT_CUSTOMER_WORDS' };
  const premise = premises ? premiseBindable(proposal.premise, attributes, source, input.question, String(bound[0].name)) : undefined;
  return { ok: true, contract: Object.freeze({ v: CONFIGURED_SEMANTIC_VERSION, serviceId: bound[0].id, anchor, anchorSource: source,
    attributes: Object.freeze([...attributes]), otherNeeds: proposal.otherNeeds === true, catalogRevision,
    ...(requirements ? { requirements } : {}),
    ...(premise?.ok ? { premise: Object.freeze({ ...premise.premise }) } : {}),
    selection: Object.freeze({ v: CONFIGURED_SEMANTIC_SELECTION_VERSION, inventory: inventory.hash,
      ...(booking ? { booking: true as const } : {}) }) }),
    ...(premise ? { premise: premise.ok ? 'bound' as const : (premise as { reason: PremiseRefusal | 'NOT_APPLICABLE' }).reason } : {}) };
}

/** Foreground, after Sol's routing decision and before durable attachment. Pure; no I/O. */
export function bindConfiguredSemantic(input: Input, proposal: InformationProposal | null | undefined, businessId: number,
  services: unknown, options: Readonly<{ premises?: boolean;
    /** Closed-set selection v1: the inventory offered to Sol for this turn. Absent → exactly the lexical binding below. */
    selection?: ServiceInventory;
    /** The service of the customer's booking in progress, read from the owned booking state of this turn. */
    bookingServiceId?: string }> = {}):
  { ok: true; contract: Omit<ConfiguredSemanticContract, 'seal'>; premise?: 'bound' | PremiseRefusal | 'NOT_APPLICABLE' } | { ok: false; reason: BindRefusal } {
  if (!proposal) return { ok: false, reason: 'NO_PROPOSAL' };
  if (operationalOrCancellation(input.question)) return { ok: false, reason: 'OPERATIONAL' };
  const attributes = CONFIGURED_ATTRIBUTES.filter(a => proposal.attributes.includes(a));
  if (!attributes.length) return { ok: false, reason: 'NO_ATTRIBUTES' };
  const mention = proposal.serviceMention.trim();
  const requirements = proposal.otherNeeds && proposal.requirements &&
    requirementSpansMatch(input.question, proposal.requirements, attributes) ? proposal.requirements : undefined;
  const rows = activeServices(businessId, services);
  if (rows === 'FOREIGN_CATALOG') return { ok: false, reason: 'FOREIGN_CATALOG' };
  if (!rows?.length) return { ok: false, reason: 'NO_CATALOG' };
  const evidence = configuredServiceEvidence(businessId, services);
  if (!evidence) return { ok: false, reason: 'NO_CATALOG' };
  if (options.selection && proposal.serviceSelection) return bindSelectedService(input,
    proposal as InformationProposal & { serviceSelection: ServiceSelectionProposal }, options.selection, businessId, services, rows,
    evidence.version, attributes, requirements, options.premises, options.bookingServiceId);
  for (const source of ['question', 'history'] as const) {
    if (requirements && source === 'history' && rows.some(service =>
      serviceLabels(service).some(label => hasServiceName(input.question, label)))) break;
    const words = anchorText(input, source);
    // Sol's mention must be the customer's own words (normalized inclusion, script neutral), never a model paraphrase.
    if (!words || !mention || requirements && mention.length > 128 || !quoteIncluded(normalizeForQuote(words), normalizeForQuote(mention))) continue;
    const bound = requirements ? bindMixedService(rows, words, mention) : bindService(rows, words, mention);
    if (bound === 'UNKNOWN_SERVICE') continue;
    if (bound === 'AMBIGUOUS_SERVICE') return { ok: false, reason: bound };
    if (typeof bound.id !== 'string' || !ID.test(bound.id) || rows.filter(s => s.id === bound.id).length !== 1) return { ok: false, reason: 'NO_STABLE_ID' };
    // Default (premises off): the contract is exactly the pre-Phase-2 contract. A premise that does not validate is simply not carried.
    const premise = options.premises ? premiseBindable(proposal.premise, attributes, source, input.question, String(bound.name)) : undefined;
    return { ok: true, contract: Object.freeze({ v: CONFIGURED_SEMANTIC_VERSION, serviceId: bound.id, anchor: requirements ? mention : String(bound.name),
      anchorSource: source, attributes: Object.freeze([...attributes]), otherNeeds: proposal.otherNeeds === true, catalogRevision: evidence.version,
      ...(requirements ? { requirements } : {}),
      ...(premise?.ok ? { premise: Object.freeze({ ...premise.premise }) } : {}) }),
      ...(premise ? { premise: premise.ok ? 'bound' as const : (premise as { reason: PremiseRefusal | 'NOT_APPLICABLE' }).reason } : {}) };
  }
  return { ok: false, reason: mention && !quoteIncluded(normalizeForQuote(input.question), normalizeForQuote(mention)) &&
    !input.history.some(h => h.role === 'user' && quoteIncluded(normalizeForQuote(h.content), normalizeForQuote(mention)))
    ? 'ANCHOR_NOT_CUSTOMER_WORDS' : 'UNKNOWN_SERVICE' };
}
export function sealConfiguredSemantic(key: string, identity: SemanticTurnIdentity, input: Input,
  contract: Omit<ConfiguredSemanticContract, 'seal'>): ConfiguredSemanticContract {
  if (!key) throw new Error('configured_semantic_key_missing');
  return Object.freeze({ ...contract, seal: sealOf(key, identity, input, contract) });
}
/** Worker, at execution entry: the live tenant catalog is authoritative. Any mismatch refuses with an exact reason. */
export function validateConfiguredSemantic(key: string, identity: SemanticTurnIdentity, input: Input, value: unknown,
  services: unknown): { ok: true; request: BoundConfiguredRequest } | { ok: false; reason: ValidationRefusal } {
  if (!configuredSemanticShapeValid(value)) return { ok: false, reason: 'MALFORMED' };
  const { seal, ...contract } = value;
  const expected = key ? sealOf(key, identity, input, contract) : '';
  if (!expected || !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(seal, 'hex'))) return { ok: false, reason: 'SEAL' };
  if (operationalOrCancellation(input.question)) return { ok: false, reason: 'OPERATIONAL' };
  const current = configuredServiceEvidence(identity.businessId, services);
  if (!current || current.version !== contract.catalogRevision) return { ok: false, reason: 'STALE_CATALOG' };
  const rows = activeServices(identity.businessId, services);
  if (!Array.isArray(rows)) return { ok: false, reason: 'SERVICE_GONE' };
  if (contract.selection) return validateSelectedContract(identity, input, contract, rows, services);
  const row = rows.filter(s => s.id === contract.serviceId);
  if (row.length !== 1 || !contract.requirements && String(row[0].name) !== contract.anchor) return { ok: false, reason: 'SERVICE_GONE' };
  const words = anchorText(input, contract.anchorSource);
  if (contract.requirements && contract.anchorSource === 'history' && rows.some(service =>
    serviceLabels(service).some(label => hasServiceName(input.question, label)))) return { ok: false, reason: 'ANCHOR' };
  if (!words || (contract.requirements
    ? quoteIncluded(normalizeForQuote(words), normalizeForQuote(contract.anchor)) && bindMixedService(rows, words, contract.anchor)
    : bindService(rows, words, contract.anchor)) !== row[0]) return { ok: false, reason: 'ANCHOR' };
  if (contract.requirements && !requirementSpansMatch(input.question, contract.requirements, contract.attributes))
    return { ok: false, reason: 'REQUIREMENTS' };
  if (!contract.attributes.every(a => valuePresent(row[0], a))) return { ok: false, reason: 'VALUE_MISSING' };
  // A sealed premise is re-validated against the exact current input: an authentic seal from older code never bypasses today's checks.
  if (contract.premise && !premiseBindable(contract.premise, contract.attributes, contract.anchorSource, input.question, String(row[0].name)).ok)
    return { ok: false, reason: 'PREMISE' };
  return { ok: true, request: Object.freeze({ serviceId: contract.serviceId, serviceName: String(row[0].name),
    attributes: contract.attributes, otherNeeds: contract.otherNeeds,
    ...(contract.requirements ? { requirements: contract.requirements } : {}), ...(contract.premise ? { premise: contract.premise } : {}) }) };
}
/** The single configured-service request plan used by every durable consumer once a request is bound (legacy grammar or semantic):
 * identical to the existing direct plan (the customer's complete words as the obligation; verification still checks the whole request). */
export function boundConfiguredServicePlan(question: string) {
  const text = question.trim();
  return { canonicalMeaning: text, queries: [text], queryLanguages: {}, requestKind: 'BUSINESS_INFORMATION', referenceResolution: 'NOT_REQUIRED' as const,
    requestedFacets: [{ subject: 'customer request', attribute: text, questionType: 'description', obligations: [{ description: text, questionType: 'description' }] }] };
}
/** Durable carriage switch (default OFF). Requires the reviewed durable input allowlist migration
 * (docs/designs/configured-semantic-carriage-package); without it the attachment must not carry the field. */
export function configuredSemanticCarriageEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE === 'true';
}

/** Execution revalidation of a closed-set contract against the live tenant catalog. The selection is re-proved, never re-bound lexically:
 * the same inventory (hash), the same active stable id inside it, the customer's own words, no exact contrary mention, completeness. */
function validateSelectedContract(identity: SemanticTurnIdentity, input: Input, contract: Omit<ConfiguredSemanticContract, 'seal'>,
  rows: readonly Service[], services: unknown): { ok: true; request: BoundConfiguredRequest } | { ok: false; reason: ValidationRefusal } {
  const row = rows.filter(s => s.id === contract.serviceId);
  if (row.length !== 1) return { ok: false, reason: 'SERVICE_GONE' };
  const inventory = buildServiceInventory(identity.businessId, services, input.question);
  if (!inventory || inventory.hash !== contract.selection!.inventory) return { ok: false, reason: 'STALE_CATALOG' };
  if (!inventory.entries.some(entry => entry.serviceId === contract.serviceId)) return { ok: false, reason: 'SERVICE_GONE' };
  if (selectedIdentityHolds(input, identity.businessId, services, inventory, contract.serviceId, contract.anchor, contract.anchorSource,
    contract.selection!.booking === true) !== 'ok')
    return { ok: false, reason: 'ANCHOR' };
  if (contract.requirements && !requirementSpansMatch(input.question, contract.requirements, contract.attributes))
    return { ok: false, reason: 'REQUIREMENTS' };
  if (!contract.attributes.every(a => valuePresent(row[0], a))) return { ok: false, reason: 'VALUE_MISSING' };
  if (contract.premise && !premiseBindable(contract.premise, contract.attributes, contract.anchorSource, input.question, String(row[0].name)).ok)
    return { ok: false, reason: 'PREMISE' };
  return { ok: true, request: Object.freeze({ serviceId: contract.serviceId, serviceName: String(row[0].name),
    attributes: contract.attributes, otherNeeds: contract.otherNeeds, selection: SERVICE_SELECTION_VERSION,
    ...(contract.selection!.booking ? { booking: true as const } : {}),
    ...(contract.requirements ? { requirements: contract.requirements } : {}), ...(contract.premise ? { premise: contract.premise } : {}) }) };
}
