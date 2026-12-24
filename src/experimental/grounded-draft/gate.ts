/**
 * Deterministic gate. Objective invariants only, per sentence; meaning (entailment, force, conditions, scope,
 * applicability) belongs to the independent audit. A gate failure can never be overridden by the audit.
 *
 * Per sentence:
 *  - marker grammar; every reference exists in THIS turn's pack (E: evidence map, S: configured rows, C: validated calculations);
 *  - factual numbers have a cited passage, configured row or validated calculation;
 *  - a cited configured price/duration is stated with its exact value (authority), and a sentence that names a configured service may
 *    not rely on a document passage that carries a price (configured prices override documents);
 *  - a social sentence or a limitation/clarification sentence (no refs) carries no business number;
 *  - language/script plausibility and protected-information disclosure (the reference path's existing guards).
 *
 * Arithmetic accepts configured facts, scoped documentary time evidence and customer quantity/budget operands.
 * A sentence cites the calculation and its inputs. Software recomputes it, and the independent audit decides applicability.
 */
import { groundedNumbers, languagePlausible, normalizeText } from '../knowledge-reference/text-checks';
import { disclosesProtected } from '../knowledge-reference/secrets';
import { CALCULATION_SLOT, CONFIGURED_FACT_SLOT, DOCUMENTARY_POLICY_SLOT, LIMITS } from './contracts';
import type { AuthorityPack, Calculation, ComposeWire, GateCode, Sentence } from './types';

export type GateFailure = Readonly<{ sentence: number; code: GateCode; detail?: string }>;
export type GateResult = Readonly<{ ok: ReadonlySet<number>; failures: readonly GateFailure[]; calculations: ReadonlyMap<string, Calculation> }>;

// ---------------------------------------------------------------- arithmetic
type Dim = Readonly<{ kind: 'time' | 'money' | 'count'; currency?: string; toBase: number }>;
const TIME: Readonly<Record<string, number>> = { min: 1, mins: 1, minute: 1, minutes: 1, h: 60, hr: 60, hour: 60, hours: 60, day: 1440, days: 1440 };
function dimension(unit: string): Dim | undefined {
  const u = unit.trim().toLowerCase();
  if (Object.hasOwn(TIME, u)) return { kind: 'time', toBase: TIME[u] };
  if (u === 'count' || u === 'people' || u === 'persons' || u === 'items') return { kind: 'count', toBase: 1 };
  if (/^[a-z]{3}$/u.test(u)) return { kind: 'money', currency: u.toUpperCase(), toBase: 1 };
  return undefined;
}
const same = (a: Dim, b: Dim) => a.kind === b.kind && a.currency === b.currency;
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-8;

