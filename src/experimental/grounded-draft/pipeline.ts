/**
 * EXPERIMENTAL (S1) — Grounded Draft + Claim Audit, end to end, against an INJECTED provider. No network, database, environment or money
 * access here: production financial reservation, worker fencing, Smart Waiting, finalization and delivery stay with the existing
 * KnowledgeRunner and are not modelled (a Stage S3 adapter would wrap each stage in the existing moneyBoundProvider unchanged).
 *
 *   pack → COMPOSE → parse → gate → AUDIT (independent) → coverage/consistency review → need-level decision
 *        → [optional, default OFF: one REPAIR compose → gate → FRESH audit → decision; the better independently verified result wins]
 *        → final guard → revalidate sources and catalog → result
 */
import { createHash } from 'node:crypto';
import { hasServiceName } from '../../ai/source-aware-service-proposal';
import { groundedNumbers, normalizeText } from '../knowledge-reference/text-checks';
import { calculationText, configuredFactText, COPY } from './localization';
import { disclosesProtected } from '../knowledge-reference/secrets';
import { AUDIT_SCHEMA, AUDIT_SCHEMA_NAME, CALCULATION_SLOT, COMPOSE_SCHEMA, COMPOSE_SCHEMA_NAME, CONFIGURED_FACT_SLOT, DOCUMENTARY_POLICY_SLOT, LIMITS, MAX_OUTPUT, parseAuditDetailed, parseComposeDetailed, parseReply } from './contracts';
import { buildPack } from './pack';
import { configuredValueStated, gateSentences } from './gate';
import { reviewAudit } from './audit';
import { decide, withoutRedundantSummaries, type Decision } from './decide';
import { AUDIT_INSTRUCTIONS, COMPOSE_INSTRUCTIONS, REPAIR_INSTRUCTIONS, auditInput, composeInput, repairInput } from './prompts';
import type { AuthorityPack, ConfiguredRow, DecisionCode, Diagnostic, GroundedInput, GroundedProvider, GroundedResult, RevalidateSources, StageRequest,
  StageTrace, Sentence, Calculation, AuditWire } from './types';
import type { GateFailure } from './gate';

export const MODEL = 'gpt-6.1-sol';
/** The exact Responses API body a transport would send (reasoning low, strict schema, no storage). Same shape as the reference path. */
export const requestBody = (r: StageRequest, model = MODEL) => ({ model, instructions: r.instructions, input: r.input, reasoning: { effort: 'low' },
  max_output_tokens: r.maxOutputTokens, text: { format: { type: 'json_schema', name: r.schemaName, schema: r.schema, strict: true } }, store: false });
export const requestBytes = (r: StageRequest) => Buffer.byteLength(JSON.stringify(requestBody(r)), 'utf8');

export type GroundedOptions = Readonly<{
  provider: GroundedProvider;
  revalidate: RevalidateSources;
  /** Current catalog revision for the tenant (host authority). Required when a configured fact is published. */
  catalogRevision: () => Promise<string>;
  /** Current READY source ids of the tenant (host authority). An absence is bound to the whole snapshot: no source added or removed. */
  currentSourceIds: () => Promise<readonly string[]>;
  /** One repair attempt after a rejected candidate. Default OFF. A paid repair needs its own reviewed reservation design (README). */
  repair?: boolean;
  /** The host ends the reply with its own question about the waiting booking; social questions in the draft are left out. */
  hostAsksToGoOn?: boolean;
  /** Catalog-only host adapter: no documentary claims or absence are publishable by its witness. */
  catalogOnly?: boolean;
  /** A host-sealed request restricts the rows eligible for projection and supplies the exact premise scope. */
  configuredFactScope?: (pack: AuthorityPack, row: ConfiguredRow) => string | null;
  /** Authenticated request inventory, when supplied. Missing audit rows can
   * only be disclosed as unverified. */
  requiredAuditNeeds?: readonly string[];
  /** Rows of the service the host resolved for this request. When the auditor calls the whole reply misleading, only these facts may still be
   * stated, in the host's own words, and every other need is disclosed as unverified. Absent: nothing is published. */
  configuredWhenMisleading?: (row: ConfiguredRow) => boolean;
  /** Optional host publication witness: can refuse, never modify, the audited reply. */
  reviewPublication?: (pack: AuthorityPack, audit: AuditWire, decision: Decision) => boolean;
}>;

