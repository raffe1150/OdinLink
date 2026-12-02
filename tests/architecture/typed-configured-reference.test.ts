import test from 'node:test';
import assert from 'node:assert/strict';
import { incidentChannels } from '../helpers/p0-incident-knowledge';
import { directServiceQuestions, serviceFactText } from '../fixtures/direct-service-questions';
import { knowledgeSourceRevision } from '../../knowledge';
import { pinCorpus } from '../../src/experimental/knowledge-reference/corpus';
import { approvingVerifier, scriptedProvider, type SentUnit } from '../../src/experimental/knowledge-reference/eval/scripted';
import type { AnswerOutput, AnswerUnit, Language, ProviderRequest, VerifierOutput } from '../../src/experimental/knowledge-reference/types';
import { configuredEvidence, evaluateMixedReference, meaning, virtualSource, type Obligation, type Snapshot, type Turn } from './typed-configured-reference';

const service = { id: 'consultation', name: 'Video Consultation', active: true, businessId: 77,
  price: 700, currency: 'SEK', durationMinutes: 45 };
const document = (id: string, content: string) => ({
  id, content, createdAt: '2026-01-01', updatedAt: '2026-01-01', title: id, type: 'text' as const, status: 'ready' as const, businessId: 77, metadata: {},
});
const docs = [
  document('parking', 'Visitor parking is in the north garage. Parking spaces cannot be reserved.'),
  document('access', 'The step-free entrance is beside reception.'),
  document('lateness', 'If you are more than 15 minutes late, staff reassess the visit. The visit is not automatically cancelled.'),
  document('historical-price', 'A previous brochure listed Video Consultation at 900 EUR.'),
  document('unrelated', 'Lost property is kept for up to 21 days.'),
];
const price: Obligation = { subject: service.id, attribute: 'price', scope: 'current_tenant_catalog', authority: 'configured', qualifiers: ['currency'] };
const duration: Obligation = { ...price, attribute: 'duration', qualifiers: ['minutes'] };
const parking: Obligation = { subject: 'visitor parking', attribute: 'location and conditions', scope: 'site visit', authority: 'documentary', qualifiers: ['no reservation'] };
const access: Obligation = { ...parking, subject: 'accessible entrance', attribute: 'location', qualifiers: ['step-free'] };
const late: Obligation = { ...parking, subject: 'late visit', attribute: 'consequences', qualifiers: ['more than 15 minutes', 'no automatic cancellation'] };

type Localized = readonly [parkingQuestion: string, parkingReply: string, accessQuestion: string, accessReply: string, lateQuestion: string, lateReply: string];
const localized: Record<Language, Localized> = {
  en: ['Where can I park?', 'Visitor parking is in the north garage and spaces cannot be reserved.', 'Where is the step-free entrance?', 'The step-free entrance is beside reception.', 'What happens if I arrive 20 minutes late?', 'If you are more than 15 minutes late, staff reassess your visit. It is not automatically cancelled.'],
  sv: ['Var kan jag parkera?', 'Besöksparkeringen ligger i norra garaget och platserna kan inte reserveras.', 'Var finns den tillgängliga ingången?', 'Den stegfria ingången ligger bredvid receptionen.', 'Vad händer om jag blir 20 minuter sen?', 'Om du är mer än 15 minuter sen gör personalen en ny bedömning. Besöket avbokas inte automatiskt.'],
  de: ['Wo kann ich parken?', 'Besucher parken in der Nordgarage. Plätze können nicht reserviert werden.', 'Wo ist der stufenlose Eingang?', 'Der stufenlose Eingang liegt neben der Rezeption.', 'Was passiert, wenn ich 20 Minuten zu spät komme?', 'Bei mehr als 15 Minuten Verspätung prüft das Personal den Besuch erneut. Er wird nicht automatisch abgesagt.'],
  es: ['¿Dónde puedo aparcar?', 'El aparcamiento para visitantes está en el garaje norte y no se pueden reservar plazas.', '¿Dónde está la entrada sin escalones?', 'La entrada sin escalones está junto a recepción.', '¿Qué pasa si llego 20 minutos tarde?', 'Si llegas más de 15 minutos tarde, el personal vuelve a evaluar la visita. No se cancela automáticamente.'],
  fa: ['کجا می‌توانم پارک کنم؟', 'پارکینگ بازدیدکنندگان در گاراژ شمالی است و جای پارک رزرو نمی‌شود.', 'ورودی بدون پله کجاست؟', 'ورودی بدون پله کنار پذیرش است.', 'اگر ۲۰ دقیقه دیر برسم چه می‌شود؟', 'اگر بیش از ۱۵ دقیقه دیر برسید، کارکنان مراجعه را دوباره بررسی می‌کنند. مراجعه خودکار لغو نمی‌شود.'],
  ar: ['أين يمكنني ركن السيارة؟', 'موقف الزوار في المرآب الشمالي ولا يمكن حجز الأماكن.', 'أين المدخل الخالي من الدرج؟', 'المدخل الخالي من الدرج بجوار الاستقبال.', 'ماذا يحدث إذا تأخرت عشرين دقيقة؟', 'إذا تأخرت أكثر من ١٥ دقيقة فسيعيد الموظفون تقييم الزيارة. لا تُلغى الزيارة تلقائيًا.'],
};
const turnFor = (language: Language, channel: Turn['scope']['channel'], question: string): Turn => ({
  scope: { businessId: 77, channel, providerAccount: 'offline-account', conversationId: 'offline-conversation' },
  language, question, history: [],
});
const fixture = (turn: Turn): Snapshot => ({ scope: turn.scope, services: [service], documents: docs });
type Recipe = Readonly<{ index: number; text: string; source?: string }>;

