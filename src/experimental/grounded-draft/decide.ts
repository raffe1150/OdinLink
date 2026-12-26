/**
 * EXPERIMENTAL (S1) — need-level publication decision (owner decision 1, 2026-12-16).
 *
 * A sentence is publishable only if the deterministic gate passed it AND the auditor judged it O (S for a social sentence), and no
 * calculation it cites was judged X. A need (the AUDITOR's need, never the composer's) is:
 *   published          complete, every covering sentence publishable;
 *   absent_disclosed   the data does not contain it and a publishable sentence says so;
 *   clarified          ambiguous and a publishable sentence asks;
 *   absent_fixed_notice the auditor found it absent but no publishable sentence says so → fixed localized notice;
 *   withheld_conflict  the data contradicts itself → nothing about it is stated; fixed localized notice;
 *   withheld_unverified anything else → nothing about it is stated; fixed localized notice;
 *   withheld_dependency it depends on a withheld need, or shares a sentence with one → withheld too (partial information that would
 *                       mislead without the missing condition, exception or dependency is never published).
 * Every unresolved need is named in a disclosure. Partial publication is its own outcome and never counts as complete success.
 */
import { assemble } from './contracts';
import { disclosesLimitation, disclosure } from './localization';
import type { GateFailure } from './gate';
import type { AuditWire, AuthorityPack, Calculation, NeedResolution, Outcome, Sentence } from './types';

export type Decision = Readonly<{ outcome: Outcome; text: string | null; needs: readonly NeedResolution[]; published: readonly Sentence[];
  requiresSnapshot: boolean; misleading: boolean }>;

/**
 * "Both take equally long" next to "A takes 60 minutes. B takes 60 minutes.": the gate refuses the summary because it repeats no value, and
 * the correct values used to be withheld with it. Such a sentence is left out of the audited needs it only summarises, so the rest is judged
 * on its own. The refused sentence itself is still never published.
 *
 * It must fail for nothing else, rest on configured rows only and be approved by the auditor, and for each of its rows another verified
 * sentence of the SAME complete need must state that one value. Otherwise the need stays withheld as before.
 */
export function withoutRedundantSummaries(sentences: readonly Sentence[], failures: readonly GateFailure[], verified: ReadonlySet<number>, audit: AuditWire): AuditWire {
  const approved = (x: Sentence) => audit.sentenceVerdicts[x.index - 1] === 'O';
  const redundant = new Set(sentences.filter(x => {
    const own = failures.filter(f => f.sentence === x.index);
    const covered = audit.needs.filter(need => need.coveredBy.includes(x.index));
    return own.length > 0 && own.every(f => f.code === 'CONFIGURED_VALUE_NOT_STATED') && !x.social && approved(x) &&
      x.refs.every(ref => ref.startsWith('S')) && covered.length > 0 &&
      covered.every(need => need.availability === 'available' && need.verdict === 'complete' && x.refs.every(ref => sentences.some(other =>
        other.refs.length === 1 && other.refs[0] === ref && verified.has(other.index) && approved(other) && need.coveredBy.includes(other.index))));
  }).map(x => x.index));
  return redundant.size ? { ...audit, needs: audit.needs.map(need => ({ ...need, coveredBy: need.coveredBy.filter(i => !redundant.has(i)) })) } : audit;
}

