/**
 * EXPERIMENTAL — Knowledge Answer reference path, Phase 1.
 *
 *   pin corpus → Call 1 (grounded reply segments, written once) → deterministic checks
 *   → Call 2 (independent verifier: own obligations, per-unit verdicts bound by hash)
 *   → coverage decision → source revalidation → publication
 *
 * Publication rules (never weaker than source-exhaustive production rules):
 *  - Only units that pass every deterministic (objective) check AND that the independent verifier judges ENTAILED with
 *    correct modality, preserved conditions, correct language and no unsupported additions can be published.
 *    Meaning is judged only by the verifier; deterministic checks cover objective invariants (see checkUnit).
 *  - An obligation whose answer is available in the sources but is not fully covered by approved units stops the
 *    whole turn (AVAILABLE_SOURCE_FACT_OMITTED / OBLIGATION_INCOMPLETE), as GUARD_04 does in production.
 *  - Conflicting sources: the conflicting obligation's claims are withheld (localized limitation). Other information is
 *    published only when its independence is established: the verifier says so, it covers no conflicting obligation, and
 *    none of its citations overlaps the verbatim conflicting excerpts. Unprovable conflicts stop the turn (SOURCE_CONFLICT).
 *  - Protected internal information (secrets.ts) is redacted from both model inputs and blocked deterministically in
 *    every unit, draft and final reply.
 *  - Obligations the sources genuinely do not answer get fixed localized limitation copy; nothing is guessed.
 *  - Verified partial recovery: an obligation whose available answer could not be fully verified is withheld entirely, and
 *    the other, independently complete obligations are published with a notice that does not claim absence
 *    (partial_verified_recovery; counted as INCOMPLETE in evaluation). Without any complete obligation the turn falls back.
 *  - Answer protocol v3 (reply.ts): the reply is authored ONCE as ordered segments (claims with evidence; limitations that say plainly
 *    what is not available). There is no separate draft. The authored reply is published verbatim (complete_draft / partial_draft)
 *    only when every segment passed and was approved and nothing was withheld, conflicting or dropped; otherwise only the approved
 *    segments are published, in authored order and paragraphs, and fixed copy closes any gap. A limitation segment is published only
 *    for an obligation the verifier independently found (partly) absent from the sources.
 *  - Customer-visible fidelity (2026-11-25, Pilot 5 sv-08): the verifier sees only the customer-visible text; the answerer's
 *    `conditions` list is metadata, never published, never sent to the verifier, and every number it names must be in the text.
 *
 * Not imported by server.ts, channels, webhooks or the durable worker. No network code. No timers beyond per-call aborts.
 */
import { pinCorpus, type PinnedCorpus, type RevalidateSources } from './corpus';
import { ANSWER_SCHEMA, ANSWER_SCHEMA_NAME, VERIFIER_SCHEMA, VERIFIER_SCHEMA_NAME, DOCUMENTARY_VERIFIER_SCHEMA, DOCUMENTARY_VERIFIER_SCHEMA_NAME, parseAnswer, parseVerifier,
  SOCIAL_VERIFIER_SCHEMA, SOCIAL_VERIFIER_SCHEMA_NAME, answerContract, type ProtocolExtension } from './contracts';
import { socialSegmentRejection, type SocialRejection } from '../../ai/understanding/conversation/conduct';
import { FALLBACK, NOT_IN_SOURCES, REMAINING, VERIFICATION_REMAINING } from './localization';
import { ANSWER_INSTRUCTIONS, VERIFIER_INSTRUCTIONS, DOCUMENTARY_ANSWER_INSTRUCTIONS, DOCUMENTARY_VERIFIER_INSTRUCTIONS, SOCIAL_ANSWER_INSTRUCTIONS,
  SOCIAL_VERIFIER_INSTRUCTIONS, QUANTITY_ANSWER_INSTRUCTIONS, QUANTITY_VERIFIER_INSTRUCTIONS, answerInput, verifierInput } from './prompts';
import { inventoryContract, inventoryIssueSummary, type HostInventory } from './inventory-contract';
import { ReferenceStageTimeout } from './timeouts';
import { bindVerdicts, buildManifest, manifestIntact } from './manifest';
import { assembleReply, assembleSubset, coupleSegments } from './reply';
import { evidenceMapMatches, resolveEvidence } from './evidence';
import { reason, type Reason, type ReasonCode, type ReasonDiagnostic } from './reasons';
import { disclosesProtected, REDACTION } from './secrets';
import {
  ALL_LANGUAGES, MIN_QUOTE_CHARS, languagePlausible, normalizeText, numbersIn, quoteOccursIn, sha256,
} from './text-checks';
import { costUsd, REFERENCE_MAX_OUTPUT, requestBytes, requestSha256 } from './wire';
import {
  isLanguage, type AnswerOutput, type AnswerUnit, type AnswererObligation, type Language, type ProviderRequest, type ProviderResult, type ReferenceInput,
  type ReferenceProvider, type ReferenceResult, type StageMetrics, type VerifierOutput, type VerifierWireOutput, type AnswerWire, type CandidateNotice,
} from './types';

export type ReferenceOptions = Readonly<{
  provider: ReferenceProvider;
  documentaryReliability?: boolean;
  /** C4 receptionist conduct, protocol extension s1 (social segments). Effective only with documentaryReliability and without
   * mixedAuthority; the host selects it per exact owner conversation. Absent/false: requests and decisions exactly as before. */
  socialConduct?: boolean;
  /** C2 revision 2, protocol extension q1 (number-free restatement). Effective only with documentaryReliability and without
   * mixedAuthority; the host selects it per exact owner conversation. Absent/false: requests and decisions exactly as before. */
  numberFreeRestatement?: boolean;
  /** Host check of current source revisions immediately before publication. */
  revalidate: RevalidateSources;
  now?: () => number;
  /** Authorized local evaluations only: attach the structured answer, deterministic rejections and verifier output (secret-redacted). */
  captureEvidence?: boolean;
  /** Trusted host-only addition. The verifier receives no answerer obligation list. */
  mixedAuthority?: Readonly<{ inventory?: HostInventory; instructions: string; scope: Readonly<{ configuredIdentities: readonly string[]; documentaryRegions: readonly string[];
    configuredRequirements?: readonly { identity: string; quote: string }[] }>;
    review(result: ReferenceResult, evidence: NonNullable<ReferenceResult['evidence']>): void }>;
}> & (
  | { timeouts: Readonly<{ answerMs: number; verifierMs: number }>; timing?: never }
  | { timeouts?: never; timing: Readonly<{
      signal: AbortSignal;
      computeDeadlineAt: number;
      stageDeadline: (role: ProviderRequest['role'], startedAt: number) =>
        { deadlineAt: number; origin: 'stage_ceiling' | 'compute_headroom' } | null;
      observe: (event: Readonly<Record<string, string | number>>) => void;
    }> }
);

export { unitHash, draftHash } from './manifest';

type CallOutcome = { ok: true; result: ProviderResult } | { ok: false; code: ReasonCode };

