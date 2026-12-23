import { createHash } from 'node:crypto';
import type { ConfiguredResult } from './configured-result-envelope';
import { configuredSemanticShapeValid, type ConfiguredSemanticContract } from '../ai/configured-semantic-shape';

/** An inactive persistence contract. No runner, provider, Booking or transport imports. */
export const KNOWLEDGE_LIFECYCLE_VERSION = 1;
export type KnowledgeScope = Readonly<{
  businessId: number; channel: 'whatsapp' | 'telegram' | 'instagram' | 'messenger';
  providerAccount: string; conversationId: string;
}>;
export type KnowledgeInput = Readonly<{
  question: string; language: string;
  history: readonly Readonly<{ role: 'user' | 'assistant'; content: string }>[];
  /** Optional Sol Understanding V2 restatement (references resolved). Carried only when the database input allowlist accepts it
   * (ODINLINK_KNOWLEDGE_INTERPRETATION_CARRIAGE); never replaces the customer's words in `question`. */
  interpretation?: string;
  /** Optional sealed configured-service semantic contract (src/ai/configured-service-semantics.ts). Attached only with
   * ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE=true after the reviewed durable input allowlist migration; validated again at execution. */
  semantic?: ConfiguredSemanticContract;
}>;
export type ProcessingState = 'ACCEPTED' | 'RUNNING' | 'VERIFIED' | 'FINALIZED' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED';
export type DeliveryState = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'EXPIRED' | 'SUPERSEDED' | 'UNCERTAIN';
export type Checkpoint = 'planning' | 'retrieval' | 'extraction';
export type Lease = Readonly<{ owner: string; fence: number; until: number }>;
type KnowledgeSourcePin = Readonly<{ id: string; revision: string }>;
/** A result eligible for the existing fenced VERIFIED-to-final transition. */
export type VerifiedKnowledge = Readonly<(
  | { protocol: 'evidence-first-v2'; independentlyVerified: true; completeRequiredFacts: true }
  | { protocol: 'evidence-first-partial-v1'; independentlyVerified: true; completeRequiredFacts: false }
  | { protocol: 'safe-unavailable-v1'; independentlyVerified: false; completeRequiredFacts: false }
) & { text: string; sources: readonly KnowledgeSourcePin[] }>;
const unavailableText: Readonly<Record<string, string>> = Object.freeze({
  en: 'I can’t verify the requested details right now.',
  sv: 'Jag kan inte bekräfta de efterfrågade uppgifterna just nu.',
  de: 'Ich kann die angefragten Angaben gerade nicht bestätigen.',
  es: 'No puedo verificar los detalles solicitados en este momento.',
  fa: 'در حال حاضر نمی‌توانم جزئیات درخواست‌شده را تأیید کنم.',
  ar: 'لا أستطيع التحقق من التفاصيل المطلوبة الآن.',
});
export function safeUnavailableKnowledge(language: string): VerifiedKnowledge {
  return snapshot({ protocol: 'safe-unavailable-v1', independentlyVerified: false, completeRequiredFacts: false,
    text: unavailableText[language.toLowerCase().split('-')[0]] ?? unavailableText.en, sources: [] });
}
export type KnowledgeTask = Readonly<{
  id: string; turnId: string; eventId: string; scope: KnowledgeScope; sequence: number;
  acceptedAt: number; expiresAt: number; input: KnowledgeInput;
  state: ProcessingState; revision: number; fence: number; lease: Lease | null;
  runAttempts: number; maxRunAttempts: number; modelAttempts: number; maxModelAttempts: number;
  publicationV2?: boolean; finalOnly?: boolean; finalizationOutcomeV1?: boolean;
  checkpoint: Checkpoint | null; result: VerifiedKnowledge | ConfiguredResult | null; resultDigest: string | null;
}>;
export type KnowledgeDelivery = Readonly<{
  id: string; taskId: string; kind: 'final' | 'progress'; key: string; text: string;
  state: DeliveryState; fence: number; lease: Lease | null; attempts: number; maxAttempts: number;
  providerMessageId: string | null; customerDelivery: 'UNCONFIRMED';
}>;
export type TurnIdentity = Readonly<{ publicationV2?: boolean; turnId: string; eventId: string; sequence: number; acceptedAt: number; expiresAt: number; taskId: string | null }>;
export type Acceptance = Readonly<{ identity: TurnIdentity; task: KnowledgeTask | null; inserted: boolean }>;
export type TaskToken = Readonly<{ taskId: string; owner: string; fence: number }>;
export type DeliveryToken = Readonly<{ deliveryId: string; owner: string; fence: number }>;
export type DeliveryOutcome =
  | Readonly<{ kind: 'API_ACCEPTED'; providerMessageId: string }>
  | Readonly<{ kind: 'DEFINITIVELY_UNSENT'; retryable: boolean; retryAfterMs?:number }>
  | Readonly<{ kind: 'AMBIGUOUS' }>;

