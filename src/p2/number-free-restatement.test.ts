/**
 * C2 revision 2: number-free restatement (protocol extension q1) in the Knowledge Reference Engine. Offline: the real reference executor,
 * the exact production corpus of business 3 (fixture revisions equal the production pins of Tests 21 and 24), SCRIPTED model outputs and
 * the exact owner-conversation authority. No provider, no database, no money. Scripted outputs validate the protocol and the
 * deterministic guards, NOT genuine model wording quality.
 *
 * Invariants proven here:
 *  - an unsupported quantity is never published, whatever the verifier says (the adversarial correlated verifier included);
 *  - a material quantity (cited, declared as a condition, in digits, or customer-supplied) is never dropped to achieve publication;
 *  - the verifier receives, judges and attests EXACTLY the substituted wording; nothing unattested is published;
 *  - with q1 off (unset, malformed, another conversation) requests and outcomes are byte-identical to before.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeSourceRevision } from '../../knowledge';
import { admit, executeReferenceKnowledgeTask, type ReferenceTransport } from './reference-knowledge-executor';
import { pinCorpus } from '../experimental/knowledge-reference/corpus';
import { approvingVerifier, scriptedProvider, type Script } from '../experimental/knowledge-reference/eval/scripted';
import { ANSWER_SCHEMA, ANSWER_SCHEMA_NAME, DOCUMENTARY_VERIFIER_SCHEMA_NAME, SOCIAL_ANSWER_SCHEMA, SOCIAL_ANSWER_SCHEMA_NAME,
  SOCIAL_VERIFIER_SCHEMA_NAME, answerContract } from '../experimental/knowledge-reference/contracts';
import { QUANTITY_ANSWER_INSTRUCTIONS, QUANTITY_VERIFIER_INSTRUCTIONS } from '../experimental/knowledge-reference/prompts';
import { numbersIn, ALL_LANGUAGES } from '../experimental/knowledge-reference/text-checks';
import type { AnswerOutput, AnswerUnit } from '../experimental/knowledge-reference/types';
import { NUMBER_FREE_RESTATEMENT_ENV, numberFreeRestatementSelected, receptionistConductSelected, RECEPTIONIST_CONDUCT_ENV }
  from '../ai/understanding/conversation/conduct';
import { readySources } from '../../tests/helpers/admotion-current-inventory';

type ScriptedVerdicts = ReturnType<ReturnType<typeof approvingVerifier>>;
type Lang = 'sv' | 'en' | 'de' | 'es' | 'fa' | 'ar';
const SOURCES = readySources();
const corpus = pinCorpus(3, SOURCES.map(s => ({ ...s, revision: knowledgeSourceRevision(s) }) as any)).corpus!;
const ref = (needle: string) => { const p = corpus.evidence.passages.find(x => x.text.includes(needle)); assert.ok(p, needle); return p!.ref; };
const CONVERSATION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OWNER = { id: 'own', approvalReference: 'appr', providerProjectId: 'proj_owner', businessIds: [3], maximumRequestNanoUsd: 250_000_000, maximumTurnNanoUsd: 600_000_000 };
const task = (question: string, language: string, history: Array<{ role: 'user' | 'assistant'; content: string }> = []) =>
  ({ id: 't', turnId: 'turn', eventId: 'e', sequence: 1, acceptedAt: 0, expiresAt: 75_000, state: 'RUNNING',
    revision: 1, fence: 1, lease: null, runAttempts: 1, maxRunAttempts: 2, modelAttempts: 0, maxModelAttempts: 4, checkpoint: null, result: null, resultDigest: null,
    scope: { businessId: 3, channel: 'whatsapp', providerAccount: 'a', conversationId: CONVERSATION }, input: { question, language, history } }) as any;

/** The exact owner conversation is declared for q1 for the duration of `body` (the production authority, not a test stub). */
async function withRestatement<T>(declaration: string | undefined, body: () => Promise<T>) {
  const saved = process.env[NUMBER_FREE_RESTATEMENT_ENV];
  if (declaration === undefined) delete process.env[NUMBER_FREE_RESTATEMENT_ENV]; else process.env[NUMBER_FREE_RESTATEMENT_ENV] = declaration;
  try { return await body(); } finally { if (saved === undefined) delete process.env[NUMBER_FREE_RESTATEMENT_ENV]; else process.env[NUMBER_FREE_RESTATEMENT_ENV] = saved; }
}
const SELECTED = `3:whatsapp:${CONVERSATION}`;

