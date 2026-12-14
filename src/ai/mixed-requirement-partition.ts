import type { ConfiguredAttribute } from './configured-semantic-shape';

export const REQUIREMENT_AUTHORITIES = ['price', 'duration', 'documentary'] as const;
type Authority = typeof REQUIREMENT_AUTHORITIES[number];
export type RequirementSpan = Readonly<{ kind: Authority; start: number; end: number }>;
const maxRequirements = 8;
const maxSpanLength = 145;
const gap = /^[\s,،.。?¿؟!¡;؛:…]*$/u;
const word = /[\p{L}\p{M}\p{N}\p{Cf}]/u;

export function requirementSpansShape(value: unknown): value is readonly RequirementSpan[] {
  return Array.isArray(value) && value.length >= 2 && value.length <= maxRequirements && value.every(row =>
    row && typeof row === 'object' && Object.keys(row).sort().join() === 'end,kind,start' &&
    REQUIREMENT_AUTHORITIES.includes(row.kind) && Number.isSafeInteger(row.start) && Number.isSafeInteger(row.end) &&
    row.start >= 0 && row.end > row.start && row.end <= 4000 && row.end - row.start <= maxSpanLength);
}

export type ShapeDetail = 'REQUEST_OBJECT' | 'PREMISE_MISSING' | 'BASE_FIELDS' | 'EMPTY_SERVICE' | 'EMPTY_ATTRIBUTES' |
  'DUPLICATE_ATTRIBUTES' | 'NOT_ARRAY' | 'TOO_FEW' | 'ROW_KEYS' | 'QUOTE_TYPE' | 'INVALID_KIND' | 'EMPTY_QUOTE' |
  'SEGMENT_RANGE' | 'SPAN_RANGE' | 'NO_WORD' | 'EDGE_WHITESPACE';

export type PartitionOutcome = 'FIELD_MISSING' | 'EMPTY_PARTITION' | 'INVALID_SHAPE' | 'LIMIT_EXCEEDED' |
  'QUOTE_NOT_FOUND' | 'ORDER_OR_OVERLAP' | 'WORD_BOUNDARY' | 'UNCOVERED_TEXT' | 'AUTHORITY_MISMATCH' | 'VALID_PARTITION';

/** One sentinel above the accepted limit distinguishes an oversized field without logging its actual size. */
export const boundedRequirementCount = (value: unknown) => Array.isArray(value) ? Math.min(value.length, maxRequirements + 1) : 0;

function requirementSpanOutcome(question: string, spans: readonly RequirementSpan[], attributes: readonly ConfiguredAttribute[],
  invalid: (detail: ShapeDetail) => 'INVALID_SHAPE' = () => 'INVALID_SHAPE'): PartitionOutcome {
  const configured = spans.filter(span => span.kind !== 'documentary');
  if (configured.length !== attributes.length || !attributes.length ||
      attributes.some(attribute => configured.filter(span => span.kind === attribute).length !== 1) ||
      !spans.some(span => span.kind === 'documentary')) return 'AUTHORITY_MISMATCH';
  let end = 0;
  for (const span of spans) {
    const text = question.slice(span.start, span.end);
    if (span.start < end) return 'ORDER_OR_OVERLAP';
    if (span.end > question.length) return invalid('SPAN_RANGE');
    if (!word.test(text)) return invalid('NO_WORD');
    if (text !== text.trim()) return invalid('EDGE_WHITESPACE');
    if (!gap.test(question.slice(end, span.start))) return 'UNCOVERED_TEXT';
    if (word.test(question[span.start - 1] ?? '') && word.test(text[0]) ||
        word.test(text.at(-1)!) && word.test(question[span.end] ?? '')) return 'WORD_BOUNDARY';
    end = span.end;
  }
  return gap.test(question.slice(end)) ? 'VALID_PARTITION' : 'UNCOVERED_TEXT';
}

export function requirementSpansMatch(question: string, spans: readonly RequirementSpan[], attributes: readonly ConfiguredAttribute[]) {
  return requirementSpanOutcome(question, spans, attributes) === 'VALID_PARTITION';
}

function invalidSpanDetail(spans: readonly RequirementSpan[]): ShapeDetail {
  if (spans.some(span => !REQUIREMENT_AUTHORITIES.includes(span.kind))) return 'INVALID_KIND';
  return spans.some(span => span.start === span.end) ? 'EMPTY_QUOTE' : 'SPAN_RANGE';
}

/** Resolve strictly ordered, verbatim model quotes to offsets. Connectives,
 * qualifiers and conditions must travel with an obligation. */
