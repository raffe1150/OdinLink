import type { UnifiedAiStructuredOutputRequest } from './providers/provider';
import { DURATION_UNITS, MAX_PREMISE_MINUTES, QUANTITY_ROLES, QUANTITY_SURFACE_MAX } from './grounded-premise';
import { NATURAL_FLAGS } from './grounded-knowledge-composition';
import { compactVerificationEnabled, compactVerificationSchema, COMPACT_VERIFICATION_NAME } from './knowledge-compact-verification';
import { COVERAGE_WITNESS_PROTOCOL, COVERAGE_WITNESS_SCHEMA_NAME, coverageWitnessSchema, type CoverageWitnessAssessment } from './knowledge-coverage-witness';
import { CANONICAL_CONFIG_SCHEMA, SOURCE_PARTITIONED_PRODUCER, SOURCE_PARTITIONED_SCHEMA, canonicalConfigurationSchema, type CanonicalConfigurationProducer } from './canonical-configuration-propositions';
import { SOURCE_EXHAUSTIVE_SCHEMA_NAME, SOURCE_EXHAUSTIVE_V2_PROTOCOL, SOURCE_EXHAUSTIVE_V2_SCHEMA_NAME,
  isSourceExhaustiveProtocol, sourceExhaustiveSchema, type SourceExhaustiveProtocol } from './source-exhaustive-coverage';

export type KnowledgeVerificationProtocol = 'v2' | 'compact-v1' | typeof COVERAGE_WITNESS_PROTOCOL | SourceExhaustiveProtocol;
export type KnowledgeExtractionProtocol = 'v2' | 'literal-evidence-v1';
export function assertKnowledgeExtractionProtocol(value:unknown):asserts value is KnowledgeExtractionProtocol {
  if(value!=='v2'&&value!=='literal-evidence-v1')throw Error('unsupported_knowledge_extraction_protocol');
}
/** Backend configuration, captured once; never selected by a model or customer. */
export function selectKnowledgeExtractionProtocol():KnowledgeExtractionProtocol {
  const value=process.env.ODINLINK_KNOWLEDGE_EXTRACTION_PROTOCOL??'v2';
  assertKnowledgeExtractionProtocol(value);return value;
}
/** Backend configuration only. Capture once before request work; never select
 * from model output, customer text, or a later environment read. */
export function selectKnowledgeVerificationProtocol(): KnowledgeVerificationProtocol {
  const configured = process.env.ODINLINK_KNOWLEDGE_VERIFIER_PROTOCOL;
  if (configured === undefined) return compactVerificationEnabled() ? 'compact-v1' : 'v2';
  if (configured !== 'v2' && configured !== COVERAGE_WITNESS_PROTOCOL && !isSourceExhaustiveProtocol(configured))
    throw new Error('unsupported_knowledge_verifier_protocol');
  assertKnowledgeVerificationProtocol(configured as KnowledgeVerificationProtocol);
  if (compactVerificationEnabled()) throw new Error('conflicting_knowledge_verifier_protocols');
  return configured as KnowledgeVerificationProtocol;
}
export function assertKnowledgeVerificationProtocol(protocol: KnowledgeVerificationProtocol): void {
  if (!['v2','compact-v1',COVERAGE_WITNESS_PROTOCOL].includes(protocol) && !isSourceExhaustiveProtocol(protocol)) throw new Error('unsupported_knowledge_verifier_protocol');
  // The managed profile approves v2 only. Never silently demote it to the
  // default model merely because a new verification schema was selected.
  if (isSourceExhaustiveProtocol(protocol) && process.env.ODINLINK_KNOWLEDGE_MODEL_PROFILE &&
    process.env.ODINLINK_KNOWLEDGE_MODEL_PROFILE !== 'off') throw new Error('source_exhaustive_managed_profile_unsupported');
}

