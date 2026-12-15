/**
 * EXPERIMENTAL — Knowledge Answer reference path (Phase 1). Not imported by server.ts,
 * channels, webhooks or the durable worker. See README.md in this folder.
 *
 * Every non-publication and every rejected unit carries exactly one of these codes.
 * Codes are fixed labels; they never contain customer text, source text or model text.
 */
export const REASON_CODES = [
  // Input / corpus
  'INPUT_INVALID',
  'NO_SOURCES',
  'TENANT_SOURCE_MISMATCH',
  'SOURCE_NOT_READY',
  'SOURCE_DUPLICATE_ID',
  // Provider (either call)
  'ANSWER_PROVIDER_ERROR',
  'ANSWER_PROVIDER_TIMEOUT',
  'ANSWER_TRUNCATED',
  'VERIFIER_PROVIDER_ERROR',
  'VERIFIER_PROVIDER_TIMEOUT',
  'VERIFIER_TRUNCATED',
  'REQUEST_CORRELATION_MISMATCH',
  // Call 1 contract
  'ANSWER_MALFORMED',
  'ANSWER_LANGUAGE_MISMATCH',
  'ANSWER_NO_UNITS',
  // Deterministic unit checks
  'UNIT_NO_CITATION',
  'EVIDENCE_REF_UNKNOWN',
  'EVIDENCE_MAP_MISMATCH',
  'CITATION_UNKNOWN_SOURCE',
  'CITATION_REVISION_MISMATCH',
  'CITATION_QUOTE_NOT_FOUND',
  'CITATION_QUOTE_TOO_SHORT',
  'NUMBER_NOT_IN_CITATION',
  'UNIT_LANGUAGE_MISMATCH',
  'UNIT_DUPLICATE_ID',
  'UNIT_OBLIGATION_BINDING_INVALID',
  'UNIT_NOT_RELEVANT',
  'CONDITION_NOT_IN_TEXT',
  'LIMITATION_INVALID',
  'SEGMENTS_COUPLED',
  // Call 2 contract and binding
  'VERIFIER_MALFORMED',
  // Phase 7C inventory review (mixed i1/i2): an explicit, valid semantic veto is not a malformed response.
  'VERIFIER_INVENTORY_VETO',
  'VERIFIER_INVENTORY_MALFORMED',
  'VERIFIER_INVENTORY_BINDING_FAILED',
  'VERIFIER_COVERAGE_REJECTED',
  'VERIFIER_BINDING_MISMATCH',
  'VERIFIER_NO_OBLIGATIONS',
  'VERIFIER_OBLIGATION_UNIT_UNKNOWN',
  'VERIFIER_OBLIGATION_INCONSISTENT',
  // Verifier unit verdicts
  'VERIFIER_NOT_ENTAILED',
  'VERIFIER_PARTIALLY_ENTAILED',
  'VERIFIER_CONTRADICTED',
  'VERIFIER_MODALITY_WRONG',
  'VERIFIER_CONDITIONS_DROPPED',
  'VERIFIER_UNSUPPORTED_ADDITION',
  'VERIFIER_LANGUAGE_WRONG',
  'VERIFIER_REPLY_MISLEADING',
  'VERIFIER_CANDIDATE_UNCONFIRMED',
  'OBLIGATION_DEPENDENCY_WITHHELD',
  // Turn-level coverage decisions
  'LIMITATION_NOT_VERIFIED_ABSENT',
  // Informational: a verifier-approved limitation kept as the boundary of an otherwise complete, verified answer.
  'LIMITATION_VERIFIED_PARTIAL_ABSENCE',
  'AVAILABLE_SOURCE_FACT_OMITTED',
  'OBLIGATION_INCOMPLETE',
  'SOURCE_CONFLICT',
  'SOURCE_CONFLICT_WITHHELD',
  'UNIT_DEPENDS_ON_CONFLICT',
  'VERIFIER_CONFLICT_INCONSISTENT',
  'SECRET_IN_UNIT',
  'SECRET_DISCLOSURE_BLOCKED',
  'NOTHING_PUBLISHABLE',
  // Pre-publication
  'STALE_SOURCE',
  'MANIFEST_INTEGRITY_VIOLATION',
  'REVALIDATION_UNAVAILABLE',
  // Reply assembly (informational): the authored reply was not published verbatim; only approved segments were.
  'REPLY_SEGMENTS_OMITTED',
  // Social extension s1 (informational; never fatal): a social segment was rejected (deterministic or semantic), or approved social
  // segments were withheld because only the factual-only candidate was exactly attested.
  'SOCIAL_SEGMENT_REJECTED',
  'SOCIAL_SEGMENT_WITHHELD',
  // Extension q1 (informational; never fatal): a claim whose only failure was an uncited number WORD was verified and attested in its
  // deterministically eligible number-free wording instead (pipeline.ts numberFreeRestatement).
  'NUMBER_WORD_RESTATED',
  // Answer protocol v2 only (separate draft); never emitted by protocol v3. Kept so historical results stay valid codes.
  'DRAFT_NOT_APPROVED',
  'DRAFT_NUMBER_UNSUPPORTED',
  // Informational measurements (never block publication by themselves)
  'OBLIGATION_INTERPRETATION_DIVERGED',
] as const;

