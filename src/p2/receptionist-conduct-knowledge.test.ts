/**
 * C4 receptionist conduct in the Knowledge Reference Engine (protocol extension s1). Offline: the real reference executor, the exact
 * production corpus of business 3 (fixture revisions equal the production pins of Tests 21 and 24), SCRIPTED model outputs, the exact
 * owner-conversation authority, and the real native send adapter for WhatsApp, Telegram and Messenger. No provider, no database, no money.
 * Scripted outputs validate the protocol and guards, NOT genuine model conversational quality.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeSourceRevision } from '../../knowledge';
import { admit, executeReferenceKnowledgeTask, type ReferenceTransport } from './reference-knowledge-executor';
import { referenceResultSummary } from './knowledge-diagnostics';
import { sendNativeKnowledge } from './native-knowledge-transport';
import { pinCorpus } from '../experimental/knowledge-reference/corpus';
import { runReferenceAnswer } from '../experimental/knowledge-reference/pipeline';
import { approvingVerifier, scriptedProvider, type Script } from '../experimental/knowledge-reference/eval/scripted';
import { ANSWER_INSTRUCTIONS, DOCUMENTARY_ANSWER_INSTRUCTIONS, DOCUMENTARY_VERIFIER_INSTRUCTIONS, VERIFIER_INSTRUCTIONS } from '../experimental/knowledge-reference/prompts';
import { ANSWER_SCHEMA, ANSWER_SCHEMA_NAME, DOCUMENTARY_VERIFIER_SCHEMA, DOCUMENTARY_VERIFIER_SCHEMA_NAME, extendedSchemaName,
  SOCIAL_ANSWER_SCHEMA_NAME, SOCIAL_VERIFIER_SCHEMA_NAME } from '../experimental/knowledge-reference/contracts';
import { FALLBACK } from '../experimental/knowledge-reference/localization';
import type { AnswerOutput, AnswerUnit } from '../experimental/knowledge-reference/types';
import { RECEPTIONIST_CONDUCT, RECEPTIONIST_CONDUCT_ENV, receptionistConductSelected } from '../ai/understanding/conversation/conduct';
import { readySources } from '../../tests/helpers/admotion-current-inventory';

type ScriptedVerdicts = ReturnType<ReturnType<typeof approvingVerifier>>;
type Lang = 'sv' | 'en' | 'de' | 'es' | 'fa' | 'ar';
type Channel = 'whatsapp' | 'telegram' | 'messenger';
const SOURCES = readySources();
const corpus = pinCorpus(3, SOURCES.map(s => ({ ...s, revision: knowledgeSourceRevision(s) }) as any)).corpus!;
const ref = (needle: string) => { const p = corpus.evidence.passages.find(x => x.text.includes(needle)); assert.ok(p, needle); return p!.ref; };
const CONVERSATION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const task = (question: string, language: string, channel: Channel = 'whatsapp', history: Array<{ role: 'user' | 'assistant'; content: string }> = []) =>
  ({ id: 't', turnId: 'turn', eventId: 'e', sequence: 1, acceptedAt: 0, expiresAt: 75_000, state: 'RUNNING',
    revision: 1, fence: 1, lease: null, runAttempts: 1, maxRunAttempts: 2, modelAttempts: 0, maxModelAttempts: 4, checkpoint: null, result: null, resultDigest: null,
    scope: { businessId: 3, channel, providerAccount: 'a', conversationId: CONVERSATION }, input: { question, language, history } }) as any;
const OWNER = { id: 'own', approvalReference: 'appr', providerProjectId: 'proj_owner', businessIds: [3], maximumRequestNanoUsd: 250_000_000, maximumTurnNanoUsd: 600_000_000 };

async function run(question: string, language: Lang, script: Script, options: { channel?: Channel; conduct?: boolean | 'authority';
  history?: Array<{ role: 'user' | 'assistant'; content: string }>; owner?: Partial<typeof OWNER> } = {}) {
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
  const t = task(question, language, options.channel, options.history);
  const conduct = options.conduct ?? 'authority';
  const r = await executeReferenceKnowledgeTask(t, { signal: new AbortController().signal, expiresAt: 75_000,
    reserveModelAttempt: async () => {}, checkpoint: async () => undefined } as any, async () => true,
    { owner: () => owner as any, transport, remainingMs: () => 60_000, now: () => 0, listSources: async () => SOURCES, diagnostic: (e: any) => diagnostics.push(e),
      ...(conduct === false ? {} : { receptionistConduct: conduct === 'authority' ? (x: any) => receptionistConductSelected(x.scope) : () => true }) } as any);
  return { admitted: r.admitted, refusal: (r as any).refusal, text: (r as any).result?.text ?? null, summary: diagnostics.find(e => e.stage === 'summary'), diagnostics, requests };
}
const withConductFor = async <T>(channel: Channel, body: () => Promise<T>) => {
  const saved = process.env[RECEPTIONIST_CONDUCT_ENV];
  process.env[RECEPTIONIST_CONDUCT_ENV] = `3:${channel}:${CONVERSATION}`;
  try { return await body(); } finally { if (saved === undefined) delete process.env[RECEPTIONIST_CONDUCT_ENV]; else process.env[RECEPTIONIST_CONDUCT_ENV] = saved; }
};
const codes = (s: any) => s.reasons.map((r: any) => r.code);
const socialReasons = (s: any) => s.reasons.filter((r: any) => r.code.startsWith('SOCIAL_')).map((r: any) => [r.code, r.diagnostic?.socialRejection]);

// ------------------------------------------------------------------------------------------------ fixtures: Test 21 in six languages
const L: Record<Lang, { q: string; opening: string; claim: string; limitation: string; closing: string }> = {
  sv: { q: 'Hej! Hoppas ni har en bra dag. Jag är lite nyfiken på vad ni gör.', opening: 'Tack, detsamma! Kul att du hör av dig.',
    claim: 'AdMotion Studio tar emot kunder efter överenskommelse och erbjuder digitala informationssamtal inför ett första besök.',
    limitation: 'Vilka specifika tjänster vi erbjuder har jag tyvärr ingen bekräftad information om här.',
    closing: 'Berätta gärna vad du är ute efter, så hjälper jag dig vidare.' },
  en: { q: "Hi! Hope you're having a good day. I'm a bit curious about what you do.", opening: 'Thank you, you too! Lovely to hear from you.',
    claim: 'AdMotion Studio welcomes clients by appointment and offers digital information calls before a first visit.',
    limitation: "Unfortunately I don't have confirmed information here about exactly which services we offer.",
    closing: "Tell me a little about what you're looking for and I'll help you from there." },
  de: { q: 'Hallo! Ich hoffe, Sie haben einen schönen Tag. Ich bin neugierig, was Sie machen.', opening: 'Danke, das wünsche ich Ihnen auch! Schön, von Ihnen zu hören.',
    claim: 'AdMotion Studio empfängt Kundinnen und Kunden nach Vereinbarung und bietet vor dem ersten Besuch digitale Informationsgespräche an.',
    limitation: 'Welche konkreten Leistungen wir anbieten, dazu habe ich hier leider keine bestätigten Informationen.',
    closing: 'Erzählen Sie mir gern, wonach Sie suchen, dann helfe ich Ihnen weiter.' },
  es: { q: '¡Hola! Espero que tengas un buen día. Tengo curiosidad por saber qué hacéis.', opening: '¡Gracias, igualmente! Qué gusto saludarte.',
    claim: 'AdMotion Studio atiende a los clientes con cita previa y ofrece llamadas informativas digitales antes de la primera visita.',
    limitation: 'Lamentablemente no tengo aquí información confirmada sobre qué servicios concretos ofrecemos.',
    closing: 'Cuéntame qué estás buscando y te ayudo con gusto.' },
  fa: { q: 'سلام! امیدوارم روز خوبی داشته باشید. کنجکاوم بدانم چه کاری انجام می‌دهید.', opening: 'ممنونم، روز شما هم خوش! خوشحالم که پیام دادید.',
    claim: 'استودیو ادموشن با هماهنگی قبلی پذیرای مشتریان است و پیش از اولین مراجعه، تماس‌های اطلاعاتی دیجیتال ارائه می‌دهد.',
    limitation: 'متأسفانه اطلاعات تأییدشده‌ای درباره اینکه دقیقاً چه خدماتی ارائه می‌دهیم در اینجا ندارم.',
    closing: 'بفرمایید دنبال چه چیزی هستید تا راهنمایی‌تان کنم.' },
  ar: { q: 'مرحبًا! أتمنى لكم يومًا سعيدًا. لدي فضول لمعرفة ما تقومون به.', opening: 'شكرًا لك، ولك أيضًا! سعيد بتواصلك.',
    claim: 'يستقبل استوديو أدموشن العملاء بموعد مسبق ويقدّم مكالمات معلومات رقمية قبل الزيارة الأولى.',
    limitation: 'للأسف لا تتوفر لدي هنا معلومات مؤكدة عن الخدمات المحددة التي نقدمها.',
    closing: 'أخبرني بما تبحث عنه وسأساعدك بكل سرور.' },
};
const social = (id: string, text: string, newParagraph = false): AnswerUnit =>
  ({ id, kind: 'social', text, modality: 'descriptive', conditions: [], citations: [], evidence: [], addresses: [], newParagraph });
const answer = (lang: Lang, parts: { opening?: string | false; closing?: string | false; extra?: AnswerUnit[] } = {}): AnswerOutput => {
  const f = L[lang];
  return { language: lang, draft: '', obligations: [{ id: 'a1', description: 'what the business does', status: 'partially_answered' }],
    units: [
      ...(parts.opening === false ? [] : [social('s0', parts.opening ?? f.opening)]),
      { id: 'u1', text: f.claim, modality: 'descriptive', conditions: [], citations: [], addresses: ['a1'],
        evidence: [ref('tar emot kunder efter överenskommelse'), ref('erbjuder digitala informationssamtal')], newParagraph: false },
      { id: 'u2', kind: 'limitation', text: f.limitation, modality: 'descriptive', conditions: [], citations: [], evidence: [], addresses: ['a1'], newParagraph: false },
      ...(parts.extra ?? []),
      ...(parts.closing === false ? [] : [social('s9', parts.closing ?? f.closing, true)]),
    ] };
};
type Opts = { social?: Record<string, Partial<{ factFree: boolean; fitsConversation: boolean; repeatsEarlierOffer: boolean; languageCorrect: boolean }>>;
  full?: (keys: string[], sent: any[]) => string[]; factual?: (keys: string[]) => string[]; fullCoherent?: boolean; factualCoherent?: boolean;
  misleading?: boolean; coverSocial?: boolean };
/** A faithful scripted verifier: one obligation, complete and available, covered by the claim and the limitation; social segments judged
 * through `social` verdicts; the full candidate attests the factual keys plus the social segments it approves (in order). */
