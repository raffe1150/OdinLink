/**
 * Knowledge diagnostic precision (Brain V2 Phase 1, Work Package A). Observability only.
 *
 * Pure builders for structured, content-free diagnostic records. Nothing here participates in routing, answer generation,
 * verification, publication, booking or financial decisions: callers emit the returned objects and discard them.
 *
 * Privacy contract:
 * - enums, booleans, bounded counts, durations and positional indices only;
 * - no customer text, source text, model output, model- or planner-chosen identifiers, secrets or headers;
 * - unrecognised values are reported as 'other' rather than copied.
 */
import type { ReferenceResult } from '../experimental/knowledge-reference/types';

const LABEL = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/u;
const label = (value: unknown): string => typeof value === 'string' && LABEL.test(value) ? value : 'other';
const count = (n: unknown, max = 9999): number => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(max, Math.floor(n))) : 0;
const LIMITS = Object.freeze({ obligations: 12, units: 24, reasons: 64, stages: 4 });

/** Which flags shape semantic authority in this process. Values are the switches' effective meaning, never raw environment text. */
export function semanticAuthorityWiring(env: Readonly<Record<string, string | undefined>>, routingContract: string, carriageEnabled: boolean) {
  return Object.freeze({
    routingContract: label(routingContract),
    semanticCarriage: carriageEnabled,
    evidenceFirstKnowledge: env.ODINLINK_EVIDENCE_FIRST_KNOWLEDGE === 'true',
    groundedNaturalResponses: env.ODINLINK_GROUNDED_NATURAL_RESPONSES === 'true',
    mixedReferenceOwnerScoped: Boolean(env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION),
    conversationKeyConfigured: Boolean(env.P2_CONVERSATION_KEY_SECRET),
    groundedReasoning: env.ODINLINK_KNOWLEDGE_GROUNDED_REASONING === 'true',
    evidenceIntegrity: env.ODINLINK_KNOWLEDGE_EVIDENCE_INTEGRITY === 'true',
  });
}

export type KnowledgeEngine = 'reference' | 'evidence_first_v2';
/** The engine that actually executed a durable task, and why. `referenceRefusal` is the Reference Engine's own refusal code. */
export function knowledgeEngineSelection(input: Readonly<{ referenceBound: boolean; referenceSelected: boolean;
  admitted?: boolean; refusal?: string; semanticCarried: boolean }>) {
  const engine: KnowledgeEngine = input.referenceSelected && input.admitted === true ? 'reference' : 'evidence_first_v2';
  return Object.freeze({
    engine,
    referenceRefusal: engine === 'reference' ? 'NONE' : !input.referenceBound ? 'NOT_BOUND' : !input.referenceSelected ? 'NOT_SELECTED' : label(input.refusal),
    semanticCarried: input.semanticCarried,
  });
}

/** Fixed-vocabulary reason diagnostics only; any value outside the vocabulary is dropped, never copied. */
const DIAGNOSTIC_VOCABULARY: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  numberForm: new Set(['digit', 'word']),
  numberLocation: new Set(['other_passage', 'not_in_corpus']),
  candidateMismatch: new Set(['coherence', 'notice', 'keys_superset', 'keys_subset', 'keys_order', 'keys_other']),
  socialRejection: new Set(['shape', 'position', 'unsafe_content', 'booking_claim', 'length', 'quantity', 'repetition', 'secret', 'language',
    'not_fact_free', 'context', 'repeated_offer', 'covers_obligation', 'candidate']),
  restatement: new Set(['absent', 'digit', 'condition', 'cited_quantity', 'other_passage_quantity', 'supported_number', 'contains_number', 'counted_noun', 'divergent', 'other_check']),
});
function diagnosticOf(r: { diagnostic?: unknown }): Readonly<Record<string, string>> | undefined {
  const d = r.diagnostic;
  if (!d || typeof d !== 'object') return undefined;
  const out = Object.fromEntries(Object.entries(DIAGNOSTIC_VOCABULARY).flatMap(([key, allowed]) => {
    const value = (d as Record<string, unknown>)[key];
    return typeof value === 'string' && allowed.has(value) ? [[key, value]] : [];
  }));
  return Object.keys(out).length ? Object.freeze(out) : undefined;
}

