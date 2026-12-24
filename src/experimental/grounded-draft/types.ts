/** Shared Grounded Draft + Claim Audit contracts. The durable host supplies tenant scope, evidence, and transport. */
import type { HistoryTurn, Language, SourceRecord } from '../knowledge-reference/types';
import type { PinnedCorpus, RevalidateSources } from '../knowledge-reference/corpus';
export type { HistoryTurn, Language, SourceRecord, PinnedCorpus, RevalidateSources };

/** A configured service as the host's catalog holds it (businesses.services). Only name, active, price, currency and duration are read. */
export type CatalogService = Readonly<{ id?: string; name: string; active?: boolean; price?: number; currency?: string;
  durationMinutes?: number; duration_minutes?: number; duration?: number }>;

/** One authoritative configured fact, as a typed row with a software-owned reference (S1, S2, …). */
export type ConfiguredRow = Readonly<{ ref: string; serviceName: string; serviceId?: string; attribute: 'price' | 'duration'; value: number;
  /** ISO currency code for price, 'min' for duration. */
  unit: string }>;

export type GroundedInput = Readonly<{
  businessId: number;
  question: string;
  /** Decided by the host's existing language authority. */
  language: Language;
  /** Most recent turns, oldest first. Context only, never evidence. */
  history: readonly HistoryTurn[];
  /** Tenant-scoped READY documentary sources (the host lists them for this tenant only). */
  sources: readonly SourceRecord[];
  /** Tenant-scoped configured catalog snapshot. */
  catalog: Readonly<{ businessId: number; services: readonly CatalogService[] }>;
  /** Configured chat cancellation and optional fee evidence, issued by the tenant settings reader. */
  cancellationPolicy?: Readonly<{ businessId: number; statements: readonly string[] }>;
  /** Optional routing hint (never evidence; the customer's own words prevail). */
  serviceHint?: string;
  /** Service of the customer's booking in progress (host state). Resolves "this session"; never evidence for an answer. */
  activeBookingService?: string;
  protectedTerms?: readonly string[];
}>;

export type AuthorityPack = Readonly<{
  businessId: number;
  language: Language;
  question: string;
  history: readonly HistoryTurn[];
  corpus: PinnedCorpus;
  configured: readonly ConfiguredRow[];
  configuredByRef: ReadonlyMap<string, ConfiguredRow>;
  policyByRef: ReadonlyMap<string, string>;
  /** Revision of the configured catalog snapshot (hash of the projected rows). */
  catalogRevision: string;
  /** Passage refs whose text contains a currency amount (a document price, which configured prices override). */
  priceLikePassages: ReadonlySet<string>;
  /** Active configured service labels (for the configured-authority rule). */
  serviceNames: readonly string[];
  /** Numbers the customer supplied in this or earlier customer turns. */
  customerNumbers: ReadonlySet<number>;
  serviceHint?: string;
  /** Service of the customer's booking in progress (host state). Resolves "this session"; never evidence for an answer. */
  activeBookingService?: string;
}>;

// ---------------------------------------------------------------- compose (call 1)
export const NEED_STATUSES = ['answered', 'partial', 'absent', 'conflict', 'clarify'] as const;
export const CALC_OPERATIONS = ['add', 'subtract', 'multiply', 'sum_products', 'budget_difference'] as const;
export type CalcOperand = Readonly<{ ref: string; value: number; unit: string }>;
export type Calculation = Readonly<{ id: string; operation: typeof CALC_OPERATIONS[number]; operands: readonly CalcOperand[]; result: number; unit: string }>;
export type ComposeWire = Readonly<{
  reply: string;
  needs: readonly Readonly<{ id: string; status: typeof NEED_STATUSES[number] }>[];
  calculations: readonly Calculation[];
}>;

/** One reply sentence as software parsed it from the markers. */
export type Sentence = Readonly<{
  index: number;            // 1-based, as shown to the auditor
  text: string;             // marker-free customer-visible text
  /** Whitespace that preceded the sentence in the reply (keeps paragraphs when a subset is published). */
  lead: string;
  social: boolean;          // marker ⟦-⟧
  needs: readonly string[]; // composer need ids (tagging only; the auditor's needs are authoritative)
  refs: readonly string[];  // E#, S#, C#
}>;

// ---------------------------------------------------------------- audit (call 2)
export const AVAILABILITY = ['available', 'partial', 'absent', 'conflict', 'ambiguous'] as const;
export const AUDIT_NEED_VERDICTS = ['complete', 'absent_disclosed', 'clarified', 'incomplete', 'not_addressed'] as const;
export const PROBLEM_TYPES = ['unsupported', 'contradicted', 'modality', 'condition_dropped', 'number', 'scope', 'misleading', 'language',
  'action_claim', 'uncited_fact', 'calculation', 'wrong_service', 'other'] as const;
export type AuditNeed = Readonly<{
  id: string; label: string; material: readonly string[]; availability: typeof AVAILABILITY[number];
  coveredBy: readonly number[]; verdict: typeof AUDIT_NEED_VERDICTS[number]; missing: readonly string[]; dependsOn: readonly string[];
}>;
export type AuditWire = Readonly<{
  needs: readonly AuditNeed[];
  /** One letter per sentence, in order: O supported, X defect, S social (states nothing about the business). */
  sentenceVerdicts: string;
  /** One letter per calculation, in order: O correct and applicable, X otherwise. */
  calculationVerdicts: string;
  problems: readonly Readonly<{ sentence: number; type: typeof PROBLEM_TYPES[number]; note: string }>[];
  misleadingAsWhole: boolean;
  reviewedSentences: number;
  reviewedNeeds: number;
}>;

