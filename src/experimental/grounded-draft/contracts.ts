/**
 * EXPERIMENTAL (S1) — the two wire contracts. Both are shaped for strict structured outputs (all properties required, no extras) and
 * every output is re-validated by hand: provider schema enforcement is never trusted on its own.
 *
 * Design rule: the size of each output is bounded by the SCHEMA (maxItems / maxLength / one letter per sentence), never by how
 * thorough the answer is. The compose output is the reply itself plus a few bytes per sentence; the audit output is O(needs + problems)
 * plus one character per sentence.
 */
import { AUDIT_NEED_VERDICTS, AVAILABILITY, CALC_OPERATIONS, NEED_STATUSES, PROBLEM_TYPES, type AuditWire, type ComposeWire, type Sentence } from './types';

export const LIMITS = Object.freeze({
  replyChars: 2400, sentences: 20, sentenceChars: 400, needs: 8, calculations: 4, operands: 8,
  auditLabelChars: 80, auditNoteChars: 120, missing: 3, problems: 8, material: 8,
});
/** Output ceilings. Bound estimates (tokens, worst case allowed by the schema, excluding reasoning): compose ≈ 900, audit ≈ 750. */
/** Output ceilings. The audit ceiling covers the audit schema's own upper bound (every array full, every string at maxLength ≈ 7.3 KB,
 * ≈ 2,100 tokens at 3.5 bytes/token; eval/complexity.ts measures it), so audit size is bounded by the schema, never by reply length.
 * Dense non-Latin free text can exceed the estimate: a truncated audit is refused (AUDIT_TRUNCATED), never treated as approval. */
export const MAX_OUTPUT = Object.freeze({ compose: 1500, audit: 2400, repair: 1500 });

const str = (maxLength: number, grammar?: RegExp) => ({
  type: 'string', maxLength, ...(grammar ? { pattern: grammar.source } : {}),
});
const obj = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const arr = (items: unknown, maxItems: number, minItems = 0) => ({ type: 'array', items, maxItems, ...(minItems ? { minItems } : {}) });
const en = (values: readonly string[]) => ({ type: 'string', enum: [...values] });
const nonblank = /\S/u;
const needId = /^N[1-9]$/u, claimId = /^A[1-9]$/u, calcId = /^C[1-9]$/u;
const materialRef = /^[ESP][1-9][0-9]{0,3}$/u, operandRef = /^(?:Q|I|C[1-9]|[ES][1-9][0-9]{0,3})$/u;
const letters = (alphabet: string, limit: number) => new RegExp(`^[${alphabet}]{0,${limit}}$`, 'u');
const sentenceLetters = letters('OXS', LIMITS.sentences), calculationLetters = letters('OX', LIMITS.calculations);
const sentencePosition = { type: 'integer', minimum: 1, maximum: LIMITS.sentences };

// The two negative verdicts are valid across the entire inventory. They never authorize a fact.
type Availability = typeof AVAILABILITY[number];
type Verdict = typeof AUDIT_NEED_VERDICTS[number];
export const COMPATIBILITY = {
  complete: ['available', 'partial'],
  absent_disclosed: ['absent'],
  clarified: ['ambiguous'],
  incomplete: AVAILABILITY,
  not_addressed: AVAILABILITY,
} as const satisfies Record<Verdict, readonly Availability[]>;

export const COMPOSE_SCHEMA_NAME = 'odinlink_grounded_compose_v2';
export const COMPOSE_SCHEMA = obj({
  reply: str(LIMITS.replyChars, nonblank),
  needs: arr(obj({ id: str(2, needId), status: en(NEED_STATUSES) }), LIMITS.needs),
  calculations: arr(obj({ id: str(2, calcId), operation: en(CALC_OPERATIONS),
    operands: arr(obj({ ref: str(5, operandRef), value: { type: 'number' }, unit: str(12, nonblank) }), LIMITS.operands),
    result: { type: 'number' }, unit: str(12, nonblank) }), LIMITS.calculations),
});

