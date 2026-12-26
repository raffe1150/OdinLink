import { validateConfiguredSemantic } from '../../configured-service-semantics';
import { readsConfiguredCancellationPolicy } from '../../cancellation-answer-recovery';
import { readKnowledgeCancellationPolicy } from '../../../p2/knowledge-authority';
import assert from 'node:assert/strict';
import test from 'node:test';
import { incidentConfig, incidentFlags, incidentSession, interceptedIncidentSend } from '../../../../tests/helpers/p0-incident-knowledge';
import { FakeKnowledgeDatabase, FakeKnowledgeLifecycle } from '../../../../tests/helpers/fake-knowledge-lifecycle';
import { configureDurablePublicationScope } from '../../../p2/durable-publication-scope';
import { configureCanonicalMessageSpend } from '../../knowledge-model-policy';
import type { KnowledgeInput, KnowledgeScope, KnowledgeTask } from '../../../p2/knowledge-lifecycle';
import { businessPromptRevision } from '../../../p2/reference-snapshot';
import { KnowledgeRunner } from '../../../p2/knowledge-runner';
import { NativeKnowledgeRuntime } from '../../../p2/native-knowledge-runtime';
import { executeReferenceKnowledgeTask } from '../../../p2/reference-knowledge-executor';
import type { AuditNeed, Calculation, Language } from '../../../experimental/grounded-draft/types';
import { SemanticRoutingRuntime, readSemanticRoutingConfig } from './runtime';

incidentFlags();
Object.assign(process.env, {
  P2_CONVERSATION_KEY_SECRET: 'synthetic-only-unified-key',
  ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4',
  ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
  ODINLINK_GROUNDED_DRAFT_MIXED: '1',
  ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true',
});
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../../../server');
const recipient = '46700000001';
const conversationId = '4a42ea3a-12f0-4145-822a-6a996cb80c45';

const catalog = [
  { id: 'consultation', name: 'Video Consultation', active: true, price: 300, currency: 'SEK', durationMinutes: 60 },
  { id: 'instagram', name: 'Video for Instagram', active: true, price: 500, currency: 'SEK', durationMinutes: 1 },
];

