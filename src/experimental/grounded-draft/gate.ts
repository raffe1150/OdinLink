/**
 * EXPERIMENTAL (S1) — deterministic gate. Objective invariants only, per sentence; meaning (entailment, force, conditions, scope,
 * applicability) belongs to the independent audit. A gate failure can never be overridden by the audit.
 *
 * Per sentence:
 *  - marker grammar; every reference exists in THIS turn's pack (E: evidence map, S: configured rows, C: validated calculations);
 *  - every number is in a cited passage, a cited configured row, a cited validated calculation, or the customer's own messages;
 *  - a cited configured price/duration is stated with its exact value (authority), and a sentence that names a configured service may
 *    not rely on a document passage that carries a price (configured prices override documents);
 *  - a social sentence or a limitation/clarification sentence (no refs) carries no business number;
 *  - language/script plausibility and protected-information disclosure (the reference path's existing guards).
 *
 * Arithmetic (owner decision 2, 2026-12-16): allowed only as a declared calculation whose operands are each individually grounded in a
 * cited reference (or the customer's own number), with compatible units; software recomputes the result. The sentence citing the
 * calculation must state every operand and the result, so the provenance stays visible. Applicability to this customer is judged by the
 * auditor (calculationVerdicts); software never accepts a model-asserted result.
 */
import { ALL_LANGUAGES, languagePlausible, normalizeText, numbersIn } from '../knowledge-reference/text-checks';
import { disclosesProtected } from '../knowledge-reference/secrets';
import { LIMITS } from './contracts';
import type { AuthorityPack, Calculation, ComposeWire, GateCode, Sentence } from './types';

export type GateFailure = Readonly<{ sentence: number; code: GateCode; detail?: string }>;
export type GateResult = Readonly<{ ok: ReadonlySet<number>; failures: readonly GateFailure[]; calculations: ReadonlyMap<string, Calculation> }>;

// ---------------------------------------------------------------- arithmetic
type Dim = Readonly<{ kind: 'time' | 'money' | 'count'; currency?: string; toBase: number }>;
const TIME: Readonly<Record<string, number>> = { min: 1, mins: 1, minute: 1, minutes: 1, h: 60, hr: 60, hour: 60, hours: 60, day: 1440, days: 1440 };
function dimension(unit: string): Dim | undefined {
  const u = unit.trim().toLowerCase();
  if (u in TIME) return { kind: 'time', toBase: TIME[u] };
  if (u === 'count' || u === 'people' || u === 'persons' || u === 'items') return { kind: 'count', toBase: 1 };
  if (/^[a-z]{3}$/u.test(u)) return { kind: 'money', currency: u.toUpperCase(), toBase: 1 };
  return undefined;
}
const same = (a: Dim, b: Dim) => a.kind === b.kind && a.currency === b.currency;
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

export type CalcFailure = 'id' | 'unit' | 'operand_ref' | 'operand_value' | 'operand_unit' | 'dimension' | 'result' | 'shape';
/** Validates one declared calculation against the pack. Returns undefined when every operand is grounded and the result is exact. */
export function validateCalculation(c: Calculation, pack: AuthorityPack): CalcFailure | undefined {
  if (!/^C[1-9]$/u.test(c.id)) return 'id';
  if (c.operands.length < 2 || c.operands.length > LIMITS.operands) return 'shape';
  const out = dimension(c.unit);
  if (!out) return 'unit';
  const dims: Dim[] = [];
  for (const o of c.operands) {
    const d = dimension(o.unit);
    if (!d) return 'unit';
    if (o.ref === 'Q') { if (!pack.customerNumbers.has(o.value)) return 'operand_value'; }
    else if (/^S\d+$/u.test(o.ref)) {
      const row = pack.configuredByRef.get(o.ref);
      if (!row) return 'operand_ref';
      const rowDim = dimension(row.unit)!;
      if (!same(rowDim, d)) return 'operand_unit';
      if (!close(o.value * d.toBase, row.value * rowDim.toBase)) return 'operand_value';
    } else if (/^E\d+$/u.test(o.ref)) {
      const p = pack.corpus.evidence.byRef.get(o.ref);
      if (!p) return 'operand_ref';
      if (!numbersIn(p.text, ALL_LANGUAGES, true).has(o.value)) return 'operand_value';
    } else return 'operand_ref';
    dims.push(d);
  }
  let base: number;
  if (c.operation === 'multiply') {
    // Exactly one non-count quantity scaled by counts (for example a price for two people); result in that quantity's dimension.
    const quantities = dims.filter(d => d.kind !== 'count');
    if (quantities.length > 1) return 'dimension';
    const q = quantities[0] ?? dims[0];
    if (!same(q, out)) return 'dimension';
    base = c.operands.reduce((acc, o, i) => acc * o.value * (dims[i].kind === 'count' ? 1 : dims[i].toBase), 1);
  } else {
    if (!dims.every(d => same(d, out)) || out.kind === 'count' && dims.some(d => d.kind !== 'count')) return 'dimension';
    base = c.operands.slice(1).reduce((acc, o, i) => c.operation === 'add' ? acc + o.value * dims[i + 1].toBase : acc - o.value * dims[i + 1].toBase,
      c.operands[0].value * dims[0].toBase);
  }
  return close(c.result * out.toBase, base) ? undefined : 'result';
}