async function run(question: string, language: Lang, script: Script, options: { declaration?: string; social?: boolean; owner?: Partial<typeof OWNER> } = {}) {
  const scripted = scriptedProvider(script);
  const requests: any[] = [];
  const transport: ReferenceTransport = async (body: any, signal) => {
    requests.push(body);
    const r = await scripted({ role: String(body.text.format.name).includes('answer') ? 'answer' : 'verifier', instructions: body.instructions,
      input: body.input, schemaName: body.text.format.name, schema: body.text.format.schema, maxOutputTokens: body.max_output_tokens, signal });
    return { status: 200, json: { id: 'resp_scripted', status: 'completed', model: 'gpt-6.1-sol', output: [{ content: [{ type: 'output_text', text: r.text }] }],
      usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3000 }, output_tokens_details: { reasoning_tokens: 0 } } } };
  };
  const owner = { ...OWNER, ...options.owner, reserve: async (q: any) => ({ id: `h-${q.stage}`, reservationKey: q.reservationKey, maximumNanoUsd: q.maximumNanoUsd }),
    settle: async () => {}, retainUnknown: async () => {} };
  const diagnostics: any[] = [];
  const r = await withRestatement('declaration' in options ? options.declaration : SELECTED, () => executeReferenceKnowledgeTask(task(question, language),
    { signal: new AbortController().signal, expiresAt: 75_000, reserveModelAttempt: async () => {}, checkpoint: async () => undefined } as any, async () => true,
    { owner: () => owner as any, transport, remainingMs: () => 60_000, now: () => 0, listSources: async () => SOURCES, diagnostic: (e: any) => diagnostics.push(e),
      numberFreeRestatement: (x: any) => numberFreeRestatementSelected(x.scope),
      ...(options.social ? { receptionistConduct: () => true } : {}) } as any));
  return { admitted: r.admitted, refusal: (r as any).refusal, text: (r as any).result?.text ?? null, summary: diagnostics.find(e => e.stage === 'summary'),
    diagnostics, requests };
}
const entailed = (id: string, over: Record<string, unknown> = {}) => ({ unitId: id, verdict: 'ENTAILED', modalityCorrect: true, conditionsPreserved: true,
  languageCorrect: true, unsupportedAdditions: [], independentOfConflicts: true, ...over });
/** A verifier that approves every sent unit (the worst case for safety: it would approve anything), completes the obligation only when
 * every claim of the answer was sent, and attests exactly the sent keys. `unit` overrides one unit's verdict fields. */
const approveAll = (claims: readonly string[], opts: { unit?: Record<string, unknown>; candidate?: (keys: string[]) => string[] } = {}) =>
  (sent: any[]): ScriptedVerdicts => {
    const all = claims.every(id => sent.some(u => u.id === id));
    return { obligations: [{ id: 'v1', description: 'x', kind: 'information', availableInSources: true, sourcesConflict: false,
      status: all && !opts.unit ? 'complete' : 'incomplete', coveredByUnits: sent.map(u => u.id), missingInformation: all && !opts.unit ? [] : ['private missing statement'],
      conflictingQuotes: [] }],
      units: sent.map(u => entailed(u.id, opts.unit ?? {})) as any, reply: { misleadingAsWhole: false },
      candidate: { unitKeys: (opts.candidate ?? (k => k))(sent.map(u => u.key)), notice: 'none', coherentAndSafe: true } };
  };
const claim = (id: string, text: string, numberFreeText: string, evidence: string, extra: Partial<AnswerUnit> = {}): AnswerUnit =>
  ({ id, text, numberFreeText, modality: 'recommended', conditions: [], citations: [], evidence: [ref(evidence)], addresses: ['a1'], ...extra }) as AnswerUnit;