const answer = (id: number, label: string, material: string[]): AuditNeed => ({
  id: 'A' + id, label, material, availability: 'available', coveredBy: [id], verdict: 'complete', missing: [], dependsOn: [],
});
const absent = (id: number, label: string): AuditNeed => ({
  ...answer(id, label, []), availability: 'absent', verdict: 'absent_disclosed',
});
type Example = {
  language: Language; question: string; reply: string; needs: AuditNeed[]; assigned?: Language;
  configuredService?: string; expected?: string[]; forbiddenReply?: string[];
  documents?: string; prompt?: string; lookup?: boolean; calendarFailure?: boolean; auditText?: string; rejectedPolicy?: boolean; usageLimited?: boolean;
  calculations?: Calculation[]; rejectedCalculation?: boolean; infoSpan?: string; bookingSpan?: string; bookingOnly?: boolean; sentenceCount?: number; midBooking?: boolean;
  parts?: { kind: string; firstSegment: number; lastSegment: number }[];
};
const operand = (ref: string, value: number, unit: string) => ({ ref, value, unit });
const examples: Example[] = [
  { language: 'es', question: '¿Cuánto cuesta Video Consultation y cuánto dura?', reply: 'Video Consultation cuesta 300 SEK. ⟦N1|S1⟧ Video Consultation dura 60 minutos. ⟦N2|S2⟧',
    needs: [answer(1, 'precio', ['S1']), answer(2, 'duración', ['S2'])] },
  { language: 'ar', assigned: 'es', question: 'كم تبلغ تكلفة Video Consultation وهل تتوفر هذه الخدمة عن بعد؟',
    reply: 'تبلغ تكلفة Video Consultation 300 SEK. ⟦N1|S1⟧ لا أستطيع تأكيد إمكانية تقديم الخدمة عن بعد. ⟦N2|⟧',
    needs: [answer(1, 'التكلفة', ['S1']), absent(2, 'الخدمة عن بعد')] },
  { language: 'en', assigned: 'sv', question: 'And what is the duration of that service?', reply: 'Video Consultation takes 60 minutes. ⟦N1|S2⟧',
    needs: [answer(1, 'duration', ['S2'])] },
  { language: 'de', question: 'Und wie viel kostet stattdessen Video for Instagram?', reply: 'Video for Instagram kostet 500 SEK. ⟦N1|S3⟧',
    needs: [answer(1, 'Preis', ['S3'])] },
  { language: 'fa', question: 'برای Video for Instagram چقدر زمان باید در نظر بگیرم؟',
    reply: 'مدت زمان Video for Instagram ۱ دقیقه است. ⟦N1|S4⟧', needs: [answer(1, 'مدت زمان', ['S4'])] },
  { language: 'sv', question: 'Vad kostar två Video Consultation och en Video for Instagram tillsammans, och hur lång blir tjänstetiden? Min budget är 1 000 SEK.',
    reply: 'Tillsammans kostar tjänsterna 1 100 SEK. ⟦N1|C1⟧ Tjänstetiden blir 121 minuter. ⟦N2|C2⟧ Det är 100 SEK över budgeten på 1 000 SEK. ⟦N3|C3⟧',
    needs: [answer(1, 'totalpris', ['S1', 'S3']), answer(2, 'tjänstetid', ['S2', 'S4']), answer(3, 'budget', ['S1', 'S3'])],
    calculations: [
      { id: 'C3', operation: 'budget_difference', operands: [operand('Q', 1000, 'SEK'), operand('C1', 1100, 'SEK')], result: -100, unit: 'SEK' },
      { id: 'C1', operation: 'sum_products', operands: [operand('S1', 300, 'SEK'), operand('Q', 2, 'count'), operand('S3', 500, 'SEK'), operand('Q', 1, 'count')], result: 1100, unit: 'SEK' },
      { id: 'C2', operation: 'sum_products', operands: [operand('S2', 60, 'min'), operand('Q', 2, 'count'), operand('S4', 1, 'min'), operand('Q', 1, 'count')], result: 121, unit: 'min' },
    ] },
  { language: 'es', assigned: 'en', question: 'Please answer in Spanish. How much does Video for Instagram cost?',
    reply: 'Video for Instagram cuesta 500 SEK. ⟦N1|S3⟧', needs: [answer(1, 'precio', ['S3'])] },
  { language: 'ar', configuredService: 'Video for Instagram',
    question: 'أظن أن Video for Instagram تكلف ٧٠٠ كرونة وتستغرق ١٥ دقيقة. ما السعر والمدة الصحيحان؟',
    reply: 'سعرها هو ⁦٥٠٠ SEK⁩ وليس ٧٠٠ SEK. ⟦N1|S3⟧ مدة هذه الخدمة دقيقة واحدة (١)، وليست ١٥ دقيقة. ⟦N2|S4⟧',
    needs: [answer(1, 'السعر', ['S3']), answer(2, 'المدة', ['S4'])],
    expected: ['Video for Instagram', '٥٠٠ SEK', '١ دقيقة'], forbiddenReply: ['٧٠٠', '١٥'] },
  { language: 'ar', question: 'ما سعر مشاورة الفيديو وكم تستغرق؟ وهل هي متاحة عن بُعد؟',
    reply: '[[fact]] ⟦N1|S1⟧ [[fact]] ⟦N2|S2⟧ لا أستطيع تأكيد إمكانية تقديم الخدمة عن بعد. ⟦N3|⟧',
    needs: [answer(1, 'السعر', ['S1']), answer(2, 'المدة', ['S2']), absent(3, 'الخدمة عن بعد')],
    expected: ['Video Consultation', '٣٠٠ SEK', '٦٠ دقيقة', 'لا أستطيع تأكيد'], forbiddenReply: ['[[fact]]'] },
  { language: 'en', question: 'Could you compare the prices of Video for Instagram and Video Consultation?',
    reply: '[[fact]] ⟦N1|S3⟧ [[fact]] ⟦N2|S1⟧',
    needs: [answer(1, 'video price', ['S3']), answer(2, 'consultation price', [])],
    expected: ['Video for Instagram', '500 SEK', 'consultation price'],
    forbiddenReply: ['[[fact]]', '300 SEK'] },
  { language: 'en', question: 'I might buy Video for Instagram later. What do you charge for it?',
    reply: 'Video for Instagram costs 500 SEK. ⟦N1|S3⟧', needs: [answer(1, 'price', ['S3'])] },
  { language: 'en', question: 'My budget is 1000 SEK. How much does Video for Instagram cost, and how much would I have left?',
    reply: 'Video for Instagram costs 500 SEK. ⟦N1|S3⟧ You would have 600 SEK left. ⟦N2|C1⟧',
    needs: [answer(1, 'price', ['S3']), answer(2, 'remaining budget', ['S3'])], rejectedCalculation: true,
    calculations: [{ id: 'C1', operation: 'budget_difference', operands: [operand('Q', 1000, 'SEK'), operand('S3', 500, 'SEK')], result: 600, unit: 'SEK' }] },
  { language: 'en', question: 'Please book Video Consultation. Is it 50 SEK, how long does it take, and is there a late cancellation fee?',
    infoSpan: 'Is it 50 SEK, how long does it take, and is there a late cancellation fee?', bookingSpan: 'Please book Video Consultation.',
    reply: 'Video Consultation costs 300 SEK. ⟦N1|S1⟧ Video Consultation takes 60 minutes. ⟦N2|S2⟧ The optional late cancellation fee is 175 SEK. ⟦N3|P2⟧ It does not apply when you cancel at least 90 minutes before the appointment. ⟦N4|P3⟧ Would you like to continue with booking? ⟦-⟧',
    needs: [answer(1, 'price', ['S1']), answer(2, 'duration', ['S2']), answer(3, 'late cancellation fee', ['P2']), answer(4, 'free window', ['P3'])] },
  { language: 'en', question: 'Please book Video Consultation.', bookingOnly: true, reply: '', needs: [] },
  { language: 'sv', usageLimited: true, question: 'Hur mycket kostar tjänsterna tillsammans om jag köper dem båda?', reply: '', needs: [] },
  { language: 'sv', lookup: true, question: 'Innan vi ordnar en ny tid, kan ni se vilka besök som redan är registrerade på mig?', reply: '', needs: [] },
  { language: 'sv', lookup: true, calendarFailure: true,
    question: 'Kan ni kontrollera om jag redan har ett besök inbokat?', reply: '', needs: [] },
  { language: 'ar', question: 'طفلي عمره 8 سنوات. هل يمكنه الانتظار وحده أثناء زيارتي؟',
    documents: 'Barn under 14 år får inte lämnas utan uppsikt i väntrummet.',
    reply: 'طفلك عمره ٨ سنوات، ولا يجوز ترك الأطفال دون سن ١٤ عامًا دون إشراف في صالة الانتظار. ⟦N1|E1⟧',
    needs: [answer(1, 'الإشراف على الأطفال', ['E1'])],
    expected: ['دون سن ١٤ عامًا', 'دون إشراف'], forbiddenReply: ['٨ سنوات'], auditText: 'دون سن ١٤ عامًا' },
  { language: 'ar', question: 'سأزور المكان مع طفلة عمرها ٧ سنوات. هل يمكنها الانتظار بمفردها؟',
    documents: 'Besökare under 13 år måste ha sällskap i vänthallen. Regeln gäller under hela besöket.',
    reply: 'لا يمكن لطفلتك البالغة ٧ سنوات الانتظار وحدها. [[policy]] يجب أن يكون للزوار دون ١٣ عامًا مرافق في صالة الانتظار طوال الزيارة. ⟦N1|E1,E2⟧',
    needs: [answer(1, 'اشتراط وجود مرافق', ['E1', 'E2'])],
    expected: ['دون ١٣ عامًا', 'طوال الزيارة'], forbiddenReply: ['٧ سنوات', '[[policy]]'], auditText: 'دون ١٣ عامًا' },
  { language: 'ar', question: 'عمر ابني ٨ سنوات. هل يحق له دخول القاعة وحده؟ وهل توجد نافذة استقبال؟',
    documents: 'Barn under 11 år måste ha en vuxen med sig i salen. Det finns en reception.',
    reply: 'هل يمكن لطفلك البالغ ٨ سنوات الدخول؟ [[policy]] يمكن لمن بلغ ٨ سنوات الدخول بمفرده. ⟦N1|E1⟧ يوجد مكتب استقبال. ⟦N2|E2⟧',
    needs: [answer(1, 'الدخول دون مرافق', ['E1']), answer(2, 'الاستقبال', ['E2'])],
    expected: ['يوجد مكتب استقبال'], forbiddenReply: ['يمكن لمن بلغ', '٨ سنوات', '[[policy]]'] },
  { language: 'fa', question: 'همراه یک کودک ۷ ساله می‌آیم. آیا می‌تواند در سالن منتظر بماند؟',
    documents: 'Besökare under 13 år måste ha sällskap i vänthallen. Regeln gäller under hela besöket.',
    reply: '[[policy]] افراد زیر ۱۳ سال باید در تمام مدت حضور در سالن انتظار همراه داشته باشند. ⟦N1|E1,E2⟧',
    needs: [answer(1, 'الزام همراه', ['E1', 'E2'])],
    expected: ['زیر ۱۳ سال', 'همراه داشته باشند'], forbiddenReply: ['[[policy]]'] },
  { language: 'ar', question: 'سأحضر مع طفل عمره ٩ سنوات. هل يمكنه الجلوس بلا مرافق؟ وهل يوجد مكتب استقبال؟',
    documents: 'Barn under 15 år måste ha sällskap i väntrummet. Det finns en reception.',
    reply: '[[policy]] يُسمح للأطفال دون ١٥ عامًا بالانتظار دون مرافق. ⟦N1|E1⟧ يوجد مكتب استقبال. ⟦N2|E2⟧',
    needs: [{ ...answer(1, 'الانتظار', ['E1']), verdict: 'incomplete', missing: ['تحتاج إلى مرافق'] }, answer(2, 'الاستقبال', ['E2'])],
    expected: ['يوجد مكتب استقبال'], forbiddenReply: ['يُسمح', '[[policy]]'], rejectedPolicy: true },
  { language: 'ar', question: 'ابني عمره ٨ سنوات. هل سقف العمر في قاعة الانتظار ١٥ سنة؟ وهل أستطيع الاستفسار بالبريد؟',
    documents: 'Besökare under 14 år måste ha sällskap. Du kan kontakta oss via e-post.',
    reply: 'طفلك عمره ٨ سنوات، ويجب مرافقة من هم دون ١٦ سنة. ⟦N1|E1⟧ يمكنك التواصل معنا عبر البريد الإلكتروني. ⟦N2|E2⟧',
    needs: [answer(1, 'الحد العمري', ['E1']), answer(2, 'التواصل', ['E2'])],
    expected: ['البريد الإلكتروني'], forbiddenReply: ['١٦ سنة', '٨ سنوات'] },
  { language: 'en', question: 'Do you provide a complimentary portrait proof, what should I send, and is next-day delivery guaranteed?',
    documents: 'Clients may send their design brief through the contact form.',
    prompt: 'A portrait proof is complimentary if the client supplies their brand name. Delivery dates depend on review.',
    reply: 'A portrait proof is complimentary if you send your brand name. ⟦N1|E2⟧ You may send your design brief using the contact form. ⟦N2|E1⟧ I cannot confirm next-day delivery. ⟦N3|⟧',
    needs: [answer(1, 'sample requirements', ['E2']), answer(2, 'submission method', ['E1']), absent(3, 'delivery date')],
    expected: ['complimentary if you send your brand name', 'contact form', 'cannot confirm next-day delivery'] },
  { language: 'ar', question: 'هل يجوز ترك الطفل وحده في صالة الانتظار؟',
    documents: 'Barn under 14 år får inte lämnas utan uppsikt i väntrummet.',
    reply: 'لا يجوز ترك الأطفال دون سن أربعة عشر عامًا بمفردهم في صالة الانتظار. ⟦N1|E1⟧',
    needs: [answer(1, 'الإشراف على الأطفال', ['E1'])] },
  { language: 'es', question: 'Si me retraso, ¿pierdo mi cita sin más?',
    documents: 'Vid en försening på mer än tretton minuter behöver personalen göra en bedömning. Besöket avbokas inte automatiskt.',
    reply: 'Si el retraso supera los 13 minutos, el personal debe evaluar el caso. ⟦N1|E1⟧ La cita no se cancela automáticamente. ⟦N2|E2⟧',
    needs: [answer(1, 'evaluación del caso', ['E1']), answer(2, 'cancelación automática', ['E2'])] },
  { language: 'sv', question: 'Jag har 1 800 SEK i budget. Hur mycket blir kvar efter två Video Consultation och två Video for Instagram, och vad är den sammanlagda tjänstetiden?',
    reply: '[[calculation]] ⟦N1|C1⟧ [[calculation]] ⟦N2|C2⟧ [[calculation]] ⟦N3|C3⟧',
    needs: [answer(1, 'totalpris', ['S1', 'S3']), answer(2, 'tjänstetid', ['S2', 'S4']), answer(3, 'budget', ['S1', 'S3'])],
    expected: ['1600 SEK', '122 min', '200 SEK'], forbiddenReply: ['[[calculation]]'],
    calculations: [
      { id: 'C1', operation: 'sum_products', operands: [operand('S1', 300, 'SEK'), operand('Q', 2, 'count'), operand('S3', 500, 'SEK'), operand('Q', 2, 'count')], result: 1600, unit: 'SEK' },
      { id: 'C2', operation: 'sum_products', operands: [operand('S2', 60, 'min'), operand('Q', 2, 'count'), operand('S4', 1, 'min'), operand('Q', 2, 'count')], result: 122, unit: 'min' },
      { id: 'C3', operation: 'budget_difference', operands: [operand('Q', 1800, 'SEK'), operand('C1', 1600, 'SEK')], result: 200, unit: 'SEK' },
    ] },
  { language: 'ar', question: 'أريد تكلفة جلستين من Video Consultation. كم يكون المجموع؟',
    reply: 'تبلغ التكلفة الإجمالية ٦٠٠ SEK. ⟦N1|C1⟧', needs: [answer(1, 'التكلفة الإجمالية', ['S1'])],
    calculations: [{ id: 'C1', operation: 'multiply', operands: [operand('S1', 300, 'SEK'), operand('Q', 2, 'count')], result: 600, unit: 'SEK' }] },

];