export type CalcFailure = 'id' | 'unit' | 'operand_ref' | 'operand_value' | 'operand_unit' | 'dimension' | 'result' | 'shape';
/** Earlier calculations can be used as operands. Forward references, cycles and unverified inputs fail closed. */
export function validateCalculation(c: Calculation, pack: AuthorityPack,
  prior: ReadonlyMap<string, Calculation> = new Map()): CalcFailure | undefined {
  if (!/^C[1-9]$/u.test(c.id)) return 'id';
  if (!Number.isFinite(c.result) || c.operands.length < 2 || c.operands.length > LIMITS.operands) return 'shape';
  const out = dimension(c.unit);
  if (!out) return 'unit';
  const dims: Dim[] = [];
  for (const [index, o] of c.operands.entries()) {
    const d = dimension(o.unit);
    if (!d) return 'unit';
    if (!Number.isFinite(o.value) || o.value < 0 || o.value > Number.MAX_SAFE_INTEGER) return 'operand_value';
    if (o.ref === 'I') {
      if (c.operation !== 'sum_products' || index % 2 !== 1 || d.kind !== 'count' || o.value !== 1) return 'operand_value';
    } else if (o.ref === 'Q') {
      const quantity = d.kind === 'count' && Number.isSafeInteger(o.value) && o.value > 0;
      const budget = c.operation === 'budget_difference' && index === 0 && d.kind === 'money';
      if ((!quantity && !budget) || !pack.customerNumbers.has(o.value)) return 'operand_value';
    } else if (o.ref.startsWith('S') || o.ref.startsWith('C')) {
      const source = o.ref.startsWith('S') ? pack.configuredByRef.get(o.ref) : prior.get(o.ref);
      if (!source || ('operation' in source && source.operation === 'budget_difference')) return 'operand_ref';
      const sourceDim = dimension(source.unit)!;
      if (!same(sourceDim, d)) return 'operand_unit';
      const sourceValue = 'result' in source ? source.result : source.value;
      if (!close(o.value * d.toBase, sourceValue * sourceDim.toBase)) return 'operand_value';
    } else if (o.ref.startsWith('E')) {
      const passage = pack.corpus.evidence.byRef.get(o.ref);
      if (!passage || d.kind === 'money') return 'operand_ref';
      if (!groundedNumbers(passage.text, undefined, true).has(o.value)) return 'operand_value';
    } else return 'operand_ref';
    dims.push(d);
  }
  const values = c.operands.map((o, i) => o.value * dims[i].toBase);
  let base: number;
  if (c.operation === 'budget_difference') {
    if (out.kind !== 'money' || values.length !== 2 || c.operands[0].ref !== 'Q' ||
        c.operands[1].ref === 'Q' || !dims.every(d => same(d, out))) return 'dimension';
    base = values[0] - values[1];
  } else if (c.operation === 'sum_products') {
    if (out.kind === 'count' || values.length % 2 !== 0 ||
        dims.some((d, i) => i % 2 === 0 ? !same(d, out) : d.kind !== 'count' || !['I', 'Q'].includes(c.operands[i].ref))) return 'dimension';
    base = values.reduce((total, value, i) => i % 2 === 0 ? total + value * values[i + 1] : total, 0);
  } else if (c.operation === 'multiply') {
    const quantities = dims.filter(d => d.kind !== 'count');
    if (quantities.length > 1 || !same(quantities[0] ?? dims[0], out)) return 'dimension';
    base = values.reduce((acc, value) => acc * value, 1);
  } else {
    if (!dims.every(d => same(d, out))) return 'dimension';
    base = c.operation === 'add' ? values.reduce((sum, value) => sum + value, 0) :
      values.slice(1).reduce((difference, value) => difference - value, values[0]);
  }
  return Math.abs(base) <= Number.MAX_SAFE_INTEGER && close(c.result * out.toBase, base) ? undefined : 'result';
}

// ---------------------------------------------------------------- per sentence
const serviceLabel = (name: string) => new RegExp(
  `(?<![\\p{L}\\p{M}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{M}\\p{N}])`, 'giu');
const hoursEquivalent = (minutes: number) => minutes % 30 === 0 ? [minutes / 60] : [];
const currencies = (text: string) => new Set(text.split(/[^A-Z]+/u));
export function configuredValueStated(text: string, pack: AuthorityPack, row: AuthorityPack['configured'][number], exactMinutes = false) {
  const values = groundedNumbers(withoutServiceLabels(text, pack), pack.language);
  return row.attribute === 'price' ? values.has(row.value) && currencies(text).has(row.unit)
    : values.has(row.value) || !exactMinutes && hoursEquivalent(row.value).some(value => values.has(value));
}
function withoutServiceLabels(text: string, pack: AuthorityPack): string {
  return [...pack.serviceNames].sort((a, b) => b.length - a.length)
    .reduce((prose, name) => /\p{L}/u.test(name) ? prose.replace(serviceLabel(name), ' ') : prose, normalizeText(text));
}