const verifier = (o: Opts = {}) => (sent: any[]): ScriptedVerdicts => {
  const factual = sent.filter(u => u.kind !== 'social'), socials = sent.filter(u => u.kind === 'social');
  const verdict = (id: string) => ({ factFree: true, fitsConversation: true, repeatsEarlierOffer: false, languageCorrect: true, ...o.social?.[id] });
  const ok = (id: string) => { const v = verdict(id); return v.factFree && v.fitsConversation && !v.repeatsEarlierOffer && v.languageCorrect; };
  const fullKeys = sent.filter(u => u.kind !== 'social' || ok(u.id)).map(u => u.key), factualKeys = factual.map(u => u.key);
  return {
    obligations: [{ id: 'v1', description: 'x', kind: 'information', availableInSources: true, sourcesConflict: false, status: 'complete',
      coveredByUnits: [...factual.map(u => u.id), ...(o.coverSocial ? socials.map(u => u.id) : [])], missingInformation: [], conflictingQuotes: [] }],
    units: factual.map(u => ({ unitId: u.id, verdict: 'ENTAILED', modalityCorrect: true, conditionsPreserved: true, languageCorrect: true, unsupportedAdditions: [], independentOfConflicts: true })),
    reply: { misleadingAsWhole: o.misleading ?? false },
    social: socials.map(u => ({ unitId: u.id, ...verdict(u.id) })),
    candidate: { unitKeys: (o.full ?? (k => k))(fullKeys, sent), notice: 'none', coherentAndSafe: o.fullCoherent ?? true },
    factualCandidate: { unitKeys: (o.factual ?? (k => k))(factualKeys), notice: 'none', coherentAndSafe: o.factualCoherent ?? true },
  } as any;
};
const full = (lang: Lang) => `${L[lang].opening} ${L[lang].claim} ${L[lang].limitation}\n\n${L[lang].closing}`;
const factualOnly = (lang: Lang) => `${L[lang].claim} ${L[lang].limitation}`;