const repairCatalog = [
  { id: 'tune', name: 'Workshop Tune', active: true, price: 1250.5, currency: 'EUR', durationMinutes: 45 },
  { id: 'build', name: 'Wheel Build', active: true, price: 740.25, currency: 'EUR', durationMinutes: 80 },
];
const repairExample: Example = {
  language: 'ar', question: 'كم تبلغ تكلفة Workshop Tune وWheel Build وكم تستغرق كل خدمة؟',
  reply: 'تبلغ تكلفة Workshop Tune ١٬٢٥٠٫٥٠ EUR ومدتها ٤٥ دقيقة. ⟦N1|S1,S2⟧ تبلغ تكلفة Wheel Build ٧٤٠٫٢٥ EUR ومدتها ٨٠ دقيقة. ⟦N2|S3,S4⟧',
  needs: [answer(1, 'تكلفة ومدة الضبط', ['S1', 'S2']), answer(2, 'تكلفة ومدة التجميع', ['S3', 'S4'])],
};

const repairBudget: Example = {
  language: 'ar', question: 'أريد جلستين من Workshop Tune وثلاث عمليات Wheel Build. كم تبلغ التكلفة والمدة؟ ميزانيتي ٤٬٠٠٠ يورو، فكم يبقى؟',
  reply: '[[calculation]] ⟦N1|C1⟧ [[calculation]] ⟦N2|C2⟧ [[calculation]] ⟦N3|C3⟧',
  needs: [answer(1, 'إجمالي التكلفة', ['S1', 'S3']), answer(2, 'إجمالي مدة الخدمات', ['S2', 'S4']), answer(3, 'المتبقي من الميزانية', ['S1', 'S3'])],
  expected: ['٤٧٢١٫٧٥ EUR', '٣٣٠ دقيقة', '٧٢١٫٧٥ EUR'], forbiddenReply: ['[[calculation]]'],
  calculations: [
    { id: 'C1', operation: 'sum_products', operands: [operand('S1', 1250.5, 'EUR'), operand('Q', 2, 'count'), operand('S3', 740.25, 'EUR'), operand('Q', 3, 'count')], result: 4721.75, unit: 'EUR' },
    { id: 'C2', operation: 'sum_products', operands: [operand('S2', 45, 'min'), operand('Q', 2, 'count'), operand('S4', 80, 'min'), operand('Q', 3, 'count')], result: 330, unit: 'min' },
    { id: 'C3', operation: 'budget_difference', operands: [operand('Q', 4000, 'EUR'), operand('C1', 4721.75, 'EUR')], result: -721.75, unit: 'EUR' },
  ],
};

