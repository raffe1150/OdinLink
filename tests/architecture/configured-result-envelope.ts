/** Experimental builders reuse the production persisted-result decoder and digest. */
import type { KnowledgeTask } from '../../src/p2/knowledge-lifecycle';
import type { ConfiguredEvidence, Obligation } from './typed-configured-reference';
import { meaning } from './typed-configured-reference';
import type { ConfiguredResult } from '../../src/p2/configured-result-envelope';
export { configuredResultProtocol as protocol, envelopeDigest, inventoryRevision,
  readStoredKnowledgeResult as readResult, type ConfiguredResult } from '../../src/p2/configured-result-envelope';

type PriceEvidence = Extract<ConfiguredEvidence, { attribute: 'price' }>;
export type PricePin = NonNullable<ConfiguredResult['configured']>;
type Coverage = ConfiguredResult['coverage'][number];
export const bindingFor = ({ scope, turnId, sequence, eventId }: KnowledgeTask) => ({ scope, turnId, sequence, eventId });
const pinKey = (id: string, kind: 'configured' | 'documentary') => JSON.stringify([kind, id]);

export function pricePin(value: PriceEvidence): PricePin {
  const { businessId, serviceId, scope, attribute, value: amount, currency, revision, catalogRevision } = value;
  return { businessId, serviceId, scope, attribute, value: amount, currency, revision, catalogRevision };
}
export function coverageRow(item: Obligation, records: readonly string[],
  reason: Coverage['reason'] = 'none'): Coverage {
  return { identity: meaning(item), state: reason === 'none' ? 'verified' : 'unresolved', reason,
    pins: records.map(id => pinKey(id, item.authority)) };
}