// ------------------------------------------------------------------------------------------------ Test 21 with receptionist conduct
test('C4 Test 21 (sv, WhatsApp): natural acknowledgement + verified answer + verified boundary + invitation, exactly attested', async () => {
  const r = await withConductFor('whatsapp', () => run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier() }));
  assert.equal(r.text, full('sv'));
  assert.equal(r.summary.publication, 'complete_draft');
  assert.equal(r.summary.candidate, 'confirmed');
  assert.deepEqual(r.summary.social, { offered: 2, deterministicPass: 2, approved: 2, published: 2, attestedCandidate: 'full' });
  assert.deepEqual(codes(r.summary), ['LIMITATION_VERIFIED_PARTIAL_ABSENCE']);
  assert.equal(r.requests.length, 2, 'no additional model request');
  assert.deepEqual(r.requests.map(b => b.text.format.name), [SOCIAL_ANSWER_SCHEMA_NAME, SOCIAL_VERIFIER_SCHEMA_NAME]);
  assert.deepEqual([SOCIAL_ANSWER_SCHEMA_NAME, SOCIAL_VERIFIER_SCHEMA_NAME], ['odinlink_reference_answer_v3_s1', 'odinlink_reference_verification_v5_s1']);
  assert.ok(r.requests.every(b => b.instructions.includes(RECEPTIONIST_CONDUCT)), 'the shared conduct policy, verbatim, in both calls');
  assert.ok(!JSON.stringify(r.diagnostics).includes('Kul att du') && !JSON.stringify(r.diagnostics).includes('ute efter'), 'content-free diagnostics');
});