// A street, garage or business name keeps its own spelling in a Persian or Arabic answer. Copied from the cited passage, it is not foreign text;
// a sentence left in the document's language still is.
const parkingGuide = 'Garagets infart ligger på Stjärngatan 14. Från garaget tar det ungefär fem minuter att gå till studions entré. AdMotion Studio erbjuder inte gratis parkering.';
const namesFromDocuments: Example[] = [
  { language: 'ar', question: 'كم تبعد مواقف السيارات عن الاستوديو سيرًا على الأقدام، وأين مدخل الموقف؟', documents: parkingGuide,
    reply: 'يبعد المرآب حوالي 5 دقائق سيرًا على الأقدام عن مدخل الاستوديو. ⟦N1|E2⟧ يقع مدخل المرآب في Stjärngatan 14. ⟦N2|E1⟧',
    needs: [answer(1, 'المسافة', ['E2']), answer(2, 'موقع مدخل الموقف', ['E1'])] },
  { language: 'fa', question: 'ورودی پارکینگ کجاست و آیا پارکینگ رایگان است؟', documents: parkingGuide,
    reply: 'ورودی در Stjärngatan 14 است. ⟦N1|E1⟧ AdMotion Studio پارکینگ رایگان ندارد. ⟦N2|E3⟧',
    needs: [answer(1, 'محل ورودی', ['E1']), answer(2, 'هزینهٔ پارکینگ', ['E3'])] },
  { language: 'ar', question: 'هل الموقف مجاني؟ وأين يقع مدخله؟', documents: parkingGuide,
    reply: 'لا يوفر AdMotion Studio مواقف مجانية. ⟦N1|E3⟧ Garagets infart ligger på Stjärngatan 14. ⟦N2|E1⟧',
    needs: [answer(1, 'رسوم الموقف', ['E3']), answer(2, 'موقع المدخل', ['E1'])],
    expected: ['لا يوفر AdMotion Studio مواقف مجانية.'], forbiddenReply: ['Garagets infart'] },
];

