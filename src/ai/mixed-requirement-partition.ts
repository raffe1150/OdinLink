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

export function requirementSpansMatch(question: string, spans: readonly RequirementSpan[], attributes: readonly ConfiguredAttribute[]) {
  const configured = spans.filter(span => span.kind !== 'documentary');
  if (configured.length !== attributes.length || !attributes.length ||
      attributes.some(attribute => configured.filter(span => span.kind === attribute).length !== 1) ||
      !spans.some(span => span.kind === 'documentary')) return false;
  let end = 0;
  for (const span of spans) {
    const text = question.slice(span.start, span.end);
    if (span.start < end || span.end > question.length || !word.test(text) || text !== text.trim() ||
        !gap.test(question.slice(end, span.start)) ||
        word.test(question[span.start - 1] ?? '') && word.test(text[0]) ||
        word.test(text.at(-1)!) && word.test(question[span.end] ?? '')) return false;
    end = span.end;
  }
  return gap.test(question.slice(end));
}

/** Resolve strictly ordered, verbatim model quotes to offsets. Connectives,
 * qualifiers and conditions must travel with an obligation. */
export function bindRequirementQuotes(question: string, value: unknown, attributes: readonly ConfiguredAttribute[]) {
  if (!Array.isArray(value) || value.length < 2 || value.length > maxRequirements) return undefined;
  const spans: RequirementSpan[] = [];
  let previousEnd = 0;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Object.keys(row).sort().join() !== 'kind,quote' ||
        typeof row.quote !== 'string' || row.quote.length > maxSpanLength) return undefined;
    const start = question.indexOf(row.quote, previousEnd);
    if (start < 0) return undefined;
    previousEnd = start + row.quote.length;
    spans.push(Object.freeze({ kind: row.kind, start, end: previousEnd }));
  }
  return requirementSpansShape(spans) && requirementSpansMatch(question, spans, attributes) ? Object.freeze(spans) : undefined;
}