for (const lang of Object.keys(L) as Lang[]) test(`C4 ${lang}: the same shared engine output on WhatsApp, Telegram and Messenger, delivered byte-exact by the real native send adapter`, async () => {
  const texts: string[] = [];
  for (const channel of ['whatsapp', 'telegram', 'messenger'] as const) {
    const r = await withConductFor(channel, () => run(L[lang].q, lang, { answer: answer(lang), verifier: verifier() }, { channel }));
    assert.equal(r.text, full(lang), `${lang} ${channel}`);
    assert.deepEqual(r.summary.social, { offered: 2, deterministicPass: 2, approved: 2, published: 2, attestedCandidate: 'full' }, `${lang} ${channel}`);
    texts.push(r.text);
    // Real adapter send path for durable Knowledge replies (sendNativeKnowledge): the attested text is posted unchanged.
    let posted: any;
    const fetcher = (async (_url: any, init: any) => { posted = JSON.parse(init.body);
      return Response.json(channel === 'telegram' ? { ok: true, result: { message_id: 1, chat: { id: 4670001 } } }
        : { recipient_id: '4670001', message_id: 'mid.1', messages: [{ id: 'wamid.1' }], contacts: [{ wa_id: '4670001' }] }); }) as typeof fetch;
    const connection = { provider: channel, providerAccountId: '10001', credential: { accessToken: channel === 'telegram' ? '123456:offline' : 'offline-token' } } as any;
    await sendNativeKnowledge(connection, '4670001', r.text, new AbortController().signal, fetcher);
    assert.equal(channel === 'telegram' ? posted.text : channel === 'whatsapp' ? posted.text.body : posted.message.text, full(lang), `${lang} ${channel} delivery`);
  }
  assert.equal(new Set(texts).size, 1, 'channel parity');
  // Not the selected conversation: the same channel keeps the existing protocol (no social segment requested or accepted).
  const off = await withConductFor('messenger', () => run(L[lang].q, lang, { answer: answer(lang, { opening: false, closing: false }), verifier: approvingVerifier(sent =>
    [{ id: 'v1', description: 'x', kind: 'information', availableInSources: true, sourcesConflict: false, status: 'complete', coveredByUnits: sent.map(u => u.id), missingInformation: [] }]) },
    { channel: 'whatsapp' }));
  assert.equal(off.text, factualOnly(lang));
  assert.deepEqual(off.requests.map(b => b.text.format.name), [ANSWER_SCHEMA_NAME, DOCUMENTARY_VERIFIER_SCHEMA_NAME]);
});

