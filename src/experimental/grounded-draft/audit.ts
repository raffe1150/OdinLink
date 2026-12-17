/**
 * EXPERIMENTAL (S1) — audit coverage and consistency. A compact audit must still PROVE complete coverage; silence never authorizes.
 *
 * Positive coverage evidence required before any publication:
 *  - at least one need, and reviewedNeeds equals the number of needs listed;
 *  - reviewedSentences equals the number of reply sentences AND sentenceVerdicts has exactly one letter per sentence;
 *  - calculationVerdicts has exactly one letter per declared calculation;
 *  - every reference the auditor names exists in this turn's pack, every coveredBy number is a real sentence, every dependsOn is a need.
 * Consistency (an auditor that contradicts itself is not trusted at all):
 *  - every X sentence has at least one problem, and every problem points at an X sentence;
 *  - complete / absent_disclosed / clarified needs have no missing notes, at least one covering sentence, the matching availability,
 *    and no covering sentence judged X.
 * Any failure → the whole turn falls back (AUDIT_COVERAGE_INCOMPLETE / AUDIT_INCONSISTENT). Truncation and malformed JSON fail earlier.
 */
import { COMPATIBILITY } from './contracts';
import type { AuditWire, AuthorityPack, Calculation, Sentence } from './types';

export type AuditReview = Readonly<{ ok: true } | { ok: false; code: 'AUDIT_COVERAGE_INCOMPLETE' | 'AUDIT_INCONSISTENT'; detail: string }>;

export function reviewAudit(audit: AuditWire, sentences: readonly Sentence[], calculations: readonly Calculation[], pack: AuthorityPack): AuditReview {
  const n = sentences.length;
  const coverage = (detail: string): AuditReview => ({ ok: false, code: 'AUDIT_COVERAGE_INCOMPLETE', detail });
  const inconsistent = (detail: string): AuditReview => ({ ok: false, code: 'AUDIT_INCONSISTENT', detail });
  if (!audit.needs.length) return coverage('no_needs');
  if (audit.reviewedNeeds !== audit.needs.length) return coverage('reviewed_needs');
  if (!n || audit.reviewedSentences !== n || audit.sentenceVerdicts.length !== n) return coverage('sentence_count');
  if (audit.calculationVerdicts.length !== calculations.length) return coverage('calculation_count');
  const ids = new Set(audit.needs.map(a => a.id));
  for (const a of audit.needs) {
    if (a.material.some(r => !(r.startsWith('E') ? pack.corpus.evidence.byRef.has(r) : pack.configuredByRef.has(r)))) return inconsistent(`${a.id}:material_ref`);
    if (a.coveredBy.some(i => i < 1 || i > n) || new Set(a.coveredBy).size !== a.coveredBy.length) return inconsistent(`${a.id}:covered_by`);
    if (a.dependsOn.some(d => d === a.id || !ids.has(d))) return inconsistent(`${a.id}:depends_on`);
  }
  const x = new Set<number>();
  [...audit.sentenceVerdicts].forEach((v, i) => { if (v === 'X') x.add(i + 1); });
  const flagged = new Set(audit.problems.map(p => p.sentence));
  if (audit.problems.some(p => !x.has(p.sentence))) return inconsistent('problem_on_unflagged_sentence');
  if ([...x].some(i => !flagged.has(i))) return inconsistent('flagged_sentence_without_problem');
  for (const a of audit.needs) {
    const allowed: readonly string[] = COMPATIBILITY[a.verdict];
    if (!allowed.includes(a.availability)) return inconsistent(`${a.id}:verdict_availability`);
    const positive = a.verdict === 'complete' || a.verdict === 'absent_disclosed' || a.verdict === 'clarified';
    if (!positive) continue;
    if (a.missing.length || !a.coveredBy.length) return inconsistent(`${a.id}:positive_without_coverage`);
    if (a.coveredBy.some(i => x.has(i))) return inconsistent(`${a.id}:positive_over_rejected_sentence`);
    if (a.coveredBy.some(i => sentences[i - 1].social || audit.sentenceVerdicts[i - 1] === 'S'))
      return inconsistent(`${a.id}:social_coverage`);
    // A fully available answer cannot be proven by uncited limitation text alone.
    if (a.availability === 'available' && !a.coveredBy.some(i => sentences[i - 1].refs.length))
      return inconsistent(`${a.id}:uncited_answer`);
  }
  return { ok: true };
}