// ---------------------------------------------------------------- per sentence
const nameIn = (text: string, name: string) => {
  const n = normalizeText(name).toLowerCase();
  return n.length >= 3 && new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(normalizeText(text).toLowerCase());
};
const hoursEquivalent = (minutes: number) => (minutes % 60 === 0 ? [minutes / 60] : minutes % 30 === 0 ? [minutes / 60] : []);

export function gateSentences(sentences: readonly Sentence[], compose: ComposeWire, pack: AuthorityPack, trailing: string, invalidMarkers: number): GateResult {
  const failures: GateFailure[] = [];
  const fail = (sentence: number, code: GateCode, detail?: string) => failures.push(Object.freeze({ sentence, code, ...(detail ? { detail } : {}) }));
  // Reply-level structure: unmarked or malformed fragments are never publishable (recorded against sentence 0).
  if (trailing) fail(0, 'UNMARKED_TEXT');
  if (invalidMarkers) fail(0, 'MARKER_INVALID', `count:${invalidMarkers}`);
  if (sentences.length > LIMITS.sentences) fail(0, 'TOO_MANY_SENTENCES', `count:${sentences.length}`);

  const calculations = new Map<string, Calculation>();
  const calcFailed = new Set<string>();
  for (const c of compose.calculations) {
    const reason = validateCalculation(c, pack);
    if (reason) calcFailed.add(c.id); else calculations.set(c.id, c);
  }
  const needIds = new Set(compose.needs.map(n => n.id));
  const lang = [pack.language] as const;

  for (const x of sentences) {
    if (x.text.length > LIMITS.sentenceChars) fail(x.index, 'SENTENCE_TOO_LONG');
    if (disclosesProtected(x.text, pack.corpus.protectedTokens)) fail(x.index, 'SECRET');
    if (!languagePlausible(x.text, pack.language)) fail(x.index, 'LANGUAGE_IMPLAUSIBLE');
    if (x.needs.some(n => !needIds.has(n))) fail(x.index, 'NEED_UNKNOWN');
    const stated = numbersIn(x.text, lang, false, true);
    const customerOnly = [...stated].every(n => pack.customerNumbers.has(n));
    if (x.social) {
      if (!customerOnly) fail(x.index, 'SOCIAL_HAS_CONTENT', 'number');
      continue;
    }
    if (!x.refs.length) { // limitation or clarification
      if (!customerOnly) fail(x.index, 'LIMITATION_HAS_NUMBER');
      continue;
    }
    const allowed = new Set<number>(pack.customerNumbers);
    let unknown = false, citesPriceLike = false;
    for (const ref of x.refs) {
      if (ref.startsWith('E')) {
        const p = pack.corpus.evidence.byRef.get(ref);
        if (!p) { unknown = true; continue; }
        numbersIn(p.text, ALL_LANGUAGES, true).forEach(n => allowed.add(n));
        if (pack.priceLikePassages.has(ref)) citesPriceLike = true;
      } else if (ref.startsWith('S')) {
        const row = pack.configuredByRef.get(ref);
        if (!row) { unknown = true; continue; }
        allowed.add(row.value);
        if (row.unit === 'min') hoursEquivalent(row.value).forEach(h => allowed.add(h));
        // Authority: a configured fact the sentence cites must be stated with its exact value.
        const exact = stated.has(row.value) || (row.unit === 'min' && hoursEquivalent(row.value).some(h => stated.has(h)));
        if (!exact) fail(x.index, 'CONFIGURED_VALUE_NOT_STATED', ref);
      } else if (ref.startsWith('C')) {
        const c = calculations.get(ref);
        if (!c) { fail(x.index, 'CALC_INVALID', calcFailed.has(ref) ? ref : `${ref}:unknown`); continue; }
        allowed.add(c.result);
        c.operands.forEach(o => allowed.add(o.value));
        // Provenance stays visible: the sentence states the result and every operand.
        if (!stated.has(c.result) || c.operands.some(o => !stated.has(o.value))) fail(x.index, 'CALC_NOT_STATED', ref);
        // Each operand's own reference must be cited by the sentence as well.
        if (c.operands.some(o => o.ref !== 'Q' && !x.refs.includes(o.ref))) fail(x.index, 'CALC_NOT_STATED', `${ref}:operand_ref`);
      } else unknown = true;
    }
    if (unknown) fail(x.index, 'REF_UNKNOWN');
    for (const n of stated) if (!allowed.has(n)) fail(x.index, 'UNCITED_NUMBER', `number:${n}`);
    if (citesPriceLike && pack.serviceNames.some(name => nameIn(x.text, name))) fail(x.index, 'CONFIGURED_AUTHORITY_CONFLICT');
  }
  const bad = new Set(failures.map(f => f.sentence));
  const ok = new Set(sentences.map(x => x.index).filter(i => !bad.has(i)));
  return { ok, failures, calculations };
}