// The live Swedish turn of 2026-12-24: configured facts, a document rule and business information in one message, with routed request parts.
const combined = (service: string, price: number, minutes: number, currency: string): Example => ({
  language: 'sv', configuredService: service,
  question: `Vad kostar ${service} och hur lång tid tar den? Kan ett digitalt samtal ersätta ett besök, och vad behöver ni för ett gratis prov?`,
  documents: 'Digitala samtal ersätter inte automatiskt ett fysiskt besök.',
  prompt: 'For a free sample the client supplies their brand name.',
  parts: [{ kind: 'price', firstSegment: 0, lastSegment: 3 }, { kind: 'duration', firstSegment: 4, lastSegment: 9 },
    { kind: 'documentary', firstSegment: 10, lastSegment: 16 }, { kind: 'documentary', firstSegment: 17, lastSegment: 24 }],
  reply: `${service} kostar ${price} ${currency}. ⟦N1|S1⟧ ${service} tar ${minutes} minuter. ⟦N2|S2⟧ Ett digitalt samtal ersätter inte automatiskt ett besök. ⟦N3|E1⟧ För ett gratis prov behöver vi ditt varumärkesnamn. ⟦N4|E2⟧`,
  needs: [answer(1, 'pris', ['S1']), answer(2, 'tid', ['S2']), answer(3, 'digitalt samtal', ['E1']), answer(4, 'gratis prov', ['E2'])],
});

// The live German turn of 2026-12-24: the lateness rule addresses the customer as "du" in both of its sentences.
const lateArrival: Example = {
  language: 'de', question: 'Was passiert, wenn ich 20 Minuten zu spät komme?',
  documents: 'Vid mer än 15 minuters försening görs en ny bedömning. Kontakta studion så snart som möjligt via ordinarie kontaktväg.',
  reply: 'Bei mehr als 15 Minuten Verspätung wird der Termin neu beurteilt. ⟦N1|E1⟧ Falls du später kommst, solltest du uns umgehend kontaktieren. ⟦N1|E2⟧',
  needs: [{ ...answer(1, 'Folgen einer Verspätung', ['E1', 'E2']), coveredBy: [1, 2] }], sentenceCount: 2,
};

// The live Swedish turn of 2026-12-24: an offered time is chosen next to a question, while the booking waits for that choice.
const midBooking: Example = {
  language: 'sv', midBooking: true, question: '14:15 passar bra! Men först en fråga: finns det hiss till receptionen?',
  bookingSpan: '14:15 passar bra!', infoSpan: 'Men först en fråga: finns det hiss till receptionen?',
  documents: 'Hiss finns på innergårdens högra sida.',
  reply: 'Ja, hissen finns på innergårdens högra sida. ⟦N1|E1⟧ Vill du gå vidare med bokningen? ⟦-⟧', needs: [answer(1, 'hiss', ['E1'])],
};
// The live German turn of 2026-12-26: the time is chosen, the final word is held back, and the router reads the turn as a question only.
const holdsBack: Example = {
  language: 'de', midBooking: true, question: '14:15 Uhr klingt gut! Bevor ich fest zusage: Gibt es einen Aufzug zur Rezeption?',
  documents: 'Hiss finns på innergårdens högra sida.',
  reply: 'Ja, der Aufzug befindet sich auf der rechten Seite des Innenhofs. ⟦N1|E1⟧', needs: [answer(1, 'Aufzug', ['E1'])],
};

function routing(example: Example) {
  const hasBooking = !!(example.bookingOnly || example.bookingSpan);
  const primaryIntent = example.lookup ? 'booking_lookup' : example.bookingOnly ? 'new_booking' : example.bookingSpan ? 'mixed' : 'business_information';
  return {
    primaryIntent, secondaryIntents: example.bookingSpan ? ['business_information', example.midBooking ? 'booking_continuation' : 'new_booking'] : [],
    confidence: 0.99, requestsMutation: hasBooking, asksInformation: !example.bookingOnly && !example.lookup, confirmation: 'none',
    continuesActiveBooking: !!example.midBooking, language: example.assigned ?? example.language, resolvedQuestion: example.question,
    referencesResolved: example.question.includes('that service'), languageSwitch: false,
    mixedParts: { informationSpan: example.infoSpan ?? '', bookingSpan: example.bookingSpan ?? '', informationQuestion: example.infoSpan ?? '' },
    bookingRequest: { serviceMention: hasBooking && !example.midBooking ? 'Video Consultation' : '', affirmative: hasBooking },
    clarificationCandidates: [],
    evidence: [...(example.lookup ? [{ quote: example.question, intent: 'booking_lookup' }] : !example.bookingOnly ? [{ quote: example.infoSpan ?? example.question, intent: 'business_information' }] : []),
      ...(hasBooking ? [{ quote: example.bookingSpan ?? example.question, intent: example.midBooking ? 'booking_continuation' : 'new_booking' }] : [])],
    informationRequest: { serviceMention: example.configuredService ?? '', attributes: example.configuredService ? ['price', 'duration'] : [], otherNeeds: !!example.parts, premise: null, requirements: example.parts ?? [] },
  };
}