export const finalizationRefusals = [
  'SCOPE_OR_BINDING_REFUSED', 'CONVERSATION_SUPERSEDED', 'HARD_DEADLINE_EXPIRED',
  'INVALID_LEASE', 'STALE_FENCE', 'RESULT_OR_DIGEST_MISMATCH', 'CONFIGURED_AUTHORITY_MISMATCH',
  'AUTHORITY_RECEIPT_EXPIRED', 'AUTHORITY_RECEIPT_FUTURE',
] as const;
export type FinalizationRefusal = typeof finalizationRefusals[number];
export type KnowledgeFinalizationOutcome =
  | Readonly<{ kind: 'COMMITTED'; delivery: KnowledgeDelivery }>
  | Readonly<{ kind: 'ALREADY_COMMITTED' | 'INFRASTRUCTURE_AMBIGUOUS' | 'INFRASTRUCTURE_ROLLED_BACK' }>
  | Readonly<{ kind: 'REFUSED'; reason: FinalizationRefusal | 'LIVE_AUTHORITY_UNAVAILABLE' | 'LEGACY_UNCLASSIFIED' }>;

/** Trusted server-side reauthorization port, NOT a customer-supplied proof.
 * Must validate live tenant/provider scope, every captured source revision and
 * publication/channel eligibility. Called anew for finalization AND delivery.
 * The repository must recheck fencing/expiry/watermark after this async read.
 */
export type KnowledgeAuthority = (task: KnowledgeTask, phase: 'finalize' | 'send') => Promise<boolean>;

/** Each mutator is one transaction/CAS, serialized against the conversation's
 * acceptance watermark. A production adapter must not implement read-then-write.
 * Time is repository/database time; caller clocks cannot extend expiry/leases.
 */
export interface KnowledgeLifecycleRepository {
  /** Without input: durable ingress only. A later call with input may attach
   * the single Knowledge task after the FOREGROUND action branch completes.
   * It must retain the original turn, sequence, acceptance time and expiry.
   * This API does not authorize or replay that action branch.
   */
  accept(scope: KnowledgeScope, eventId: string, knowledge?: KnowledgeInput,
    limits?: { executionMs?: number; maxRunAttempts?: number; maxModelAttempts?: number }): Promise<Acceptance>;
  get(scope: KnowledgeScope, taskId: string): Promise<KnowledgeTask | null>;
  claim(scope: KnowledgeScope, taskId: string, owner: string, leaseMs: number): Promise<KnowledgeTask | null>;
  renew(scope: KnowledgeScope, token: TaskToken, leaseMs: number): Promise<boolean>;
  ownsLease?(scope: KnowledgeScope, token: TaskToken): Promise<boolean>;
  reserveModelAttempt(scope: KnowledgeScope, token: TaskToken): Promise<boolean>;
  checkpoint(scope: KnowledgeScope, token: TaskToken, checkpoint: Checkpoint): Promise<boolean>;
  verified(scope: KnowledgeScope, token: TaskToken, result: VerifiedKnowledge | ConfiguredResult): Promise<boolean>;
  fail(scope: KnowledgeScope, token: TaskToken): Promise<boolean>;
  interrupt?(scope:KnowledgeScope,token:TaskToken):Promise<boolean>;
  deferDelivery?(scope: KnowledgeScope, taskId: string, deliveryId: string): Promise<boolean>;
  withdrawFinal?(scope: KnowledgeScope, taskId: string, deliveryId: string): Promise<KnowledgeTask | null>;
  rejectDelivery?(scope:KnowledgeScope,taskId:string,deliveryId:string):Promise<boolean>;
  finalize(scope: KnowledgeScope, token: TaskToken): Promise<KnowledgeDelivery | null>;
  finalizeWithOutcome?(scope: KnowledgeScope, token: TaskToken): Promise<KnowledgeFinalizationOutcome>;
  enqueueProgress(scope: KnowledgeScope, taskId: string, text: string): Promise<KnowledgeDelivery | null>;
  claimDelivery(scope: KnowledgeScope, deliveryId: string, owner: string, leaseMs: number): Promise<KnowledgeDelivery | null>;
  /** The exact live authority whose approval of the task for 'send' every
   * claimDelivery lease requires. A runner may treat a granted claim as that
   * authority's fresh approval only when it is the transport's own authority. */
  readonly claimAuthority?: KnowledgeAuthority;
  settleDelivery(scope: KnowledgeScope, token: DeliveryToken, outcome: DeliveryOutcome): Promise<boolean>;
  recover(scope: KnowledgeScope): Promise<readonly KnowledgeTask[]>;
}

export function requireId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,160}$/u.test(value)) throw new Error('knowledge_invalid_id');
}
/** Provider event/message IDs are opaque (e.g. WhatsApp wamid with base64).
 * Retain their exact bounded identity; never turn a lossy sanitized value into
 * a deduplication key. These values must not be emitted as diagnostic fields.
 */
