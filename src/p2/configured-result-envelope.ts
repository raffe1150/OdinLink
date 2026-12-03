/** Persisted typed result reader, including the original single-price representation. */
import { createHash } from 'node:crypto';
import { captureVerified, resultDigest, snapshot, scopeKey, validateScope, requireId, requireProviderId,
  type KnowledgeInput, type KnowledgeTask, type VerifiedKnowledge } from './knowledge-lifecycle';
type Obligation = { subject: string; attribute: string; scope: string; qualifiers: readonly string[];
  authority: 'configured' | 'documentary' };
export const obligationIdentity = (item: Obligation) => JSON.stringify([item.subject, item.attribute, item.scope, [...item.qualifiers].sort(), item.authority]);

export const configuredResultProtocol = 'configured-evidence-v1';
type PinBase = Readonly<{ businessId: number; serviceId: string; scope: 'current_tenant_catalog';
  value: number; revision: string; catalogRevision: string }>;
export type PricePin = PinBase & Readonly<{ attribute: 'price'; currency: string }>;
export type ConfiguredPin = PricePin | (PinBase & Readonly<{ attribute: 'duration'; unit: 'minutes' }>);
type SourcePin = Readonly<{ id: string; revision: string }>;
export type ConfiguredCoverage = Readonly<{ identity: string; state: 'verified' | 'unresolved'; pins: readonly string[];
  reason: 'none' | 'missing_authority' | 'conflict' | 'unverified' }>;
export type ConfiguredResult = Readonly<{
  protocol: typeof configuredResultProtocol; text: string; independentlyVerified: true; completeRequiredFacts: boolean;
  binding: { scope: KnowledgeTask['scope']; turnId: string; sequence: number; eventId: string; inputRevision?: string };
  configured: PricePin | readonly ConfiguredPin[] | null;
  sources: readonly SourcePin[];
  inventory: { revision: string; catalogRevision: string; generation: number };
  coverage: readonly ConfiguredCoverage[];
}>;

const fail = (): never => { throw Error('knowledge_invalid_result_envelope'); };
const record = (value: unknown, keys: readonly string[]) => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const inventoryRevision = (sources: readonly SourcePin[]) =>
  hash(sources.map(s => JSON.stringify([s.id, s.revision])).sort());
export const pinKey = (id: string, kind: 'configured' | 'documentary') => JSON.stringify([kind, id]);

function identity(value: string) {
  const fields: unknown = JSON.parse(value);
  if (!Array.isArray(fields) || fields.length !== 5 ||
      !fields.slice(0, 3).every(v => typeof v === 'string' && v.trim() && v.length <= 160) ||
      !Array.isArray(fields[3]) || fields[3].length > 12 || new Set(fields[3]).size !== fields[3].length || !fields[3].every(v => typeof v === 'string' && v.trim() && v.length <= 160) ||
      !['configured', 'documentary'].includes(fields[4])) return fail();
  const result: Obligation = { subject: fields[0], attribute: fields[1], scope: fields[2], qualifiers: fields[3], authority: fields[4] };
  return obligationIdentity(result) === value ? result : fail();
}