// ---------------------------------------------------------------- provider (injected; none is shipped here)
export type StageRole = 'compose' | 'audit' | 'repair';
export type StageRequest = Readonly<{ role: StageRole; instructions: string; input: string; schemaName: string;
  schema: Readonly<Record<string, unknown>>; maxOutputTokens: number }>;
export type StageResult = Readonly<{ extractionFailed?: boolean; text: string; status: 'completed' | 'incomplete';
  usage?: Readonly<{ inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningTokens?: number }> }>;
export type GroundedProvider = (request: StageRequest) => Promise<StageResult>;

// ---------------------------------------------------------------- outcome
export const OUTCOMES = ['complete', 'complete_relative_to_sources', 'partial', 'clarify', 'not_in_sources', 'fallback'] as const;
export type Outcome = typeof OUTCOMES[number];
export type GateCode =
  | 'MARKER_INVALID' | 'UNMARKED_TEXT' | 'TOO_MANY_SENTENCES' | 'SENTENCE_TOO_LONG' | 'REF_UNKNOWN' | 'NEED_UNKNOWN'
  | 'UNCITED_NUMBER' | 'UNBOUND_DOCUMENTARY_POLICY' | 'UNBOUND_CONFIGURED_FACT' | 'CONFIGURED_VALUE_NOT_STATED' | 'CONFIGURED_AUTHORITY_CONFLICT' | 'SOCIAL_HAS_CONTENT' | 'LIMITATION_HAS_NUMBER'
  | 'CALC_INVALID' | 'CALC_NOT_STATED' | 'LANGUAGE_IMPLAUSIBLE' | 'SECRET';
export type DecisionCode =
  | 'INPUT_REFUSED' | 'COMPOSE_FAILED' | 'COMPOSE_TRUNCATED' | 'COMPOSE_MALFORMED' | 'NO_SENTENCES'
  | 'AUDIT_FAILED' | 'AUDIT_TRUNCATED' | 'AUDIT_MALFORMED' | 'AUDIT_COVERAGE_INCOMPLETE' | 'AUDIT_INCONSISTENT'
  | 'MISLEADING_AS_WHOLE' | 'PUBLICATION_WITNESS_REFUSED' | 'NOTHING_VERIFIED' | 'FINAL_GUARD' | 'STALE_SOURCE' | 'REVALIDATION_UNAVAILABLE';
export type NeedResolution = Readonly<{ id: string; label: string; resolution: 'published' | 'absent_disclosed' | 'clarified' |
  'withheld_unverified' | 'withheld_conflict' | 'withheld_dependency' | 'absent_fixed_notice' }>;
export type StageTrace = Readonly<{ role: StageRole; requestBytes: number; maxOutputTokens: number; outcome: 'ok' | 'truncated' | 'error' | 'malformed';
  outputTokens?: number }>;
// Content-free diagnostics only. Never copy gate.detail, labels, wire values or provider exceptions.
export type Diagnostic =
  | Readonly<{ stage: StageRole; failure: import('./contracts').ParseFailure }>
  | Readonly<{ stage: StageRole; code: 'failed' | 'truncated' | 'NO_SENTENCES' }>
  | Readonly<{ stage: 'gate'; sentence: number; code: GateCode; numberOrigin?: 'latest_message' | 'unmatched' | 'malformed' }>
  | Readonly<{ stage: 'coverage' | 'consistency'; code: 'AUDIT_COVERAGE_INCOMPLETE' | 'AUDIT_INCONSISTENT'; detail: string }>
  /** Why the auditor withheld a need or the whole reply: fixed codes, positions and this turn's reference ids only. */
  | Readonly<{ stage: 'audit'; code: 'AUDIT_REVIEW'; sentences: string; cited: readonly (readonly string[])[]; calculations: string;
    problems: readonly Readonly<{ sentence: number; type: typeof PROBLEM_TYPES[number] }>[];
    needs: readonly Readonly<{ id: string; availability: AuditNeed['availability']; verdict: AuditNeed['verdict'];
      material: readonly string[]; coveredBy: readonly number[]; dependsOn: readonly string[]; missing: number }>[] }>
  | Readonly<{ stage: 'input' | 'decision' | 'publication'; code: DecisionCode }>;
export type GroundedResult = Readonly<{
  outcome: Outcome;
  /** Customer-visible reply, or null (the host's existing fixed safe-unavailable reply applies). */
  text: string | null;
  needs: readonly NeedResolution[];
  gate: readonly Readonly<{ sentence: number; code: GateCode; detail?: string }>[];
  decision: readonly DecisionCode[];
  stages: readonly StageTrace[];
  diagnostics: readonly Diagnostic[];
  /** Arithmetic actually published, with operand provenance (software-recomputed). */
  calculations: readonly Calculation[];
  /** Source ids and revisions the published text depends on (the whole snapshot when an absence is published). */
  pinned: readonly Readonly<{ sourceId: string; revision: string }>[];
  catalogRevision: string;
  repaired: boolean;
}>;