function scriptedCase(turn: Turn, snapshot: Snapshot, independent: readonly Obligation[], recipes: readonly Recipe[], options: {
  answerObligations?: readonly Obligation[]; verifierObligations?: readonly Obligation[];
  rejected?: readonly number[]; missing?: readonly number[]; conflict?: boolean;
} = {}) {
  const virtual = configuredEvidence(turn, snapshot).map(virtualSource);
  const corpus = pinCorpus(turn.scope.businessId, [...snapshot.documents.map(s => ({ ...s, revision: knowledgeSourceRevision(s) })),
    ...virtual]).corpus!;
  const answerObligations = options.answerObligations ?? independent;
  const verifierObligations = options.verifierObligations ?? independent;
  const units: AnswerUnit[] = recipes.map(({ index, text, source }) => {
    const id = source ?? virtual.find(s => JSON.parse(s.content).attribute === independent[index].attribute)?.id;
    const evidence = corpus.evidence.passages.filter(p => p.sourceId === id).map(p => p.ref);
    return { id: 'u' + index, text, conditions: [], modality: 'descriptive', citations: [], evidence, addresses: ['a' + index] };
  });
  const answer: AnswerOutput = { language: turn.language, draft: '', units,
    obligations: answerObligations.map((obligation, i) => ({ id: 'a' + i, description: meaning(obligation),
      status: recipes.some(r => r.index === i) ? 'answered' : 'not_in_sources' })) };
  const approvals = approvingVerifier(sent => verifierObligations.map((obligation, i) => {
    const coveredByUnits = sent.filter(unit => unit.id === 'u' + i).map(unit => unit.id);
    const conflict = options.conflict === true && i === 0;
    return { id: 'v' + i, description: meaning(obligation), kind: 'information', availableInSources: true,
      sourcesConflict: conflict, conflictingQuotes: conflict ? [
        { sourceId: virtual[0].id, quote: virtual[0].content },
        { sourceId: 'historical-price', quote: snapshot.documents.find(s => s.id === 'historical-price')!.content },
      ] : [],
      status: coveredByUnits.length ? 'complete' : 'not_addressed', coveredByUnits,
      missingInformation: options.missing?.includes(i) || !coveredByUnits.length ? ['fixture scope or value not independently verified'] : [],
    };
  }));
  const calls: ProviderRequest[] = [];
  const provider = scriptedProvider({ answer, verifier: (sent: readonly SentUnit[]): VerifierOutput => {
    const out = approvals(sent);
    return { ...out, units: out.units.map(unit => options.rejected?.includes(Number(unit.unitId.slice(1)))
      ? { ...unit, verdict: 'NOT_ENTAILED', conditionsPreserved: false } : unit),
      obligations: out.obligations.map((o, i) => options.missing?.includes(i) ? { ...o, status: 'incomplete' } : o) };
  } }, calls);
  return { provider, calls, virtual };
}