export function readStoredKnowledgeResult(raw: unknown): ConfiguredResult | VerifiedKnowledge {
  const input = raw as ConfiguredResult;
  if (!input || input.protocol !== configuredResultProtocol) {
    if (!record(raw, ['protocol', 'text', 'independentlyVerified', 'completeRequiredFacts', 'sources'])) return fail();
    return captureVerified(raw as VerifiedKnowledge);
  }
  if (!record(input, ['protocol', 'text', 'independentlyVerified', 'completeRequiredFacts', 'binding', 'configured', 'sources', 'inventory', 'coverage']) ||
      input.independentlyVerified !== true || typeof input.completeRequiredFacts !== 'boolean' || typeof input.text !== 'string' ||
      !input.text.trim() || input.text.length > 6000 ||
      !record(input.binding, ['scope', 'turnId', 'sequence', 'eventId', ...(Array.isArray(input.configured) ? ['inputRevision'] : [])]) ||
      Array.isArray(input.configured) && !validHash(input.binding.inputRevision) ||
      !record(input.binding.scope, ['businessId', 'channel', 'conversationId', 'providerAccount']) ||
      !Number.isSafeInteger(input.binding.sequence) || input.binding.sequence < 1 ||
      !record(input.inventory, ['revision', 'catalogRevision', 'generation']) ||
      !validHash(input.inventory.revision) || !validHash(input.inventory.catalogRevision) ||
      !Number.isSafeInteger(input.inventory.generation) || input.inventory.generation < 1 ||
      !Array.isArray(input.sources) || input.sources.length < 1 || input.sources.length > 9 ||
      !Array.isArray(input.coverage) || input.coverage.length < 2 || input.coverage.length > 12 ||
      Buffer.byteLength(JSON.stringify(input)) > 40_000) return fail();
  validateScope(input.binding.scope);
  requireId(input.binding.turnId);
  requireProviderId(input.binding.eventId);
  for (const pin of input.sources) {
    if (!record(pin, ['id', 'revision']) || !validHash(pin.revision)) return fail();
    requireId(pin.id);
  }
  if (new Set(input.sources.map(s => s.id)).size !== input.sources.length) return fail();
  const multi = Array.isArray(input.configured);
  if (!multi && input.coverage.length !== 2) return fail();
  const pins: readonly ConfiguredPin[] = multi ? input.configured as readonly ConfiguredPin[] :
    input.configured === null ? [] : [input.configured as PricePin];
  if (pins.length > 2 || new Set(pins.map(p => p?.attribute)).size !== pins.length ||
      new Set(pins.map(p => p?.serviceId)).size > 1 || multi && input.inventory.revision !== inventoryRevision(input.sources)) return fail();
  for (const pin of pins) {
    if (!pin || !['price', 'duration'].includes(pin.attribute) || (!multi && pin.attribute !== 'price') ||
        !record(pin, ['businessId', 'serviceId', 'scope', 'attribute', 'value', 'revision', 'catalogRevision',
          pin.attribute === 'price' ? 'currency' : 'unit']) ||
        pin.businessId !== input.binding.scope.businessId || pin.scope !== 'current_tenant_catalog' ||
        !Number.isFinite(pin.value) || pin.value < 0 ||
        (pin.attribute === 'price' ? typeof pin.currency !== 'string' || !/^[A-Z]{3}$/u.test(pin.currency) : pin.unit !== 'minutes' || pin.value <= 0) ||
        !validHash(pin.revision) || pin.catalogRevision !== input.inventory.catalogRevision) return fail();
    requireId(pin.serviceId);
  }
  const seen = new Set<string>(), used = new Set<ConfiguredPin>();
  let documentary = false, verifiedDocumentary = false, configured = false;
  const configuredSubjects = new Set<string>();
  const documentKeys = input.sources.map(s => pinKey(s.id, 'documentary'));
  for (const row of input.coverage) {
    if (!record(row, ['identity', 'state', 'pins', 'reason']) || typeof row.identity !== 'string' ||
        !Array.isArray(row.pins) || new Set(row.pins).size !== row.pins.length) return fail();
    const item = identity(row.identity);
    const key = !multi ? item.authority : item.authority === 'configured' ? item.attribute : row.identity;
    if (seen.has(key)) return fail();
    seen.add(key);
    if (item.authority === 'configured') {
      if (!(item.attribute === 'price' && item.qualifiers.includes('currency') ||
          multi && item.attribute === 'duration' && item.qualifiers.includes('minutes')) ||
          item.scope !== 'current_tenant_catalog') return fail();
      configured = true;
      configuredSubjects.add(item.subject);
    } else documentary = true;
    if (row.state === 'unresolved') {
      if (row.pins.length || !['missing_authority', 'conflict', 'unverified'].includes(row.reason)) return fail();
      continue;
    }
    if (row.state !== 'verified' || row.reason !== 'none' || !row.pins.length) return fail();
    if (item.authority === 'configured') {
      const pin = pins.find(p => p.serviceId === item.subject && p.attribute === item.attribute);
      if (!pin || row.pins.length !== 1 || row.pins[0] !== pinKey(multi ? pin.serviceId + ':' + pin.attribute : pin.serviceId, 'configured')) return fail();
      used.add(pin);
    } else {
      if (!row.pins.every(key => documentKeys.includes(key)) || !multi && row.pins.length !== documentKeys.length) return fail();
      verifiedDocumentary = true;
    }
  }
  if (!configured || !documentary || configuredSubjects.size !== 1 || used.size !== pins.length || (!verifiedDocumentary && (!multi || !used.size)) ||
      input.completeRequiredFacts !== input.coverage.every(row => row.state === 'verified')) return fail();
  return snapshot(input);
}

/** Exact canonical bytes sent for atomic acceptance. PostgreSQL checks that
 * decoding them yields the same JSONB value before hashing them. */
export function configuredResultBytes(value: ConfiguredResult): string {
  const ordered = (item: unknown): unknown => Array.isArray(item) ? item.map(ordered) :
    item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, child]) => [key, ordered(child)])) : item;
  return JSON.stringify(ordered(value));
}

export function envelopeDigest(raw: unknown): string {
  const value = readStoredKnowledgeResult(raw);
  if (value.protocol !== configuredResultProtocol) return resultDigest(value);
  if (Array.isArray(value.configured)) return createHash('sha256').update(configuredResultBytes(value)).digest('hex');
  const pin = value.configured as PricePin | null;
  const { scope, turnId, sequence, eventId } = value.binding;
  return hash([configuredResultProtocol, scopeKey(scope), turnId, sequence, eventId, value.independentlyVerified, value.completeRequiredFacts,
    value.text, pin && [pin.businessId, pin.serviceId, pin.scope, pin.attribute, pin.value, pin.currency, pin.revision, pin.catalogRevision],
    value.sources.map(s => [s.id, s.revision]), [value.inventory.revision, value.inventory.catalogRevision, value.inventory.generation],
    value.coverage.map(c => [c.identity, c.state, c.reason, c.pins])]);
}


export function configuredInputRevision(input: KnowledgeInput): string {
  const values = [input.question,input.language,input.interpretation ?? '',...input.history.flatMap(h => [h.role,h.content])];
  return createHash('sha256').update(values.map(value => Buffer.byteLength(value) + ':' + value).join('')).digest('hex');
}
export function configuredResultBound(result: ConfiguredResult, task: Pick<KnowledgeTask, 'scope' | 'turnId' | 'sequence' | 'eventId'> &
  Partial<Pick<KnowledgeTask,'input'>>) {
  const binding = result.binding;
  return scopeKey(binding.scope) === scopeKey(task.scope) && binding.turnId === task.turnId &&
    binding.sequence === task.sequence && binding.eventId === task.eventId &&
    (!Array.isArray(result.configured) || !!task.input && binding.inputRevision === configuredInputRevision(task.input));
}