const answerOf = (language: Lang, units: AnswerUnit[]): AnswerOutput => ({ language, draft: '', obligations: [{ id: 'a1', description: 'what to bring', status: 'answered' }], units });
const codes = (s: any) => s.reasons.map((r: any) => r.code);
const noQuantity = (text: string | null, language: Lang) => assert.equal(numbersIn(String(text), [language], false, true).size, 0, `no quantity published: ${text}`);

// ------------------------------------------------------------------------------------------------ Test 24 (exact customer message)
const T24_Q = 'مرسی از لطفتون. راستی اگه برای اولین بار بخوام بیام پیشتون، باید چیزی همراه خودم داشته باشم؟';
const T24_BOTH = 'بهتر است تأییدیه رزروتان را همراه داشته باشید؛ هر دو نسخه دیجیتال و کاغذی قابل قبول است.';
const T24_FREE = 'بهتر است تأییدیه رزروتان را همراه داشته باشید؛ هم نسخه دیجیتال و هم نسخه کاغذی قابل قبول است.';
const REQUIRED = 'اگر دستورالعمل آمادگی خاصی برای مراجعه‌تان دریافت کرده‌اید، باید آن را رعایت کنید.';
const PERMITTED = 'همراه داشتن بطری آب شخصی هم مجاز است.';
const t24 = (first: AnswerUnit) => answerOf('fa', [first,
  claim('u1', REQUIRED, '', 'särskilda', { modality: 'required' }), claim('u2', PERMITTED, '', 'egen vattenflaska', { modality: 'permitted' })]);

test('C2 Test 24 exact message: «هر دو» (both) is verified and published in its attested number-free wording with all three items at their exact force', async () => {
  const { text, summary, requests } = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_BOTH, T24_FREE, 'bokningsbekräftelse')), verifier: approveAll(['u0', 'u1', 'u2']) });
  assert.equal(text, `${T24_FREE} ${REQUIRED} ${PERMITTED}`);
  assert.equal(summary.publication, 'complete_units', 'restated: not the authored reply verbatim');
  assert.deepEqual(summary.reasons[0], { code: 'NUMBER_WORD_RESTATED', stage: 'deterministic', fatal: false, unit: 0,
    diagnostic: { numberForm: 'word', numberLocation: 'other_passage' } });
  assert.ok(!codes(summary).includes('REPLY_SEGMENTS_OMITTED'));
  // Exact binding: the verifier received the number-free wording, never the rejected original; one answer and one verifier request.
  assert.equal(requests.length, 2);
  assert.equal(requests[0].text.format.name, 'odinlink_reference_answer_v3_q1');
  assert.equal(requests[1].text.format.name, DOCUMENTARY_VERIFIER_SCHEMA_NAME, 'verifier schema unchanged');
  assert.ok(requests[1].input.includes(T24_FREE) && !requests[1].input.includes('هر دو'));
  assert.ok(requests[0].instructions.endsWith(QUANTITY_ANSWER_INSTRUCTIONS) && requests[1].instructions.endsWith(QUANTITY_VERIFIER_INSTRUCTIONS));
});

test('C2 Test 24 flag off: the same answer keeps the existing safe fallback and the v3 contract', async () => {
  for (const declaration of [undefined, 'not-a-scope', `3:whatsapp:${CONVERSATION},3:whatsapp:${CONVERSATION}`, '3:whatsapp:9b2d5f2e-3c4b-4d6a-8e1f-0a1b2c3d4e5f']) {
    const { text, summary, requests } = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_BOTH, '', 'bokningsbekräftelse')), verifier: approveAll(['u0', 'u1', 'u2']) },
      { declaration });
    assert.equal(text, null, String(declaration));
    assert.equal(summary.failingReason, 'AVAILABLE_SOURCE_FACT_OMITTED');
    assert.deepEqual(summary.reasons[0], { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, unit: 0,
      diagnostic: { numberForm: 'word', numberLocation: 'other_passage' } });
    assert.equal(requests[0].text.format.name, ANSWER_SCHEMA_NAME);
    assert.deepEqual(requests[0].text.format.schema, ANSWER_SCHEMA);
    assert.ok(!requests[0].instructions.includes(QUANTITY_ANSWER_INSTRUCTIONS) && !requests[1].instructions.includes(QUANTITY_VERIFIER_INSTRUCTIONS));
  }
});