export function requireProviderId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_.=+/-]{1,256}$/u.test(value)) throw new Error('knowledge_invalid_provider_id');
}
export function validateScope(scope: KnowledgeScope): void {
  if (!scope || !Number.isSafeInteger(scope.businessId) || scope.businessId <= 0 ||
      !['whatsapp', 'telegram', 'instagram', 'messenger'].includes(scope.channel)) throw new Error('knowledge_invalid_scope');
  requireId(scope.providerAccount); requireId(scope.conversationId);
}
export function boundedInteger(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('knowledge_invalid_limit');
  return value;
}
function text(value: unknown, max: number): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('knowledge_invalid_text');
}
export function captureInput(input: KnowledgeInput): KnowledgeInput {
  text(input.question, 4000);
  if (!/^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/u.test(input.language) || !Array.isArray(input.history) || input.history.length > 4)
    throw new Error('knowledge_invalid_input');
  // Reconstruct only allowlisted fields. No config, credentials or arbitrary metadata.
  if (input.interpretation !== undefined) text(input.interpretation, 600);
  if (input.semantic !== undefined && !configuredSemanticShapeValid(input.semantic)) throw new Error('knowledge_invalid_input');
  return snapshot({ question: input.question, language: input.language, history: input.history.map(h => {
    if (!['user', 'assistant'].includes(h.role)) throw new Error('knowledge_invalid_history');
    text(h.content, 1200); return { role: h.role, content: h.content };
  }), ...(input.interpretation !== undefined ? { interpretation: input.interpretation } : {}),
    ...(input.semantic !== undefined ? { semantic: { v: input.semantic.v, serviceId: input.semantic.serviceId, anchor: input.semantic.anchor,
      anchorSource: input.semantic.anchorSource, attributes: [...input.semantic.attributes], otherNeeds: input.semantic.otherNeeds,
      catalogRevision: input.semantic.catalogRevision, seal: input.semantic.seal,
      ...(input.semantic.requirements ? { requirements: input.semantic.requirements.map(({ kind, start, end }) => ({ kind, start, end })) } : {}),
      ...(input.semantic.premise ? { premise: { quote: input.semantic.premise.quote, role: input.semantic.premise.role, amount: input.semantic.premise.amount,
        unit: input.semantic.premise.unit, comparison: input.semantic.premise.comparison, certainty: input.semantic.premise.certainty } } : {}),
      // Closed-set service selection v1 (optional; covered by the seal, so it must be carried exactly).
      ...(input.semantic.selection ? { selection: { v: input.semantic.selection.v, inventory: input.semantic.selection.inventory,
        ...(input.semantic.selection.booking ? { booking: true as const } : {}) } } : {}) } } : {}) });
}
export function captureVerified(result: VerifiedKnowledge): VerifiedKnowledge {
  if (result.protocol === 'safe-unavailable-v1') {
    if (result.independentlyVerified !== false || result.completeRequiredFacts !== false ||
        !Array.isArray(result.sources) || result.sources.length || !Object.values(unavailableText).includes(result.text))
      throw new Error('knowledge_unverified_result');
    return snapshot({ protocol: result.protocol, independentlyVerified: false, completeRequiredFacts: false, text: result.text, sources: [] });
  }
  if (!['evidence-first-v2', 'evidence-first-partial-v1'].includes(result.protocol) || result.independentlyVerified !== true ||
      result.completeRequiredFacts !== (result.protocol === 'evidence-first-v2') ||
      !Array.isArray(result.sources) || !result.sources.length || result.sources.length > 10) throw new Error('knowledge_unverified_result');
  text(result.text, 6000);
  const sources = result.sources.map(s => { requireId(s.id); requireId(s.revision); return { id: s.id, revision: s.revision }; });
  if (new Set(sources.map(s => s.id)).size !== sources.length) throw new Error('knowledge_duplicate_source');
  const coverage = result.protocol === 'evidence-first-v2'
    ? { protocol: result.protocol, independentlyVerified: true as const, completeRequiredFacts: true as const }
    : { protocol: result.protocol, independentlyVerified: true as const, completeRequiredFacts: false as const };
  return snapshot({ ...coverage, text: result.text, sources });
}
export function resultDigest(result: VerifiedKnowledge): string {
  // Length-framed UTF-8, independent of JSON object key ordering/whitespace.
  // Matches the SQL draft. Flags/protocol are validated before persistence.
  const frame = `${result.protocol}\n${Buffer.byteLength(result.text, 'utf8')}:${result.text}\n${result.sources.length}\n` +
    result.sources.map(s => `${s.id.length}:${s.id}${s.revision.length}:${s.revision}`).join('\n');
  return createHash('sha256').update(frame).digest('hex');
}
export function snapshot<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (v: any) => { if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); } };
  freeze(copy); return copy;
}
export function scopeKey(scope: KnowledgeScope): string {
  return JSON.stringify([scope.businessId, scope.channel, scope.providerAccount, scope.conversationId]);
}