/** Content-free Reference Engine outcome: the first failing stage, every reason with positional references, the verifier's obligation
 * shapes, the per-unit decisions and the provider stage outcomes. Model-chosen obligation and unit IDs become positions. */
export function referenceResultSummary(result: ReferenceResult) {
  const obligations = result.trace?.verifierObligations ?? [];
  const units = result.trace?.units ?? [];
  const extracted = result.trace?.extractionObligations ?? [];
  const published = new Set(result.publishedUnitIds);
  const deterministicReasons = new Map(result.reasons.filter(r => r.stage === 'deterministic' && r.code !== 'SEGMENTS_COUPLED')
    .map(r => [r.unitId, r.code]));
  const position = (list: readonly { id: string }[], id: unknown) => typeof id === 'string' ? list.findIndex(x => x.id === id) : -1;
  const reasons = result.reasons.slice(0, LIMITS.reasons).map(r => Object.freeze({
    code: label(r.code), stage: label(r.stage), fatal: r.fatal === true,
    ...(r.obligationId !== undefined ? { obligation: position(obligations, r.obligationId) } : {}),
    ...(r.unitId !== undefined ? { unit: position(units, r.unitId) } : {}),
    ...(diagnosticOf(r) ? { diagnostic: diagnosticOf(r) } : {}),
  }));
  const fatal = result.reasons.find(r => r.fatal === true);
  return Object.freeze({
    stage: 'summary',
    publication: label(result.publication),
    failingStage: fatal ? label(fatal.stage) : 'none',
    failingReason: fatal ? label(fatal.code) : 'NONE',
    reasons: Object.freeze(reasons),
    reasonsTruncated: result.reasons.length > LIMITS.reasons,
    answererObligations: count(result.trace?.answererObligations, 99),
    extractionObligations: Object.freeze(extracted.slice(0, LIMITS.obligations).map(o => label(o.status))),
    wholeReply: result.trace?.wholeReply ?? 'not_reviewed',
    candidate: result.trace?.candidate ?? 'not_reviewed',
    candidateVerdict: result.trace?.candidateVerdict ?? 'not_reviewed',
    // C4 extension s1 (only when it ran): counts and which exact attestation was published; never text.
    ...(result.trace?.social ? { social: { offered: count(result.trace.social.offered, 99), deterministicPass: count(result.trace.social.deterministicPass, 99),
      approved: count(result.trace.social.approved, 99), published: count(result.trace.social.published, 99),
      attestedCandidate: result.trace.attestedCandidate === 'full' || result.trace.attestedCandidate === 'factual' ? result.trace.attestedCandidate : 'none' } } : {}),
    obligations: Object.freeze(obligations.slice(0, LIMITS.obligations).map(o => Object.freeze({
      kind: label(o.kind), status: label(o.status), availableInSources: o.availableInSources === true, approvedUnits: count(o.approvedUnits, LIMITS.units),
      coveredUnits: (o.coveredUnits ?? []).slice(0, LIMITS.units).map(id => position(units, id)),
      missingCount: count(o.missingCount, 8), sourcesConflict: o.sourcesConflict === true }))),
    units: Object.freeze(units.slice(0, LIMITS.units).map(u => Object.freeze({
      modality: label(u.modality), deterministic: u.deterministic === 'pass' ? 'pass' : 'fail', verifier: u.verifier === undefined ? 'none' : label(u.verifier),
      evidenceCount: count(u.evidenceCount, 8),
      addresses: (u.addresses ?? []).slice(0, LIMITS.obligations).map(id => position(extracted, id)),
      deterministicReason: deterministicReasons.get(u.id) ?? 'NONE',
      approved: u.approved === true, published: published.has(u.id) }))),
    published: count(result.publishedUnitIds.length, 99),
    limitations: count(result.limitationObligationIds.length, 99),
    providerStages: Object.freeze((result.metrics?.stages ?? []).slice(0, LIMITS.stages).map(s => Object.freeze({
      role: label(s.role), outcome: label(s.outcome), latencyMs: count(s.latencyMs, 600_000), requestBytes: count(s.requestBytes, 10_000_000) }))),
    totalMs: count(result.metrics?.totalMs, 600_000),
  });
}