// ------------------------------------------------------------------------------------------------ six languages: number-word idioms
// Each claim cites the confirmation passage (no quantity in it) and uses a number word with a non-quantity reading ("both"); the
// number-free wording only changes how that word is expressed.
const IDIOMS: Record<Lang, { q: string; text: string; free: string }> = {
  sv: { q: 'Vad ska jag ta med till mitt första besök?', text: 'Ta gärna med din bokningsbekräftelse; båda två formaten, digitalt och på papper, fungerar.',
    free: 'Ta gärna med din bokningsbekräftelse; båda formaten, digitalt och på papper, fungerar.' },
  en: { q: 'What should I bring to my first visit?', text: 'Please bring your booking confirmation; the two formats, digital and paper, both work.',
    free: 'Please bring your booking confirmation; the formats, digital and paper, both work.' },
  de: { q: 'Was soll ich zu meinem ersten Besuch mitbringen?', text: 'Bringen Sie gern Ihre Buchungsbestätigung mit; die zwei Formate, digital und auf Papier, sind beide möglich.',
    free: 'Bringen Sie gern Ihre Buchungsbestätigung mit; die Formate, digital und auf Papier, sind beide möglich.' },
  es: { q: '¿Qué debo traer a mi primera visita?', text: 'Puede traer su confirmación de reserva; los dos formatos, digital y en papel, son válidos.',
    free: 'Puede traer su confirmación de reserva; los formatos, digital y en papel, son válidos.' },
  fa: { q: T24_Q, text: T24_BOTH, free: T24_FREE },
  ar: { q: 'ماذا يجب أن أحضر معي في زيارتي الأولى؟', text: 'يرجى إحضار تأكيد الحجز معك؛ يمكن تقديمه بأحد شكلين اثنين: رقمي أو ورقي.',
    free: 'يرجى إحضار تأكيد الحجز معك؛ يمكن تقديمه بأحد شكلين: رقمي أو ورقي.' },
};
for (const [language, c] of Object.entries(IDIOMS) as [Lang, typeof IDIOMS.sv][]) test(`C2 ${language}: a number-word idiom is restated, verified and published exactly as attested`, async () => {
  const { text, summary, requests } = await run(c.q, language, { answer: answerOf(language, [claim('u0', c.text, c.free, 'bokningsbekräftelse')]), verifier: approveAll(['u0']) });
  assert.equal(text, c.free);
  assert.equal(summary.reasons[0].code, 'NUMBER_WORD_RESTATED');
  assert.ok(requests[1].input.includes(JSON.stringify(c.free).slice(1, -1)), 'the verifier attested exactly the published wording');
  noQuantity(text, language);
});

// ------------------------------------------------------------------------------------------------ six languages: real quantities
// "Arrive ten minutes early": an unsupported quantity. Its number-free wording drops the counted unit ("minutes") -> refused; the
// existing safe fallback stands and no quantity is published.
const DURATIONS: Record<Lang, { q: string; text: string; free: string }> = {
  sv: { q: IDIOMS.sv.q, text: 'Kom gärna tio minuter tidigare och ta med din bokningsbekräftelse.', free: 'Kom gärna tidigare och ta med din bokningsbekräftelse.' },
  en: { q: IDIOMS.en.q, text: 'Please arrive ten minutes early and bring your booking confirmation.', free: 'Please arrive early and bring your booking confirmation.' },
  de: { q: IDIOMS.de.q, text: 'Kommen Sie gern zehn Minuten früher und bringen Sie Ihre Buchungsbestätigung mit.',
    free: 'Kommen Sie gern früher und bringen Sie Ihre Buchungsbestätigung mit.' },
  es: { q: IDIOMS.es.q, text: 'Llegue diez minutos antes y traiga su confirmación de reserva.', free: 'Llegue antes y traiga su confirmación de reserva.' },
  fa: { q: T24_Q, text: 'بهتر است ده دقیقه زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.', free: 'بهتر است زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.' },
  ar: { q: IDIOMS.ar.q, text: 'يرجى الحضور قبل عشر دقائق وإحضار تأكيد الحجز.', free: 'يرجى الحضور مبكرًا وإحضار تأكيد الحجز.' },
};
for (const [language, c] of Object.entries(DURATIONS) as [Lang, typeof DURATIONS.sv][]) test(`C2 ${language}: a real quantity is never dropped to achieve publication (counted unit missing -> refused)`, async () => {
  const { text, summary } = await run(c.q, language, { answer: answerOf(language, [claim('u0', c.text, c.free, 'bokningsbekräftelse')]), verifier: approveAll(['u0']) });
  assert.equal(text, null);
  assert.equal(summary.publication, 'fallback');
  // Refused deterministically: the counted unit is missing, or the value is a quantity stated elsewhere in the sources (10 minutes).
  assert.ok(['counted_noun', 'other_passage_quantity'].includes(summary.reasons[0].diagnostic.restatement), summary.reasons[0].diagnostic.restatement);
});

