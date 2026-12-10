/** C4 shared receptionist conduct: one policy for both producers, exact owner rollout authority, context-based repetition, and the
 * deterministic social-segment gate (legitimate invitations pass in all six languages; business claims never do). Offline. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { RECEPTIONIST_CONDUCT, RECEPTIONIST_CONDUCT_ENV, receptionistConductScopes, receptionistConductSelected, repeatsRecentAssistant,
  similarity, socialSegmentRejection, withoutRepeatedSentences } from './conduct';
import { GENERAL_CONVERSATION_CONDUCT_INSTRUCTIONS, GENERAL_CONVERSATION_INSTRUCTIONS, generalConversationBody, MANAGED_CONVERSATION_VERSION } from './managed-general';
import { SOCIAL_ANSWER_INSTRUCTIONS } from '../../../experimental/knowledge-reference/prompts';
import { numbersIn } from '../../../experimental/knowledge-reference/text-checks';

const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e', OTHER = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';

test('one shared policy: both producers include the identical conduct text; the v1 general request is unchanged', () => {
  assert.ok(GENERAL_CONVERSATION_CONDUCT_INSTRUCTIONS.includes(RECEPTIONIST_CONDUCT));
  assert.ok(SOCIAL_ANSWER_INSTRUCTIONS.startsWith(RECEPTIONIST_CONDUCT));
  assert.ok(!GENERAL_CONVERSATION_INSTRUCTIONS.includes('Receptionist conduct'));
  assert.ok(GENERAL_CONVERSATION_CONDUCT_INSTRUCTIONS.startsWith(GENERAL_CONVERSATION_INSTRUCTIONS.replace(/\nReturn JSON[^\n]*$/u, '')));
  const input = { businessName: 'Studio', toneConfig: {}, language: 'en' as const, booking: { inProgress: false, awaitingConfirmation: false },
    history: [], message: 'Hello there' };
  const v1 = generalConversationBody(input)!, off = generalConversationBody({ ...input, conduct: false })!, on = generalConversationBody({ ...input, conduct: true })!;
  assert.equal(JSON.stringify(off), JSON.stringify(v1), 'flag off: byte-identical request');
  assert.equal(v1.instructions, GENERAL_CONVERSATION_INSTRUCTIONS);
  assert.equal(JSON.parse(v1.input as string).schema, MANAGED_CONVERSATION_VERSION);
  assert.equal(on.instructions, GENERAL_CONVERSATION_CONDUCT_INSTRUCTIONS);
  assert.deepEqual(on.text, v1.text, 'same output schema');
  assert.equal(on.max_output_tokens, v1.max_output_tokens, 'same money contract');
  for (const template of ['How can I help you today?', 'Hur kan jag hjälpa dig?', 'Welcome to']) assert.ok(!RECEPTIONIST_CONDUCT.includes(template), 'no fixed greeting template');
});

test('rollout authority: exact authenticated owner conversations only; anything malformed or duplicated turns C4 off', () => {
  const env = (value?: string) => ({ [RECEPTIONIST_CONDUCT_ENV]: value });
  for (const channel of ['whatsapp', 'telegram', 'messenger']) {
    assert.equal(receptionistConductSelected({ businessId: 3, channel, conversationId: UUID }, env(`3:${channel}:${UUID}`)), true);
    assert.equal(receptionistConductSelected({ businessId: 3, channel, conversationId: OTHER }, env(`3:${channel}:${UUID}`)), false, 'another conversation');
    assert.equal(receptionistConductSelected({ businessId: 4, channel, conversationId: UUID }, env(`3:${channel}:${UUID}`)), false, 'another tenant');
  }
  assert.equal(receptionistConductSelected({ businessId: 3, channel: 'whatsapp', conversationId: UUID }, env(`3:messenger:${UUID}`)), false, 'another channel');
  for (const bad of [undefined, '', '3:instagram:' + UUID, '3:whatsapp:46700000001', '*', `3:whatsapp:${UUID},oops`, `3:whatsapp:${UUID},3:whatsapp:${UUID}`])
    assert.equal(receptionistConductScopes(env(bad)).size, 0, String(bad));
  assert.equal(receptionistConductScopes(env(`3:whatsapp:${UUID},3:telegram:${OTHER}`)).size, 2);
});

test('repetition is decided on the actual conversation, never on punctuation', () => {
  const history = [{ role: 'customer', text: 'Hi!' }, { role: 'assistant', text: 'Hello! Lovely to hear from you. How can I help you today?' }];
  assert.equal(repeatsRecentAssistant('How can I help you?', history), true, 'a re-sent offer');
  assert.equal(repeatsRecentAssistant('Which day would suit you best?', history), false, 'a necessary clarification after a question');
  assert.equal(repeatsRecentAssistant('Is there something specific you would like to hear about?', history), false, 'a relevant follow-up');
  assert.equal(repeatsRecentAssistant('How can I help you?', [{ role: 'customer', text: 'How can I help you?' }]), false, 'customer turns are not assistant offers');
  assert.equal(repeatsRecentAssistant('How can I help you?', [...history, { role: 'assistant', text: 'Sure.' }, { role: 'assistant', text: 'Of course.' }]), false,
    'only the recent assistant turns count');
  assert.equal(similarity('Thanks!', 'Thanks!'), 0, 'one-word courtesy carries no repetition evidence');
  for (const [language, earlier, again, distinct] of [
    ['sv', 'Hej! Vad kan jag hjälpa dig med idag?', 'Vad kan jag hjälpa dig med?', 'Gäller det den här veckan eller nästa?'],
    ['de', 'Hallo! Wie kann ich Ihnen heute helfen?', 'Wie kann ich Ihnen helfen?', 'Geht es um diese oder nächste Woche?'],
    ['es', '¡Hola! ¿En qué puedo ayudarte hoy?', '¿En qué puedo ayudarte?', '¿Es para esta semana o la próxima?'],
    ['fa', 'سلام! امروز چطور می‌توانم کمکتان کنم؟', 'چطور می‌توانم کمکتان کنم؟', 'برای همین هفته است یا هفته بعد؟'],
    ['ar', 'مرحبًا! كيف يمكنني مساعدتك اليوم؟', 'كيف يمكنني مساعدتك؟', 'هل هو لهذا الأسبوع أم الأسبوع القادم؟'],
  ]) {
    const h = [{ role: 'assistant', text: earlier }];
    assert.equal(repeatsRecentAssistant(again, h), true, `${language} repeated offer`);
    assert.equal(repeatsRecentAssistant(distinct, h), false, `${language} clarification`);
  }
});

test('general lane: repeated sentences are removed only when other content remains', () => {
  const history = [{ role: 'assistant', text: 'Hello! How can I help you today?' }];
  assert.deepEqual(withoutRepeatedSentences('It really is a lovely day! How can I help you today?', history), { text: 'It really is a lovely day!', removed: 1 });
  assert.deepEqual(withoutRepeatedSentences('How can I help you today?', history), { text: 'How can I help you today?', removed: 0 }, 'never empties');
  assert.deepEqual(withoutRepeatedSentences('Glad to hear it! Anything on your mind?', history), { text: 'Glad to hear it! Anything on your mind?', removed: 0 });
});

// Legitimate receptionist social segments (acknowledgements, invitations to explain needs, closes) in all six languages.
const LEGITIMATE: Record<'en' | 'sv' | 'de' | 'es' | 'fa' | 'ar', string[]> = {
  en: ['Thank you, you too! Lovely to hear from you.', "Tell me a little about what you're looking for and I'll help you from there.",
    'What would you like to know?', 'Is there anything in particular you are curious about?', 'You are very welcome, have a lovely day!'],
  sv: ['Tack, detsamma! Kul att du hör av dig.', 'Berätta gärna vad du är ute efter, så hjälper jag dig vidare.', 'Vad vill du veta mer om?',
    'Finns det något särskilt du undrar över?', 'Varsågod, ha en fin dag!'],
  de: ['Danke, das wünsche ich Ihnen auch! Schön, von Ihnen zu hören.', 'Erzählen Sie mir gern, wonach Sie suchen, dann helfe ich Ihnen weiter.',
    'Was möchten Sie gern wissen?', 'Gibt es etwas Bestimmtes, das Sie interessiert?', 'Sehr gerne, einen schönen Tag noch!'],
  es: ['¡Gracias, igualmente! Qué gusto saludarte.', 'Cuéntame qué estás buscando y te ayudo con gusto.', '¿Qué te gustaría saber?',
    '¿Hay algo en particular que te interese?', '¡De nada, que tengas un buen día!'],
  fa: ['ممنونم، روز شما هم خوش! خوشحالم که پیام دادید.', 'بفرمایید دنبال چه چیزی هستید تا راهنمایی‌تان کنم.', 'دوست دارید درباره چه چیزی بیشتر بدانید؟',
    'موضوع خاصی هست که برایتان جالب باشد؟', 'خواهش می‌کنم، روز خوبی داشته باشید!'],
  ar: ['شكرًا لك، ولك أيضًا! سعيد بتواصلك.', 'أخبرني بما تبحث عنه وسأساعدك بكل سرور.', 'ماذا تود أن تعرف؟', 'هل هناك شيء معين يثير اهتمامك؟',
    'على الرحب والسعة، أتمنى لك يومًا سعيدًا!'],
};
test('social gate: legitimate acknowledgements and invitations to explain needs pass in all six languages (no false business-claim rejections)', () => {
  for (const [language, texts] of Object.entries(LEGITIMATE) as Array<[keyof typeof LEGITIMATE, string[]]>) for (const text of texts) {
    assert.equal(socialSegmentRejection(text, language, []), null, `${language}: ${text}`);
    assert.equal(numbersIn(text, [language], false, true).size, 0, `${language}: no quantity read in "${text}"`);
  }
});

test('social gate: unsupported business facts, availability, prices, promises, booking outcomes and actions are rejected deterministically', () => {
  for (const [language, text, rejection] of [
    ['en', 'Welcome! Our massage costs 500 kr.', 'unsafe_content'],
    ['en', 'Great news, we have availability tomorrow!', 'unsafe_content'],
    ['en', 'We are open until six, come by anytime!', 'unsafe_content'],
    ['en', 'Your appointment is confirmed, see you soon!', 'unsafe_content'],
    ['en', 'Visit www.example.com for more.', 'unsafe_content'],
    ['sv', 'Välkommen! Vi erbjuder massage och ansiktsbehandlingar.', 'unsafe_content'],
    ['sv', 'Din tid är bokad, välkommen!', 'unsafe_content'],
    ['de', 'Willkommen! Wir haben heute bis 18 Uhr geöffnet.', 'unsafe_content'],
    ['es', '¡Hola! Ofrecemos descuentos para nuevos clientes.', 'unsafe_content'],
    ['fa', 'سلام! رزرو شما تأیید شد.', 'unsafe_content'],
    ['ar', 'مرحبًا! تم الحجز بنجاح.', 'unsafe_content'],
    ['en', 'Hello there, my friend, we look forward to welcoming you very soon. Another sentence here. And a third one too.', 'length'],
    ['sv', 'Hello! How can I help you today?', 'language'],
  ] as const) assert.equal(socialSegmentRejection(text, language, []), rejection, `${language}: ${text}`);
  assert.equal(socialSegmentRejection('How can I help you today?', 'en', [{ role: 'assistant', text: 'Hi! How can I help you today?' }]), 'repetition');
});