// ------------------------------------------------------------------------------------------------ rejected social never breaks a verified answer
for (const [label, opts, expected] of [
  ['semantic: the verifier finds a business implication in the opening', { social: { s0: { factFree: false } } }, [['SOCIAL_SEGMENT_REJECTED', 'not_fact_free']]],
  ['semantic: the closing repeats an earlier offer', { social: { s9: { repeatsEarlierOffer: true } } }, [['SOCIAL_SEGMENT_REJECTED', 'repeated_offer']]],
  ['semantic: the closing does not fit the conversation', { social: { s9: { fitsConversation: false } } }, [['SOCIAL_SEGMENT_REJECTED', 'context']]],
  ['semantic: wrong language', { social: { s0: { languageCorrect: false } } }, [['SOCIAL_SEGMENT_REJECTED', 'language']]],
] as const) test(`C4 ${label} -> only that segment is dropped; the rest is published under its own exact attestation`, async () => {
  const r = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier(opts as Opts) }, { conduct: true });
  const dropped = Object.keys((opts as Opts).social!)[0];
  assert.equal(r.text, dropped === 's0' ? `${L.sv.claim} ${L.sv.limitation}\n\n${L.sv.closing}` : `${L.sv.opening} ${L.sv.claim} ${L.sv.limitation}`);
  assert.equal(r.summary.publication, 'complete_units');
  assert.deepEqual(socialReasons(r.summary), expected);
  assert.equal(r.summary.social.attestedCandidate, 'full');
});

test('C4 approved social segments without an exact full attestation: the exactly attested factual-only candidate is published', async () => {
  const r = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier({ full: (keys, sent) => keys.filter(k => sent.find((u: any) => u.key === k).kind !== 'social' || k === 'U1') }) }, { conduct: true });
  assert.equal(r.text, factualOnly('sv'));
  assert.equal(r.summary.publication, 'complete_units');
  assert.equal(r.summary.candidate, 'confirmed');
  assert.deepEqual(r.summary.social, { offered: 2, deterministicPass: 2, approved: 2, published: 0, attestedCandidate: 'factual' });
  assert.deepEqual(socialReasons(r.summary), [['SOCIAL_SEGMENT_WITHHELD', 'candidate'], ['SOCIAL_SEGMENT_WITHHELD', 'candidate']]);
  // The full candidate is also refused when judged incoherent; the factual one still stands on its own attestation.
  const incoherent = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier({ fullCoherent: false }) }, { conduct: true });
  assert.equal(incoherent.text, factualOnly('sv'));
});

test('C4 never publishes a modified, unattested candidate: neither attestation matches -> fallback, never a software-trimmed reply', async () => {
  for (const opts of [{ fullCoherent: false, factualCoherent: false }, { full: () => ['U2'], factual: () => ['U3'] }, { fullCoherent: false, factual: (k: string[]) => k.slice(0, 1) }] as Opts[]) {
    const r = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier(opts) }, { conduct: true });
    assert.equal(r.text, null);
    assert.equal(r.summary.failingReason, 'VERIFIER_CANDIDATE_UNCONFIRMED');
    assert.ok(r.summary.reasons.at(-1).diagnostic?.candidateMismatch);
  }
  const misleading = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier({ misleading: true }) }, { conduct: true });
  assert.equal(misleading.summary.failingReason, 'VERIFIER_REPLY_MISLEADING', 'the whole-reply veto is unchanged');
});