async function call(role: 'answer' | 'verifier', request: Omit<ProviderRequest, 'signal'>, options: ReferenceOptions,
  metrics: StageMetrics[]): Promise<CallOutcome> {
  const now = options.now ?? Date.now;
  const started = now();
  const timing = options.timing;
  const stage = timing ? timing.stageDeadline(role, started)
    : { deadlineAt: started + (role === 'answer' ? options.timeouts.answerMs : options.timeouts.verifierMs), origin: 'stage_ceiling' };
  const prefix = role === 'answer' ? 'ANSWER' : 'VERIFIER';
  if (!stage) {
    timing?.observe({ stage: role, phase: 'stage_refused', origin: 'insufficient_compute_headroom' });
    return { ok: false, code: `${prefix}_PROVIDER_ERROR` as ReasonCode };
  }
  const { deadlineAt, origin } = stage;
  const controller = new AbortController();
  const signal = timing ? AbortSignal.any([controller.signal, timing.signal]) : controller.signal;
  const bytes = requestBytes(request);
  timing?.observe({ stage: role, phase: 'stage_prepared', deadlineAt, origin, requestBytes: bytes, durationMs: now() - started });
  const timer = setTimeout(() => controller.abort(new ReferenceStageTimeout('stage_deadline')), Math.max(0, deadlineAt - now()));
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    if (now() >= deadlineAt) throw new ReferenceStageTimeout('stage_deadline');
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const result = await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        if (now() >= deadlineAt) throw new ReferenceStageTimeout('stage_deadline');
        return options.provider({ ...request, signal, deadlineAt });
      }),
      stopped,
    ]);
    signal.throwIfAborted();
    if (now() >= deadlineAt) throw new ReferenceStageTimeout('stage_deadline');
    const usage = result.usage;
    // Software-owned correlation: the result must belong to the exact request this call constructed.
    if (result.requestSha256 !== requestSha256(request)) {
      metrics.push({ role, model: result.model, latencyMs: now() - started, requestBytes: bytes, outcome: 'error', ...(usage ? { usage, costUsd: costUsd(usage) } : {}) });
      return { ok: false, code: 'REQUEST_CORRELATION_MISMATCH' };
    }
    const truncated = result.status !== 'completed';
    metrics.push({ role, model: result.model, latencyMs: now() - started, requestBytes: bytes, outcome: truncated ? 'truncated' : 'ok',
      ...(usage ? { usage, costUsd: costUsd(usage) } : {}) });
    return truncated ? { ok: false, code: `${prefix}_TRUNCATED` as ReasonCode } : { ok: true, result };
  } catch (error) {
    const workerStopped = timing?.signal.aborted && !controller.signal.aborted;
    const computeTimedOut = workerStopped && now() >= timing.computeDeadlineAt;
    // Phase 7D: a stage timeout needs typed evidence: this stage's own deadline abort, or a ReferenceStageTimeout (the SDK's own
    // timeout, or an owned deadline check). An unrelated provider error close to the deadline stays a provider error.
    const stageTimedOut = !workerStopped && (controller.signal.aborted || error instanceof ReferenceStageTimeout);
    const timedOut = computeTimedOut || stageTimedOut;
    timing?.observe({ stage: role, phase: 'stage_stopped', durationMs: now() - started,
      origin: computeTimedOut ? 'worker_compute_deadline' : stageTimedOut ? origin
        : workerStopped ? 'worker_cancelled' : 'provider_or_accounting_error' });
    metrics.push({ role, latencyMs: now() - started, requestBytes: bytes, outcome: timedOut ? 'timeout' : 'error' });
    return { ok: false, code: `${prefix}_${timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_ERROR'}` as ReasonCode };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export type UnitCheck = Readonly<{ code: ReasonCode; detail?: string }>;
/**
 * Deterministic checks for one unit: objective invariants only.
 * Secrets, citation presence, source identity and revision, verbatim quotes, script/language, and numbers. A number in the unit must
 * appear in its cited quotes OR be supplied by the customer (question or customer history turns): a customer's hypothetical
 * "20 minutes" is not a source claim. Whether the unit's MEANING is entailed (modality, negation, conditions, qualifiers) is the
 * independent verifier's binding verdict, not a keyword heuristic.
 */
export function checkUnit(unit: AnswerUnit, corpus: PinnedCorpus, language: Language, customerNumbers: ReadonlySet<number> = new Set()): UnitCheck | undefined {
  if (disclosesProtected([unit.text, ...unit.conditions, ...unit.citations.map(c => c.quote)].join(' '), corpus.protectedTokens)) return { code: 'SECRET_IN_UNIT' };
  if (!unit.citations.length) return { code: 'UNIT_NO_CITATION' };
  for (const [i, citation] of unit.citations.entries()) {
    const source = corpus.byId.get(citation.sourceId);
    if (!source) return { code: 'CITATION_UNKNOWN_SOURCE', detail: `citation:${i}` };
    if (citation.revision !== source.revision) return { code: 'CITATION_REVISION_MISMATCH', detail: `citation:${i}` };
    if (citation.quote.replace(/\s+/gu, ' ').trim().length < MIN_QUOTE_CHARS) return { code: 'CITATION_QUOTE_TOO_SHORT', detail: `citation:${i}` };
    if (!quoteOccursIn(citation.quote, source.modelContent)) return { code: 'CITATION_QUOTE_NOT_FOUND', detail: `citation:${i}` };
  }
  if (!languagePlausible(unit.text, language, unit.citations.map(c => c.quote))) return { code: 'UNIT_LANGUAGE_MISMATCH' };
  const evidenceNumbers = numbersIn(unit.citations.map(c => c.quote).join(' \n '), ALL_LANGUAGES, true);
  // Quantities only (digits and cardinal number words). Ordinal WORDS ("first", "primero", "erste", "اول") are positions that double
  // as adverbs ("describe it first" = "beforehand"; genuine Stage B es-conv-t1 lost a correct unit to "primero" = 1). Whether a stated
  // position is entailed is the independent verifier's binding verdict, exactly as for conditions below.
  for (const n of numbersIn([unit.text, ...unit.conditions].join(' '), [language], false, true))
    if (!evidenceNumbers.has(n) && !customerNumbers.has(n)) return { code: 'NUMBER_NOT_IN_CITATION', detail: `number:${n}` };
  // Metadata cannot stand in for customer-visible text: a QUANTITY (digits or cardinal number words; ordinals such as "first" are
  // positions, which the text may express any way) that the unit declares as a condition must be stated in the text.
  const textNumbers = numbersIn(unit.text, [language]);
  for (const n of numbersIn(unit.conditions.join(' '), [language], false, true))
    if (!textNumbers.has(n)) return { code: 'CONDITION_NOT_IN_TEXT', detail: `number:${n}` };
  return undefined;
}

/** Deterministic checks for a limitation segment ("this information is not available"): it carries no evidence, conditions or
 * modality, states no number the customer did not supply, is in the response language, and addresses an obligation the answerer
 * marked as (partly) not in the sources. Whether the information is REALLY absent is the verifier's binding judgment. */
export function checkLimitation(unit: AnswerUnit, language: Language, customerNumbers: ReadonlySet<number>,
  obligations: readonly AnswererObligation[]): UnitCheck | undefined {
  if ((unit.evidence ?? []).length || unit.citations.length || unit.conditions.length || unit.modality !== 'descriptive')
    return { code: 'LIMITATION_INVALID', detail: 'shape' };
  const open = new Set(obligations.filter(o => o.status !== 'answered').map(o => o.id));
  if (!unit.addresses.some(a => open.has(a))) return { code: 'LIMITATION_INVALID', detail: 'obligation' };
  if (!languagePlausible(unit.text, language)) return { code: 'UNIT_LANGUAGE_MISMATCH' };
  for (const n of numbersIn(unit.text, [language])) if (!customerNumbers.has(n)) return { code: 'LIMITATION_INVALID', detail: `number:${n}` };
  return undefined;
}

/** Content-free attribution of a NUMBER_NOT_IN_CITATION rejection: digit vs number word, and whether the quantity is stated in another
 * pinned passage (citation alignment) or nowhere in the pinned corpus. Diagnosis only; the rejection itself is unchanged. */
export function numberRejectionDiagnostic(unit: AnswerUnit, corpus: PinnedCorpus, detail: string | undefined): ReasonDiagnostic {
  const n = Number(/^number:(.+)$/u.exec(detail ?? '')?.[1]);
  if (!Number.isFinite(n)) return {};
  const digits = new Set([...normalizeText([unit.text, ...unit.conditions].join(' ')).matchAll(/\d+(?:[.,]\d+)?/gu)].map(m => Number(m[0].replace(',', '.'))));
  const cited = new Set(unit.citations.map(c => normalizeText(c.quote)));
  const elsewhere = corpus.evidence.passages.some(p => !cited.has(normalizeText(p.text)) && numbersIn(p.text, ALL_LANGUAGES, true).has(n));
  return { numberForm: digits.has(n) ? 'digit' : 'word', numberLocation: elsewhere ? 'other_passage' : 'not_in_corpus' };
}

/** Extension q1: why a number-free restatement may not stand in for a claim (fixed vocabulary; ReasonDiagnostic.restatement). */
export const RESTATEMENT_REFUSALS = ['absent', 'digit', 'condition', 'cited_quantity', 'other_passage_quantity', 'supported_number',
  'contains_number', 'counted_noun', 'divergent', 'other_check'] as const;
export type RestatementRefusal = typeof RESTATEMENT_REFUSALS[number];
/** Lexical bound of a restatement: the share of the original's non-number words it keeps, and how many new words it may add. */
export const RESTATEMENT_LIMITS = Object.freeze({ retained: 0.8, addedMin: 2, addedShare: 0.15 });
/** Does `text` state the value `n` AS A QUANTITY: a digit or quantity word immediately followed by a word ("10 minuter", "fem minuter",
 * "Aurora 7 och" counts too: conservative)? A bare or enumerating number ("2", "2. Hitta till studion") is a label, not a quantity. */
function statesQuantity(text: string, n: number): boolean {
  const parts = normalizeText(text).match(/[\p{L}\p{M}\p{N}\u200C-]+|[^\s\p{L}\p{M}\p{N}]+/gu) ?? [];
  return parts.some((part, i) => numbersIn(part, ALL_LANGUAGES, false, true).has(n) && /^\p{L}/u.test(parts[i + 1] ?? ''));
}
const wordTokens = (text: string) => normalizeText(text).toLowerCase().split(/[^\p{L}\p{M}\p{N}\u200C-]+/u).filter(Boolean);
/**
 * Extension q1 (C2 revision 2): may the answerer's number-free wording stand in for a claim rejected ONLY because a number WORD is not in
 * its cited evidence? Every rule is deterministic; no model judgment clears or classifies a number:
 *  - digit: the claim states a digit (digits, prices, dates, times and durations in digits are never restated);
 *  - condition: a declared condition states a number (a threshold or booking condition is material);
 *  - cited_quantity: the cited evidence states a quantity (the number may express it: dropping it could weaken the source);
 *  - other_passage_quantity: another pinned passage states the same value as a quantity (a real fact cited from the wrong passage);
 *  - supported_number: the text also states a number the customer supplied (it would be removed with the rest);
 *  - contains_number: the restatement itself states any digit or quantity word in ANY supported language;
 *  - counted_noun: the word a number word counts (the next word: "ten MINUTES") is missing from the restatement (a dropped quantity);
 *  - divergent: the restatement keeps less than 80% of the original's other words or adds more than a few (a rewrite, not a rewording);
 *  - other_check: the restated claim fails any other deterministic unit check (citations, language, conditions).
 * The returned unit is the original with `text` replaced: same id, modality, conditions and evidence. The verifier receives exactly this
 * text in the manifest and judges entailment, modality and conditions of it; the published text is exactly the attested candidate.
 */
export function numberFreeRestatement(unit: AnswerUnit, check: UnitCheck, corpus: PinnedCorpus, language: Language,
  customerNumbers: ReadonlySet<number>): Readonly<{ unit?: AnswerUnit; refusal?: RestatementRefusal }> {
  const restated = (unit.numberFreeText ?? '').replace(/\s+/gu, ' ').trim();
  if (!restated) return { refusal: 'absent' };
  if ((unit.kind ?? 'claim') !== 'claim' || check.code !== 'NUMBER_NOT_IN_CITATION') return { refusal: 'other_check' };
  if (/\d/u.test(normalizeText([unit.text, ...unit.conditions].join(' ')))) return { refusal: 'digit' };
  if (unit.conditions.some(c => numbersIn(c, ALL_LANGUAGES).size)) return { refusal: 'condition' };
  if (numbersIn(unit.citations.map(c => c.quote).join(' \n '), ALL_LANGUAGES, false, true).size) return { refusal: 'cited_quantity' };
  // The unsupported value is stated as a quantity in ANOTHER pinned passage ("cirka 10 minuter"): the number word may express a real
  // source fact cited from the wrong passage, so it is never reworded away ("ten minutes" -> "a few minutes"). Labels do not count.
  const value = Number(/^number:(.+)$/u.exec(check.detail ?? '')?.[1]);
  const cited = new Set(unit.citations.map(c => normalizeText(c.quote)));
  if (!Number.isFinite(value) || corpus.evidence.passages.some(p => !cited.has(normalizeText(p.text)) && statesQuantity(p.text, value)))
    return { refusal: 'other_passage_quantity' };
  if ([...numbersIn(unit.text, [language], false, true)].some(n => customerNumbers.has(n))) return { refusal: 'supported_number' };
  if (/\d/u.test(normalizeText(restated)) || numbersIn(restated, ALL_LANGUAGES, false, true).size) return { refusal: 'contains_number' };
  const isNumber = (t: string) => numbersIn(t, ALL_LANGUAGES).size > 0;
  const original = wordTokens(unit.text), kept = new Set(wordTokens(restated));
  for (const [i, t] of original.entries())
    if (numbersIn(t, [language], false, true).size && original[i + 1] && !isNumber(original[i + 1]) && !kept.has(original[i + 1])) return { refusal: 'counted_noun' };
  const others = new Set(original.filter(t => !isNumber(t)));
  const retained = [...others].filter(t => kept.has(t)).length / Math.max(1, others.size);
  const added = [...kept].filter(t => !others.has(t)).length;
  if (retained < RESTATEMENT_LIMITS.retained || added > Math.max(RESTATEMENT_LIMITS.addedMin, Math.ceil(others.size * RESTATEMENT_LIMITS.addedShare)))
    return { refusal: 'divergent' };
  const substituted: AnswerUnit = Object.freeze({ ...unit, text: restated });
  return checkUnit(substituted, corpus, language, customerNumbers) ? { refusal: 'other_check' } : { unit: substituted };
}

/** First difference between the verifier's candidate attestation and software's selection (content-free). */
export function candidateMismatch(attestation: Readonly<{ unitKeys: readonly string[]; notice: string; coherentAndSafe: boolean }> | undefined,
  expected: readonly string[], notice: string): NonNullable<ReasonDiagnostic['candidateMismatch']> {
  if (!attestation?.coherentAndSafe) return 'coherence';
  const keys = attestation.unitKeys;
  const same = keys.length === expected.length && keys.every((k, i) => k === expected[i]);
  if (!same) {
    const a = new Set(keys), e = new Set(expected);
    if (a.size === e.size && [...e].every(k => a.has(k))) return 'keys_order';
    if ([...e].every(k => a.has(k))) return 'keys_superset';
    if ([...a].every(k => e.has(k))) return 'keys_subset';
    return 'keys_other';
  }
  return 'notice';
}

/**
 * Extension s1: deterministic checks for the social segments of one reply (positions need the whole reply). A social segment must have
 * the inert shape (no evidence, citations, conditions or obligations; descriptive), stand FIRST (opening) or LAST (closing) around at
 * least one non-social segment, at most one of each, disclose nothing protected, be in the response language, state no quantity the
 * customer did not supply, and pass the shared fact-free conduct gate (conduct.ts). Whether it is fact-free IN MEANING, fits the
 * conversation and avoids repeating an offer is the verifier's binding semantic verdict.
 */
export function socialRejections(units: readonly AnswerUnit[], language: Language, history: ReferenceInput['history'],
  customerNumbers: ReadonlySet<number>, protectedTokens: readonly string[]): Map<string, SocialRejection> {
  const out = new Map<string, SocialRejection>();
  const isSocial = (u: AnswerUnit) => u.kind === 'social';
  const first = units.findIndex(u => !isSocial(u));
  const last = units.length - 1 - [...units].reverse().findIndex(u => !isSocial(u));
  const openings = first < 0 ? [] : units.slice(0, first).map(u => u.id);
  const closings = first < 0 ? [] : units.slice(last + 1).map(u => u.id);
  const turns = history.map(t => ({ role: t.role, text: t.content }));
  for (const [index, u] of units.entries()) {
    if (!isSocial(u)) continue;
    const opening = index < first, closing = first >= 0 && index > last;
    const rejection: SocialRejection | null =
      (u.evidence ?? []).length || u.citations.length || u.conditions.length || u.addresses.length || u.modality !== 'descriptive' ? 'shape'
      : first < 0 || (!opening && !closing) || (opening && openings.length > 1) || (closing && closings.length > 1) ? 'position'
      : disclosesProtected(u.text, protectedTokens) ? 'secret'
      : !languagePlausible(u.text, language) ? 'language'
      : [...numbersIn(u.text, [language], false, true)].some(n => !customerNumbers.has(n)) ? 'quantity'
      : socialSegmentRejection(u.text, language, turns);
    if (rejection) out.set(u.id, rejection);
  }
  return out;
}

/** Numbers the customer supplied in the latest message or earlier customer turns (never assistant turns). */
export const customerSuppliedNumbers = (question: string, history: ReferenceInput['history'], language: Language): Set<number> =>
  numbersIn([question, ...history.filter(t => t.role === 'user').map(t => t.content)].join(' '), [language]);

/** Deep copy with every string that discloses protected information replaced (evidence capture). */
function redactDeep<T>(value: T, tokens: readonly string[]): T {
  if (typeof value === 'string') return (disclosesProtected(value, tokens) ? REDACTION : value) as T;
  if (Array.isArray(value)) return value.map(v => redactDeep(v, tokens)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, tokens)])) as T;
  return value;
}