for (const channel of incidentChannels) for (const language of Object.keys(localized) as Language[]) {
  test(`${channel}/${language} configured and full documentary sources pass scripted independent verification`, async () => {
    const [priceQuestion, durationQuestion] = directServiceQuestions[language](service.name);
    const [parkingQuestion, parkingReply, accessQuestion, accessReply, lateQuestion, lateReply] = localized[language];
    for (const [serviceQuestion, item, documentQuestion, docItem, docReply, source] of [
      [priceQuestion, price, parkingQuestion, parking, parkingReply, 'parking'],
      [durationQuestion, duration, accessQuestion, access, accessReply, 'access'],
      [priceQuestion, price, lateQuestion, late, lateReply, 'lateness'],
    ] as const) {
      const turn = turnFor(language, channel, `${serviceQuestion} ${documentQuestion}`);
      const snapshot = fixture(turn), obligations = [item, docItem];
      const scripted = scriptedCase(turn, snapshot, obligations, [
        { index: 0, text: configuredReply(language, item.attribute) },
        { index: 1, text: docReply, source },
      ]);
      const outcome = await evaluateMixedReference(turn, obligations, async () => snapshot, scripted.provider);
      assert.equal(outcome.outcome, 'complete', JSON.stringify(outcome.result?.reasons));
      assert.ok(outcome.result?.text.includes(docReply));
      assert.deepEqual(outcome.result!.citedSources.map(s => s.id), [scripted.virtual[0].id, source]);
      assert.deepEqual(scripted.calls.map(c => c.role), ['answer', 'verifier']);
      for (const call of scripted.calls) {
        assert.ok(call.input.includes(JSON.stringify(turn.question)));
        for (const s of docs) assert.ok(call.input.includes(s.content.split('. ')[0]), s.id);
        assert.ok(call.input.includes('Current tenant configured service evidence'));
      }
      assert.equal(await outcome.authorize!('finalize'), true);
      assert.equal(await outcome.authorize!('delivery'), true);
    }
  });
}

const mixedTurn = turnFor('en', 'telegram', `${directServiceQuestions.en(service.name)[0]} ${localized.en[0]}`);
const configuredReply = (language: Language, attribute: string) => {
  // Retain the exact catalog label while supplying enough local-language text
  // to exercise the existing RTL language guard.
  if (language === 'fa') return attribute === 'price'
    ? 'هزینه فعلی این خدمت در فهرست خدمات برای Video Consultation برابر با ۷۰۰ کرون سوئد (SEK) است.'
    : 'مدت‌زمان تعیین‌شده در فهرست خدمات برای Video Consultation برابر با ۴۵ دقیقه است.';
  if (language === 'ar') return attribute === 'price'
    ? 'السعر الحالي لهذه الخدمة في قائمة الخدمات لدى الاستوديو، Video Consultation، هو ٧٠٠ كرونة سويدية (SEK).'
    : 'المدة المحددة لهذه الخدمة في قائمة الخدمات لدى الاستوديو، Video Consultation، هي ٤٥ دقيقة.';
  return serviceFactText[language](service.name, 700, 'SEK', 45, attribute === 'price' ? 0 : 1);
};

const standard = [{ index: 0, text: 'Video Consultation costs 700 SEK.' }, { index: 1, text: localized.en[1], source: 'parking' }];

test('independent semantic identity rejects equal counts, substituted scopes, missing and duplicate obligations', async () => {
  const snapshot = fixture(mixedTurn), expected = [price, parking];
  for (const options of [
    { verifierObligations: [price, { ...parking, scope: 'staff parking' }] },
    { verifierObligations: [price, price] },
    { verifierObligations: [parking, price] },
    { answerObligations: [price, price] },
    { verifierObligations: [parking] },
  ]) {
    const { provider } = scriptedCase(mixedTurn, snapshot, expected, standard, options);
    const result = await evaluateMixedReference(mixedTurn, expected, async () => snapshot, provider);
    assert.equal(result.outcome, 'unaligned');
    assert.equal(result.authorize, undefined);
  }
});