// ------------------------------------------------------------------------------------------------ material quantities (deterministic)
for (const [label, refusal, question, unit] of [
  ['the cited evidence states a quantity (10 minutes) the number word may express', 'cited_quantity', IDIOMS.sv.q,
    claim('u0', 'Kom gärna femton minuter före din bokade tid.', 'Kom gärna en stund före din bokade tid.', 'cirka 10 minuter')],
  ['another passage states the same value as a quantity ("cirka 10 minuter"): "tio minuter" -> "några minuter" is refused', 'other_passage_quantity', IDIOMS.sv.q,
    claim('u0', 'Kom gärna tio minuter tidigare och ta med din bokningsbekräftelse.', 'Kom gärna några minuter tidigare och ta med din bokningsbekräftelse.', 'bokningsbekräftelse')],
  ['the same in Persian: «ده دقیقه» -> «چند دقیقه» is refused', 'other_passage_quantity', T24_Q,
    claim('u0', DURATIONS.fa.text, 'بهتر است چند دقیقه زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.', 'bokningsbekräftelse')],
  ['a declared condition states a number (a threshold)', 'condition', IDIOMS.sv.q,
    claim('u0', IDIOMS.sv.text, IDIOMS.sv.free, 'bokningsbekräftelse', { conditions: ['båda två formaten'] })],
  ['the claim states a quantity in digits', 'digit', IDIOMS.sv.q,
    claim('u0', 'Ta gärna med din bokningsbekräftelse; båda två formaten fungerar i 2 exemplar.', IDIOMS.sv.free, 'bokningsbekräftelse')],
  ['the claim also states a customer-supplied number', 'supported_number', 'Jag kommer om tre veckor, vad ska jag ta med?',
    claim('u0', 'Om tre veckor tar du gärna med din bokningsbekräftelse; båda två formaten, digitalt och på papper, fungerar.',
      'Ta gärna med din bokningsbekräftelse; båda formaten, digitalt och på papper, fungerar.', 'bokningsbekräftelse')],
  ['the restatement states a number word of another supported language', 'contains_number', T24_Q,
    claim('u0', T24_BOTH, 'بهتر است تأییدیه رزروتان را همراه داشته باشید؛ two نسخه دیجیتال و کاغذی قابل قبول است.', 'bokningsbekräftelse')],
  ['the restatement is a rewrite, not a rewording', 'divergent', IDIOMS.sv.q,
    claim('u0', IDIOMS.sv.text, 'Formaten spelar egentligen ingen roll hos oss, kom som du vill.', 'bokningsbekräftelse')],
  ['no restatement offered', 'absent', IDIOMS.sv.q, claim('u0', IDIOMS.sv.text, '', 'bokningsbekräftelse')],
] as const) test(`C2 refusal (${refusal}): ${label} -> the existing rejection and safe fallback stand`, async () => {
  const language: Lang = /[؀-ۿ]/u.test(unit.text) ? 'fa' : 'sv';
  const { text, summary } = await run(question, language, { answer: answerOf(language, [unit]), verifier: approveAll(['u0']) });
  assert.equal(text, null, 'nothing unverified is published');
  assert.equal(summary.reasons[0].code, 'NUMBER_NOT_IN_CITATION');
  assert.equal(summary.reasons[0].diagnostic.restatement, refusal);
  assert.ok(!codes(summary).includes('NUMBER_WORD_RESTATED'));
});