export type ReasonCode = typeof REASON_CODES[number];
export type ReasonStage = 'input' | 'answer' | 'deterministic' | 'verification' | 'coverage' | 'publication' | 'draft';

export type Reason = Readonly<{
  code: ReasonCode;
  stage: ReasonStage;
  unitId?: string;
  obligationId?: string;
  sourceId?: string;
  /** Content-free detail for diagnosis, e.g. "citation:1" or "number:25". Never customer, source or model text. */
  detail?: string;
  /** Content-free diagnostic enums (fixed vocabularies only; see ReasonDiagnostic). Never text, numbers or identifiers. */
  diagnostic?: ReasonDiagnostic;
  /** true when the reason stopped the whole turn (fallback); false when it only removed a unit or is informational. */
  fatal: boolean;
}>;

/**
 * Fixed-vocabulary diagnosis of a rejection (2026-12-10 audit: the rejected number and the candidate mismatch were not attributable).
 *  - numberForm: the unsupported quantity was written with digits or as a number word;
 *  - numberLocation: the quantity is stated in another pinned passage than the unit cites (a citation alignment error) or nowhere in
 *    the pinned corpus;
 *  - candidateMismatch: how the verifier's candidate attestation differs from software's selection (first difference).
 */
export type ReasonDiagnostic = Readonly<{
  numberForm?: 'digit' | 'word';
  numberLocation?: 'other_passage' | 'not_in_corpus';
  candidateMismatch?: 'coherence' | 'notice' | 'keys_superset' | 'keys_subset' | 'keys_order' | 'keys_other';
  /** Extension s1: why a social segment was not published (fixed vocabulary, conduct.ts SOCIAL_REJECTIONS). */
  socialRejection?: 'shape' | 'position' | 'unsafe_content' | 'booking_claim' | 'length' | 'quantity' | 'repetition' | 'secret' | 'language'
    | 'not_fact_free' | 'context' | 'repeated_offer' | 'covers_obligation' | 'candidate';
  /** Extension q1: why a number-free restatement could NOT stand in for a number-rejected claim (fixed vocabulary, pipeline.ts
   * RESTATEMENT_REFUSALS). The claim then stays rejected exactly as without q1. */
  restatement?: 'absent' | 'digit' | 'condition' | 'cited_quantity' | 'other_passage_quantity' | 'supported_number' | 'contains_number' | 'counted_noun' | 'divergent' | 'other_check';
}>;

export const reason = (code: ReasonCode, stage: ReasonStage, fatal: boolean,
  ids: Readonly<{ unitId?: string; obligationId?: string; sourceId?: string; detail?: string; diagnostic?: ReasonDiagnostic }> = {}): Reason =>
  Object.freeze({ code, stage, fatal, ...ids });