test('same-scope rival price cannot be borrowed from a document, while an independently identified conflict permits partial recovery', async () => {
  const snapshot = { ...fixture(mixedTurn), documents: docs.map(d => d.id !== 'historical-price' ? d
    : { ...d, content: 'The current price for Video Consultation is 900 EUR.' }) };
  const wrong = scriptedCase(mixedTurn, snapshot, [price, parking], [
    { index: 0, text: 'Video Consultation costs 900 EUR.', source: 'historical-price' }, standard[1],
  ]);
  assert.equal((await evaluateMixedReference(mixedTurn, [price, parking], async () => snapshot, wrong.provider)).outcome, 'wrong_authority');
  const conflict = scriptedCase(mixedTurn, snapshot, [price, parking], standard, { conflict: true });
  const response = await evaluateMixedReference(mixedTurn, [price, parking], async () => snapshot, conflict.provider);
  assert.equal(response.outcome, 'partial', JSON.stringify(response.result?.reasons));
  assert.match(response.result!.text, /north garage/u);
  assert.doesNotMatch(response.result!.text, /700|900/u);
});

test('partial answer withholds scripted wrong service, currency, units, omitted fact or unsupported absence', async () => {
  const durationTurn = turnFor('en', 'telegram', `${directServiceQuestions.en(service.name)[1]} ${localized.en[0]}`);
  const cases = [
    { turn: mixedTurn, obligation: price, text: 'Skin Assessment costs 700 SEK.' },
    { turn: mixedTurn, obligation: price, text: 'Video Consultation costs 700 EUR.' },
    { turn: durationTurn, obligation: duration, text: 'Video Consultation lasts 45 hours.' },
    { turn: mixedTurn, obligation: price, text: 'Video Consultation has no mandatory additional charges.' },
  ];
  for (const c of cases) {
    const snapshot = fixture(c.turn);
    const { provider } = scriptedCase(c.turn, snapshot, [c.obligation, parking], [{ index: 0, text: c.text }, standard[1]], { rejected: [0] });
    const output = await evaluateMixedReference(c.turn, [c.obligation, parking], async () => snapshot, provider);
    assert.equal(output.outcome, 'partial');
    assert.ok(!output.result!.text.includes(c.text));
    assert.ok(output.result!.text.includes(localized.en[1]));
  }
  const snapshot = fixture(mixedTurn), missingParking = 'Visitor parking is in the north garage.';
  const { provider } = scriptedCase(mixedTurn, snapshot, [price, parking],
    [standard[0], { index: 1, text: missingParking, source: 'parking' }], { missing: [1] });
  const omitted = await evaluateMixedReference(mixedTurn, [price, parking], async () => snapshot, provider);
  assert.equal(omitted.outcome, 'partial');
  assert.match(omitted.result!.text, /700 SEK/u);
  assert.doesNotMatch(omitted.result!.text, /north garage/u);
});

test('missing, inactive, ambiguous or malformed service keeps verified documentary siblings', async () => {
  for (const services of [[], [{ ...service, active: false }], [{ ...service, id: '' }],
    [{ ...service, currency: 'bad' }], [service, { ...service, id: 'other' }],
    [service, { ...service, id: 'other', name: 'Other Service', aliases: [service.name] }]]) {
    const snapshot = { ...fixture(mixedTurn), services };
    assert.deepEqual(configuredEvidence(mixedTurn, snapshot), []);
    const { provider } = scriptedCase(mixedTurn, snapshot, [price, parking], [standard[1]]);
    const response = await evaluateMixedReference(mixedTurn, [price, parking], async () => snapshot, provider);
    assert.equal(response.outcome, 'partial');
    assert.equal(response.result!.publication, 'partial_verified_recovery');
    assert.deepEqual(response.result!.citedSources.map(s => s.id), ['parking']);
  }
  const foreign = { ...fixture(mixedTurn), services: [{ ...service, businessId: 99 }] };
  assert.deepEqual(configuredEvidence(mixedTurn, foreign), []);
  assert.equal((await evaluateMixedReference(mixedTurn, [price, parking], async () => foreign,
    async () => assert.fail('foreign evidence before dispatch'))).outcome, 'refused');
});

