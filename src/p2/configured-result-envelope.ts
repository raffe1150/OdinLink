/** Persisted typed result reader. Production verification still emits only legacy envelopes. */
import { createHash } from 'node:crypto';
import { captureVerified, resultDigest, snapshot, scopeKey, validateScope, requireId, requireProviderId,
  type KnowledgeTask, type VerifiedKnowledge } from './knowledge-lifecycle';
type Obligation = { subject: string; attribute: string; scope: string; qualifiers: readonly string[];
  authority: 'configured' | 'documentary' };
const meaning = (item: Obligation) => JSON.stringify([item.subject, item.attribute, item.scope, [...item.qualifiers].sort(), item.authority]);

export const configuredResultProtocol = 'configured-evidence-v1';
type PricePin = Readonly<{ businessId: number; serviceId: string; scope: 'current_tenant_catalog';
  attribute: 'price'; value: number; currency: string; revision: string; catalogRevision: string }>;
type SourcePin = Readonly<{ id: string; revision: string }>;
type Coverage = Readonly<{ identity: string; state: 'verified' | 'unresolved'; pins: readonly string[];
  reason: 'none' | 'missing_authority' | 'conflict' | 'unverified' }>;
export type ConfiguredResult = Readonly<{
  protocol: typeof configuredResultProtocol; text: string; independentlyVerified: true; completeRequiredFacts: boolean;
  binding: { scope: KnowledgeTask['scope']; turnId: string; sequence: number; eventId: string };
  configured: PricePin | null;
  sources: readonly SourcePin[];
  inventory: { revision: string; catalogRevision: string; generation: number };
  coverage: readonly Coverage[];
}>;

const fail = (): never => { throw Error('knowledge_invalid_result_envelope'); };
const record = (value: unknown, keys: readonly string[]) => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export const inventoryRevision = (sources: readonly SourcePin[]) =>
  hash(sources.map(s => JSON.stringify([s.id, s.revision])).sort());
const pinKey = (id: string, kind: 'configured' | 'documentary') => JSON.stringify([kind, id]);

function identity(value: string) {
  const fields: unknown = JSON.parse(value);
  if (!Array.isArray(fields) || fields.length !== 5 ||
      !fields.slice(0, 3).every(v => typeof v === 'string' && v.trim() && v.length <= 160) ||
      !Array.isArray(fields[3]) || fields[3].length > 12 || !fields[3].every(v => typeof v === 'string' && v.trim() && v.length <= 160) ||
      !['configured', 'documentary'].includes(fields[4])) return fail();
  const result: Obligation = { subject: fields[0], attribute: fields[1], scope: fields[2], qualifiers: fields[3], authority: fields[4] };
  return meaning(result) === value ? result : fail();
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
      !record(input.binding, ['scope', 'turnId', 'sequence', 'eventId']) ||
      !record(input.binding.scope, ['businessId', 'channel', 'conversationId', 'providerAccount']) ||
      !Number.isSafeInteger(input.binding.sequence) || input.binding.sequence < 1 ||
      !record(input.inventory, ['revision', 'catalogRevision', 'generation']) ||
      !validHash(input.inventory.revision) || !validHash(input.inventory.catalogRevision) ||
      !Number.isSafeInteger(input.inventory.generation) || input.inventory.generation < 1 ||
      !Array.isArray(input.sources) || input.sources.length < 1 || input.sources.length > 9 ||
      !Array.isArray(input.coverage) || input.coverage.length !== 2 ||
      Buffer.byteLength(JSON.stringify(input)) > 40_000) return fail();
  validateScope(input.binding.scope);
  requireId(input.binding.turnId);
  requireProviderId(input.binding.eventId);
  for (const pin of input.sources) {
    if (!record(pin, ['id', 'revision']) || !validHash(pin.revision)) return fail();
    requireId(pin.id);
  }
  if (new Set(input.sources.map(s => s.id)).size !== input.sources.length) return fail();
  const pin = input.configured;
  if (pin !== null) {
    if (!record(pin, ['businessId', 'serviceId', 'scope', 'attribute', 'value', 'currency', 'revision', 'catalogRevision']) ||
        pin.businessId !== input.binding.scope.businessId || pin.scope !== 'current_tenant_catalog' ||
        pin.attribute !== 'price' || !Number.isFinite(pin.value) || pin.value < 0 ||
        typeof pin.currency !== 'string' || !/^[A-Z]{3}$/u.test(pin.currency) ||
        !validHash(pin.revision) || pin.catalogRevision !== input.inventory.catalogRevision) return fail();
    requireId(pin.serviceId);
  }
  const seen = new Set<string>();
  const documentKeys = input.sources.map(s => pinKey(s.id, 'documentary'));
  for (const row of input.coverage) {
    if (!record(row, ['identity', 'state', 'pins', 'reason']) || typeof row.identity !== 'string' ||
        !Array.isArray(row.pins) || new Set(row.pins).size !== row.pins.length) return fail();
    const item = identity(row.identity);
    if (seen.has(item.authority) || (item.authority === 'configured' &&
        (item.attribute !== 'price' || item.scope !== 'current_tenant_catalog' || !item.qualifiers.includes('currency')))) return fail();
    seen.add(item.authority);
    if (row.state === 'unresolved') {
      if (row.pins.length || !['missing_authority', 'conflict', 'unverified'].includes(row.reason)) return fail();
      continue;
    }
    if (row.state !== 'verified' || row.reason !== 'none' || !row.pins.length) return fail();
    if (item.authority === 'configured') {
      if (!pin || item.subject !== pin.serviceId || row.pins.length !== 1 || row.pins[0] !== pinKey(pin.serviceId, 'configured')) return fail();
    } else if (row.pins.length !== documentKeys.length || !row.pins.every(key => documentKeys.includes(key))) return fail();
  }
  if (!input.coverage.some(row => row.state === 'verified') ||
      input.completeRequiredFacts !== input.coverage.every(row => row.state === 'verified') ||
      !!pin !== input.coverage.some(row => row.state === 'verified' && identity(row.identity).authority === 'configured') ||
      !input.coverage.some(row => row.state === 'verified' && identity(row.identity).authority === 'documentary')) return fail();
  return snapshot(input);
}

export function envelopeDigest(raw: unknown): string {
  const value = readStoredKnowledgeResult(raw);
  if (value.protocol !== configuredResultProtocol) return resultDigest(value);
  const pin = value.configured;
  const { scope, turnId, sequence, eventId } = value.binding;
  return hash([configuredResultProtocol, scopeKey(scope), turnId, sequence, eventId, value.independentlyVerified, value.completeRequiredFacts,
    value.text, pin && [pin.businessId, pin.serviceId, pin.scope, pin.attribute, pin.value, pin.currency, pin.revision, pin.catalogRevision],
    value.sources.map(s => [s.id, s.revision]), [value.inventory.revision, value.inventory.catalogRevision, value.inventory.generation],
    value.coverage.map(c => [c.identity, c.state, c.reason, c.pins])]);
}


export function configuredResultBound(result: ConfiguredResult, task: Pick<KnowledgeTask, 'scope' | 'turnId' | 'sequence' | 'eventId'>) {
  const binding = result.binding;
  return scopeKey(binding.scope) === scopeKey(task.scope) && binding.turnId === task.turnId &&
    binding.sequence === task.sequence && binding.eventId === task.eventId;
}