function verifierUnitReason(v: VerifierOutput['units'][number]): ReasonCode | undefined {
  if (v.verdict === 'CONTRADICTED') return 'VERIFIER_CONTRADICTED';
  if (v.verdict === 'NOT_ENTAILED') return 'VERIFIER_NOT_ENTAILED';
  if (v.verdict === 'PARTIALLY_ENTAILED') return 'VERIFIER_PARTIALLY_ENTAILED';
  if (!v.modalityCorrect) return 'VERIFIER_MODALITY_WRONG';
  if (!v.conditionsPreserved) return 'VERIFIER_CONDITIONS_DROPPED';
  if (v.unsupportedAdditions.length) return 'VERIFIER_UNSUPPORTED_ADDITION';
  if (!v.languageCorrect) return 'VERIFIER_LANGUAGE_WRONG';
  return undefined;
}

const sentences = (text: string) => normalizeText(text).split(/(?<=[.!?\u061F])\s+/u).filter(t => t.length >= MIN_QUOTE_CHARS);
/** A citation overlaps a conflicting excerpt when, in the same source, either contains the other or they share a sentence. */
export function citationOverlaps(citation: Readonly<{ sourceId: string; quote: string }>, conflict: Readonly<{ sourceId: string; quote: string }>): boolean {
  if (citation.sourceId !== conflict.sourceId) return false;
  const a = normalizeText(citation.quote), b = normalizeText(conflict.quote);
  if (a.includes(b) || b.includes(a)) return true;
  const sa = sentences(a), sb = sentences(b);
  return sa.some(x => sb.some(y => x.includes(y) || y.includes(x)));
}