test('a language switch needs a current named antecedent, and a model rewrite cannot change the attribute', async () => {
  const turn = { ...turnFor('es', 'messenger', '¿Cuánto dura eso?'),
    interpretation: '¿Cuánto dura Video Consultation?',
    history: [{ role: 'user' as const, content: 'I am interested in Video Consultation.' }] };
  const snapshot = fixture(turn);
  const [record] = configuredEvidence(turn, snapshot);
  assert.ok(record.attribute === 'duration');
  assert.equal(record.unit, 'minutes');
  assert.equal(record.serviceId, 'consultation');
  assert.deepEqual(configuredEvidence({ ...turn, history: [] }, snapshot), []);
  assert.deepEqual(configuredEvidence({ ...turn, interpretation: '¿Cuánto cuesta Video Consultation?' }, snapshot), []);
  const scripted = scriptedCase(turn, snapshot, [duration], [{ index: 0, text: 'Video Consultation dura 45 minutos.' }]);
  assert.equal((await evaluateMixedReference(turn, [duration], async () => snapshot, scripted.provider)).outcome, 'complete');
  assert.ok(scripted.calls.every(call => call.input.includes(JSON.stringify(turn.question)) &&
    call.input.includes(JSON.stringify(turn.interpretation)) && call.input.includes('I am interested')));
});

test('multiple configured attributes and two documentary sources are independently covered', async () => {
  const [first, second] = directServiceQuestions.en(service.name);
  const turn = turnFor('en', 'whatsapp', `${first} ${second} ${localized.en[0]} ${localized.en[2]}`);
  const snapshot = fixture(turn), obligations = [price, duration, parking, access];
  const scripted = scriptedCase(turn, snapshot, obligations, [
    standard[0], { index: 1, text: 'Video Consultation lasts 45 minutes.' },
    { ...standard[1], index: 2 }, { index: 3, text: localized.en[3], source: 'access' },
  ]);
  const output = await evaluateMixedReference(turn, obligations, async () => snapshot, scripted.provider);
  assert.equal(output.outcome, 'complete');
  assert.equal(output.result!.citedSources.length, 4);
});

test('changes invalidate extraction, verification, proposed finalization and proposed delivery without retries', async () => {
  const original = fixture(mixedTurn);
  const edits: Snapshot[] = [
    { ...original, services: [{ ...service, price: 701 }] },
    { ...original, services: [{ ...service, currency: 'USD' }] },
    { ...original, services: [{ ...service, durationMinutes: 46 }] },
    { ...original, services: [{ ...service, active: false }] },
    { ...original, services: [] },
    { ...original, services: [...original.services, { ...service, id: 'rival', name: 'Other', aliases: [service.name] }] },
    { ...original, services: [...original.services, { ...service, id: 'rival' }] },
    { ...original, documents: [...docs.slice(0, -1), { ...docs.at(-1)!, content: 'Policy was edited.' }] },
    { ...original, scope: { ...original.scope, businessId: 78 } },
  ];
  for (const edited of edits) for (const phase of ['answer', 'verifier', 'finalize', 'delivery'] as const) {
    let current = original;
    const scripted = scriptedCase(mixedTurn, original, [price, parking], standard);
    const response = await evaluateMixedReference(mixedTurn, [price, parking], async () => current, async r => {
      const reply = await scripted.provider(r);
      if (r.role === phase) current = edited;
      return reply;
    });
    if (phase === 'answer' || phase === 'verifier') {
      assert.equal(response.outcome, 'stale');
      assert.deepEqual(scripted.calls.map(c => c.role), phase === 'answer' ? ['answer'] : ['answer', 'verifier']);
    } else {
      assert.equal(response.outcome, 'complete');
      if (phase === 'delivery') assert.equal(await response.authorize!('finalize'), true);
      current = edited;
      assert.equal(await response.authorize!(phase), false);
      current = original;
      assert.equal(await response.authorize!('delivery'), false, 'a stale artifact cannot be reauthorized after an edit is reverted');
    }
  }
});

test('booking, rescheduling and cancellation stay outside this evidence path', async () => {
  for (const question of ['Please book a Video Consultation tomorrow.', 'Please reschedule my appointment to tomorrow.', 'Cancel my appointment.']) {
    const turn = turnFor('en', 'instagram', question), snapshot = fixture(turn);
    assert.equal((await evaluateMixedReference(turn, [], async () => snapshot,
      async () => assert.fail('transaction cannot dispatch mixed extraction'))).outcome, 'refused');
  }
});