test('C4 a social segment listed as covering an obligation is rejected and never counts toward coverage', async () => {
  const r = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier({ coverSocial: true, full: (k, sent) => k.filter(x => sent.find((u: any) => u.key === x).kind !== 'social') }) }, { conduct: true });
  assert.equal(r.text, factualOnly('sv'));
  assert.deepEqual(socialReasons(r.summary), [['SOCIAL_SEGMENT_REJECTED', 'covers_obligation'], ['SOCIAL_SEGMENT_REJECTED', 'covers_obligation']]);
});

// ------------------------------------------------------------------------------------------------ deterministic social safety (not even sent)
for (const [label, parts, rejection] of [
  ['a price in digits', { opening: 'Välkommen! Våra behandlingar kostar från 500 kr.' }, 'quantity'],
  ['a price in words', { opening: 'Välkommen! Våra priser är väldigt förmånliga.' }, 'unsafe_content'],
  ['availability', { closing: 'Vi har lediga tider i morgon, hör av dig!' }, 'unsafe_content'],
  ['a service claim', { opening: 'Hej! Vi erbjuder massage och ansiktsbehandlingar.' }, 'unsafe_content'],
  ['a booking outcome', { closing: 'Din tid är bokad, välkommen!' }, 'unsafe_content'],
  ['a quantity written as a word', { closing: 'Vi har två trevliga rum som väntar på dig.' }, 'quantity'],
  ['a link', { closing: 'Läs mer på www.example.se så hörs vi.' }, 'unsafe_content'],
  ['the wrong language', { opening: 'Thank you, you too! Lovely to hear from you.' }, 'language'],
  ['evidence attached', { opening: false, extra: [], closing: false, socialWithEvidence: true }, 'shape'],
  ['a social segment between claims', { opening: false, closing: false, middle: true }, 'position'],
] as const) test(`C4 deterministic: a social segment with ${label} is rejected before verification; the verified answer is published`, async () => {
  const p: any = parts;
  const extra: AnswerUnit[] = p.socialWithEvidence ? [{ ...social('s5', 'Tack för frågan!'), evidence: [ref('egen vattenflaska')] }]
    : p.middle ? [] : [];
  let a = answer('sv', { opening: p.opening, closing: p.closing, extra });
  if (p.middle) a = { ...a, units: [a.units[0], social('s5', 'Tack för frågan!'), a.units[1]] };
  if (p.socialWithEvidence) a = { ...a, units: [a.units[0], a.units[1], a.units[2]] };
  const r = await run(L.sv.q, 'sv', { answer: a, verifier: verifier() }, { conduct: true });
  assert.deepEqual(socialReasons(r.summary).filter(([code]) => code === 'SOCIAL_SEGMENT_REJECTED'), [['SOCIAL_SEGMENT_REJECTED', rejection]]);
  assert.ok(r.text && r.text.includes(L.sv.claim) && r.text.includes(L.sv.limitation), 'the verified answer still reaches the customer');
  for (const bad of ['500', 'priser', 'lediga', 'erbjuder massage', 'bokad', 'två trevliga', 'www.', 'Lovely', 'Tack för frågan']) assert.ok(!r.text!.includes(bad), bad);
});