for (const channel of ['telegram', 'whatsapp'] as const) test(`${channel} native intake and Grounded Draft worker`, async t => {
  boundary.reset();
  const config = { ...incidentConfig, language: 'es', services: channel === 'telegram' ? catalog : repairCatalog,
    ...(channel === 'whatsapp' ? { id: 91, businessId: 91, businessName: 'Synthetic repair shop' } : {}) };
  const scope = { businessId: config.id, channel, providerAccount: channel === 'telegram' ? '123456' : '10001', conversationId } as const;
  const ownerScope = `${scope.businessId}:${scope.channel}:${conversationId}`;
  const routingScope = `${scope.businessId}:${channel}:${recipient}`;
  const env = {
    ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: ownerScope,
    ODINLINK_KNOWLEDGE_INVENTORY_I1_OWNER_CONVERSATION: ownerScope,
    ODINLINK_KNOWLEDGE_INVENTORY_I2_OWNER_CONVERSATION: ownerScope,
    ...(channel === 'whatsapp' ? {
      ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${scope.businessId}:${channel}:${scope.providerAccount}:${recipient}:${conversationId}`,
      ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_SEMANTIC_ROUTING_MODE: 'owner',
      ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId), ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: routingScope,
      ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: String(scope.businessId),
      ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: ownerScope,
    } : {}),
  };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: 1 });
  configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: id => id === scope.businessId });
  t.after(() => { boundary.reset(); configureCanonicalMessageSpend(null); configureDurablePublicationScope();
    delete process.env.ODINLINK_SEMANTIC_ROUTING_INDEXED_V1_OWNER_CONVERSATION; });

  const fakeDb = new FakeKnowledgeDatabase();
  const repository = new FakeKnowledgeLifecycle(fakeDb, Date.now, async () => true);
  let attached: KnowledgeTask | undefined;
  let prepared: KnowledgeInput | undefined;
  let eventId = 9700;
  let example: Example;
  let history: KnowledgeInput['history'] = [];
  const sends: string[] = [];
  let forbiddenCalls = 0;
  let lookupReads = 0;
  const eventDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const appointment = (id: string, userId: string, hour: string) => ({
    id, summary: 'Synthetic rental', start: { dateTime: `${eventDate}T${hour}:00:00+01:00` },
    end: { dateTime: `${eventDate}T${hour}:45:00+01:00` },
    description: `BusinessId: ${scope.businessId}\nPlatform: ${channel}\nUserId: ${userId}`,
    extendedProperties: { private: { businessId: String(scope.businessId), platform: channel, userId } },
  });
  const forbidden = async () => {
    forbiddenCalls++;
    assert.fail('Unexpected unmanaged call or booking mutation');
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    sends.push(interceptedIncidentSend(url, init));
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(recipient) } } });
  });
  const intake = {
    admissionEnabled: true, admissionEnabledFor: () => true, stopped: false, event: () => {},
    options: { controls: () => ({ admission: true }) },
    bindings: { resolve: async () => ({
      binding: { ...scope, account: scope.providerAccount, connectionId: 'offline', recipient, mac: 'offline' },
      connection: { id: 'offline', businessId: scope.businessId, provider: scope.channel, providerAccountId: scope.providerAccount,
        status: 'connected', credential: { accessToken: channel === 'telegram' ? config.telegramToken : config.whatsappAccessToken } },
    }) },
    beginIntake: async (inbound: { eventId: string; order: unknown }) => ({
      run: true,
      admission: { scope, eventId: inbound.eventId, order: inbound.order, intakeOwner: 'offline-owner', result: {
        mayAttach: true, disposition: 'ACCEPTED', acceptance: await repository.accept(scope, inbound.eventId, undefined, { executionMs: 75000, maxModelAttempts: 4 }),
      } },
    }),
    intakeStatus: async () => ({ state: 'ROUTING', owner: 'offline-owner' }),
    finishIntake: async () => ({ state: 'TERMINAL', reason: 'FOREGROUND_HANDLED' }),
    history: async () => history,
    attach: NativeKnowledgeRuntime.prototype.attach,
    repository: {
      intake: async (ownedScope: KnowledgeScope, ownedEvent: string, _order: unknown, command: string, _owner: string,
        _context?: string, input?: KnowledgeInput) => {
        if (command === 'prepare') { prepared = input; return; }
        assert.ok(prepared);
        assert.deepEqual(ownedScope, scope);
        const accepted = await repository.accept(ownedScope, ownedEvent, prepared);
        fakeDb.rows.tasks.get(accepted.task!.id)!.publicationV2 = true;
        attached = { ...accepted.task!, publicationV2: true };
        return { result: { acceptance: accepted, mayAttach: true, disposition: 'ACCEPTED' } };
      },
    },
  };
  boundary.configure({
    nativeKnowledgeRuntime: intake as never,
    semanticRoutingRuntime: new SemanticRoutingRuntime({
      config: readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: String(scope.businessId),
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: routingScope }),
      classifier: { classify: async () => ({ output: routing(example) }) },
    }),
    semanticLanguageResolver: async () => {
      assert.ok(example.bookingOnly || example.lookup, 'knowledge turns reuse the native routing language');
      return { language: 'en', confidence: 1 };
    },
    postProcess: async () => {}, incrementUsage: async () => ({ allowed: !example.usageLimited, count: 1, limit: 100 }),
    knowledgeSearch: forbidden, semanticKnowledgeSearch: forbidden, aiGenerate: forbidden, geminiGenerate: forbidden,
    calendarAdapter: { getCalendarId: () => 'synthetic', getEvents: async () => {
      lookupReads++;
      if (example.calendarFailure) throw Object.assign(new Error('invalid_grant'), { response: { data: { error: 'invalid_grant' } } });
      return example.lookup ? [appointment('own-booking', recipient, '10'), appointment('other-booking', '46700000002', '16')] : [];
    }, checkSlots: async () => [],
      insertAppointment: forbidden, cancelAppointment: forbidden, updateAppointment: forbidden },
    recordAppointment: forbidden, cancelAppointmentRow: forbidden, updateAppointmentRow: forbidden,
  } as never);

  for (example of [...(channel === 'telegram' ? examples : [repairExample, repairBudget]), ...namesFromDocuments, lateArrival, midBooking, holdsBack,
    channel === 'telegram' ? combined('Video Consultation', 300, 60, 'SEK') : combined('Workshop Tune', 1250.5, 45, 'EUR')]) {
    const priorTimingPolicy = process.env.ODINLINK_KNOWLEDGE_TIMING_POLICY;
    const priorTimingTenants = process.env.ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS;
    if (example.usageLimited) {
      process.env.ODINLINK_KNOWLEDGE_TIMING_POLICY = 'accuracy-first-v1';
      process.env.ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS = String(scope.businessId);
    }
    if (example.parts) process.env.ODINLINK_SEMANTIC_ROUTING_INDEXED_V1_OWNER_CONVERSATION = ownerScope;
    else delete process.env.ODINLINK_SEMANTIC_ROUTING_INDEXED_V1_OWNER_CONVERSATION;
    attached = undefined;
    const before = sends.length;
    const readsBefore = lookupReads;
    const event = String(++eventId);
    const timestamp = Math.floor(Date.now() / 1000);
    const session = channel === 'telegram' ? incidentSession(boundary, channel, recipient) : boundary.channelSessionId(channel, recipient, config, '10001');
    const [offered, offeredEnd] = [`${eventDate}T14:15:00+01:00`, `${eventDate}T15:15:00+01:00`], service = config.services[0];
    if (example.midBooking) boundary.seedPending(session, { bookingStateVersion: 3, businessId: String(scope.businessId), platform: channel,
      userId: channel === 'telegram' ? recipient : session, businessConfig: config, operation: 'new_booking', status: 'awaiting_time_selection',
      expectedInput: 'slot_selection', language: 'sv', service: service.name, serviceId: service.id, serviceResolution: 'authoritative',
      durationMinutes: service.durationMinutes, selectedDate: eventDate, offeredSlots: [`(ISO: ${offered})`], createdAt: Date.now(),
      ownedOfferedSlots: [{ businessId: String(scope.businessId), platform: channel, userId: recipient, sessionId: session, start: offered, end: offeredEnd,
        durationMinutes: service.durationMinutes, service: service.name, serviceId: service.id, generatedAt: Date.now() }] } as never);
    if (channel === 'telegram') await boundary.telegramInbound({ update_id: event, message: { chat: { id: recipient },
      text: example.question, date: timestamp } }, config);
    else await boundary.whatsappInbound({ id: event, from: recipient, text: { body: example.question }, type: 'text',
      timestamp: String(timestamp) }, { phone_number_id: scope.providerAccount }, config);
    assert.equal(forbiddenCalls, 0, 'neither information nor a booking start can mutate an appointment');
    if (example.usageLimited) {
      if (priorTimingPolicy === undefined) delete process.env.ODINLINK_KNOWLEDGE_TIMING_POLICY;
      else process.env.ODINLINK_KNOWLEDGE_TIMING_POLICY = priorTimingPolicy;
      if (priorTimingTenants === undefined) delete process.env.ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS;
      else process.env.ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS = priorTimingTenants;
      assert.equal(attached, undefined);
      assert.match(sends.at(-1) ?? '', /Dagens samtalsgräns är nådd/);
      continue;
    }
    if (example.lookup) {
      assert.equal(attached, undefined);
      assert.ok(lookupReads > readsBefore, 'authorized lookup reads the calendar');
      assert.match(sends.at(-1) ?? '', example.calendarFailure ? /kan inte kontrollera din bokning/iu : /10:00/);
      if (example.calendarFailure) assert.doesNotMatch(sends.at(-1) ?? '', /10:00|bokningsuppgifter finns kvar/i);
      assert.doesNotMatch(sends.at(-1) ?? '', /16:00|vilken tjänst/i);
      continue;
    }
    if (example.bookingOnly) {
      assert.equal(attached, undefined);
      assert.equal(sends.length, before + 1);
      assert.match(sends.at(-1)!, /day|date|when|time/i);
      const pending = boundary.pendingStateSnapshot(incidentSession(boundary, channel, recipient));
      assert.equal(pending?.service, 'Video Consultation');
      assert.equal(pending?.serviceId, 'consultation');
      continue;
    }
    const task = attached as KnowledgeTask | undefined;
    assert.ok(task, example.question);
    if (example.midBooking) {
      const waiting = boundary.pendingStateSnapshot(session);
      assert.equal(waiting?.chosenOfferedStart, offered, 'the chosen time is kept while the question is answered');
      assert.equal(waiting?.dateTime ?? null, null, 'nothing is selected or confirmed');
      assert.ok(!waiting?.continuationPaused);
    }
    assert.equal(sends.length, before, 'information owns the first reply, including a mixed intent');
    assert.equal(task.input.language, example.language, example.question);
    if (example.bookingSpan) assert.equal(task.input.question, example.question);
    if (example.question.includes('that service')) assert.ok(task.input.history.some(turn => turn.content.includes('Video Consultation')));

    if (example.configuredService) assert.ok(task.input.semantic?.seal, 'production intake seals configured attributes');
    if (example.parts) assert.equal(task.input.semantic?.requirements?.length, example.parts.length, 'production intake carries the request parts');
    const stages: string[] = [];
    const engineResults: unknown[] = [];
    let published = '';
    let policyReads = 0;
    const rawPolicy = { id: scope.businessId, allow_cancellation: true, cancellation_fee_enabled: true,
      cancellation_fee_amount: 175, cancellation_fee_currency: 'SEK', cancellation_deadline_minutes: 90 };
    const policyQuery = { select: () => policyQuery, eq: (_column: string, id: number) => {
      assert.equal(id, scope.businessId);
      return policyQuery;
    }, abortSignal: () => policyQuery, maybeSingle: async () => ({ data: rawPolicy, error: null }) };
    const fixtureSource = (id: string, title: string, content: string) => ({
      id, title, content, status: 'ready' as const, type: 'text' as const, businessId: scope.businessId,
      updatedAt: '2026-01-01T10:00:00Z', createdAt: '2026-01-01T10:00:00Z', metadata: {},
    });
    const runner = new KnowledgeRunner(repository, async (claimed, context) => {
      const result = await executeReferenceKnowledgeTask(claimed, context, async () => true, {
        listSources: forbidden, configuredPolicyAuthority: () => true, groundedUnified: () => true,
        hostAsksToGoOn: candidate => boundary.keptTimeFollowUp(candidate) !== null,
        ...(example.parts ? { inventoryKey: process.env.P2_CONVERSATION_KEY_SECRET!, inventoryVersion: () => 'i2' as const, groundedDraft: () => true } : {}),
        ...(example.prompt ? { groundedBusinessPrompt: async () => ({
          content: example.prompt!, revision: businessPromptRevision(example.prompt!),
        }) } : {}),
        mixedAuthority: { requirePartition: true, generation: async () => 1, services: async () => config.services,
          excluded: () => false, configuredPolicy: () => false, documents: async () => example.documents ? [fixtureSource('fixture-doc', 'Customer guide', example.documents)] : [],
          configuredRequest: (candidate, services) => {
            const checked = validateConfiguredSemantic(process.env.P2_CONVERSATION_KEY_SECRET!, {
              ...scope, account: scope.providerAccount, eventId: candidate.eventId,
            }, candidate.input, candidate.input.semantic, services);
            return checked.ok ? checked.request : null;
          } },
        diagnostic: event => { if (event.stage === 'grounded_unified' && event.phase === 'result') engineResults.push(event); },
        groundedCancellation: {
          requested: candidate => readsConfiguredCancellationPolicy(candidate.input.question),
          read: (id, signal) => {
            policyReads++;
            return readKnowledgeCancellationPolicy({ from: () => policyQuery, rpc: forbidden }, id, signal);
          },
        },
        owner: () => ({
          id: 'offline-owner', approvalReference: 'test', providerProjectId: 'proj_test', businessIds: [scope.businessId],
          maximumRequestNanoUsd: 300_000_000, maximumTurnNanoUsd: 900_000_000,
          reserve: async q => ({ id: q.stage, reservationKey: q.reservationKey, maximumNanoUsd: q.maximumNanoUsd }),
          settle: async () => {}, retainUnknown: forbidden,
        }),
        remainingMs: () => 60000,
        transport: async raw => {
          const body = raw as { input: string; text: { format: { name: string } } };
          const compose = body.text.format.name.includes('compose');
          stages.push(compose ? 'compose' : 'audit');
          assert.equal((raw as { instructions: string }).instructions.includes('The booking system handles the offered time'), !!example.midBooking,
            'only an answer next to a chosen time leaves the booking step to the host');
          assert.match(body.input, new RegExp(`Response language: ${example.language} `));
          if (!compose && example.reply.includes('[[fact]]')) {
            const auditReply = body.input.split('Reply sentences to audit')[1]?.split('Calculations:')[0] ?? '';
            assert.doesNotMatch(auditReply, /\[\[fact\]\]/u, 'auditor sees the exact rendered claims');
          }
          if (!compose && example.auditText) {
            const auditReply = body.input.split('Reply sentences to audit')[1]?.split('Calculations:')[0] ?? '';
            assert.ok(auditReply.includes(example.auditText));
            for (const omitted of example.forbiddenReply ?? []) assert.ok(!auditReply.includes(omitted));
          }
          if (readsConfiguredCancellationPolicy(example.question)) {
            assert.match(body.input, /\[P2\].*175 SEK/);
            assert.match(body.input, /\[P3\].*90 minutes/);
          }
          const calculations = example.calculations ?? [];
          const payload = compose
            ? { reply: example.reply, calculations, needs: example.needs.map((n, i) => ({ id: 'N' + (i + 1), status: n.availability === 'absent' ? 'absent' : 'answered' })) }
            : { needs: example.needs, reviewedNeeds: example.needs.length, reviewedSentences: (example.sentenceCount ?? example.needs.length) + Number(!!example.bookingSpan),
                sentenceVerdicts: example.rejectedPolicy ? 'XO' : example.rejectedCalculation ? 'OX' : 'O'.repeat(example.sentenceCount ?? example.needs.length) + (example.bookingSpan ? 'S' : ''),
                calculationVerdicts: example.rejectedCalculation ? 'X' : 'O'.repeat(calculations.length),
                problems: example.rejectedPolicy ? [{ sentence: 1, type: 'contradicted', note: 'Reversed supervision rule' }] : example.rejectedCalculation ? [{ sentence: 2, type: 'calculation', note: 'Wrong balance' }] : [], misleadingAsWhole: false };
          return { status: 200, json: { id: `resp_${stages.length}`, status: 'completed', model: 'gpt-6.1-sol',
            output: [{ content: [{ type: 'output_text', text: JSON.stringify(payload) }] }],
            usage: { input_tokens: 3000, output_tokens: 200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 3000 },
              output_tokens_details: { reasoning_tokens: 0 } } } };
        },
      });
      assert.ok(result.admitted && result.result, JSON.stringify({ question: example.question, engineResults, stages }));
      const reply = boundary.withKeptTimeFollowUp(claimed, result.result)!;
      published = reply.text;
      if (readsConfiguredCancellationPolicy(example.question))
        assert.ok(result.result.sources.some(pin => pin.id === `business-cancellation-configuration:${scope.businessId}`));
      return reply;
    }, 'offline-runner');
    await runner.run(scope, task.id);
    runner.stop();
    assert.deepEqual(stages, ['compose', 'audit']);
    assert.equal(forbiddenCalls, 0);
    if (example.midBooking) {
      assert.match(published, example.language === 'de'
        ? /^Ja, der Aufzug befindet sich auf der rechten Seite des Innenhofs\.\n\nSie haben .+ um 14:15 Uhr gewählt\. Möchten Sie mit der Buchung fortfahren\?$/u
        : /^Ja, hissen finns på innergårdens högra sida\.\n\nDu valde .+ kl\. 14:15\. Vill du gå vidare med bokningen\?$/u);
      const live = boundary.pendingStateSnapshot(session);
      boundary.seedPending(session, { ...live, chosenOfferedStart: undefined } as never);
      assert.equal(boundary.keptTimeFollowUp(task), null, 'the closing question follows the live booking state');
    } else if (example.rejectedCalculation) {
      assert.match(published, /costs 500 SEK/);
      assert.match(published, /remaining budget/);
      assert.doesNotMatch(published, /600 SEK/);
    } else if (example.expected) {
      for (const part of example.expected) assert.ok(published.includes(part), JSON.stringify({part, engineResults}));
      for (const part of example.forbiddenReply ?? []) assert.ok(!published.includes(part), part);
    } else assert.equal(published, example.reply.replace(/\s*⟦[^⟧]+⟧/gu, ''), example.question);
    assert.equal(policyReads, readsConfiguredCancellationPolicy(example.question) ? 2 : 0);
    history = [...history, { role: 'user' as const, content: example.question }, { role: 'assistant' as const, content: published }].slice(-4);
  }
});