export function decide(sentences: readonly Sentence[], gateOk: ReadonlySet<number>, audit: AuditWire, calculations: readonly Calculation[],
  pack: AuthorityPack, hostAsksToGoOn = false): Decision {
  const verdict = (i: number) => audit.sentenceVerdicts[i - 1];
  const rejectedCalcs = new Set(calculations.filter((_, i) => audit.calculationVerdicts[i] !== 'O').map(c => c.id));
  for (let previous = -1; previous !== rejectedCalcs.size;) {
    previous = rejectedCalcs.size;
    for (const calculation of calculations) {
      if (calculation.operands.some(operand => rejectedCalcs.has(operand.ref))) rejectedCalcs.add(calculation.id);
    }
  }
  const publishable = new Set(sentences.filter(x => gateOk.has(x.index) &&
    (x.social ? verdict(x.index) === 'S' || verdict(x.index) === 'O' : verdict(x.index) === 'O') &&
    !x.refs.some(r => rejectedCalcs.has(r))).map(x => x.index));
  const byIndex = new Map(sentences.map(x => [x.index, x]));

  type R = NeedResolution['resolution'];
  const res = new Map<string, R>();
  for (const a of audit.needs) {
    const allOk = a.coveredBy.length > 0 && a.coveredBy.every(i => publishable.has(i));
    res.set(a.id,
      a.availability === 'conflict' ? 'withheld_conflict'
      : a.verdict === 'complete' && allOk ? 'published'
      : a.verdict === 'absent_disclosed' && allOk ? 'absent_disclosed'
      : a.verdict === 'clarified' && allOk ? 'clarified'
      : a.availability === 'absent' ? 'absent_fixed_notice'
      : 'withheld_unverified');
  }
  const stated = (r: R) => r === 'published' || r === 'absent_disclosed' || r === 'clarified';
  const withheld = (r: R) => r.startsWith('withheld');
  // Fixpoint: dependencies on unresolved or only partially supported needs, and sentences shared with a need whose sentences are not published.
  for (let changed = true; changed;) {
    changed = false;
    for (const a of audit.needs) {
      if (!stated(res.get(a.id)!)) continue;
      const unresolved = a.dependsOn.some(d => res.get(d) !== 'published' ||
        audit.needs.find(b => b.id === d)?.availability !== 'available');
      const sharesSentence = audit.needs.some(b => b.id !== a.id && !stated(res.get(b.id)!) && b.coveredBy.some(i => a.coveredBy.includes(i)));
      if (unresolved || sharesSentence) { res.set(a.id, 'withheld_dependency'); changed = true; }
    }
  }
  const needs = audit.needs.map(a => Object.freeze({ id: a.id, label: a.label, resolution: res.get(a.id)! }));
  const statedSentences = new Set(audit.needs.filter(a => stated(res.get(a.id)!)).flatMap(a => a.coveredBy));
  const anyStated = statedSentences.size > 0;
  // Social sentences accompany a published answer; they are never published alone.
  // When the host adds its own closing question about the booking, a social question here would only ask the same thing twice.
  const published = sentences.filter(x => publishable.has(x.index) && (statedSentences.has(x.index) || x.social && anyStated) &&
    !(hostAsksToGoOn && x.social && /[?؟]\s*$/u.test(x.text)));

  // A need the sources only partly answer is complete only with a statement of what is missing; add the fixed notice when no
  // published sentence covering it states the limitation, either on its own (no references) or next to the supported fact.
  const publishedPartial = audit.needs.filter(a => res.get(a.id) === 'published' && a.availability === 'partial');
  const partialWithoutLimitation = publishedPartial.filter(a =>
    !a.coveredBy.some(i => { const s = byIndex.get(i)!; return !s.social && (!s.refs.length || disclosesLimitation(s.text, pack.language)); }));
  const labels = (pred: (r: R) => boolean) => audit.needs.filter(a => pred(res.get(a.id)!)).map(a => a.label);
  const unverified = labels(r => r === 'withheld_unverified' || r === 'withheld_dependency');
  const conflicts = labels(r => r === 'withheld_conflict');
  const absentFixed = [...labels(r => r === 'absent_fixed_notice'), ...partialWithoutLimitation.map(a => a.label)];
  const tokens = pack.corpus.protectedTokens;
  const notices = [
    ...(absentFixed.length ? [disclosure('absent', absentFixed, pack.language, tokens)] : []),
    ...(conflicts.length ? [disclosure('conflict', conflicts, pack.language, tokens)] : []),
    ...(unverified.length ? [disclosure('unverified', unverified, pack.language, tokens)] : []),
  ];

  const count = (pred: (r: R) => boolean) => needs.filter(x => pred(x.resolution)).length;
  const nPublished = count(r => r === 'published'), nClarified = count(r => r === 'clarified');
  const nAbsent = count(r => r === 'absent_disclosed' || r === 'absent_fixed_notice') + publishedPartial.length;
  const nWithheld = count(withheld);
  let outcome: Outcome;
  if (audit.misleadingAsWhole) outcome = 'fallback';
  else if (nPublished + nClarified === 0 && nAbsent === 0) outcome = 'fallback';
  else if (nWithheld > 0) outcome = nPublished + nClarified > 0 ? 'partial' : 'fallback';
  else if (nClarified > 0) outcome = 'clarify';
  else if (nPublished === 0) outcome = 'not_in_sources';
  else outcome = nAbsent > 0 ? 'complete_relative_to_sources' : 'complete';
  const text = outcome === 'fallback' ? null : [assemble(published), ...notices].filter(Boolean).join('\n\n');
  return { outcome, text, needs, requiresSnapshot: nAbsent > 0, published: outcome === 'fallback' ? [] : published, misleading: audit.misleadingAsWhole };
}