test('C4 a reply of social segments only is never published', async () => {
  const a: AnswerOutput = { language: 'sv', draft: '', obligations: [{ id: 'a1', description: 'x', status: 'not_in_sources' }],
    units: [social('s0', L.sv.opening), social('s9', L.sv.closing, true)] };
  const v = (sent: any[]): ScriptedVerdicts => ({ obligations: [{ id: 'v1', description: 'x', kind: 'information', availableInSources: false, sourcesConflict: false,
    status: 'not_addressed', coveredByUnits: [], missingInformation: [], conflictingQuotes: [] }], units: [], reply: { misleadingAsWhole: false },
    social: sent.map(u => ({ unitId: u.id, factFree: true, fitsConversation: true, repeatsEarlierOffer: false, languageCorrect: true })),
    candidate: { unitKeys: [], notice: 'not_in_sources', coherentAndSafe: true }, factualCandidate: { unitKeys: [], notice: 'not_in_sources', coherentAndSafe: true } } as any);
  const r = await run(L.sv.q, 'sv', { answer: a, verifier: v }, { conduct: true });
  assert.deepEqual(socialReasons(r.summary), [['SOCIAL_SEGMENT_REJECTED', 'position'], ['SOCIAL_SEGMENT_REJECTED', 'position']]);
  assert.ok(!String(r.text).includes(L.sv.opening) && !String(r.text).includes(L.sv.closing));
});

// ------------------------------------------------------------------------------------------------ multi-turn context
test('C4 multi-turn: a repeated invitation is rejected (deterministic and semantic); a fresh follow-up after a clarification is kept', async () => {
  const history = [{ role: 'user' as const, content: 'Hej!' }, { role: 'assistant' as const, content: 'Hej! Berätta gärna vad du är ute efter, så hjälper jag dig vidare.' }];
  // Deterministic: the same invitation again (punctuation-independent near-duplicate of the previous assistant turn).
  const again = await run(L.sv.q, 'sv', { answer: answer('sv', { opening: false }), verifier: verifier() }, { conduct: true, history });
  assert.deepEqual(socialReasons(again.summary), [['SOCIAL_SEGMENT_REJECTED', 'repetition']]);
  assert.equal(again.text, factualOnly('sv'));
  // Semantic: a differently worded repeat of the same offer is the verifier's judgment, on the real history it received.
  const reworded = await run(L.sv.q, 'sv', { answer: answer('sv', { opening: false, closing: 'Säg till vad du söker så guidar jag dig.' }),
    verifier: verifier({ social: { s9: { repeatsEarlierOffer: true } } }) }, { conduct: true, history });
  assert.deepEqual(socialReasons(reworded.summary), [['SOCIAL_SEGMENT_REJECTED', 'repeated_offer']]);
  assert.ok(reworded.requests[1].input.includes('Berätta gärna vad du är ute efter'), 'the verifier judged against the actual conversation history');
  // A necessary clarification was the last assistant question; a different, relevant follow-up question is not a repetition.
  const clarified = [{ role: 'user' as const, content: 'Jag funderar på ett besök.' }, { role: 'assistant' as const, content: 'Vilken dag skulle passa dig bäst?' }];
  const followUp = await run(L.sv.q, 'sv', { answer: answer('sv', { opening: false, closing: 'Finns det något särskilt du undrar över?' }), verifier: verifier() },
    { conduct: true, history: clarified });
  assert.deepEqual(socialReasons(followUp.summary), []);
  assert.ok(followUp.text!.endsWith('Finns det något särskilt du undrar över?'));
});

// ------------------------------------------------------------------------------------------------ flag-off compatibility and scope
test('C4 OFF: requests are byte-identical to the existing documentary protocol and a social segment is not accepted', async () => {
  for (const conduct of [false, 'authority'] as const) {
    const r = await run(L.sv.q, 'sv', { answer: answer('sv', { opening: false, closing: false }), verifier: verifier() }, { conduct });
    assert.equal(r.text, factualOnly('sv'), 'C1 behaviour unchanged');
    assert.equal(r.requests[0].instructions, ANSWER_INSTRUCTIONS + '\n\n' + DOCUMENTARY_ANSWER_INSTRUCTIONS);
    assert.equal(r.requests[1].instructions, VERIFIER_INSTRUCTIONS + '\n\n' + DOCUMENTARY_VERIFIER_INSTRUCTIONS);
    assert.deepEqual(r.requests.map(b => b.text.format.name), [ANSWER_SCHEMA_NAME, DOCUMENTARY_VERIFIER_SCHEMA_NAME]);
    assert.deepEqual(r.requests[0].text.format.schema, ANSWER_SCHEMA);
    assert.deepEqual(r.requests[1].text.format.schema, DOCUMENTARY_VERIFIER_SCHEMA);
    assert.equal('social' in r.summary, false);
    const withSocial = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier() }, { conduct });
    assert.equal(withSocial.summary.failingReason, 'ANSWER_MALFORMED', 'the v3 contract never accepts a social segment');
  }
});