const auditNeed = (verdict: Verdict) => {
  const positive = verdict !== 'incomplete' && verdict !== 'not_addressed';
  return obj({
    id: str(2, claimId), label: str(LIMITS.auditLabelChars, nonblank),
    material: arr(str(5, materialRef), LIMITS.material), availability: en(COMPATIBILITY[verdict]),
    coveredBy: arr(sentencePosition, LIMITS.sentences, positive ? 1 : 0), verdict: en([verdict]),
    missing: arr(str(LIMITS.auditNoteChars, nonblank), positive ? 0 : LIMITS.missing),
    dependsOn: arr(str(2, claimId), LIMITS.needs),
  });
};
export const AUDIT_SCHEMA_NAME = 'odinlink_claim_audit_v2';
export const AUDIT_SCHEMA = obj({
  needs: arr({ anyOf: AUDIT_NEED_VERDICTS.map(auditNeed) }, LIMITS.needs, 1),
  sentenceVerdicts: { ...str(LIMITS.sentences, sentenceLetters), minLength: 1 },
  calculationVerdicts: str(LIMITS.calculations, calculationLetters),
  problems: arr(obj({ sentence: sentencePosition, type: en(PROBLEM_TYPES), note: str(LIMITS.auditNoteChars) }), LIMITS.problems),
  misleadingAsWhole: { type: 'boolean' },
  reviewedSentences: sentencePosition,
  reviewedNeeds: { type: 'integer', minimum: 1, maximum: LIMITS.needs },
});

// ---------------------------------------------------------------- validators
// Report the first failing local rule. Paths contain only contract keys and array positions.
type Rule = 'object' | 'missing_field' | 'extra_field' | 'array' | 'max_items' | 'string' | 'blank' | 'max_length'
  | 'identifier' | 'enum' | 'finite_number' | 'safe_integer' | 'boolean' | 'reference' | 'verdict_string' | 'duplicate_id';
export type ParseFailure = Readonly<{ kind: 'empty_output' | 'malformed_json' | 'extraction_failure' }>
  | Readonly<{ kind: 'invalid_field'; path: string; rule: Rule }>;
type Parsed<T> = { ok: true; value: T } | { ok: false; failure: ParseFailure };
type Check = (v: unknown, path: string) => ParseFailure | undefined;
const invalid = (path: string, rule: Rule): ParseFailure => ({ kind: 'invalid_field', path, rule });
const check = (rule: Rule, accepts: (v: unknown) => boolean): Check =>
  (v, path) => accepts(v) ? undefined : invalid(path, rule);

const fields = (shape: Record<string, Check>): Check => (v, path) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return invalid(path, 'object');
  for (const key of Object.keys(shape)) if (!(key in v)) return invalid(path + '.' + key, 'missing_field');
  if (Object.keys(v).length !== Object.keys(shape).length) return invalid(path, 'extra_field');
  for (const [key, validate] of Object.entries(shape)) {
    const failure = validate((v as Record<string, unknown>)[key], path + '.' + key);
    if (failure) return failure;
  }
};
const list = (max: number, item: Check, uniqueIds = false): Check => (v, path) => {
  if (!Array.isArray(v)) return invalid(path, 'array');
  if (v.length > max) return invalid(path, 'max_items');
  const ids = new Set<string>();
  for (const [i, entry] of v.entries()) {
    const at = path + '[' + i + ']';
    const failure = item(entry, at);
    if (failure) return failure;
    if (uniqueIds) {
      if (ids.has(entry.id)) return invalid(at + '.id', 'duplicate_id');
      ids.add(entry.id);
    }
  }
};
const string = (max: number, allowEmpty = false): Check => (v, path) => {
  if (typeof v !== 'string') return invalid(path, 'string');
  if (v.length > max) return invalid(path, 'max_length');
  if (!allowEmpty && !v.trim()) return invalid(path, 'blank');
};
const pattern = (rule: Rule, re: RegExp) => check(rule, v => typeof v === 'string' && re.test(v));
const oneOf = (values: readonly string[]) => check('enum', v => typeof v === 'string' && values.includes(v));
const num = check('finite_number', Number.isFinite);
const int = check('safe_integer', Number.isSafeInteger);
const auditId = pattern('identifier', claimId);