type Attempt = Readonly<{ decision?: Decision; audit?: AuditWire; codes: DecisionCode[]; gate: readonly GateFailure[]; calculations: readonly Calculation[];
  sentences: readonly Sentence[]; problems: readonly Readonly<{ sentence: number; type: string; note: string }>[]; missing: readonly string[] }>;

const rank = (a: Attempt) => !a.decision ? 0 : ({ complete: 6, complete_relative_to_sources: 5, clarify: 4, not_in_sources: 4, partial: 2, fallback: 0 } as const)[a.decision.outcome] * 100 +
  a.decision.needs.filter(n => n.resolution === 'published').length;

/** What survives a reply the auditor calls misleading as a whole: complete answers that rest on single configured rows the host allows. None of
 * the rejected wording is kept (the host renders each fact), and all other needs become unverified. A doubt about the service keeps nothing. */
function configuredFactsOnly(sentences: readonly Sentence[], verified: ReadonlySet<number>, audit: AuditWire, pack: AuthorityPack,
  allowed: (row: ConfiguredRow) => boolean): Readonly<{ sentences: readonly Sentence[]; verified: ReadonlySet<number>; audit: AuditWire }> | null {
  if (audit.problems.some(problem => problem.type === 'wrong_service')) return null;
  const facts = new Map<number, string>();
  for (const sentence of sentences) {
    const row = !sentence.social && sentence.refs.length === 1 ? pack.configuredByRef.get(sentence.refs[0]) : undefined;
    if (row && allowed(row) && verified.has(sentence.index) && audit.sentenceVerdicts[sentence.index - 1] === 'O')
      facts.set(sentence.index, configuredFactText(row, pack.language));
  }
  const kept = new Set(audit.needs.filter(need => need.availability === 'available' && need.verdict === 'complete' && need.coveredBy.length > 0 &&
    need.coveredBy.every(index => facts.has(index) && need.material.includes(sentences[index - 1].refs[0]))).map(need => need.id));
  if (!kept.size) return null;
  return { verified: new Set(facts.keys()), sentences: sentences.map(sentence => ({ ...sentence, text: facts.get(sentence.index) ?? sentence.text })),
    audit: { ...audit, misleadingAsWhole: false, needs: audit.needs.map(need => kept.has(need.id) ? need :
      { ...need, availability: 'partial' as const, verdict: 'not_addressed' as const, material: [], coveredBy: [], missing: [], dependsOn: [] }) } };
}

