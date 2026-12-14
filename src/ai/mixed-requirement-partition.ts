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

export type PartitionOutcome = 'FIELD_MISSING' | 'EMPTY_PARTITION' | 'INVALID_SHAPE' | 'LIMIT_EXCEEDED' |
  'QUOTE_NOT_FOUND' | 'ORDER_OR_OVERLAP' | 'WORD_BOUNDARY' | 'UNCOVERED_TEXT' | 'AUTHORITY_MISMATCH' | 'VALID_PARTITION';

/** One sentinel above the accepted limit distinguishes an oversized field without logging its actual size. */
export const boundedRequirementCount = (value: unknown) => Array.isArray(value) ? Math.min(value.length, maxRequirements + 1) : 0;

function requirementSpanOutcome(question: string, spans: readonly RequirementSpan[], attributes: readonly ConfiguredAttribute[]): PartitionOutcome {
  const configured = spans.filter(span => span.kind !== 'documentary');
  if (configured.length !== attributes.length || !attributes.length ||
      attributes.some(attribute => configured.filter(span => span.kind === attribute).length !== 1) ||
      !spans.some(span => span.kind === 'documentary')) return 'AUTHORITY_MISMATCH';
  let end = 0;
  for (const span of spans) {
    const text = question.slice(span.start, span.end);
    if (span.start < end) return 'ORDER_OR_OVERLAP';
    if (span.end > question.length || !word.test(text) || text !== text.trim()) return 'INVALID_SHAPE';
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

/** Resolve strictly ordered, verbatim model quotes to offsets. Connectives,
 * qualifiers and conditions must travel with an obligation. */
export function bindRequirementQuotes(question: string, value: unknown, attributes: readonly ConfiguredAttribute[],
  observe?: (outcome: PartitionOutcome) => void) {
  const report = (outcome: PartitionOutcome): undefined => {
    try { observe?.(outcome); } catch { /* Diagnostics cannot change the outcome. */ }
  };
  if (value === undefined) return report('FIELD_MISSING');
  if (!Array.isArray(value)) return report('INVALID_SHAPE');
  if (value.length === 0) return report('EMPTY_PARTITION');
  if (value.length > maxRequirements) return report('LIMIT_EXCEEDED');
  if (value.length < 2) return report('INVALID_SHAPE');
  const spans: RequirementSpan[] = [];
  let previousEnd = 0;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Object.keys(row).sort().join() !== 'kind,quote' ||
        typeof row.quote !== 'string') return report('INVALID_SHAPE');
    if (row.quote.length > maxSpanLength) return report('LIMIT_EXCEEDED');
    const start = question.indexOf(row.quote, previousEnd);
    if (start < 0) return report(observe && question.includes(row.quote) ? 'ORDER_OR_OVERLAP' : 'QUOTE_NOT_FOUND');
    previousEnd = start + row.quote.length;
    spans.push(Object.freeze({ kind: row.kind, start, end: previousEnd }));
  }
  if (previousEnd > 4000) return report('LIMIT_EXCEEDED');
  if (!requirementSpansShape(spans)) return report('INVALID_SHAPE');
  const outcome = requirementSpanOutcome(question, spans, attributes);
  report(outcome);
  return outcome === 'VALID_PARTITION' ? Object.freeze(spans) : undefined;
}