export function bindRequirementQuotes(question: string, value: unknown, attributes: readonly ConfiguredAttribute[],
  observe?: (outcome: PartitionOutcome, detail?: ShapeDetail) => void) {
  const report = (outcome: PartitionOutcome, detail?: ShapeDetail): undefined => {
    try { observe?.(outcome, detail); } catch { /* Diagnostics cannot change the outcome. */ }
  };
  if (value === undefined) return report('FIELD_MISSING');
  if (!Array.isArray(value)) return report('INVALID_SHAPE', 'NOT_ARRAY');
  if (value.length === 0) return report('EMPTY_PARTITION');
  if (value.length > maxRequirements) return report('LIMIT_EXCEEDED');
  if (value.length < 2) return report('INVALID_SHAPE', 'TOO_FEW');
  const spans: RequirementSpan[] = [];
  let previousEnd = 0;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Object.keys(row).sort().join() !== 'kind,quote')
      return report('INVALID_SHAPE', 'ROW_KEYS');
    if (typeof row.quote !== 'string') return report('INVALID_SHAPE', 'QUOTE_TYPE');
    if (row.quote.length > maxSpanLength) return report('LIMIT_EXCEEDED');
    const start = question.indexOf(row.quote, previousEnd);
    if (start < 0) return report(observe && question.includes(row.quote) ? 'ORDER_OR_OVERLAP' : 'QUOTE_NOT_FOUND');
    previousEnd = start + row.quote.length;
    spans.push(Object.freeze({ kind: row.kind, start, end: previousEnd }));
  }
  if (previousEnd > 4000) return report('LIMIT_EXCEEDED');
  if (!requirementSpansShape(spans)) return report('INVALID_SHAPE', invalidSpanDetail(spans));
  let detail: ShapeDetail | undefined;
  const outcome = requirementSpanOutcome(question, spans, attributes, reason => { detail = reason; return 'INVALID_SHAPE'; });
  report(outcome, detail);
  return outcome === 'VALID_PARTITION' ? Object.freeze(spans) : undefined;
}

/** indexed-v1. Keep original UTF-16 offsets, including internal whitespace when a range
 * spans several segments. Separate joined clauses at common delimiters before letters.
 * No normalization, dictionary, locale, character counting by the model or history offsets. */
export function questionSegments(question: string) {
  const segments: Readonly<{ start: number; end: number; text: string }>[] = [];
  for (const match of question.matchAll(/\S+/gu)) {
    let start = match.index;
    for (const text of match[0].split(/(?<=[,،;؛!?؟。])(?=\p{L})/u)) {
      const end = start + text.length;
      segments.push(Object.freeze({ start, end, text }));
      start = end;
    }
  }
  return Object.freeze(segments);
}

/** Resolve only a complete partition of this message. The wire never supplies offsets.
 * Structural coverage is a proposal. Service binding, seals and independent review still apply. */
export function bindRequirementRanges(question: string, value: unknown, attributes: readonly ConfiguredAttribute[],
  observe?: (outcome: PartitionOutcome, detail?: ShapeDetail) => void) {
  const report = (outcome: PartitionOutcome, detail?: ShapeDetail): undefined => {
    try { observe?.(outcome, detail); } catch { /* Observations cannot authorize a partition. */ }
  };
  if (value === undefined) return report('FIELD_MISSING');
  if (!Array.isArray(value)) return report('INVALID_SHAPE', 'NOT_ARRAY');
  if (!value.length) return report('EMPTY_PARTITION');
  if (value.length < 2) return report('INVALID_SHAPE', 'TOO_FEW');
  if (value.length > maxRequirements || question.length > 4000) return report('LIMIT_EXCEEDED');
  const segments = questionSegments(question);
  const spans: RequirementSpan[] = [];
  let next = 0;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).sort().join() !== 'firstSegment,kind,lastSegment') return report('INVALID_SHAPE', 'ROW_KEYS');
    const { kind, firstSegment: first, lastSegment: last } = row;
    if (!REQUIREMENT_AUTHORITIES.includes(kind)) return report('INVALID_SHAPE', 'INVALID_KIND');
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 0 || last < first || last >= segments.length) return report('INVALID_SHAPE', 'SEGMENT_RANGE');
    if (first < next) return report('ORDER_OR_OVERLAP');
    if (first > next) return report('UNCOVERED_TEXT');
    const start = segments[first].start, end = segments[last].end;
    if (end - start > maxSpanLength) return report('LIMIT_EXCEEDED');
    if (!/[\p{L}\p{N}]/u.test(question.slice(start, end))) return report('INVALID_SHAPE', 'NO_WORD');
    spans.push(Object.freeze({ kind, start, end }));
    next = last + 1;
  }
  if (next !== segments.length) return report('UNCOVERED_TEXT');
  if (!requirementSpansShape(spans)) return report('INVALID_SHAPE', 'SPAN_RANGE');
  const outcome = requirementSpanOutcome(question, spans, attributes);
  report(outcome);
  return outcome === 'VALID_PARTITION' ? Object.freeze(spans) : undefined;
}
