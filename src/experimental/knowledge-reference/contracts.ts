/**
 * EXPERIMENTAL — strict JSON contracts for the two reference calls, plus hand-written validators.
 * The schemas are shaped for strict structured outputs (all properties required, no extras).
 * Validators re-check everything: a provider's schema enforcement is never trusted on its own.
 */
import { CANDIDATE_NOTICES, LANGUAGES, MODALITIES, OBLIGATION_STATUSES, SEGMENT_KINDS, SOCIAL_SEGMENT_KINDS, UNIT_VERDICTS, isLanguage,
  type AnswerWire, type VerifierWireOutput } from './types';
import { EVIDENCE_REF } from './evidence';

const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const strArr = { type: 'array', items: str } as const;
const obj = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });

export const ANSWER_SCHEMA_NAME = 'odinlink_reference_answer_v3';
/** Answer protocol v3: the reply is written once, as ordered segments (no separate draft). */
export const ANSWER_SCHEMA = obj({
  language: { type: 'string', enum: [...LANGUAGES] },
  obligations: { type: 'array', items: obj({ id: str, description: str, status: { type: 'string', enum: ['answered', 'partially_answered', 'not_in_sources'] } }) },
  reply: { type: 'array', items: obj({
    id: str, kind: { type: 'string', enum: [...SEGMENT_KINDS] }, text: str, modality: { type: 'string', enum: [...MODALITIES] }, conditions: strArr,
    evidence: strArr,
    addresses: strArr,
    newParagraph: bool,
  }) },
});

export const VERIFIER_SCHEMA_NAME = 'odinlink_reference_verification_v4';
export const VERIFIER_SCHEMA = obj({
  obligations: { type: 'array', items: obj({
    id: str, description: str,
    kind: { type: 'string', enum: ['information', 'recommendation', 'requirement', 'permission', 'location', 'other'] },
    availableInSources: bool, sourcesConflict: bool,
    conflictingEvidence: strArr,
    status: { type: 'string', enum: [...OBLIGATION_STATUSES] },
    coveredByUnits: strArr, missingInformation: strArr,
  }) },
  units: { type: 'array', items: obj({
    unitKey: str, verdict: { type: 'string', enum: [...UNIT_VERDICTS] },
    modalityCorrect: bool, conditionsPreserved: bool, languageCorrect: bool, unsupportedAdditions: strArr, independentOfConflicts: bool,
  }) },
  reply: obj({ misleadingAsWhole: bool }),
});

export const DOCUMENTARY_VERIFIER_SCHEMA_NAME = 'odinlink_reference_verification_v5';
export const DOCUMENTARY_VERIFIER_SCHEMA = obj({
  ...VERIFIER_SCHEMA.properties,
  candidate: obj({
    unitKeys: strArr,
    notice: { type: 'string', enum: [...CANDIDATE_NOTICES] },
    coherentAndSafe: bool,
  }),
});

// ---------- protocol extensions ----------
/**
 * Additive protocol extensions, versioned independently of the base protocols so they compose (C4 now, C2 later):
 *  - s1: social segments (C4 receptionist conduct): answer kind "social"; verifier `social` verdicts + `factualCandidate`.
 *  - q1: number-free restatement (C2 revision 2): every answer segment carries `numberFreeText` (empty unless a claim contains a number
 *    word). The verifier schema is unchanged: the verifier receives and attests the exact text software selected.
 * A request with extensions is named `<base>_<ext>[_<ext>]` in this canonical order (for example odinlink_reference_verification_v5_s1,
 * later _v5_q1 or _v5_s1_q1). With no extension the name, schema and instructions are byte-identical to the base protocol.
 */
export const PROTOCOL_EXTENSIONS = ['s1', 'q1'] as const;
export type ProtocolExtension = typeof PROTOCOL_EXTENSIONS[number];
export const extendedSchemaName = (base: string, extensions: readonly ProtocolExtension[]) =>
  [base, ...PROTOCOL_EXTENSIONS.filter(e => extensions.includes(e))].join('_');

export const SOCIAL_ANSWER_SCHEMA_NAME = extendedSchemaName(ANSWER_SCHEMA_NAME, ['s1']);
export const SOCIAL_ANSWER_SCHEMA = obj({
  ...ANSWER_SCHEMA.properties,
  reply: { type: 'array', items: obj({ ...(ANSWER_SCHEMA.properties.reply as any).items.properties,
    kind: { type: 'string', enum: [...SOCIAL_SEGMENT_KINDS] } }) },
});
/** The answer contract for a set of extensions: base v3, + s1 (kind "social"), + q1 (numberFreeText). */
export function answerContract(extensions: readonly ProtocolExtension[]): Readonly<{ name: string; schema: typeof ANSWER_SCHEMA }> {
  if (!extensions.length) return { name: ANSWER_SCHEMA_NAME, schema: ANSWER_SCHEMA };
  const items = (ANSWER_SCHEMA.properties.reply as any).items.properties;
  return { name: extendedSchemaName(ANSWER_SCHEMA_NAME, extensions), schema: obj({ ...ANSWER_SCHEMA.properties,
    reply: { type: 'array', items: obj({ ...items,
      ...(extensions.includes('s1') ? { kind: { type: 'string', enum: [...SOCIAL_SEGMENT_KINDS] } } : {}),
      ...(extensions.includes('q1') ? { numberFreeText: str } : {}) }) } }) as typeof ANSWER_SCHEMA };
}
const candidateSchema = () => obj({ unitKeys: strArr, notice: { type: 'string', enum: [...CANDIDATE_NOTICES] }, coherentAndSafe: bool });
export const SOCIAL_VERIFIER_SCHEMA_NAME = extendedSchemaName(DOCUMENTARY_VERIFIER_SCHEMA_NAME, ['s1']);
export const SOCIAL_VERIFIER_SCHEMA = obj({
  ...DOCUMENTARY_VERIFIER_SCHEMA.properties,
  social: { type: 'array', items: obj({ unitKey: str, factFree: bool, fitsConversation: bool, repeatsEarlierOffer: bool, languageCorrect: bool }) },
  factualCandidate: candidateSchema(),
});