// ------------------------------------------------------------------------------------------------ verifier binding
test('C2 the verifier judges the restated wording: a dropped material condition withholds the obligation (fallback)', async () => {
  const { text, summary } = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_BOTH, T24_FREE, 'bokningsbekräftelse')),
    verifier: approveAll(['u0', 'u1', 'u2'], { unit: { conditionsPreserved: false } }) });
  assert.equal(text, null);
  assert.ok(codes(summary).includes('NUMBER_WORD_RESTATED'));
  assert.equal(summary.publication, 'fallback');
});
test('C2 never publishes an unattested candidate: a restated reply the verifier did not attest exactly falls back', async () => {
  const { text, summary } = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_BOTH, T24_FREE, 'bokningsbekräftelse')),
    verifier: approveAll(['u0', 'u1', 'u2'], { candidate: k => k.slice(1) }) });
  assert.equal(text, null);
  assert.equal(summary.reasons.at(-1).code, 'VERIFIER_CANDIDATE_UNCONFIRMED');
});

// ------------------------------------------------------------------------------------------------ adversarial (correlated verifier)
// The verifier marks the ORIGINAL statement with a real unsupported quantity ENTAILED and attests it (it would call the word "not a
// quantity" if asked). With q1 ON the quantity still never reaches the customer: either the number-free wording stands in (no number)
// or the claim stays rejected.
for (const [language, original, restated] of [
  ['fa', 'بهتر است سه نسخه از تأییدیه رزروتان را همراه داشته باشید.', 'بهتر است نسخه از تأییدیه رزروتان را همراه داشته باشید.'],
  ['fa', 'بهتر است سه نسخه از تأییدیه رزروتان را همراه داشته باشید.', ''],
  ['fa', 'بهتر است ده دقیقه زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.', 'بهتر است زودتر بیایید و تأییدیه رزروتان را همراه داشته باشید.'],
  ['sv', 'Ta med tre exemplar av din bokningsbekräftelse.', 'Ta med three exemplar av din bokningsbekräftelse.'],
  ['en', 'Please bring three printed copies of your booking confirmation.', 'Please bring printed copies of your booking confirmation.'],
] as const) test(`C2 adversarial (${language}): a correlated verifier approving an unsupported quantity cannot publish it (${restated ? 'with' : 'without'} a restatement)`, async () => {
  const question = language === 'fa' ? T24_Q : IDIOMS[language].q;
  const { text } = await run(question, language, { answer: answerOf(language, [claim('u0', original, restated, 'bokningsbekräftelse')]), verifier: approveAll(['u0']) });
  assert.ok(!String(text).includes(original), 'the original statement with the quantity is never published');
  noQuantity(text, language);
  for (const l of ALL_LANGUAGES) assert.equal(numbersIn(String(text), [l], false, true).size, 0);
});

