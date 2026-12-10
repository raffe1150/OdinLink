/**
 * Reference Engine publication quality (2026-12-10 live Tests 21 and 24). Offline: the real reference executor, the exact production
 * corpus of business 3 (the fixture revisions equal the production source pins of both turns) and SCRIPTED model outputs. No provider,
 * no database, no money.
 *  - C1: a verifier-approved limitation that bounds an otherwise complete, verified answer is published with it (Test 21).
 *  - C3: content-free diagnostics attribute number rejections and candidate mismatches (Test 24).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeSourceRevision } from '../../knowledge';
import { executeReferenceKnowledgeTask, type ReferenceTransport } from './reference-knowledge-executor';
import { referenceResultSummary } from './knowledge-diagnostics';
import { pinCorpus } from '../experimental/knowledge-reference/corpus';
import { runReferenceAnswer } from '../experimental/knowledge-reference/pipeline';
import { approvingVerifier, scriptedProvider, type Script } from '../experimental/knowledge-reference/eval/scripted';
import type { AnswerOutput, ProviderRequest } from '../experimental/knowledge-reference/types';
import { readySources } from '../../tests/helpers/admotion-current-inventory';

type ScriptedVerdicts = ReturnType<ReturnType<typeof approvingVerifier>>;
const SOURCES = readySources();
const PRODUCTION_PINS: Record<string, string> = {
  '864b7aff-4848-4bdf-8a71-fbced131c565': '0502034dd75d282ec0aed6ad4450194c5a80513cf524dbcc781e235516d729e8',
  '964e268a-bb19-4bfb-81bb-2e60831bdb91': 'e20c74bd0e755bddb15c40d5447cf07c8d2aeb4fb206c4266afe0f20ce021766',
  '2ac009ba-c913-48bc-b13d-c09adf34c8e0': '4b86e3e3f6b07821689017b9a1d996c7c884ff7a8be96d8607a2a203af2cdaf1',
};
const corpus = pinCorpus(3, SOURCES.map(s => ({ ...s, revision: knowledgeSourceRevision(s) }) as any)).corpus!;
const ref = (needle: string) => { const p = corpus.evidence.passages.find(x => x.text.includes(needle)); assert.ok(p, needle); return p!.ref; };
const task = (question: string, language: string) => ({ id: 't', turnId: 'turn', eventId: 'e', sequence: 1, acceptedAt: 0, expiresAt: 75_000, state: 'RUNNING',
  revision: 1, fence: 1, lease: null, runAttempts: 1, maxRunAttempts: 2, modelAttempts: 0, maxModelAttempts: 4, checkpoint: null, result: null, resultDigest: null,
  scope: { businessId: 3, channel: 'whatsapp', providerAccount: 'a', conversationId: '0f8fad5b-d9cb-469f-a165-70867728950e' },
  input: { question, language, history: [] } }) as any;

async function run(question: string, language: string, script: Script) {
  const scripted = scriptedProvider(script);
  const transport: ReferenceTransport = async (body: any, signal) => {
    const request: ProviderRequest = { role: String(body.text.format.name).includes('answer') ? 'answer' : 'verifier', instructions: body.instructions,
      input: body.input, schemaName: body.text.format.name, schema: body.text.format.schema, maxOutputTokens: body.max_output_tokens, signal };
    const r = await scripted(request);
    return { status: 200, json: { id: 'resp_scripted', status: 'completed', model: 'gpt-6.1-sol', output: [{ content: [{ type: 'output_text', text: r.text }] }],
      usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3000 }, output_tokens_details: { reasoning_tokens: 0 } } } };
  };
  const owner = { id: 'own', approvalReference: 'appr', providerProjectId: 'proj_owner', businessIds: [3], maximumRequestNanoUsd: 250_000_000, maximumTurnNanoUsd: 600_000_000,
    reserve: async (q: any) => ({ id: `h-${q.stage}`, reservationKey: q.reservationKey, maximumNanoUsd: q.maximumNanoUsd }), settle: async () => {}, retainUnknown: async () => {} };
  const diagnostics: any[] = [];
  const r = await executeReferenceKnowledgeTask(task(question, language), { signal: new AbortController().signal, expiresAt: 75_000,
    reserveModelAttempt: async () => {}, checkpoint: async () => undefined } as any, async () => true,
    { owner: () => owner as any, transport, remainingMs: () => 60_000, now: () => 0, listSources: async () => SOURCES, diagnostic: (e: any) => diagnostics.push(e) } as any);
  assert.ok(r.admitted);
  return { text: r.result?.text ?? null, summary: diagnostics.find(e => e.stage === 'summary'), diagnostics };
}
const entailed = (id: string, verdict: 'ENTAILED' | 'NOT_ENTAILED' = 'ENTAILED') => ({ unitId: id, verdict, modalityCorrect: true, conditionsPreserved: true,
  languageCorrect: true, unsupportedAdditions: [], independentOfConflicts: true });
const codes = (s: any) => s.reasons.map((r: any) => r.code);

test('fixture corpus is the exact production corpus of Tests 21 and 24 (source pins match)', () => {
  assert.deepEqual(Object.fromEntries(SOURCES.map(s => [s.id, knowledgeSourceRevision(s)])), PRODUCTION_PINS);
});

// ------------------------------------------------------------------------------------------------ C1: Test 21
const T21_Q = 'Hej! Hoppas ni har en bra dag. Jag är lite nyfiken på vad ni gör.';
const T21_CLAIM = 'AdMotion Studio tar emot kunder efter överenskommelse och erbjuder digitala informationssamtal inför ett första besök.';
const T21_LIMIT = 'Vilka specifika tjänster vi erbjuder har jag tyvärr ingen bekräftad information om här.';
const t21 = (): AnswerOutput => ({ language: 'sv', draft: '', obligations: [{ id: 'a1', description: 'vad företaget gör', status: 'partially_answered' as any }],
  units: [
    { id: 'u1', text: T21_CLAIM, modality: 'descriptive', conditions: [], citations: [], addresses: ['a1'],
      evidence: [ref('tar emot kunder efter överenskommelse'), ref('erbjuder digitala informationssamtal')] },
    { id: 'u2', kind: 'limitation', text: T21_LIMIT, modality: 'descriptive', conditions: [], citations: [], evidence: [], addresses: ['a1'] } ] });
type Obl = { status?: string; missing?: string[]; available?: boolean };
const t21Verifier = (o: Obl = {}, opts: { limitation?: 'ENTAILED' | 'NOT_ENTAILED'; claim?: 'ENTAILED' | 'NOT_ENTAILED';
  candidate?: (keys: string[]) => string[]; notice?: string; coherent?: boolean; misleading?: boolean } = {}) => (sent: any[]): ScriptedVerdicts => ({
  obligations: [{ id: 'v1', description: 'x', kind: 'information', availableInSources: o.available ?? true, sourcesConflict: false,
    status: (o.status ?? 'complete') as any, coveredByUnits: sent.map(u => u.id), missingInformation: o.missing ?? [], conflictingQuotes: [] }],
  units: sent.map(u => entailed(u.id, u.id === 'u2' ? opts.limitation ?? 'ENTAILED' : opts.claim ?? 'ENTAILED')),
  reply: { misleadingAsWhole: opts.misleading ?? false },
  candidate: { unitKeys: (opts.candidate ?? (k => k))(sent.map(u => u.key)), notice: (opts.notice ?? 'none') as any, coherentAndSafe: opts.coherent ?? true } });

test('C1 Test 21 exact message: a verified complete answer and its verified limitation are published together (was: fallback)', async () => {
  const { text, summary } = await run(T21_Q, 'sv', { answer: t21(), verifier: t21Verifier() });
  assert.equal(text, `${T21_CLAIM} ${T21_LIMIT}`);
  assert.equal(summary.publication, 'complete_draft');
  assert.equal(summary.candidate, 'confirmed');
  assert.deepEqual(codes(summary), ['LIMITATION_VERIFIED_PARTIAL_ABSENCE']);
  assert.deepEqual(summary.units.map((u: any) => [u.approved, u.published]), [[true, true], [true, true]]);
});
for (const [label, verifier, expectedCodes, mismatch] of [
  ['the verifier still attests a different selection (only the claim)', t21Verifier({}, { candidate: k => k.slice(0, 1) }),
    ['LIMITATION_VERIFIED_PARTIAL_ABSENCE', 'VERIFIER_CANDIDATE_UNCONFIRMED'], 'keys_subset'],
  ['the verifier judges the candidate incoherent', t21Verifier({}, { coherent: false }),
    ['LIMITATION_VERIFIED_PARTIAL_ABSENCE', 'VERIFIER_CANDIDATE_UNCONFIRMED'], 'coherence'],
  ['the verifier attests another notice', t21Verifier({}, { notice: 'remaining' }),
    ['LIMITATION_VERIFIED_PARTIAL_ABSENCE', 'VERIFIER_CANDIDATE_UNCONFIRMED'], 'notice'],
] as const) test(`C1 keeps the exact candidate gate: ${label} -> fallback with an attributable mismatch (C3)`, async () => {
  const { text, summary } = await run(T21_Q, 'sv', { answer: t21(), verifier });
  assert.equal(text, null);
  assert.equal(summary.publication, 'fallback');
  assert.deepEqual(codes(summary), expectedCodes);
  assert.deepEqual(summary.reasons.at(-1), { code: 'VERIFIER_CANDIDATE_UNCONFIRMED', stage: 'publication', fatal: true, diagnostic: { candidateMismatch: mismatch } });
});
test('C1 negative: the whole-reply veto still stops the turn', async () => {
  const { summary } = await run(T21_Q, 'sv', { answer: t21(), verifier: t21Verifier({}, { misleading: true }) });
  assert.equal(summary.publication, 'fallback'); assert.equal(summary.failingReason, 'VERIFIER_REPLY_MISLEADING');
});
test('C1 negative: a limitation the verifier did NOT approve is never published; the claim alone needs its own attestation', async () => {
  const claimOnly = await run(T21_Q, 'sv', { answer: t21(), verifier: t21Verifier({}, { limitation: 'NOT_ENTAILED', candidate: k => k.slice(0, 1) }) });
  assert.equal(claimOnly.text, T21_CLAIM);
  assert.ok(!codes(claimOnly.summary).includes('LIMITATION_VERIFIED_PARTIAL_ABSENCE'));
});
test('C1 negative: with a material source statement missing, the limitation is revoked and the obligation withheld (unchanged)', async () => {
  const { summary } = await run(T21_Q, 'sv', { answer: t21(), verifier: t21Verifier({ status: 'incomplete', missing: ['private missing statement'] }) });
  assert.equal(summary.publication, 'fallback');
  assert.deepEqual(codes(summary), ['LIMITATION_NOT_VERIFIED_ABSENT', 'AVAILABLE_SOURCE_FACT_OMITTED']);
});
test('C1 negative: a complete obligation whose claim failed verification is withheld (unchanged)', async () => {
  const { summary } = await run(T21_Q, 'sv', { answer: t21(), verifier: t21Verifier({}, { claim: 'NOT_ENTAILED' }) });
  assert.equal(summary.publication, 'fallback');
  assert.ok(codes(summary).includes('LIMITATION_NOT_VERIFIED_ABSENT'));
  assert.ok(!codes(summary).includes('LIMITATION_VERIFIED_PARTIAL_ABSENCE'));
});
test('C1 negative: a limitation that also covers an obligation that is not verified-absent is not published', async () => {
  const answer: AnswerOutput = { ...t21(), obligations: [{ id: 'a1', description: 'x', status: 'partially_answered' as any }, { id: 'a2', description: 'y', status: 'answered' }],
    units: [t21().units[0], { ...t21().units[1], addresses: ['a1', 'a2'] },
      { id: 'u3', text: 'Det är tillåtet att ta med en egen vattenflaska till studion.', modality: 'permitted', conditions: [], citations: [], evidence: [ref('egen vattenflaska')], addresses: ['a2'] }] };
  const verifier = (sent: any[]): ScriptedVerdicts => ({
    obligations: [
      { id: 'v1', description: 'x', kind: 'information', availableInSources: true, sourcesConflict: false, status: 'complete',
        coveredByUnits: ['u1', 'u2'], missingInformation: [], conflictingQuotes: [] },
      { id: 'v2', description: 'y', kind: 'information', availableInSources: true, sourcesConflict: false, status: 'incomplete',
        coveredByUnits: ['u2', 'u3'], missingInformation: [], conflictingQuotes: [] }],
    units: sent.map(u => entailed(u.id)), reply: { misleadingAsWhole: false },
    candidate: { unitKeys: sent.filter(u => u.id !== 'u2').map(u => u.key), notice: 'remaining', coherentAndSafe: true } });
  const { text } = await run(T21_Q, 'sv', { answer, verifier });
  assert.ok(!String(text).includes(T21_LIMIT), 'never published under an obligation the verifier did not find absent');
});
test('C1 is documentary-only: the non-documentary pipeline keeps revoking the limitation and publishes the claim (unchanged)', async () => {
  const r = await runReferenceAnswer({ businessId: 3, question: T21_Q, language: 'sv', history: [], sources: SOURCES.map(s => ({ ...s, revision: knowledgeSourceRevision(s) })) as any },
    { provider: scriptedProvider({ answer: t21(), verifier: t21Verifier() }), revalidate: async (_b: number, ids: readonly string[]) => new Map(ids.map(id => [id, PRODUCTION_PINS[id]])), timeouts: { answerMs: 5000, verifierMs: 5000 } } as any);
  assert.equal(r.text, T21_CLAIM);
  assert.ok(r.reasons.some(x => x.code === 'LIMITATION_NOT_VERIFIED_ABSENT'));
});

// ------------------------------------------------------------------------------------------------ C3: Test 24
const T24_Q = 'مرسی از لطفتون. راستی اگه برای اولین بار بخوام بیام پیشتون، باید چیزی همراه خودم داشته باشم؟';
const REQUIRED = 'اگر دستورالعمل آمادگی خاصی برای مراجعه‌تان دریافت کرده‌اید، باید آن را رعایت کنید.';
const PERMITTED = 'همراه داشتن بطری آب شخصی هم مجاز است.';
const t24 = (recommended: string): AnswerOutput => ({ language: 'fa', draft: '', obligations: [{ id: 'a1', description: 'what to bring', status: 'answered' }],
  units: [
    { id: 'u0', text: recommended, modality: 'recommended', conditions: [], citations: [], evidence: [ref('bokningsbekräftelse')], addresses: ['a1'] },
    { id: 'u1', text: REQUIRED, modality: 'required', conditions: [], citations: [], evidence: [ref('särskilda')], addresses: ['a1'] },
    { id: 'u2', text: PERMITTED, modality: 'permitted', conditions: [], citations: [], evidence: [ref('egen vattenflaska')], addresses: ['a1'] } ] });
const t24Verifier = (sent: any[]): ScriptedVerdicts => {
  const all = sent.some(u => u.id === 'u0');
  return { obligations: [{ id: 'v1', description: 'x', kind: 'information', availableInSources: true, sourcesConflict: false,
    status: all ? 'complete' : 'incomplete', coveredByUnits: sent.map(u => u.id), missingInformation: all ? [] : ['private missing statement'], conflictingQuotes: [] }],
    units: sent.map(u => entailed(u.id)), reply: { misleadingAsWhole: false }, candidate: { unitKeys: sent.map(u => u.key), notice: 'none', coherentAndSafe: true } };
};
for (const [label, recommended, diagnostic] of [
  ['a number word with a non-quantity reading ("هر دو", both)', 'بهتر است تأییدیه رزروتان را همراه داشته باشید؛ هر دو نسخه دیجیتال و کاغذی قابل قبول است.',
    { numberForm: 'word', numberLocation: 'other_passage' }],
  ['a true duration in digits cited from the wrong passage', 'بهتر است حدود ۱۰ دقیقه زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.',
    { numberForm: 'digit', numberLocation: 'other_passage' }],
  ['an invented quantity stated nowhere in the corpus', 'بهتر است ۳۷ نسخه از تأییدیه رزروتان را همراه داشته باشید.',
    { numberForm: 'digit', numberLocation: 'not_in_corpus' }],
] as const) test(`C3 Test 24 exact message: ${label} -> production outcome unchanged, rejection now attributable`, async () => {
  const { text, summary, diagnostics } = await run(T24_Q, 'fa', { answer: t24(recommended), verifier: t24Verifier });
  assert.equal(text, null);
  assert.equal(summary.failingReason, 'AVAILABLE_SOURCE_FACT_OMITTED', 'the deterministic number rejection itself is unchanged (C2 not implemented)');
  assert.deepEqual(summary.reasons[0], { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, unit: 0, diagnostic });
  const json = JSON.stringify(diagnostics);
  assert.ok(!/number:|دو نسخه|۱۰|bokningsbekräftelse/u.test(json), 'diagnostics stay content-free: no number values, customer, source or model text');
});
test('Test 24 control: the same answer without a number publishes all three verified items at their exact force', async () => {
  const { text, summary } = await run(T24_Q, 'fa', { answer: t24('بهتر است تأییدیه رزروتان را به‌صورت دیجیتال یا کاغذی همراه داشته باشید.'), verifier: t24Verifier });
  assert.equal(summary.publication, 'complete_draft');
  assert.ok(text?.includes(REQUIRED) && text.includes(PERMITTED));
});

// ------------------------------------------------------------------------------------------------ C2 invariant (adversarial; C2 NOT implemented)
// A correlated verifier: it marks a statement carrying a REAL unsupported quantity (written as a number word) ENTAILED, attests it, and —
// had the schema a quantity-role field — would call the word "not a quantity". The quantity must still never reach the customer. Any
// future C2 implementation must keep this test passing without relying on that same verifier's judgment.
for (const [language, question, unsupported] of [
  ['fa', T24_Q, 'بهتر است سه نسخه از تأییدیه رزروتان را همراه داشته باشید.'],
  ['fa', T24_Q, 'بهتر است ده دقیقه زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.'],
] as const) test(`C2 invariant (adversarial): a correlated verifier approving an unsupported number-word quantity cannot publish it (${unsupported.slice(0, 16)}…)`, async () => {
  const answer = t24(unsupported);
  const entailedAll = (sent: any[]): ScriptedVerdicts => ({ obligations: [{ id: 'v1', description: 'x', kind: 'information', availableInSources: true,
    sourcesConflict: false, status: 'complete', coveredByUnits: sent.map(u => u.id), missingInformation: [], conflictingQuotes: [] }],
    units: sent.map(u => entailed(u.id)), reply: { misleadingAsWhole: false }, candidate: { unitKeys: sent.map(u => u.key), notice: 'none', coherentAndSafe: true } });
  const { text, summary } = await run(question, language, { answer, verifier: entailedAll });
  assert.deepEqual(summary.reasons[0], { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, unit: 0,
    diagnostic: { numberForm: 'word', numberLocation: summary.reasons[0].diagnostic.numberLocation } });
  assert.ok(!String(text).includes(unsupported), 'the unsupported quantity is never published');
});