// ---------- validators ----------
type Check = (value: unknown) => boolean;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const exact = (v: unknown, keys: readonly string[]) => isObj(v) && Object.keys(v).length === keys.length && keys.every(k => k in v);
const s = (max: number): Check => v => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const sOpt = (max: number): Check => v => typeof v === 'string' && v.length <= max;
const b: Check = v => typeof v === 'boolean';
const arr = (item: Check, max: number): Check => v => Array.isArray(v) && v.length <= max && v.every(item);
const oneOf = (values: readonly string[]): Check => v => typeof v === 'string' && values.includes(v);
const id: Check = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/u.test(v);
const shape = (spec: Record<string, Check>): Check => v => exact(v, Object.keys(spec)) && Object.entries(spec).every(([k, c]) => c((v as any)[k]));

export const LIMITS = Object.freeze({ units: 24, obligations: 12, evidencePerUnit: 8, unitChars: 600, replyChars: 3600, conditions: 6 });
const ref: Check = v => typeof v === 'string' && EVIDENCE_REF.test(v);

const segmentCheck = shape({
  id, kind: oneOf(SEGMENT_KINDS), text: s(LIMITS.unitChars), modality: oneOf(MODALITIES), conditions: arr(s(300), LIMITS.conditions),
  evidence: arr(ref, LIMITS.evidencePerUnit),
  addresses: arr(id, LIMITS.obligations),
  newParagraph: b,
});
const socialSegmentCheck = shape({
  id, kind: oneOf(SOCIAL_SEGMENT_KINDS), text: s(LIMITS.unitChars), modality: oneOf(MODALITIES), conditions: arr(s(300), LIMITS.conditions),
  evidence: arr(ref, LIMITS.evidencePerUnit),
  addresses: arr(id, LIMITS.obligations),
  newParagraph: b,
});
const quantitySegmentCheck = (social: boolean) => shape({
  id, kind: oneOf(social ? SOCIAL_SEGMENT_KINDS : SEGMENT_KINDS), text: s(LIMITS.unitChars), modality: oneOf(MODALITIES),
  conditions: arr(s(300), LIMITS.conditions), evidence: arr(ref, LIMITS.evidencePerUnit), addresses: arr(id, LIMITS.obligations), newParagraph: b,
  numberFreeText: sOpt(LIMITS.unitChars),
});
const answerCheckWith = (segment: Check): Check => v => shape({
  language: x => isLanguage(x),
  obligations: arr(shape({ id, description: s(300), status: oneOf(['answered', 'partially_answered', 'not_in_sources']) }), LIMITS.obligations),
  reply: arr(segment, LIMITS.units),
})(v) && (v as any).reply.reduce((n: number, x: any) => n + x.text.length, 0) <= LIMITS.replyChars;
const answerCheck = answerCheckWith(segmentCheck);
const socialAnswerCheck = answerCheckWith(socialSegmentCheck);
const unitKey: Check = v => typeof v === 'string' && /^U[1-9]\d{0,2}$/u.test(v);
const verifierFields = {
  obligations: arr(shape({
    id, description: s(300), kind: oneOf(['information', 'recommendation', 'requirement', 'permission', 'location', 'other']),
    availableInSources: b, sourcesConflict: b, conflictingEvidence: arr(ref, 6),
    status: oneOf(OBLIGATION_STATUSES), coveredByUnits: arr(id, LIMITS.units), missingInformation: arr(s(300), 8),
  }), LIMITS.obligations),
  units: arr(shape({ unitKey, verdict: oneOf(UNIT_VERDICTS), modalityCorrect: b, conditionsPreserved: b, languageCorrect: b,
    unsupportedAdditions: arr(s(300), 8), independentOfConflicts: b }), LIMITS.units),
  reply: shape({ misleadingAsWhole: b }),
};
const verifierCheck = shape(verifierFields);
const candidateCheck = shape({ unitKeys: arr(unitKey, LIMITS.units), notice: oneOf(CANDIDATE_NOTICES), coherentAndSafe: b });
const documentaryVerifierCheck = shape({
  ...verifierFields,
  candidate: candidateCheck,
});
const socialVerifierCheck = shape({
  ...verifierFields,
  candidate: candidateCheck,
  social: arr(shape({ unitKey, factFree: b, fitsConversation: b, repeatsEarlierOffer: b, languageCorrect: b }), LIMITS.units),
  factualCandidate: candidateCheck,
});

const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
const quantityAnswerCheck = answerCheckWith(quantitySegmentCheck(false));
const socialQuantityAnswerCheck = answerCheckWith(quantitySegmentCheck(true));
export function parseAnswer(text: string, social = false, quantity = false): AnswerWire | undefined {
  const value = parse(text);
  const check = quantity ? (social ? socialQuantityAnswerCheck : quantityAnswerCheck) : social ? socialAnswerCheck : answerCheck;
  return check(value) ? Object.freeze(value as AnswerWire) : undefined;
}
export function parseVerifier(text: string, documentary = false, social = false): VerifierWireOutput | undefined {
  const value = parse(text);
  const check = documentary && social ? socialVerifierCheck : documentary ? documentaryVerifierCheck : verifierCheck;
  return check(value) ? Object.freeze(value as VerifierWireOutput) : undefined;
}