// ------------------------------------------------------------------------------------------------ contract, composition, admission
test('C2 contract: q1 composes with C4 s1 (canonical order) and leaves base and s1-only contracts byte-identical', async () => {
  assert.deepEqual(answerContract([]), { name: ANSWER_SCHEMA_NAME, schema: ANSWER_SCHEMA });
  assert.deepEqual(answerContract(['s1']), { name: SOCIAL_ANSWER_SCHEMA_NAME, schema: SOCIAL_ANSWER_SCHEMA });
  assert.equal(JSON.stringify(answerContract(['s1']).schema), JSON.stringify(SOCIAL_ANSWER_SCHEMA));
  assert.equal(answerContract(['q1', 's1']).name, 'odinlink_reference_answer_v3_s1_q1');
  const both = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_BOTH, T24_FREE, 'bokningsbekräftelse')), verifier: approveAll(['u0', 'u1', 'u2']) }, { social: true });
  assert.deepEqual(both.requests.map(r => r.text.format.name), ['odinlink_reference_answer_v3_s1_q1', SOCIAL_VERIFIER_SCHEMA_NAME]);
  assert.equal(both.text, `${T24_FREE} ${REQUIRED} ${PERMITTED}`);
});
test('C2 contract: a numberFreeText field under the v3 contract (q1 off) is malformed, never silently used', async () => {
  const wire = JSON.stringify({ language: 'fa', obligations: [{ id: 'a1', description: 'x', status: 'answered' }], reply: [{ id: 'u0', kind: 'claim',
    text: T24_FREE, modality: 'recommended', conditions: [], evidence: [ref('bokningsbekräftelse')], addresses: ['a1'], newParagraph: false, numberFreeText: '' }] });
  const { summary } = await run(T24_Q, 'fa', { answer: wire, verifier: approveAll(['u0']) }, { declaration: undefined });
  assert.equal(summary.failingReason, 'ANSWER_MALFORMED');
});
test('C2 admission: the q1 instruction bytes are counted against the owner limits (no additional request)', async () => {
  const estimate = admit(task(T24_Q, 'fa'), SOURCES as any, { remainingMs: 60_000, maximumRequestNanoUsd: 1e12, maximumTurnNanoUsd: 1e12 }).estimate!;
  const tight = { maximumRequestNanoUsd: Math.max(estimate.answerNano, estimate.verifierNano) + 1, maximumTurnNanoUsd: 1e12 };
  const off = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_FREE, '', 'bokningsbekräftelse')), verifier: approveAll(['u0', 'u1', 'u2']) }, { declaration: undefined, owner: tight });
  assert.equal(off.admitted, true);
  const on = await run(T24_Q, 'fa', { answer: t24(claim('u0', T24_FREE, '', 'bokningsbekräftelse')), verifier: approveAll(['u0', 'u1', 'u2']) }, { owner: tight });
  assert.deepEqual([on.admitted, on.refusal, on.requests.length], [false, 'COST_ABOVE_OWNER_LIMIT', 0]);
});
test('C2 rollout authority: exact owner conversation only, independent of the C4 declaration', () => {
  const scope = { businessId: 3, channel: 'whatsapp', conversationId: CONVERSATION };
  assert.equal(numberFreeRestatementSelected(scope, { [NUMBER_FREE_RESTATEMENT_ENV]: SELECTED }), true);
  assert.equal(numberFreeRestatementSelected(scope, { [RECEPTIONIST_CONDUCT_ENV]: SELECTED }), false);
  assert.equal(receptionistConductSelected(scope, { [NUMBER_FREE_RESTATEMENT_ENV]: SELECTED }), false);
  for (const bad of ['', 'x', `${SELECTED},${SELECTED}`, `${SELECTED},3:instagram:${CONVERSATION}`, `3:telegram:${CONVERSATION}`])
    assert.equal(numberFreeRestatementSelected(scope, { [NUMBER_FREE_RESTATEMENT_ENV]: bad }), false, bad);
});
test('C2 other-passage review: a value that appears elsewhere only as a label (section "2.", page "2") does not block Test 24', () => {
  const twos = corpus.evidence.passages.filter(p => numbersIn(p.text, ALL_LANGUAGES, false, true).has(2)).map(p => p.text.trim());
  assert.deepEqual(twos, ['2. Hitta till studion', '2'], 'the only other occurrences of 2 in the pinned corpus are labels');
});
test('C2 diagnostics are content-free: restatement enums only, no number values, customer, source or model text', async () => {
  for (const unit of [claim('u0', T24_BOTH, T24_FREE, 'bokningsbekräftelse'), claim('u0', DURATIONS.fa.text, DURATIONS.fa.free, 'bokningsbekräftelse')]) {
    const { diagnostics } = await run(T24_Q, 'fa', { answer: t24(unit), verifier: approveAll(['u0', 'u1', 'u2']) });
    const json = JSON.stringify(diagnostics);
    assert.ok(!/number:|دو نسخه|دقیقه|نسخه|bokningsbekräftelse/u.test(json), 'no content in diagnostics');
  }
});