export const KNOWLEDGE_SCHEMA_VERSION = 'evidence-first-v2';
export const QUESTION_TYPES = ['description', 'recommendation', 'requirement', 'permission', 'prohibition'] as const;
export const MODALITIES = ['descriptive', 'recommended', 'required', 'permitted', 'prohibited'] as const;
export const RELATIONS = ['ENTAILED', 'UNKNOWN', 'CONTRADICTED', 'NOT_APPLICABLE'] as const;
export type KnowledgeStage = 'formatting' | 'planning' | 'extraction' | 'verification' | 'composition' | 'presentation_verification' | 'freshness' | 'publication';
export const DECISION_REASONS = [
  'EVIDENCE_PACKING_FAILED', 'EVIDENCE_ITEM_OVERFLOW', 'EVIDENCE_FORMAT_OVERFLOW',
  'ACCEPTED', 'MALFORMED_JSON', 'MALFORMED_ARRAY', 'LIMIT_EXCEEDED', 'INVALID_FIELDS', 'INVALID_FACET',
  'LANGUAGE_LABEL', 'OPERATION_CLAIM', 'QUESTION_TEXT', 'MISSING_CITATION', 'INVALID_CITATION', 'NUMERICAL_CONSTRAINT',
  'MISSING_VERDICT', 'DUPLICATE_VERDICT', 'WRONG_VERDICT_ID', 'INVALID_RELATION', 'INVALID_FLAGS',
  'UNKNOWN', 'CONTRADICTED', 'NOT_APPLICABLE', 'MEANING_CHANGED', 'MODALITY_CHANGED', 'QUALIFIERS_CHANGED',
  'NOT_RELEVANT', 'VERIFIER_LANGUAGE', 'LOCAL_LANGUAGE', 'NEGATIVE_ABSENCE', 'FACET_MISMATCH',
  'MISSING_COVERAGE', 'INVALID_COVERAGE', 'REQUEST_OBLIGATIONS_MISSING', 'MATERIAL_FACTS_MISSING', 'OBLIGATION_UNRESOLVED',
  'NO_EVIDENCE', 'NO_PARSED_UNITS', 'NO_VERIFIED_UNITS', 'CONTEXT_INVALID', 'SOURCE_INVALID', 'SOURCE_CURRENT', 'SOURCE_CHANGED', 'SOURCE_SCOPE',
  'SOURCE_MISSING_OR_UNAUTHORIZED', 'SOURCE_NOT_READY', 'SOURCE_REVISION', 'SOURCE_CHUNK', 'SOURCE_QUARANTINED', 'VALIDATOR_ERROR',
  'REFUSAL', 'TRUNCATED', 'BLOCKED', 'MALFORMED_RESPONSE', 'PROVIDER_FAILURE', 'DEADLINE', 'BUDGET_EXHAUSTED', 'TOOL_OUTPUT',
  'DIRECT_SINGLE_UNIT', 'DIRECT_VERIFIED_UNITS', 'COMPOSED', 'COMPOSER_FALLBACK', 'COMPOSER_SKIPPED_BUDGET', 'LEGACY_ROUTE', 'PUBLICATION_SUPPRESSED',
  'NATURAL_ACCEPTED', 'NATURAL_PROPOSAL_INVALID', 'NATURAL_CONTRACT_INVALID', 'NATURAL_BINDINGS', 'NATURAL_REPETITION', 'NATURAL_IDENTIFIER',
  'NATURAL_VERDICT_INVALID', 'NATURAL_SEMANTIC_REJECTION', 'NATURAL_COVERAGE_REJECTION', 'NATURAL_SINGLE_PARTIAL_DISABLED', 'NATURAL_TIMEOUT',
  'PUBLICATION_RESERVE', 'SOURCE_UNAVAILABLE', 'STAGE_ADMISSION', 'LITERAL_REQUEST_FALLBACK', 'LITERAL_REQUEST_DIRECT',
  'COVERAGE_WITNESS_VALID', 'COVERAGE_WITNESS_UNKNOWN', 'COVERAGE_WITNESS_INVALID',
  'SOURCE_COVERAGE_ACCEPTED',
  'GROUNDED_CONCLUSION_REJECTED',
] as const;
export type DecisionReason = typeof DECISION_REASONS[number];
export type KnowledgeDecision = {
  stage: KnowledgeStage; reason: DecisionReason; unitId?: string; facetId?: string; incompletenessReason?: 'NONE' | 'MISSING_RELEVANT_FACT' | 'MISSING_CONDITION' | 'MISSING_RECOMMENDATION' | 'UNRESOLVED';
  relation?: typeof RELATIONS[number] | 'INVALID';
  flags?: { meaningPreserved: boolean | null; modalityPreserved: boolean | null; qualifiersPreserved: boolean | null;
    relevant: boolean | null; languageCorrect: boolean | null; negativeAbsence: boolean | null; explicitAbsenceEvidence: boolean | null };
  counts?: { proposed: number; parsed: number; verified: number; rejected: number };
  facets?: readonly { type: string; obligations: number; status?: string }[];
  sourceIndex?: number; valid?: boolean; remainingMs?: number; startingBudgetMs?: number; startedAtMs?: number; reserveMs?: number;
  sources?: readonly { index: number; valid: boolean; reason: DecisionReason }[];
  correlationId?: string; durationMs?: number; transportSuccess?: boolean; inputTokens?: number | null; outputTokens?: number | null;
  outputMode?: 'json_schema' | 'validated_text';
  failureCategory?: string;
  timeoutScope?: 'stage' | 'request';
  citationSubtype?: import('./knowledge-citation').CitationSubtype; typographyHint?: boolean; citationRangeRejected?: boolean;
  /** Bounded backend metadata only; never proposed text, quotes or model IDs. */
  numericalMismatchReason?: string;
  ambiguityReasons?: readonly import('./numerical-constraints').NumericalAmbiguityReason[];
  numericalComparisons?: ReturnType<typeof import('./numerical-constraints').numericalComparisonShapes>;
  /** Bounded counts/enums only (see numericalRejectionShape); never values or text. */
  numericalShape?: import('./numerical-constraints').NumericalRejectionShape;
  evidenceBindings?: readonly { evidenceId: string; sourceId?: string; sourceRevision?: string }[];
  localLanguage?: {
    targetLanguage: 'fa' | 'ar' | 'en' | 'sv' | 'de' | 'es' | 'other';
    detectedLanguage?: 'fa' | 'ar' | 'en' | 'sv' | 'de' | 'es';
    ruleIds: ('foreign_address_preposition' | 'strong_language_mismatch' | 'opposite_arabic_script_evidence' |
      'english_structure' | 'swedish_structure' | 'german_structure' | 'persian_structure')[];
    configuredEntityRemoved: boolean;
    containsCitedSpan: boolean;
    /** Fixed branch/marker-family IDs and bounded scores; never prose or tokens. */
    classification?: {
      branch: 'not_meaningful' | 'arabic_script' | 'latin_persian' | 'grammatical' | 'phrase_sv' | 'shared_lexeme_de_sv' |
        'phrase_fa' | 'phrase_en' | 'phrase_de' | 'phrase_es' | 'weighted_with_strong_evidence' | 'none';
      grammaticalScores: { sv: number; de: number; es: number; en: number };
      duAttribution: 'none' | 'sv' | 'de' | 'mixed';
      sharedGermanSwedishLexeme: boolean;
    };
  };
  blockId?: string; blockKind?: 'fact'|'uncertainty'|'courtesy'; requestedLanguage?: string;
  semanticVerifiedUnits?: number; publishableUnits?: number; deadlineAt?: number; timeoutMs?: number;
  natural?: { schemaVersion: string; outcome: 'accepted_natural'|'canonical_fallback'|'direct_canonical'; reason: DecisionReason | null };
  route?: 'verified_manifest' | 'partial_manifest' | 'unresolved_notice' | 'unavailable' | 'suppressed' | 'legacy';
  providerAttempted?: boolean;
  admission?: ReturnType<typeof verificationAdmissionDiagnostic>;
  verificationProtocol?: KnowledgeVerificationProtocol;
  coverageWitness?: CoverageWitnessAssessment;
  /** Content-free source-exhaustive coverage decision record (enums, booleans, bounded counts). */
  sourceCoverage?: import('./source-coverage-decision-record').SourceCoverageDecisionRecord;
  /** grounded-reasoning-v1, content-free: frame shape and the verifier's four independent checks for a conclusion unit. */
  grounded?: Readonly<{ version: 'grounded-reasoning-v1'; obligation?: 'factual' | 'applicability'; relation?: 'WITHIN' | 'EQUAL' | 'EXCEEDS';
    unknown?: string; interpretation?: 'literal' | 'semantic'; conclusionUnits?: number;
    checks?: Readonly<{ premiseReadingCorrect: boolean | null; comparisonMatchesQuestion: boolean | null; conclusionFaithful: boolean | null;
      limitationsRespected: boolean | null; independentDurationMatches?: boolean }>; rejection?: string }>;
};