export async function runGroundedDraft(input: GroundedInput, options: GroundedOptions): Promise<GroundedResult> {
  const stages: StageTrace[] = [];
  const diagnostics: Diagnostic[] = [];
  const built = buildPack(input, options.catalogOnly === true);
  const empty = (codes: DecisionCode[], extra: Partial<GroundedResult> = {}): GroundedResult => {
    for (const code of codes) {
      if (code === 'INPUT_REFUSED') diagnostics.push({ stage: 'input', code });
      if (code === 'NOTHING_VERIFIED' || code === 'MISLEADING_AS_WHOLE') diagnostics.push({ stage: 'decision', code });
      if (code === 'FINAL_GUARD' || code === 'STALE_SOURCE' || code === 'REVALIDATION_UNAVAILABLE' || code === 'PUBLICATION_WITNESS_REFUSED')
        diagnostics.push({ stage: 'publication', code });
    }
    return Object.freeze({ outcome: 'fallback', text: null, needs: [], diagnostics,
      gate: [], decision: codes, stages, calculations: [], pinned: [], catalogRevision: built.pack?.catalogRevision ?? '', repaired: false, ...extra });
  };
  if (!built.pack) return empty(['INPUT_REFUSED']);
  const pack = built.pack;

  const call = async (request: StageRequest): Promise<{ text?: string; extractionFailed?: boolean; code?: 'failed' | 'truncated' }> => {
    const trace = { role: request.role, requestBytes: requestBytes(request), maxOutputTokens: request.maxOutputTokens };
    try {
      const r = await options.provider(request);
      if (r.status !== 'completed') {
        diagnostics.push({ stage: request.role, code: 'truncated' });
        stages.push({ ...trace, outcome: 'truncated', outputTokens: r.usage?.outputTokens });
        return { code: 'truncated' };
      }
      stages.push({ ...trace, outcome: 'ok', outputTokens: r.usage?.outputTokens });
      return { text: r.text, extractionFailed: r.extractionFailed };
    } catch {
      diagnostics.push({ stage: request.role, code: 'failed' });
      stages.push({ ...trace, outcome: 'error' });
      return { code: 'failed' };
    }
  };

  const attempt = async (compose: StageRequest): Promise<Attempt> => {
    const none = (codes: DecisionCode[], rest: Partial<Attempt> = {}): Attempt => ({ codes, gate: [], calculations: [], sentences: [], problems: [], missing: [], ...rest });
    const c = await call(compose);
    if (c.code) return none([c.code === 'truncated' ? 'COMPOSE_TRUNCATED' : 'COMPOSE_FAILED']);
    const draft = parseComposeDetailed(c.text!);
    if (draft.ok === false) {
      diagnostics.push({ stage: compose.role, failure: c.extractionFailed ? { kind: 'extraction_failure' } : draft.failure });
      stages[stages.length - 1] = { ...stages[stages.length - 1], outcome: 'malformed' };
      return none(['COMPOSE_MALFORMED']);
    }
    const wire = draft.value;
    const parsed = parseReply(wire.reply);
    if (!parsed.sentences.length || parsed.sentences.length > LIMITS.sentences) {
      diagnostics.push({ stage: compose.role, code: 'NO_SENTENCES' });
      return none(['NO_SENTENCES']);
    }
    const check = (sentences: readonly Sentence[]) => gateSentences(sentences, wire, pack, parsed.trailing, parsed.invalidMarkers);
    let sentences = parsed.sentences;
    let gate = check(sentences);
    const projectedFacts = new Map<number, readonly string[]>();
    let renderedCalculation = false;
    const uncitedCustomerNumbers = (failures: readonly GateFailure[], scope: string) => {
      if (!failures.length || failures.some(failure => failure.code !== 'UNCITED_NUMBER')) return false;
      const customerNumbers = groundedNumbers(scope, pack.language);
      return failures.every(failure => {
        const value = Number(failure.detail?.slice('number:'.length));
        return Number.isFinite(value) && customerNumbers.has(value);
      });
    };
    if (!gate.failures.some(failure => failure.sentence === 0)) {
      const projected = sentences.map(sentence => {
        if (sentence.text.includes(DOCUMENTARY_POLICY_SLOT)) {
          // The prefix is disposable context. Only an independently auditable
          // standalone rule with the original documentary refs reaches the gate.
          const policy = sentence.text.split(DOCUMENTARY_POLICY_SLOT);
          const text = policy[1]?.trim();
          if (policy.length !== 2 || !text || !/\p{L}/u.test(text) ||
              !sentence.refs.length || !sentence.refs.every(ref => ref.startsWith('E'))) return sentence;
          projectedFacts.set(sentence.index, sentence.refs);
          return { ...sentence, text };
        }
        if (sentence.refs.length !== 1) return sentence;
        const ref = sentence.refs[0];
        if (normalizeText(sentence.text) === CALCULATION_SLOT) {
          const calculation = gate.calculations.get(ref);
          const text = calculation && calculationText(calculation, pack.language);
          if (!text) return sentence;
          renderedCalculation = true;
          return { ...sentence, text };
        }
        const failures = gate.failures.filter(failure => failure.sentence === sentence.index);
        // A documentary rule and a recap of the customer's example sometimes
        // share one marker. Keep a single source-cited clause only when its
        // sibling fails solely for echoing numbers from this turn. The audit
        // then checks that the exact retained clause answers the full need.
        if (ref.startsWith('E') && uncitedCustomerNumbers(failures, pack.question)) {
          const parts = sentence.text.split(/[,،;؛]\s+/u);
          if (parts.length !== 2 || parts.some(part => !/\p{L}/u.test(part))) return sentence;
          const candidates = parts.map(text => {
            const clause = text.trim();
            return { ...sentence, text: /[.!?؟]$/u.test(clause) ? clause : clause + '.' };
          });
          const candidateChecks = candidates.map(candidate => check([candidate]));
          const valid = candidateChecks.findIndex(result => result.failures.length === 0);
          if (valid === -1 || !uncitedCustomerNumbers(candidateChecks[1 - valid].failures, pack.question)) return sentence;
          projectedFacts.set(sentence.index, [ref]);
          return candidates[valid];
        }
        const row = pack.configuredByRef.get(ref);
        if (!row) return sentence;
        const scope = options.configuredFactScope ? options.configuredFactScope(pack, row) : pack.question;
        if (scope === null || !options.configuredFactScope && pack.configured.some(other =>
          other.ref !== row.ref && other.attribute === row.attribute &&
          normalizeText(other.serviceName).toLowerCase() === normalizeText(row.serviceName).toLowerCase())) return sentence;
        const slot = normalizeText(sentence.text) === CONFIGURED_FACT_SLOT;
        if (!slot && (!uncitedCustomerNumbers(failures, scope) ||
            !configuredValueStated(sentence.text, pack, row, true) ||
            !options.configuredFactScope && !hasServiceName(sentence.text, row.serviceName))) return sentence;
        projectedFacts.set(sentence.index, [ref]);
        return { ...sentence, text: configuredFactText(row, pack.language) };
      });
      if (projectedFacts.size || renderedCalculation) {
        sentences = projected;
        gate = check(sentences);
      }
    }
    const latestNumbers = gate.failures.some(failure => failure.code === 'UNCITED_NUMBER')
      ? groundedNumbers(pack.question, pack.language) : undefined;
    for (const { sentence, code, detail } of gate.failures) {
      if (code !== 'UNCITED_NUMBER') {
        diagnostics.push({ stage: 'gate', sentence, code });
        continue;
      }
      const value = Number(detail?.slice('number:'.length));
      const numberOrigin = !Number.isFinite(value) ? 'malformed' : latestNumbers?.has(value) ? 'latest_message' : 'unmatched';
      diagnostics.push({ stage: 'gate', sentence, code, numberOrigin });
    }
    const base = { gate: gate.failures, calculations: wire.calculations, sentences };
    const a = await call({ role: 'audit', instructions: AUDIT_INSTRUCTIONS, input: auditInput(pack, sentences, wire.calculations),
      schemaName: AUDIT_SCHEMA_NAME, schema: AUDIT_SCHEMA, maxOutputTokens: MAX_OUTPUT.audit });
    if (a.code) return none([a.code === 'truncated' ? 'AUDIT_TRUNCATED' : 'AUDIT_FAILED'], base);
    const checked = parseAuditDetailed(a.text!);
    if (checked.ok === false) {
      diagnostics.push({ stage: 'audit', failure: a.extractionFailed ? { kind: 'extraction_failure' } : checked.failure });
      stages[stages.length - 1] = { ...stages[stages.length - 1], outcome: 'malformed' };
      return none(['AUDIT_MALFORMED'], base);
    }
    const review = reviewAudit(checked.value, sentences, wire.calculations, pack);
    if (review.ok === false) {
      // review.detail consists only of a fixed subtype and, where applicable, a validated A[1-9] position.
      diagnostics.push({ stage: review.code === 'AUDIT_INCONSISTENT' ? 'consistency' : 'coverage',
        code: review.code, detail: review.detail });
      return none([review.code], base);
    }
    const required = options.requiredAuditNeeds;
    const audited = checked.value;
    const missingNeeds = (required ?? []).filter(id => !audited.needs.some(need => need.id === id));
    const audit: AuditWire = missingNeeds.length ? { ...audited,
      needs: [...audited.needs, ...missingNeeds.map(id => ({
        id, label: COPY[pack.language].rest, availability: 'partial' as const, verdict: 'not_addressed' as const,
        material: [], coveredBy: [], missing: [], dependsOn: [],
      }))],
    } : audited;
    const verified = new Set(gate.ok);
    // A projected fact is still only a candidate. Its independent audit must
    // bind the exact citation to an available customer need.
    for (const [index, refs] of projectedFacts) {
      if (!audit.needs.some(need => need.availability === 'available' && need.verdict === 'complete' &&
        need.coveredBy.includes(index) && refs.every(ref => need.material.includes(ref)))) verified.delete(index);
    }
    const judged = withoutRedundantSummaries(sentences, gate.failures, verified, audit);
    const decision = decide(sentences, verified, judged, [...wire.calculations], pack, options.hostAsksToGoOn === true);
    if (audit.misleadingAsWhole || decision.needs.some(need => need.resolution.startsWith('withheld')))
      diagnostics.push({ stage: 'audit', code: 'AUDIT_REVIEW', sentences: audit.sentenceVerdicts, calculations: audit.calculationVerdicts,
        cited: sentences.map(sentence => sentence.refs), problems: audit.problems.map(({ sentence, type }) => ({ sentence, type })),
        needs: audit.needs.map(({ id, availability, verdict, material, coveredBy, dependsOn, missing }) =>
          ({ id, availability, verdict, material, coveredBy, dependsOn, missing: missing.length })) });
    if (audit.misleadingAsWhole) {
      const facts = options.configuredWhenMisleading && configuredFactsOnly(sentences, verified, audit, pack, options.configuredWhenMisleading);
      if (facts) {
        const reduced = decide(facts.sentences, facts.verified, facts.audit, [], pack, options.hostAsksToGoOn === true);
        if (reduced.text !== null) return { decision: reduced, audit: facts.audit, codes: ['MISLEADING_AS_WHOLE'], ...base, sentences: facts.sentences,
          calculations: [], problems: audit.problems, missing: [] };
      }
    }
    const codes: DecisionCode[] = decision.misleading ? ['MISLEADING_AS_WHOLE'] : decision.outcome === 'fallback' ? ['NOTHING_VERIFIED'] : [];
    return { decision, audit: judged, codes, ...base, calculations: wire.calculations.filter(c => !gate.failures.some(f => f.code === 'CALC_INVALID' && f.detail === c.id)),
      problems: audit.problems, missing: audit.needs.flatMap(n => n.missing) };
  };

  const first = await attempt({ role: 'compose', instructions: COMPOSE_INSTRUCTIONS, input: composeInput(pack), schemaName: COMPOSE_SCHEMA_NAME,
    schema: COMPOSE_SCHEMA, maxOutputTokens: MAX_OUTPUT.compose });
  let chosen = first, repaired = false;
  const settled = first.decision && ['complete', 'complete_relative_to_sources', 'clarify', 'not_in_sources'].includes(first.decision.outcome);
  // Repair only acts on a VALID audit's findings (never on a missing, truncated or inconsistent audit, which carries no findings).
  if (options.repair && first.decision && !settled && (first.problems.length || first.missing.length || first.gate.length)) {
    const second = await attempt({ role: 'repair', instructions: REPAIR_INSTRUCTIONS, input: repairInput(pack, first.sentences, first.problems,
      [...first.missing, ...first.gate.map(g => `sentence ${g.sentence}: ${g.code}`)]),
      schemaName: COMPOSE_SCHEMA_NAME, schema: COMPOSE_SCHEMA, maxOutputTokens: MAX_OUTPUT.repair });
    if (rank(second) > rank(first)) { chosen = second; repaired = true; }
  }
  const d = chosen.decision;
  const fields = { gate: chosen.gate, repaired, needs: d?.needs ?? [] };
  if (!d || d.outcome === 'fallback' || d.text === null) return empty(chosen.codes.length ? chosen.codes : ['NOTHING_VERIFIED'], fields);

  if (options.reviewPublication && (!chosen.audit || !options.reviewPublication(pack, chosen.audit, d)))
    return empty(['PUBLICATION_WITNESS_REFUSED'], fields);

  // Final guard on the exact text: no marker, no protected information.
  if (/[⟦⟧]/u.test(d.text) || disclosesProtected(d.text, pack.corpus.protectedTokens)) return empty(['FINAL_GUARD'], fields);

  // Pins: cited sources of published sentences; an absence binds the WHOLE snapshot (any added or changed source could hold the answer).
  const cited = new Set(d.published.flatMap(x => x.refs).filter(r => r.startsWith('E')).map(r => pack.corpus.evidence.byRef.get(r)!.sourceId));
  const pinned = pack.corpus.sources.filter(s => d.requiresSnapshot || cited.has(s.id)).map(s => Object.freeze({ sourceId: s.id, revision: s.revision }));
  try {
    const current = await options.revalidate(pack.businessId, pinned.map(p => p.sourceId));
    if (pinned.some(p => current.get(p.sourceId) !== p.revision)) return empty(['STALE_SOURCE'], fields);
    if (d.requiresSnapshot) {
      const ids = new Set(await options.currentSourceIds());
      if (ids.size !== pack.corpus.sources.length || pack.corpus.sources.some(s => !ids.has(s.id))) return empty(['STALE_SOURCE'], fields);
    }
    if ((await options.catalogRevision()) !== pack.catalogRevision) return empty(['STALE_SOURCE'], fields);
  } catch {
    return empty(['REVALIDATION_UNAVAILABLE'], fields);
  }
  const publishedCalcIds = new Set(d.published.flatMap(x => x.refs).filter(r => r.startsWith('C')));
  return Object.freeze({ outcome: d.outcome, text: d.text, needs: d.needs, gate: chosen.gate, decision: chosen.codes, stages, diagnostics,
    calculations: chosen.calculations.filter(c => publishedCalcIds.has(c.id)), pinned, catalogRevision: pack.catalogRevision, repaired });
}

/** Content-free fingerprint of a result's published text (for offline comparison records). */
export const textDigest = (text: string | null) => (text === null ? null : createHash('sha256').update(text).digest('hex').slice(0, 16));
export type { AuthorityPack };