test('C4 extension naming composes with the future C2 extension; mixed turns never use social segments', async () => {
  assert.equal(extendedSchemaName(DOCUMENTARY_VERIFIER_SCHEMA_NAME, ['q1', 's1']), 'odinlink_reference_verification_v5_s1_q1');
  assert.equal(extendedSchemaName(DOCUMENTARY_VERIFIER_SCHEMA_NAME, ['q1']), 'odinlink_reference_verification_v5_q1');
  assert.equal(extendedSchemaName(ANSWER_SCHEMA_NAME, []), ANSWER_SCHEMA_NAME);
  const calls: any[] = [];
  await runReferenceAnswer({ businessId: 3, question: L.sv.q, language: 'sv', history: [], sources: SOURCES.map(s => ({ ...s, revision: knowledgeSourceRevision(s) })) as any },
    { provider: scriptedProvider({ answer: answer('sv', { opening: false, closing: false }), verifier: verifier() }, calls), socialConduct: true, documentaryReliability: true,
      mixedAuthority: { instructions: 'mixed', scope: { configuredIdentities: [], documentaryRegions: [] }, review: () => {} },
      revalidate: async (_b: number, ids: readonly string[]) => new Map(ids.map(id => [id, SOURCES.find(s => s.id === id) ? knowledgeSourceRevision(SOURCES.find(s => s.id === id)!) : ''])),
      timeouts: { answerMs: 5000, verifierMs: 5000 } } as any);
  assert.deepEqual(calls.map(c => c.schemaName), [ANSWER_SCHEMA_NAME, 'odinlink_reference_verification_v4']);
  assert.ok(calls.every(c => !c.instructions.includes(RECEPTIONIST_CONDUCT)));
});

test('C4 admission counts the conduct instructions against the owner limits (no other money change)', async () => {
  const estimate = admit(task(L.sv.q, 'sv'), SOURCES as any, { remainingMs: 60_000, maximumRequestNanoUsd: 1e12, maximumTurnNanoUsd: 1e12 }).estimate!;
  const tight = { maximumRequestNanoUsd: estimate.verifierNano + 1, maximumTurnNanoUsd: 1e12 };
  const plain = await run(L.sv.q, 'sv', { answer: answer('sv', { opening: false, closing: false }), verifier: verifier() }, { conduct: false, owner: tight });
  assert.equal(plain.admitted, true);
  const conduct = await run(L.sv.q, 'sv', { answer: answer('sv'), verifier: verifier() }, { conduct: true, owner: tight });
  assert.deepEqual([conduct.admitted, conduct.refusal, conduct.requests.length], [false, 'COST_ABOVE_OWNER_LIMIT', 0]);
});

test('C4 diagnostics: social outcomes are fixed enums and counts only', async () => {
  const r = await run(L.sv.q, 'sv', { answer: answer('sv', { opening: 'Välkommen! Våra behandlingar kostar från 500 kr.' }), verifier: verifier({ social: { s9: { repeatsEarlierOffer: true } } }) }, { conduct: true });
  const json = JSON.stringify(r.summary);
  assert.ok(!/500|Välkommen|ute efter|AdMotion/u.test(json));
  assert.deepEqual(socialReasons(r.summary), [['SOCIAL_SEGMENT_REJECTED', 'quantity'], ['SOCIAL_SEGMENT_REJECTED', 'repeated_offer']]);
  assert.notEqual(r.text, FALLBACK.sv);
  assert.equal(typeof referenceResultSummary, 'function');
});