const composeFields = fields({
  reply: string(LIMITS.replyChars),
  needs: list(LIMITS.needs, fields({ id: pattern('identifier', needId), status: oneOf(NEED_STATUSES) }), true),
  calculations: list(LIMITS.calculations, fields({
    id: pattern('identifier', calcId), operation: oneOf(CALC_OPERATIONS), result: num, unit: string(12),
    operands: list(LIMITS.operands, fields({ ref: pattern('reference', operandRef), value: num, unit: string(12) })),
  }), true),
});
// Cross-field constraints (including empty inventory/verdict counts) stay in reviewAudit
// so failures still carry their precise coverage or consistency subtype.
const auditFields = fields({
  needs: list(LIMITS.needs, fields({
    id: auditId, label: string(LIMITS.auditLabelChars),
    material: list(LIMITS.material, pattern('reference', materialRef)),
    availability: oneOf(AVAILABILITY), coveredBy: list(LIMITS.sentences, int), verdict: oneOf(AUDIT_NEED_VERDICTS),
    missing: list(LIMITS.missing, string(LIMITS.auditNoteChars)), dependsOn: list(LIMITS.needs, auditId),
  }), true),
  sentenceVerdicts: pattern('verdict_string', sentenceLetters),
  calculationVerdicts: pattern('verdict_string', calculationLetters),
  problems: list(LIMITS.problems, fields({ sentence: int, type: oneOf(PROBLEM_TYPES), note: string(LIMITS.auditNoteChars, true) })),
  misleadingAsWhole: check('boolean', v => typeof v === 'boolean'), reviewedSentences: int, reviewedNeeds: int,
});

function parseWire<T>(text: string, validate: Check): Parsed<T> {
  if (typeof text !== 'string') return { ok: false, failure: { kind: 'extraction_failure' } };
  if (!text.trim()) return { ok: false, failure: { kind: 'empty_output' } };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { ok: false, failure: { kind: 'malformed_json' } }; }
  const failure = validate(value, '$');
  return failure ? { ok: false, failure } : { ok: true, value: Object.freeze(value) as T };
}
export const parseComposeDetailed = (text: string) => parseWire<ComposeWire>(text, composeFields);
export const parseAuditDetailed = (text: string) => parseWire<AuditWire>(text, auditFields);

// Preserve the original parser API for existing callers.
export function parseCompose(text: string): ComposeWire | undefined {
  const result = parseComposeDetailed(text);
  return result.ok ? result.value : undefined;
}
export function parseAudit(text: string): AuditWire | undefined {
  const result = parseAuditDetailed(text);
  return result.ok ? result.value : undefined;
}

// ---------------------------------------------------------------- reply markers
/** Every sentence ends with ⟦needs|refs⟧ (for example ⟦N1|E3,S2⟧, ⟦N2|⟧) or ⟦-⟧ for a social sentence. */
export const CONFIGURED_FACT_SLOT = '[[fact]]';
export const CALCULATION_SLOT = '[[calculation]]';
export const DOCUMENTARY_POLICY_SLOT = '[[policy]]';
export const MARKER = /⟦([^⟧]*)⟧/gu;
const MARKER_BODY = /^(?:-|N[1-9](?:,N[1-9])*\|(?:(?:[ESP][1-9]\d{0,3}|C[1-9])(?:,(?:[ESP][1-9]\d{0,3}|C[1-9]))*)?)$/u;

export type ParsedReply = Readonly<{ sentences: readonly Sentence[]; invalidMarkers: number; trailing: string }>;
export function parseReply(reply: string): ParsedReply {
  const sentences: Sentence[] = [];
  let last = 0, invalid = 0;
  for (const m of reply.matchAll(MARKER)) {
    const raw = reply.slice(last, m.index);
    last = m.index! + m[0].length;
    const body = m[1].replace(/\s+/gu, '');
    const lead = raw.match(/^\s*/u)![0];
    const text = raw.trim();
    if (!MARKER_BODY.test(body) || !text) { invalid++; continue; }
    const social = body === '-';
    const [needPart, refPart = ''] = social ? ['', ''] : body.split('|');
    sentences.push(Object.freeze({ index: sentences.length + 1, text, lead, social,
      needs: social ? [] : needPart.split(','), refs: refPart ? [...new Set(refPart.split(','))] : [] }));
  }
  return { sentences, invalidMarkers: invalid, trailing: reply.slice(last).trim() };
}

/** Reassembles published sentences, keeping paragraph breaks (a lead with a blank line) and otherwise joining with one space. */
export function assemble(sentences: readonly Pick<Sentence, 'text' | 'lead'>[]): string {
  return sentences.map((x, i) => (i === 0 ? '' : /\n\s*\n/u.test(x.lead) ? '\n\n' : ' ') + x.text).join('');
}
