/** Dependency-free structural contract of the durable configured-service semantic field (persistence allowlist mirror). The seal, the
 * catalog binding and the customer-words anchor are verified by validateConfiguredSemantic (configured-service-semantics.ts). */
export const CONFIGURED_SEMANTIC_VERSION = 1 as const;
export const CONFIGURED_ATTRIBUTES = ['price', 'duration'] as const;
export type ConfiguredAttribute = typeof CONFIGURED_ATTRIBUTES[number];
/** The durable, sealed contract stored next to the customer's words in the task input. */
export type ConfiguredSemanticContract = Readonly<{
  v: typeof CONFIGURED_SEMANTIC_VERSION; serviceId: string; anchor: string; anchorSource: 'question' | 'history';
  attributes: readonly ConfiguredAttribute[]; otherNeeds: boolean; catalogRevision: string; seal: string;
}>;
const KEYS = ['anchor', 'anchorSource', 'attributes', 'catalogRevision', 'otherNeeds', 'seal', 'serviceId', 'v'];
const ID = /^[A-Za-z0-9:_-]{1,160}$/u;
/** Structural bounds only (persistence allowlist mirror). Seal and catalog are verified by validateConfiguredSemantic. */
export function configuredSemanticShapeValid(value: unknown): value is ConfiguredSemanticContract {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return Object.keys(c).sort().join() === KEYS.join() && c.v === CONFIGURED_SEMANTIC_VERSION &&
    typeof c.serviceId === 'string' && ID.test(c.serviceId) && typeof c.anchor === 'string' && !!c.anchor.trim() && c.anchor.length <= 128 &&
    (c.anchorSource === 'question' || c.anchorSource === 'history') && typeof c.otherNeeds === 'boolean' &&
    Array.isArray(c.attributes) && c.attributes.length >= 1 && c.attributes.length <= 2 &&
    c.attributes.every(a => (CONFIGURED_ATTRIBUTES as readonly unknown[]).includes(a)) && new Set(c.attributes).size === c.attributes.length &&
    typeof c.catalogRevision === 'string' && /^[a-f0-9]{64}$/u.test(c.catalogRevision) && typeof c.seal === 'string' && /^[a-f0-9]{64}$/u.test(c.seal);
}