export function gateSentences(sentences: readonly Sentence[], compose: ComposeWire, pack: AuthorityPack, trailing: string, invalidMarkers: number): GateResult {
  const failures: GateFailure[] = [];
  const fail = (sentence: number, code: GateCode, detail?: string) => failures.push(Object.freeze({ sentence, code, ...(detail ? { detail } : {}) }));
  // Reply-level structure: unmarked or malformed fragments are never publishable (recorded against sentence 0).
  if (trailing) fail(0, 'UNMARKED_TEXT');
  if (invalidMarkers) fail(0, 'MARKER_INVALID', `count:${invalidMarkers}`);
  if (sentences.length > LIMITS.sentences) fail(0, 'TOO_MANY_SENTENCES', `count:${sentences.length}`);

  const calculations = new Map<string, Calculation>();
  const pending = new Map(compose.calculations.map(calculation => [calculation.id, calculation]));
  // Resolve by dependency, irrespective of how the model ordered the JSON array.
  for (let progressed = true; pending.size && progressed;) {
    progressed = false;
    for (const [id, calculation] of pending) {
      if (calculation.operands.some(operand => pending.has(operand.ref))) continue;
      if (!validateCalculation(calculation, pack, calculations)) calculations.set(id, calculation);
      pending.delete(id);
      progressed = true;
    }
  }
  const needIds = new Set(compose.needs.map(n => n.id));

  for (const x of sentences) {
    const normalized = normalizeText(x.text);
    if (normalized.includes(CONFIGURED_FACT_SLOT)) fail(x.index, 'UNBOUND_CONFIGURED_FACT');
    if (normalized.includes(DOCUMENTARY_POLICY_SLOT)) fail(x.index, 'UNBOUND_DOCUMENTARY_POLICY');
    if (normalized.includes(CALCULATION_SLOT)) fail(x.index, 'CALC_NOT_STATED');
    if (x.text.length > LIMITS.sentenceChars) fail(x.index, 'SENTENCE_TOO_LONG');
    if (disclosesProtected(x.text, pack.corpus.protectedTokens)) fail(x.index, 'SECRET');
    const languageText = withoutServiceLabels(x.text, pack);
    const citedText = x.refs.flatMap(ref => pack.corpus.evidence.byRef.get(ref)?.text ?? []);
    if (!languagePlausible(languageText, pack.language, citedText)) fail(x.index, 'LANGUAGE_IMPLAUSIBLE');
    if (x.needs.some(n => !needIds.has(n))) fail(x.index, 'NEED_UNKNOWN');
    const stated = groundedNumbers(languageText, pack.language);
    const currencyCodes = currencies(x.text);
    const customerOnly = [...stated].every(n => pack.customerNumbers.has(n));
    if (x.social) {
      if (!customerOnly) fail(x.index, 'SOCIAL_HAS_CONTENT', 'number');
      continue;
    }
    if (!x.refs.length) { // limitation or clarification
      if (!customerOnly) fail(x.index, 'LIMITATION_HAS_NUMBER');
      continue;
    }
    const allowed = new Set<number>();
    let unknown = false, citesPriceLike = false;
    const calculationInputs = new Set<string>();
    const includeOperands = (ref: string) => {
      for (const operand of calculations.get(ref)?.operands ?? []) {
        if (calculationInputs.has(operand.ref)) continue;
        calculationInputs.add(operand.ref);
        allowed.add(operand.value);
        includeOperands(operand.ref);
      }
    };
    x.refs.forEach(includeOperands);
    for (const ref of x.refs) {
      if (ref.startsWith('P')) {
        const statement = pack.policyByRef.get(ref);
        if (!statement) { unknown = true; continue; }
        groundedNumbers(statement, 'en', true).forEach(n => allowed.add(n));
      } else if (ref.startsWith('E')) {
        const p = pack.corpus.evidence.byRef.get(ref);
        if (!p) { unknown = true; continue; }
        groundedNumbers(p.text, undefined, true).forEach(n => allowed.add(n));
        if (pack.priceLikePassages.has(ref)) citesPriceLike = true;
      } else if (ref.startsWith('S')) {
        const row = pack.configuredByRef.get(ref);
        if (!row) { unknown = true; continue; }
        allowed.add(row.value);
        if (row.unit === 'min') hoursEquivalent(row.value).forEach(h => allowed.add(h));
        if (!calculationInputs.has(ref) && !configuredValueStated(x.text, pack, row))
          fail(x.index, 'CONFIGURED_VALUE_NOT_STATED', ref);
      } else if (ref.startsWith('C')) {
        const c = calculations.get(ref);
        if (!c) { fail(x.index, 'CALC_INVALID', ref); continue; }
        allowed.add(Math.abs(c.result));
        c.operands.forEach(o => allowed.add(o.value));
        const outputUnit = dimension(c.unit)!;
        if (!calculationInputs.has(ref) && (!stated.has(Math.abs(c.result)) ||
            outputUnit.currency && !currencyCodes.has(outputUnit.currency))) fail(x.index, 'CALC_NOT_STATED', ref);
      } else unknown = true;
    }
    if (unknown) fail(x.index, 'REF_UNKNOWN');
    for (const n of stated) if (!allowed.has(n)) fail(x.index, 'UNCITED_NUMBER', `number:${n}`);
    if (citesPriceLike && pack.serviceNames.some(name => serviceLabel(name).test(x.text))) fail(x.index, 'CONFIGURED_AUTHORITY_CONFLICT');
  }
  const bad = new Set(failures.map(f => f.sentence));
  const ok = new Set(sentences.map(x => x.index).filter(i => !bad.has(i)));
  return { ok, failures, calculations };
}