/** Snapshot the existing remaining-minus-reserve guard and trace atomically. */
export function verificationAdmissionDiagnostic(remainingMs: number, publicationReserveMs: number,
  verificationAdmissionFloorMs: number, checkpoint: 'before_queue' | 'after_queue') {
  const bounded = (n: number) => Number.isFinite(n) ? Math.min(60_000, Math.max(0, Math.floor(n))) : 0;
  const remaining = bounded(remainingMs), reserve = bounded(publicationReserveMs), floor = bounded(verificationAdmissionFloorMs);
  const effectiveAllowanceMs = Math.max(0, remaining - reserve);
  return { checkpoint, remainingBudgetMs: remaining, publicationReserveMs: reserve,
    verificationAdmissionFloorMs: floor, effectiveAllowanceMs,
    admitted: effectiveAllowanceMs >= floor,
    rejectionReason: effectiveAllowanceMs >= floor ? 'NONE' as const : 'INSUFFICIENT_VERIFICATION_ALLOWANCE' as const };
}

export function knowledgeDiagnosticFailure(event: KnowledgeDecision) {
  if (['EVIDENCE_PACKING_FAILED', 'EVIDENCE_ITEM_OVERFLOW', 'EVIDENCE_FORMAT_OVERFLOW'].includes(event.reason)) return 'formatting_failure';
  if (event.reason === 'STAGE_ADMISSION') return 'not_admitted';
  if (event.transportSuccess === false && event.failureCategory === 'TIMEOUT') return event.providerAttempted === false ? 'queue_timeout' : 'provider_timeout';
  if (['MALFORMED_JSON', 'MALFORMED_ARRAY', 'MALFORMED_RESPONSE', 'INVALID_FIELDS',
    'MISSING_VERDICT', 'DUPLICATE_VERDICT', 'WRONG_VERDICT_ID', 'INVALID_RELATION', 'INVALID_FLAGS', 'NATURAL_VERDICT_INVALID'].includes(event.reason)) return 'decoder_failure';
  if (['MISSING_COVERAGE', 'INVALID_COVERAGE', 'REQUEST_OBLIGATIONS_MISSING', 'MATERIAL_FACTS_MISSING',
    'OBLIGATION_UNRESOLVED', 'NATURAL_COVERAGE_REJECTION', 'COVERAGE_WITNESS_UNKNOWN', 'COVERAGE_WITNESS_INVALID'].includes(event.reason)) return 'incomplete_coverage';
  if (['SOURCE_INVALID', 'SOURCE_CHANGED', 'SOURCE_SCOPE', 'SOURCE_MISSING_OR_UNAUTHORIZED', 'SOURCE_NOT_READY',
    'SOURCE_REVISION', 'SOURCE_CHUNK', 'SOURCE_QUARANTINED', 'VALIDATOR_ERROR', 'SOURCE_UNAVAILABLE'].includes(event.reason)) return 'source_invalidation';
  if (event.stage === 'verification' && ['UNKNOWN', 'CONTRADICTED', 'NOT_APPLICABLE', 'MEANING_CHANGED',
    'MODALITY_CHANGED', 'QUALIFIERS_CHANGED', 'NOT_RELEVANT', 'NEGATIVE_ABSENCE', 'GROUNDED_CONCLUSION_REJECTED'].includes(event.reason)) return 'semantic_rejection';
  if (event.reason === 'DEADLINE') return 'deadline';
  if (event.reason === 'PROVIDER_FAILURE') return 'provider_failure';
  return 'none';
}

