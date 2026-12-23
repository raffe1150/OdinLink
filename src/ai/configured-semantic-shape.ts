/** Dependency-free structural contract of the durable configured-service semantic field (persistence allowlist mirror). The seal, the
 * catalog binding and the customer-words anchor are verified by validateConfiguredSemantic (configured-service-semantics.ts). */
export const CONFIGURED_SEMANTIC_VERSION = 1 as const;
export const CONFIGURED_ATTRIBUTES = ['price', 'duration'] as const;
export type ConfiguredAttribute = typeof CONFIGURED_ATTRIBUTES[number];
import { requirementSpansShape, type RequirementSpan } from './mixed-requirement-partition';
import { decodePremiseProposal, type PremiseProposal } from './grounded-premise';
/** The durable, sealed contract stored next to the customer's words in the task input.
 * `premise` (grounded-reasoning-v1, optional): the customer-premise proposal validated against the latest customer message at binding and
 * covered by the same seal. It stays within the reviewed durable allowlist (v = 1, a JSON object of at most 2,048 bytes), so no database
 * migration is required. Contracts without it are byte-identical to before and keep their existing seals. */
export type ConfiguredSemanticContract = Readonly<{
  v: typeof CONFIGURED_SEMANTIC_VERSION; serviceId: string; anchor: string; anchorSource: 'question' | 'history';
  attributes: readonly ConfiguredAttribute[]; otherNeeds: boolean; catalogRevision: string; seal: string; premise?: PremiseProposal; requirements?: readonly RequirementSpan[];
  /** Closed-set service selection v1 (optional): the identity was chosen from an offered inventory whose hash binds tenant, catalog
   * revision, every offered stable id and label. Within the same reviewed allowlist (v = 1, at most 2,048 bytes): no migration. */
  selection?: ConfiguredSemanticSelection;
}>;
export const CONFIGURED_SEMANTIC_SELECTION_VERSION = 'closed-set-v1' as const;
/** `booking` (optional): the selected service is the one in the customer's booking in progress when the turn was accepted (host state). */
export type ConfiguredSemanticSelection = Readonly<{ v: typeof CONFIGURED_SEMANTIC_SELECTION_VERSION; inventory: string; booking?: true }>;
const selectionShapeValid = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join() === (Object.hasOwn(value, 'booking') ? 'booking,inventory,v' : 'inventory,v') &&
  (!Object.hasOwn(value, 'booking') || (value as ConfiguredSemanticSelection).booking === true) && (value as ConfiguredSemanticSelection).v === CONFIGURED_SEMANTIC_SELECTION_VERSION &&
  typeof (value as ConfiguredSemanticSelection).inventory === 'string' && /^[a-f0-9]{64}$/u.test((value as ConfiguredSemanticSelection).inventory);
const KEYS = ['anchor', 'anchorSource', 'attributes', 'catalogRevision', 'otherNeeds', 'seal', 'serviceId', 'v'];
/** Mirrors the durable allowlist bound (octet_length of the semantic object). */
export const CONFIGURED_SEMANTIC_MAX_BYTES = 2048;
const ID = /^[A-Za-z0-9:_-]{1,160}$/u;
/** Structural bounds only (persistence allowlist mirror). Seal and catalog are verified by validateConfiguredSemantic. */
export function configuredSemanticShapeValid(value: unknown): value is ConfiguredSemanticContract {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  const { premise, requirements, selection, ...base } = c;
  if (Object.hasOwn(c, 'premise') && !decodePremiseProposal(premise) ||
      Object.hasOwn(c, 'requirements') && (c.otherNeeds !== true || !requirementSpansShape(requirements)) ||
      Object.hasOwn(c, 'selection') && !selectionShapeValid(selection) ||
      (premise || requirements || selection) && Buffer.byteLength(JSON.stringify(c)) > CONFIGURED_SEMANTIC_MAX_BYTES) return false;
  return Object.keys(base).sort().join() === KEYS.join() && c.v === CONFIGURED_SEMANTIC_VERSION &&
    typeof c.serviceId === 'string' && ID.test(c.serviceId) && typeof c.anchor === 'string' && !!c.anchor.trim() && c.anchor.length <= 128 &&
    (c.anchorSource === 'question' || c.anchorSource === 'history') && typeof c.otherNeeds === 'boolean' &&
    Array.isArray(c.attributes) && c.attributes.length >= 1 && c.attributes.length <= 2 &&
    c.attributes.every(a => (CONFIGURED_ATTRIBUTES as readonly unknown[]).includes(a)) && new Set(c.attributes).size === c.attributes.length &&
    typeof c.catalogRevision === 'string' && /^[a-f0-9]{64}$/u.test(c.catalogRevision) && typeof c.seal === 'string' && /^[a-f0-9]{64}$/u.test(c.seal);
}