export async function runReferenceAnswer(input: ReferenceInput, options: ReferenceOptions): Promise<ReferenceResult> {
  const now = options.now ?? Date.now;
  const started = now();
  const reasons: Reason[] = [];
  const metrics: StageMetrics[] = [];
  const language: Language = isLanguage(input?.language) ? input.language : 'en';
  const documentary = options.documentaryReliability === true && !options.mixedAuthority;
  const inventory = options.mixedAuthority?.inventory && inventoryContract(options.mixedAuthority.inventory);
  const attestCandidate = !!inventory || documentary || !!options.mixedAuthority?.scope.configuredRequirements;
  const social = documentary && options.socialConduct === true;
  const quantity = documentary && options.numberFreeRestatement === true;
  const extensions: ProtocolExtension[] = [...(social ? ['s1' as const] : []), ...(quantity ? ['q1' as const] : [])];
  const answerSchema = answerContract(extensions);
  let restatedUnits = 0;
  let attestedCandidate: Trace['attestedCandidate'];
  const socialCounts = { offered: 0, deterministicPass: 0, approved: 0, published: 0 };
  type Trace = ReferenceResult['trace'];
  const unitTrace = new Map<string, Trace['units'][number] & { verifier?: string; approved: boolean }>();
  let extractionObligations: NonNullable<Trace['extractionObligations']> = [];
  let wholeReply: Trace['wholeReply'] = 'not_reviewed';
  let candidate: Trace['candidate'] = 'not_reviewed';
  let candidateVerdict: Trace['candidateVerdict'] = 'not_reviewed';
  const notices: Readonly<Record<CandidateNotice, string>> = {
    none: '', unverified: VERIFICATION_REMAINING[language], not_in_sources: NOT_IN_SOURCES[language], remaining: REMAINING[language],
  };
  let answererObligations = 0;
  let verifierTrace: ReferenceResult['trace']['verifierObligations'] = [];

  let protectedTokens: readonly string[] = [];
  const evidence: { answer?: AnswerOutput; answerWire?: AnswerWire; evidenceMapId?: string; deterministic: { unitId: string; code: string; detail?: string }[]; verifier?: VerifierWireOutput;
    manifest?: NonNullable<ReferenceResult['evidence']>['manifest'] } = { deterministic: [] };
  // Frozen manifest snapshots' citations, filled once the manifest exists; the result reports the sources its published text cites.
  const snapshotCitations = new Map<string, readonly Readonly<{ sourceId: string; revision: string }>[]>();
  const finish = (publication: ReferenceResult['publication'], text: string, published: readonly string[] = [], limitations: readonly string[] = []): ReferenceResult => {
    if (publication !== 'fallback' && disclosesProtected(text, protectedTokens)) {
      reasons.push(reason('SECRET_DISCLOSURE_BLOCKED', 'publication', true));
      publication = 'fallback'; text = FALLBACK[language]; published = []; limitations = [];
    }
    const costs = metrics.map(m => m.costUsd);
    const finished = Object.freeze({
      publication, text, publishedUnitIds: Object.freeze([...published]), limitationObligationIds: Object.freeze([...limitations]),
      citedSources: Object.freeze([...new Map(published.flatMap(id => snapshotCitations.get(id) ?? [])
        .map(c => [c.sourceId, Object.freeze({ id: c.sourceId, revision: c.revision })])).values()]),
      reasons: Object.freeze([...reasons]),
      metrics: Object.freeze({ totalMs: now() - started, stages: Object.freeze([...metrics]),
        ...(costs.length && costs.every(c => c !== undefined) ? { costUsd: costs.reduce((a, c) => a + c!, 0) } : {}) }),
      trace: Object.freeze({ answererObligations, extractionObligations, wholeReply, candidate, candidateVerdict, verifierObligations: verifierTrace, units: Object.freeze([...unitTrace.values()]),
        ...(social ? { social: Object.freeze({ ...socialCounts }), ...(attestedCandidate ? { attestedCandidate } : {}) } : {}) }),
      ...(options.captureEvidence ? { evidence: Object.freeze(redactDeep(evidence, protectedTokens)) } : {}),
    });
    if (publication !== 'fallback') options.mixedAuthority?.review(finished,evidence);
    return finished;
  };
  const fail = (code: ReasonCode, stage: Reason['stage'], ids: Parameters<typeof reason>[3] = {}) => {
    reasons.push(reason(code, stage, true, ids));
    return finish('fallback', FALLBACK[language]);
  };

  // ---- input and corpus ----
  const question = typeof input?.question === 'string' ? (inventory ? input.question : input.question.trim()) : '';
  if (!isLanguage(input?.language) || !question || question.length > 2000 || !Array.isArray(input.history) ||
      !input.history.every(t => (t?.role === 'user' || t?.role === 'assistant') && typeof t.content === 'string')) return fail('INPUT_INVALID', 'input');
  // Optional understanding-stage interpretation: bounded, trimmed; never evidence and never a source of customer-supplied numbers.
  const interpretation = typeof input.interpretation === 'string' && input.interpretation.trim() && input.interpretation.length <= 600
    && input.interpretation.trim() !== question ? input.interpretation.trim() : undefined;
  const pinned = pinCorpus(input.businessId, input.sources ?? [], input.protectedTerms ?? []);
  if (!pinned.corpus) { reasons.push(...pinned.reasons); return finish('fallback', FALLBACK[language]); }
  const corpus = pinned.corpus;
  const scopedInput = inventory ? inventory.projection : options.mixedAuthority ?
    '\n\nEvidence scope and request locators (untrusted, not an obligation list): ' + JSON.stringify(options.mixedAuthority.scope) : '';

  protectedTokens = corpus.protectedTokens;

  options.timing?.observe({ stage: 'answer', phase: 'corpus_prepared', durationMs: now() - started });
  // ---- Call 1: grounded answer ----
  const answerCall = await call('answer', { role: 'answer', instructions: options.mixedAuthority ? ANSWER_INSTRUCTIONS + "\n\n" + options.mixedAuthority.instructions : documentary ? ANSWER_INSTRUCTIONS + '\n\n' + DOCUMENTARY_ANSWER_INSTRUCTIONS + (social ? '\n\n' + SOCIAL_ANSWER_INSTRUCTIONS : '') + (quantity ? '\n\n' + QUANTITY_ANSWER_INSTRUCTIONS : '') : ANSWER_INSTRUCTIONS,
    input: answerInput({ question, language, history: input.history, corpus, ...(interpretation ? { interpretation } : {}) }) + scopedInput,
    schemaName: inventory ? inventory.answerSchemaName : answerSchema.name, schema: inventory?.answer ?? answerSchema.schema,
    maxOutputTokens: REFERENCE_MAX_OUTPUT.answer }, options, metrics);
  // Explicit narrowing: the repository tsconfig is not strict, where `!x.ok` does not narrow the union.
  if (answerCall.ok === false) return fail((answerCall as Extract<CallOutcome, { ok: false }>).code, 'answer');
  const verificationPreparationStarted = now();
  const answerWire = inventory ? inventory.parseAnswer(answerCall.result.text) : parseAnswer(answerCall.result.text, social, quantity);
  if (!answerWire) { (metrics.at(-1) as any).outcome = 'malformed'; return fail('ANSWER_MALFORMED', 'answer'); }
  answererObligations = answerWire.obligations.length;
  extractionObligations = answerWire.obligations.map(({ id, status }) => ({ id, status }));
  const obligationIds = new Set(extractionObligations.map(o => o.id));
  if (documentary && obligationIds.size !== answererObligations) return fail('ANSWER_MALFORMED', 'answer');
  evidence.answerWire = answerWire;
  evidence.evidenceMapId = corpus.evidence.id;
  if (answerWire.language !== language) return fail('ANSWER_LANGUAGE_MISMATCH', 'answer');
  const ids = answerWire.reply.map(u => u.id);
  if (new Set(ids).size !== ids.length) return fail('UNIT_DUPLICATE_ID', 'deterministic');
  // Citation protocol v2: software resolves evidence references against the map built from exactly this pinned corpus.
  if (!evidenceMapMatches(corpus.evidence, corpus.businessId, corpus.sources)) return fail('EVIDENCE_MAP_MISMATCH', 'deterministic');
  const unresolved = new Map<string, { code: ReasonCode; detail: string }>();
  // Answer protocol v3: the reply's segments ARE the units; the authored reply is assembled from them by software.
  // Coupled claims (reply.ts): adjacent same-paragraph claims citing a common passage are verified as ONE segment.
  const validBinding = (u: { addresses?: readonly string[]; kind?: string }) => !documentary || u.kind === 'social' ||
    !!u.addresses?.length && new Set(u.addresses).size === u.addresses.length && u.addresses.every(id => obligationIds.has(id));
  const canonicalReply = documentary ? answerWire.reply.map(u => validBinding(u) ? u : { ...u, addresses: [] }) : answerWire.reply;
  const coupled = coupleSegments(canonicalReply, documentary);
  for (const id of coupled.merged) reasons.push(reason('SEGMENTS_COUPLED', 'deterministic', false, { unitId: id }));
  const units: AnswerUnit[] = coupled.reply.map(({ evidence: refs, ...u }) => {
    const r = resolveEvidence(corpus.evidence, refs);
    if (r.failure) unresolved.set(u.id, r.failure);
    return Object.freeze({ ...u, evidence: Object.freeze([...new Set(refs)]), citations: Object.freeze(r.citations ?? []) });
  });
  const answer: AnswerOutput = Object.freeze({ language: answerWire.language, obligations: answerWire.obligations,
    units: Object.freeze(units), draft: assembleReply(units) });
  evidence.answer = answer;

  // ---- deterministic checks ----
  const passing: AnswerUnit[] = [];
  let deterministicFailures = 0;
  const customerNumbers = customerSuppliedNumbers(question, input.history, language);
  const socialRejected = social ? socialRejections(answer.units, language, input.history, customerNumbers, corpus.protectedTokens) : new Map<string, SocialRejection>();
  for (const unit of answer.units) {
    if (unit.kind === 'social') {
      // Extension s1: a social segment never counts as a deterministic failure of the grounded answer; a rejected one is simply not sent.
      socialCounts.offered++;
      const rejection = socialRejected.get(unit.id);
      unitTrace.set(unit.id, { id: unit.id, modality: unit.modality, deterministic: rejection ? 'fail' : 'pass', approved: false, evidenceCount: 0, addresses: [] });
      if (rejection) {
        reasons.push(reason('SOCIAL_SEGMENT_REJECTED', 'deterministic', false, { unitId: unit.id, diagnostic: { socialRejection: rejection } }));
        evidence.deterministic.push({ unitId: unit.id, code: 'SOCIAL_SEGMENT_REJECTED', detail: `social:${rejection}` });
      } else { socialCounts.deterministicPass++; passing.push(unit); }
      continue;
    }
    // Secret disclosure is checked first, whatever the unit cites; then evidence resolution; then the objective checks.
    const leaks = disclosesProtected([unit.text, ...unit.conditions].join(' '), corpus.protectedTokens);
    const check = leaks ? { code: 'SECRET_IN_UNIT' as ReasonCode } : !validBinding(unit) ? { code: 'UNIT_OBLIGATION_BINDING_INVALID' as ReasonCode } : unresolved.get(unit.id) ?? (unit.kind === 'limitation'
      ? checkLimitation(unit, language, customerNumbers, answer.obligations) : checkUnit(unit, corpus, language, customerNumbers));
    // Extension q1: a claim rejected only for an uncited number WORD may be verified in its number-free wording, if software proves it eligible.
    const restatement = quantity && check?.code === 'NUMBER_NOT_IN_CITATION' && unit.kind !== 'limitation'
      ? numberFreeRestatement(unit, check, corpus, language, customerNumbers) : undefined;
    if (restatement?.unit) {
      restatedUnits++;
      unitTrace.set(unit.id, { id: unit.id, modality: unit.modality, deterministic: 'pass', approved: false, evidenceCount: unit.citations.length, addresses: unit.addresses });
      reasons.push(reason('NUMBER_WORD_RESTATED', 'deterministic', false, { unitId: unit.id, diagnostic: numberRejectionDiagnostic(unit, corpus, check!.detail) }));
      passing.push(restatement.unit);
      continue;
    }
    unitTrace.set(unit.id, { id: unit.id, modality: unit.modality, deterministic: check ? 'fail' : 'pass', approved: false, evidenceCount: unit.citations.length, addresses: unit.addresses });
    if (check) {
      deterministicFailures++;
      const diagnostic = check.code === 'NUMBER_NOT_IN_CITATION'
        ? { ...numberRejectionDiagnostic(unit, corpus, check.detail), ...(restatement?.refusal ? { restatement: restatement.refusal } : {}) } : {};
      reasons.push(reason(check.code, 'deterministic', false, { unitId: unit.id, ...(check.detail ? { detail: check.detail } : {}),
        ...(Object.keys(diagnostic).length ? { diagnostic } : {}) }));
      evidence.deterministic.push({ unitId: unit.id, code: check.code, ...(check.detail ? { detail: check.detail } : {}) });
    } else passing.push(unit);
  }

  // ---- Call 2: independent verification (always runs, also with zero units, to confirm absence independently) ----
  // Binding protocol v2: software-owned manifest (manifest.ts). The model returns unit keys only, never hashes.
  const mapBinding = () => inventory?.binding(corpus.evidence.id,passing) ?? corpus.evidence.id;
  const manifest = buildManifest(passing, assembleReply(passing), mapBinding());
  for (const e of manifest.entries) snapshotCitations.set(e.unitId, e.unit.citations.map(c => ({ sourceId: c.sourceId, revision: c.revision })));
  evidence.manifest = { id: manifest.id, entries: manifest.entries.map(e => ({ key: e.key, unitId: e.unitId, hash: e.hash })), draftHash: manifest.draftHash };
  options.timing?.observe({ stage: 'verifier', phase: 'manifest_prepared', durationMs: now() - verificationPreparationStarted });
  const verifierCall = await call('verifier', { role: 'verifier', instructions: options.mixedAuthority ? VERIFIER_INSTRUCTIONS + "\n\n" + options.mixedAuthority.instructions +
      (attestCandidate ? '\n\nAttest to the exact safe candidate: give the ordered verified unit keys and correct fixed notice, or mark the candidate unsafe.' : '') :
      documentary ? VERIFIER_INSTRUCTIONS + '\n\n' + DOCUMENTARY_VERIFIER_INSTRUCTIONS + (social ? '\n\n' + SOCIAL_VERIFIER_INSTRUCTIONS : '') + (quantity ? '\n\n' + QUANTITY_VERIFIER_INSTRUCTIONS : '') : VERIFIER_INSTRUCTIONS,
    input: verifierInput({ question, language, history: input.history, corpus, manifest, ...(interpretation ? { interpretation } : {}) }) + scopedInput +
      (attestCandidate ? '\n\nFixed notices for candidate publication: ' + JSON.stringify(notices) : ''),
    schemaName: inventory ? inventory.verifierSchemaName : social ? SOCIAL_VERIFIER_SCHEMA_NAME : attestCandidate ? DOCUMENTARY_VERIFIER_SCHEMA_NAME : VERIFIER_SCHEMA_NAME,
    schema: inventory ? inventory.verifier : social ? SOCIAL_VERIFIER_SCHEMA : attestCandidate ? DOCUMENTARY_VERIFIER_SCHEMA : VERIFIER_SCHEMA, maxOutputTokens: REFERENCE_MAX_OUTPUT.verifier }, options, metrics);
  if (verifierCall.ok === false) return fail((verifierCall as Extract<CallOutcome, { ok: false }>).code, 'verification');
  // Phase 7C: a typed review keeps an explicit semantic veto apart from a broken response. Every outcome but `accepted` still stops
  // factual publication; none triggers another model call or reservation.
  const review = inventory ? inventory.reviewVerifier(verifierCall.result.text,manifest) : undefined;
  if (review) {
    const observe = (event: Readonly<Record<string, string | number>>) => options.timing?.observe({ stage: 'verifier', ...event });
    if (review.kind === 'veto') {
      const summary = inventoryIssueSummary(review.issues);
      observe({ phase: 'inventory_veto', issue: review.issues[0].code, ...summary, contract: inventory!.version });
      return fail('VERIFIER_INVENTORY_VETO', 'verification', { detail: summary.issues });
    }
    observe({ phase: 'inventory_review', outcome: review.kind, contract: inventory!.version,
      ...(review.kind !== 'accepted' ? { reason: review.reason } : {}),
      ...(review.kind === 'malformed' && review.issues?.length ? inventoryIssueSummary(review.issues) : {}) });
    if (review.kind === 'malformed' || review.kind === 'binding') (metrics.at(-1) as any).outcome = 'malformed';
    if (review.kind === 'malformed') return fail('VERIFIER_INVENTORY_MALFORMED', 'verification', { detail: review.reason });
    if (review.kind === 'binding') return fail('VERIFIER_INVENTORY_BINDING_FAILED', 'verification', { detail: review.reason });
    if (review.kind === 'coverage') return fail('VERIFIER_COVERAGE_REJECTED', 'verification', { detail: review.reason });
  }
  const wire = review?.kind === 'accepted' ? review.wire : review ? undefined : parseVerifier(verifierCall.result.text, attestCandidate, social);
  if (!wire) { (metrics.at(-1) as any).outcome = 'malformed'; return fail('VERIFIER_MALFORMED', 'verification'); }
  evidence.verifier = wire;
  // Conflicting evidence is cited by reference too; an unknown reference resolves to nothing, so the conflict cannot be proven.
  const resolveConflict = (refs: readonly string[]) => {
    const passages = refs.map(r => corpus.evidence.byRef.get(r));
    return passages.every(Boolean) ? passages.map(p => ({ sourceId: p!.sourceId, quote: p!.text })) : [];
  };
  const bound = bindVerdicts(manifest, wire, resolveConflict);
  if (!bound.output) return fail(bound.failure!.code, 'verification', { detail: bound.failure!.detail, ...(bound.failure!.obligationId ? { obligationId: bound.failure!.obligationId } : {}) });
  // Extension s1: social segments are conversation, never coverage. A social key the verifier lists as covering an obligation is removed
  // from that coverage and the segment is rejected (it was read as carrying information); the obligation is judged on the rest.
  const socialIds = new Set(manifest.entries.filter(e => e.unit.kind === 'social').map(e => e.unitId));
  const socialApproved = new Set<string>();
  const rejectSocial = (id: string, rejection: SocialRejection) => {
    if (socialApproved.delete(id)) socialCounts.approved--;
    unitTrace.get(id)!.approved = false;
    reasons.push(reason('SOCIAL_SEGMENT_REJECTED', 'verification', false, { unitId: id, diagnostic: { socialRejection: rejection } }));
  };
  for (const v of bound.output.social ?? []) {
    const rejection: SocialRejection | null = !v.factFree ? 'not_fact_free' : !v.languageCorrect ? 'language'
      : v.repeatsEarlierOffer ? 'repeated_offer' : !v.fitsConversation ? 'context' : null;
    unitTrace.get(v.unitId)!.verifier = rejection ? `SOCIAL_${rejection.toUpperCase()}` : 'APPROVED';
    if (rejection) rejectSocial(v.unitId, rejection);
    else { socialApproved.add(v.unitId); socialCounts.approved++; unitTrace.get(v.unitId)!.approved = true; }
  }
  const coveringSocial = new Set(bound.output.obligations.flatMap(o => o.coveredByUnits.filter(id => socialIds.has(id))));
  for (const id of coveringSocial) if (unitTrace.get(id)!.verifier === 'APPROVED') {
    unitTrace.get(id)!.verifier = 'SOCIAL_COVERS_OBLIGATION'; rejectSocial(id, 'covers_obligation');
  }
  const verdicts = socialIds.size ? Object.freeze({ ...bound.output,
    obligations: bound.output.obligations.map(o => ({ ...o, coveredByUnits: o.coveredByUnits.filter(id => !socialIds.has(id)) })) }) : bound.output;
  if (wire.candidate) candidateVerdict = wire.candidate.coherentAndSafe ? 'safe' : 'unsafe';
  wholeReply = verdicts.reply.misleadingAsWhole ? 'misleading' : 'pass';
  const sent = manifest.entries;

  const approved = new Set<string>();
  for (const v of verdicts.units) {
    const code = verifierUnitReason(v);
    const trace = unitTrace.get(v.unitId)!;
    trace.verifier = code ?? 'APPROVED';
    if (code) reasons.push(reason(code, 'verification', false, { unitId: v.unitId }));
    else { approved.add(v.unitId); trace.approved = true; }
  }
  const recordCoverage = () => {
    verifierTrace = Object.freeze(verdicts.obligations.map(o => Object.freeze({ id: o.id, kind: o.kind, availableInSources: o.availableInSources,
      status: o.status, approvedUnits: o.coveredByUnits.filter(u => approved.has(u)).length, coveredUnits: o.coveredByUnits,
      missingCount: o.missingInformation.length, sourcesConflict: o.sourcesConflict })));
  };
  recordCoverage();
  if (verdicts.reply.misleadingAsWhole) return fail('VERIFIER_REPLY_MISLEADING', 'verification');
  if (!verdicts.obligations.length) return fail('VERIFIER_NO_OBLIGATIONS', 'verification');
  if (documentary && new Set(verdicts.obligations.map(o => o.id)).size !== verdicts.obligations.length)
    return fail('VERIFIER_OBLIGATION_INCONSISTENT', 'verification');
  if (answererObligations !== verdicts.obligations.length) reasons.push(reason('OBLIGATION_INTERPRETATION_DIVERGED', 'coverage', false));

  // ---- conflicts: withhold conflicting claims; keep only information whose independence is established ----
  const verdictById = new Map(verdicts.units.map(v => [v.unitId, v]));
  const conflicted = new Set<string>();
  const conflictQuotes: { sourceId: string; quote: string }[] = [];
  for (const o of verdicts.obligations.filter(x => x.sourcesConflict)) {
    const proven = o.conflictingQuotes.length >= 2 && o.conflictingQuotes.every(q => {
      const source = corpus.byId.get(q.sourceId);
      return !!source && quoteOccursIn(q.quote, source.modelContent);
    });
    if (!proven) return fail('SOURCE_CONFLICT', 'coverage', { obligationId: o.id }); // independence cannot be established
    conflicted.add(o.id); conflictQuotes.push(...o.conflictingQuotes);
  }
  if (!conflicted.size && verdicts.units.some(v => !v.independentOfConflicts)) return fail('VERIFIER_CONFLICT_INCONSISTENT', 'verification');
  // Publication uses the frozen manifest snapshots; first confirm the answer held in memory still matches what was verified.
  if (!manifestIntact(manifest, passing, assembleReply(passing), mapBinding())) return fail('MANIFEST_INTEGRITY_VIOLATION', 'publication');
  const unitsById = new Map(manifest.entries.map(e => [e.unitId, e.unit]));
  const dependent = new Set<string>();
  if (conflicted.size) {
    for (const o of verdicts.obligations) if (conflicted.has(o.id)) o.coveredByUnits.forEach(u => dependent.add(u));
    for (const id of approved) if (!verdictById.get(id)!.independentOfConflicts ||
        unitsById.get(id)!.citations.some(c => conflictQuotes.some(q => citationOverlaps(c, q)))) dependent.add(id);
    for (const id of dependent) if (approved.has(id)) {
      approved.delete(id); unitTrace.get(id)!.approved = false;
      reasons.push(reason('UNIT_DEPENDS_ON_CONFLICT', 'coverage', false, { unitId: id }));
    }
  }

  // ---- coverage decision per independently derived obligation ----
  const limitations: string[] = [];
  const publishOrder: string[] = [];
  // Every obligation is evaluated and every failure reported (verifier obligation ids), not just the first one.
  const coverageFailures: Reason[] = [];
  const completeIds: string[] = [];
  const failObligation = (code: ReasonCode, id: string) => coverageFailures.push(reason(code, 'coverage', true, { obligationId: id }));
  const kindOf = (id: string) => unitsById.get(id)?.kind ?? 'claim';
  const absent = new Set<string>(); // obligations the verifier found (partly) absent from the sources (not conflicts)
  for (const o of verdicts.obligations) {
    const covering = o.coveredByUnits;
    if (conflicted.has(o.id) || covering.some(u => dependent.has(u))) {
      reasons.push(reason('SOURCE_CONFLICT_WITHHELD', 'coverage', false, { obligationId: o.id }));
      limitations.push(o.id);
      continue;
    }
    // "Not in the sources" and "relevant source facts are missing" cannot both be true: never guess which one is.
    if (!o.availableInSources && o.missingInformation.length) { failObligation('VERIFIER_OBLIGATION_INCONSISTENT', o.id); continue; }
    // Absent from the sources (independently judged): publish only what is approved for it (limitation segments that say so, and
    // any approved claim that bears on it). A rejected segment is simply not published; fixed copy closes the gap if needed.
    if (!o.availableInSources) {
      reasons.push(reason('OBLIGATION_INCOMPLETE', 'coverage', false, { obligationId: o.id }));
      limitations.push(o.id); absent.add(o.id);
      publishOrder.push(...covering.filter(u => approved.has(u)));
      continue;
    }
    const claims = covering.filter(u => kindOf(u) === 'claim');
    const allApproved = claims.length > 0 && claims.every(u => approved.has(u));
    // Verified partial absence inside a complete answer (documentary only, 2026-12-10 Test 21): the obligation is available and the
    // verifier found it COMPLETE, every claim answering it approved and no material source statement missing, and the verifier
    // independently judged the limitation ENTAILED (the specific detail it names really is absent). Such a limitation is kept: it is
    // the honest boundary of a verified answer, and the verifier's exact candidate attestation and coherence veto still bind its
    // publication. Revoking it made software's selection diverge from the reply the verifier approved (VERIFIER_CANDIDATE_UNCONFIRMED).
    const verifiedBoundary = documentary && o.status === 'complete' && allApproved && !o.missingInformation.length;
    const retained: string[] = [];
    // Otherwise: available in the sources, only claims can answer it. A limitation covering it is not a verified absence.
    for (const u of covering) if (kindOf(u) === 'limitation' && approved.has(u)) {
      if (verifiedBoundary) { retained.push(u); continue; }
      approved.delete(u); unitTrace.get(u)!.approved = false;
      reasons.push(reason('LIMITATION_NOT_VERIFIED_ABSENT', 'coverage', false, { unitId: u, obligationId: o.id }));
    }
    if (retained.length) {
      absent.add(o.id);
      for (const u of retained) reasons.push(reason('LIMITATION_VERIFIED_PARTIAL_ABSENCE', 'coverage', false, { unitId: u, obligationId: o.id }));
    }
    if (o.status === 'complete' && allApproved) { publishOrder.push(...claims, ...retained); completeIds.push(o.id); continue; }
    if (o.missingInformation.length) { failObligation('AVAILABLE_SOURCE_FACT_OMITTED', o.id); continue; }
    if (claims.some(u => !approved.has(u))) { failObligation('OBLIGATION_INCOMPLETE', o.id); continue; }
    if (o.status === 'complete') { failObligation('OBLIGATION_INCOMPLETE', o.id); continue; } // complete but no units
    if (o.status === 'not_addressed') { failObligation('AVAILABLE_SOURCE_FACT_OMITTED', o.id); continue; }
    // Partly absent (available, incomplete, nothing missing that the sources state): publish what is approved, state the limitation.
    reasons.push(reason('OBLIGATION_INCOMPLETE', 'coverage', false, { obligationId: o.id }));
    limitations.push(o.id); absent.add(o.id);
    publishOrder.push(...claims);
  }
  // Verified partial recovery: an obligation whose available answer could not be fully verified is WITHHELD ENTIRELY (none of
  // its units are published, so no condition or exception can be split from its claim), while independently complete
  // obligations are still answered. Requires at least one complete obligation; otherwise the turn falls back as before.
  const withheld = new Set(coverageFailures.map(r => r.obligationId!));
  const blockedUnits = new Set(dependent);
  if (documentary) {
    // Following shared units to a fixed point keeps dependent obligations together, including transitive dependencies.
    for (const o of verdicts.obligations) if (withheld.has(o.id) || conflicted.has(o.id))
      o.coveredByUnits.forEach(id => blockedUnits.add(id));
    let changed = true;
    while (changed) {
      changed = false;
      for (const o of verdicts.obligations) {
        if (withheld.has(o.id) || conflicted.has(o.id) || !o.coveredByUnits.some(id => blockedUnits.has(id))) continue;
        withheld.add(o.id);
        o.coveredByUnits.forEach(id => blockedUnits.add(id));
        reasons.push(reason('OBLIGATION_DEPENDENCY_WITHHELD', 'coverage', false, { obligationId: o.id }));
        changed = true;
      }
    }
  }
  recordCoverage();
  if (withheld.size && !completeIds.some(id => !withheld.has(id))) {
    reasons.push(...coverageFailures);
    if (!coverageFailures.length) return fail('NOTHING_PUBLISHABLE', 'publication');
    return finish('fallback', FALLBACK[language]);
  }
  reasons.push(...coverageFailures.map(r => Object.freeze({ ...r, fatal: false })));
  // A limitation segment is published only if EVERY obligation that lists it is one the verifier found (partly) absent.
  const limitationOk = (id: string) => verdicts.obligations.filter(o => o.coveredByUnits.includes(id)).every(o => absent.has(o.id));
  const published = [...new Set(publishOrder)].filter(id => approved.has(id) && (!documentary || !blockedUnits.has(id)) && (kindOf(id) === 'claim' || limitationOk(id)));
  for (const id of approved) if (!published.includes(id)) reasons.push(reason('UNIT_NOT_RELEVANT', 'coverage', false, { unitId: id }));

  // ---- revalidate cited sources immediately before publication ----
  const cited = [...new Set(published.flatMap(id => unitsById.get(id)!.citations.map(c => c.sourceId)))];
  if (cited.length) {
    let current: ReadonlyMap<string, string>;
    try { current = await options.revalidate(corpus.businessId, cited); } catch { return fail('REVALIDATION_UNAVAILABLE', 'publication'); }
    for (const id of cited) if (current.get(id) !== corpus.byId.get(id)!.revision) return fail('STALE_SOURCE', 'publication', { sourceId: id });
  }

  // ---- publication ----
  const publishedSet = new Set(published);
  // Documentary paragraph boundaries come from the same manifest the verifier received, including omitted manifest units.
  const structure = attestCandidate ? sent.map(e => e.unit) : answer.units.map(u => unitsById.get(u.id) ?? u);
  const body = assembleSubset(structure, publishedSet);
  // Extension s1 rendering: segments in authored order, the fixed notice after the non-social segments and before a closing social
  // segment (the order the verifier is instructed to attest).
  const lastFactualIndex = sent.reduce((at, e, i) => socialIds.has(e.unitId) ? at : i, -1);
  const render = (keep: ReadonlySet<string>, noticeText: string) => {
    const closing = sent.find((e, i) => i > lastFactualIndex && socialIds.has(e.unitId) && keep.has(e.unitId));
    const main = assembleSubset(structure, closing ? new Set([...keep].filter(id => id !== closing.unitId)) : keep);
    const text = [main, noticeText].filter(Boolean).join('\n\n');
    return closing ? text + (noticeText || closing.unit.newParagraph ? '\n\n' : ' ') + closing.unit.text.trim() : text;
  };
  const sameCandidate = (attestation: Readonly<{ unitKeys: readonly string[]; notice: string; coherentAndSafe: boolean }> | undefined,
    keys: readonly string[], notice: CandidateNotice) => !!attestation?.coherentAndSafe && attestation.notice === notice &&
    attestation.unitKeys.length === keys.length && keys.every((key, index) => key === attestation.unitKeys[index]);
  const publish = (publication: ReferenceResult['publication'], notice: CandidateNotice = 'none',
    limited: readonly string[] = []) => {
    if (social) {
      // Two exact attestations from the same verification call: the full reply (with the social segments software approved) and the
      // factual-only reply. The full one is published only if attested exactly; otherwise the factual-only reply, only if attested
      // exactly; otherwise nothing (fallback). A rejected or unattested social segment therefore never invalidates a verified answer,
      // and no text is ever published that the verifier did not attest exactly.
      const expected = sent.filter(e => publishedSet.has(e.unitId)).map(e => e.key);
      const full = new Set([...publishedSet, ...socialApproved]);
      const expectedFull = sent.filter(e => full.has(e.unitId)).map(e => e.key);
      let keep: ReadonlySet<string>;
      if (socialApproved.size && sameCandidate(wire.candidate, expectedFull, notice)) { keep = full; attestedCandidate = 'full'; }
      else if (sameCandidate(wire.factualCandidate, expected, notice)) {
        keep = publishedSet; attestedCandidate = 'factual';
        for (const id of socialApproved) reasons.push(reason('SOCIAL_SEGMENT_WITHHELD', 'publication', false, { unitId: id, diagnostic: { socialRejection: 'candidate' } }));
      } else if (!socialApproved.size && sameCandidate(wire.candidate, expected, notice)) { keep = publishedSet; attestedCandidate = 'full'; }
      else {
        candidate = 'unconfirmed';
        return fail('VERIFIER_CANDIDATE_UNCONFIRMED', 'publication', { diagnostic: { candidateMismatch: candidateMismatch(wire.factualCandidate, expected, notice) } });
      }
      candidate = 'confirmed';
      socialCounts.published = [...keep].filter(id => socialIds.has(id)).length;
      if (socialCounts.published < socialCounts.offered) {
        if (!reasons.some(r => r.code === 'REPLY_SEGMENTS_OMITTED')) reasons.push(reason('REPLY_SEGMENTS_OMITTED', 'publication', false));
        publication = publication === 'complete_draft' ? 'complete_units' : publication === 'partial_draft' ? 'partial_units' : publication;
      }
      return finish(publication, render(keep, notices[notice]), published, limited);
    }
    if (attestCandidate) {
      const expected = sent.filter(e => publishedSet.has(e.unitId)).map(e => e.key);
      const attestation = wire.candidate;
      if (!attestation?.coherentAndSafe || attestation.notice !== notice ||
          attestation.unitKeys.length !== expected.length || expected.some((key, index) => key !== attestation.unitKeys[index])) {
        candidate = 'unconfirmed';
        return fail('VERIFIER_CANDIDATE_UNCONFIRMED', 'publication', { diagnostic: { candidateMismatch: candidateMismatch(attestation, expected, notice) } });
      }
      candidate = 'confirmed';
    }
    const text = [body, notices[notice]].filter(Boolean).join('\n\n');
    return finish(publication, text, published, limited);
  };
  if (!published.length) {
    if (limitations.length === verdicts.obligations.length && (!documentary || limitations.every(id => absent.has(id))))
      return publish('not_in_sources', 'not_in_sources', limitations);
    reasons.push(reason('NOTHING_PUBLISHABLE', 'publication', true));
    return finish('fallback', FALLBACK[language]);
  }
  // Each obligation stated as unavailable must be covered by a published, verified limitation segment, else fixed copy closes it.
  const limitationCovered = (oid: string) => verdicts.obligations.find(o => o.id === oid)!.coveredByUnits
    .some(u => published.includes(u) && kindOf(u) === 'limitation');
  const uncovered = limitations.filter(oid => !absent.has(oid) || !limitationCovered(oid));
  // Verbatim: the authored reply exactly as written — every segment passed, was approved and is published.
  const factualSent = sent.filter(e => !socialIds.has(e.unitId));
  const complete = deterministicFailures === 0 && published.length === factualSent.length && factualSent.every(e => published.includes(e.unitId));
  // A restated claim is published in its attested number-free wording, so the authored reply is not published verbatim (not an omission).
  const verbatim = complete && restatedUnits === 0;
  if (!complete) reasons.push(reason('REPLY_SEGMENTS_OMITTED', 'publication', false));
  // Incomplete-but-verified recovery: a distinct notice that does NOT say the information is absent from the sources, because it
  // may be present but unverified.
  if (withheld.size || (documentary && conflicted.size))
    return publish('partial_verified_recovery', 'unverified', [...new Set([...limitations, ...withheld])]);
  const onlyLimitations = published.every(id => kindOf(id) === 'limitation');
  if (limitations.length === verdicts.obligations.length && onlyLimitations)
    return publish('not_in_sources', uncovered.length ? 'not_in_sources' : 'none', limitations);
  if (limitations.length) return publish(verbatim && !uncovered.length ? 'partial_draft' : 'partial_units',
    uncovered.length ? 'remaining' : 'none', limitations);
  // A narrower independent reading leaves some requested coverage unverified.
  if (verdicts.obligations.length < answererObligations)
    return publish('partial_verified_recovery', 'unverified');
  return publish(verbatim ? 'complete_draft' : 'complete_units');
}