// These schemas use the adapter's existing OpenAI JSON-schema capability. Bounds
// and cross-reference constraints are also enforced in application code. Gemini
// keeps its validated structured-text protocol; no schema parity is assumed.
const str = { type: 'string' };
const bool = { type: 'boolean' };
const enumeration = (values: readonly string[]) => ({ type: 'string', enum: [...values] });
const array = (items: unknown) => ({ type: 'array', items });
const object = (properties: Record<string, unknown>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const questionType = enumeration(QUESTION_TYPES);
const coverage = object({ facetId: str, requestAligned: bool, materialFactsComplete: bool,
  incompletenessReason: enumeration(['NONE','MISSING_RELEVANT_FACT','MISSING_CONDITION','MISSING_RECOMMENDATION','UNRESOLVED']),
  materialUnitIds: array(str), obligations: array(object({ obligationId: str,
  status: enumeration(['COVERED', 'UNRESOLVED']), unitIds: array(str) })) });
const extractionUnit = object({ facetIds: array(str), subject: str, predicate: str, value: str,
  modality: enumeration(MODALITIES), negation: bool, scope: str, qualifiers: array(str), language: str, text: str,
  evidenceRefs: array(object({ evidenceId: str, exactQuote: str })) });
const schemas = {
  planning: object({ canonicalMeaning: str, queries: array(str), queryLanguages: array(object({ query: str, language: enumeration(['sv','en','de','es','fa','ar']) })),
    requestKind: enumeration(['BUSINESS_INFORMATION','GENERAL_CONVERSATION']), referenceResolution: enumeration(['RESOLVED','UNRESOLVED','NOT_REQUIRED']), requestedFacets: array(object({ subject: str, attribute: str, questionType,
      obligations: array(object({ description: str, questionType })) })) }),
  extraction: object({ oversized: bool, units: array(extractionUnit) }),
  verification: object({ decisions: array(object({ unitId: str, relation: enumeration(RELATIONS), facetIds: array(str),
    meaningPreserved: bool, modalityPreserved: bool, qualifiersPreserved: bool, relevant: bool, languageCorrect: bool,
    explicitAbsenceEvidence: bool, negativeAbsence: bool })), coverage: array(coverage) }),
} as const;
const naturalProposal = object({blocks:array(object({kind:enumeration(['fact','uncertainty','courtesy']),text:str,
  proposedUnitOrdinals:array({type:'integer'}),obligationIds:array(str)}))});
const naturalValidation = object({contractHash:str,proposalHash:str,
  blocks:array(object({blockId:str,relation:enumeration(RELATIONS),noUnsupportedFacts:bool,meaningPreserved:bool,uncertaintyAccurate:bool})),
  unitCoverage:array(object({unitId:str,blockIds:array(str),complete:bool})),obligationCoverage:array(object({obligationId:str,blockIds:array(str),accurate:bool})),
  flags:object(Object.fromEntries(NATURAL_FLAGS.map(key=>[key,bool])))});
/** Wire-derived schema options (Phase 2). Both the provider adapter and the spend policy derive them from the same request data, so the
 * policy's deep-equality rebuild keeps binding the exact schema. Absent fields leave every existing schema byte-identical. */
export const EVIDENCE_INTEGRITY_CONTRACT = 'evidence-integrity-v1' as const;
export type KnowledgeSchemaOptions = Readonly<{ evidenceIntegrity?: boolean; groundedConclusionIds?: readonly string[]; semanticPremise?: boolean }>;
const CONCLUSION_ID = /^c[1-9]$/u;
export function knowledgeSchemaOptionsFromWire(stage: string, data: unknown): KnowledgeSchemaOptions {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const d = data as { evidenceContract?: unknown; groundedReasoning?: { conclusions?: unknown; premises?: unknown } };
  const conclusions = d.groundedReasoning && typeof d.groundedReasoning === 'object' ? d.groundedReasoning.conclusions : undefined;
  const ids = Array.isArray(conclusions) ? conclusions.map(c => c && typeof c === 'object' ? (c as { id?: unknown }).id : undefined) : [];
  const grounded = (stage === 'extraction' || stage === 'verification') && ids.length > 0 && ids.length <= 1 &&
    ids.every(id => typeof id === 'string' && CONCLUSION_ID.test(id)) ? ids as string[] : undefined;
  const premises = d.groundedReasoning?.premises;
  const semanticPremise = stage === 'verification' && grounded && Array.isArray(premises) && premises.length === 1 &&
    premises[0]?.interpretation === 'semantic';
  return { ...(semanticPremise ? { semanticPremise: true } : {}),
    ...(stage === 'verification' && d.evidenceContract === EVIDENCE_INTEGRITY_CONTRACT ? { evidenceIntegrity: true } : {}),
    ...(grounded ? { groundedConclusionIds: Object.freeze([...grounded]) } : {}) };
}
const groundedChecksSchema = (ids: readonly string[], semanticPremise: boolean) => ({ type: 'array', minItems: ids.length, maxItems: ids.length, items: object({
  conclusionId: enumeration(ids), unitId: str, premiseReadingCorrect: bool, comparisonMatchesQuestion: bool, conclusionFaithful: bool,
  limitationsRespected: bool,
  ...(semanticPremise ? { independentlyReadMinutes: { anyOf: [{ type: 'integer', minimum: 1, maximum: MAX_PREMISE_MINUTES }, { type: 'null' }] } } : {}) }) });
const withProperty = (schema: any, key: string, value: unknown) => ({
  ...schema,
  properties: { ...schema.properties, [key]: value },
  required: schema.required.includes(key) ? schema.required : [...schema.required, key],
});
export function knowledgeStructuredOutput(stage: keyof typeof schemas|'presentation_verification', natural=false,
  allowedFacetIds?: readonly string[], maximumUnits=6, verificationProtocol?: KnowledgeVerificationProtocol,
  extractionProtocol:KnowledgeExtractionProtocol='v2',canonicalConfiguration?:CanonicalConfigurationProducer,
  verificationEvidenceIds?: readonly string[], options: KnowledgeSchemaOptions = {}): UnifiedAiStructuredOutputRequest {
  const grounded = options.groundedConclusionIds?.length ? options.groundedConclusionIds : undefined;
  if (grounded && (stage === 'extraction' ? natural || canonicalConfiguration || extractionProtocol !== 'v2' : stage !== 'verification'))
    throw Error('invalid_grounded_schema');
  const structured = knowledgeStructuredOutputBase(stage, natural, allowedFacetIds, maximumUnits, verificationProtocol, extractionProtocol,
    canonicalConfiguration, verificationEvidenceIds, options.evidenceIntegrity === true);
  if (!grounded) return structured;
  if (stage === 'verification') {
    if (!isSourceExhaustiveProtocol(verificationProtocol ?? selectKnowledgeVerificationProtocol())) throw Error('invalid_grounded_schema');
    return { ...structured, schema: withProperty(structured.schema, 'groundedChecks', groundedChecksSchema(grounded, options.semanticPremise === true)) };
  }
  // Extraction: every unit states its (at most one) supplied conclusion ID; factual units use [].
  const units = (structured.schema as any).properties.units;
  return { ...structured, schema: withProperty(structured.schema, 'units', { ...units,
    items: withProperty(withProperty(units.items, 'conclusionIds', { type: 'array', items: enumeration(grounded), maxItems: 1 }),
      // Role-bound numerical correspondence (conclusion units only; factual units use []).
      'quantities', { type: 'array', maxItems: 3, items: object({ role: enumeration(QUANTITY_ROLES), amount: { type: 'number' },
        unit: enumeration(DURATION_UNITS), surface: { type: 'string', minLength: 1, maxLength: QUANTITY_SURFACE_MAX } }) }) }) };
}
function knowledgeStructuredOutputBase(stage: keyof typeof schemas|'presentation_verification', natural: boolean,
  allowedFacetIds: readonly string[] | undefined, maximumUnits: number, verificationProtocol: KnowledgeVerificationProtocol | undefined,
  extractionProtocol:KnowledgeExtractionProtocol,canonicalConfiguration:CanonicalConfigurationProducer|undefined,
  verificationEvidenceIds: readonly string[] | undefined, evidenceIntegrity: boolean): UnifiedAiStructuredOutputRequest {
  assertKnowledgeExtractionProtocol(extractionProtocol);
  if(canonicalConfiguration&&(stage!=='extraction'||natural||extractionProtocol!=='literal-evidence-v1'||!allowedFacetIds?.length))
    throw Error('invalid_canonical_configuration_extraction');
  if(stage==='verification') {
    const protocol = verificationProtocol ?? selectKnowledgeVerificationProtocol();
    assertKnowledgeVerificationProtocol(protocol);
    if(protocol==='compact-v1')return{name:COMPACT_VERIFICATION_NAME,strict:true,schema:compactVerificationSchema()};
    if(protocol===COVERAGE_WITNESS_PROTOCOL)return{name:COVERAGE_WITNESS_SCHEMA_NAME,strict:true,schema:coverageWitnessSchema(schemas.verification)};
    if(isSourceExhaustiveProtocol(protocol))return{name:protocol===SOURCE_EXHAUSTIVE_V2_PROTOCOL?SOURCE_EXHAUSTIVE_V2_SCHEMA_NAME:SOURCE_EXHAUSTIVE_SCHEMA_NAME,
      strict:true,schema:sourceExhaustiveSchema(schemas.verification,protocol,verificationEvidenceIds,evidenceIntegrity?{evidenceIntegrity:true}:{})};
  }
  if(stage==='presentation_verification')return{name:'odinlink_natural_validation_v1',strict:true,schema:naturalValidation};
  // Request-local enum, never a shared-schema mutation or a parser repair.
  // Existing callers without a captured facet set retain their wire contract.
  const literal=extractionProtocol==='literal-evidence-v1';
  let extraction:ReturnType<typeof object> = schemas.extraction;
  if(stage==='extraction'&&literal)extraction=object({...schemas.extraction.properties,units:array(object({
    ...extractionUnit.properties,evidenceRefs:array(object({evidenceId:str})),
  }))});
  if(stage==='extraction' && allowedFacetIds!==undefined) {
    if(!allowedFacetIds.length || allowedFacetIds.length>4 || new Set(allowedFacetIds).size!==allowedFacetIds.length ||
      allowedFacetIds.some(id=>typeof id!=='string'||!id.trim()||id.length>8))throw new Error('invalid_allowed_facet_ids');
    if(!Number.isInteger(maximumUnits)||maximumUnits<1||maximumUnits>6)throw new Error('invalid_unit_limit');
    const bounded=(maxLength:number)=>({type:'string',minLength:1,maxLength});
    extraction = object({...schemas.extraction.properties,units:{...array(object({
      ...extractionUnit.properties,
      subject:bounded(240),predicate:bounded(240),value:bounded(600),scope:bounded(400),text:bounded(800),
      qualifiers:{...array(bounded(300)),maxItems:8},
      evidenceRefs:{...array(object(literal?{evidenceId:str}:{evidenceId:str,exactQuote:bounded(2400)})),minItems:1,maxItems:4},
      facetIds:{type:'array',items:enumeration(allowedFacetIds),minItems:1,maxItems:4},
    })),maxItems:maximumUnits}});
  }
  if(stage==='extraction'&&canonicalConfiguration)return{name:canonicalConfiguration.protocol===SOURCE_PARTITIONED_PRODUCER?SOURCE_PARTITIONED_SCHEMA:CANONICAL_CONFIG_SCHEMA,
    strict:true,schema:canonicalConfigurationSchema(extraction,canonicalConfiguration)};
  if(stage==='extraction'&&natural)return{name:literal?'odinlink_natural_extraction_literal_v1':'odinlink_natural_extraction_v1',strict:true,
    schema:object({...extraction.properties,naturalProposal:{anyOf:[{type:'null'},naturalProposal]}})};
  if(stage==='extraction')return{name:literal?'odinlink_knowledge_extraction_literal_v1':'odinlink_knowledge_extraction_v2',strict:true,schema:extraction};
  return { name: `odinlink_knowledge_${stage}_v2`, strict: true, schema: schemas[stage] };
}

export function knowledgeFailureReason(error: unknown): DecisionReason {
  // Never pass exception messages (which may contain provider bodies) into logs.
  const category = (error as any)?.category;
  const message = error instanceof Error ? error.message : '';
  if (category === 'TIMEOUT' || /^information_deadline$/u.test(message)) return 'DEADLINE';
  if (category === 'MALFORMED_RESPONSE') return 'MALFORMED_RESPONSE';
  if (message === 'information_budget_exhausted') return 'BUDGET_EXHAUSTED';
  if (message === 'information_verification_admission' || message === 'information_proposal_admission') return 'STAGE_ADMISSION';
  if (message === 'information_publication_reserve') return 'PUBLICATION_RESERVE';
  return 'PROVIDER_FAILURE';
}

export function safeModelIdentifier(value: string): string {
  return value.length <= 96 && /^[a-z0-9][a-z0-9._/-]*$/iu.test(value) && !/^(?:sk-|AIza)/u.test(value) ? value : 'invalid_identifier';
}
