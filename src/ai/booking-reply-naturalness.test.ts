/** Natural wording of the AI-written booking reply in six languages: readable days, permission questions and contact requests that must pass,
 * and near misses that must not. Offline: every reply is SCRIPTED, so this proves the validator and the request, not the model's style. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bookingCompositionLanguageMatches, composeGroundedBookingReply, validateGroundedBookingReplyDetailed, type BookingReplyFacts } from './grounded-booking-composition';
import { readableBookingDate } from './booking-date-presentation';
import { bookingReplyBody } from './understanding/conversation/managed-booking';

const S = 'Video Consultation', SLOT = '2026-12-24 15:30';
const check = (reply: string, facts: BookingReplyFacts) => {
  const r = validateGroundedBookingReplyDetailed(reply, facts, text => bookingCompositionLanguageMatches(text, facts.language, () => true));
  return r.valid === true ? 'valid' : r.reason;
};
const slotFacts = (language: string, more: Partial<BookingReplyFacts> = {}): BookingReplyFacts => ({ kind: 'confirm_slot', language, operation: 'new_booking', service: S, slots: [SLOT], ...more });
const DAY: Record<string, string> = { en: 'Thursday 24 December', sv: 'torsdag 24 december', de: 'Donnerstag, 24. Dezember', es: 'jueves 24 de diciembre', fa: 'پنجشنبه 24 دسامبر', ar: 'الخميس 24 ديسمبر' };

const ASKS: Record<string, string[]> = {
  en: ['Lovely, may I reserve that for you?', 'Shall I put you down for it?', 'Can I schedule that for you?', 'Shall I book it? 😊', 'May I book it for you?', 'Would you like me to lock that in?', 'Can you confirm this time?'],
  sv: ['Ska jag reservera den åt dig?', 'Ska jag lägga in dig då?', 'Vill du att jag bokar den?', 'Kan du bekräfta tiden?'],
  de: ['Darf ich den Termin für Sie reservieren?', 'Soll ich Sie dafür eintragen?', 'Soll ich das so für Sie buchen?', 'Soll ich den Termin bestätigen?'],
  es: ['¿Te la agendo?', '¿Quieres que te apunte?', '¿Te la reservo?', '¿Me confirmas la cita?', '¿Puedo agendártela?'],
  fa: ['ثبتش کنم؟', 'این زمان رو براتون نهایی کنم؟', 'براتون رزروش کنم؟', 'این زمان را تأیید می‌کنید؟', 'تأییدش کنم؟'],
  ar: ['هل تود حجز هذا الموعد؟', 'هل أؤكد الموعد؟', 'هل ترغب في حجزه؟', 'هل أثبّت لك الموعد؟', 'هل أحجزه لك؟'],
};
const AT: Record<string, string> = { en: 'on {d} at 15:30', sv: '{d} kl. 15:30', de: 'am {d} um 15:30 Uhr', es: 'el {d} a las 15:30', fa: 'برای {d} ساعت 15:30', ar: 'يوم {d} الساعة 15:30' };
const when = (language: string, day = DAY[language]) => `${S} ${AT[language].replace('{d}', day)}`;

test('a natural permission question with a readable date is accepted in every language', () => {
  for (const [language, asks] of Object.entries(ASKS)) {
    assert.equal(readableBookingDate('2026-12-24', language).replace(/\u200c/gu, '').replace(/[۰-۹]/gu, ''), DAY[language]);
    for (const ask of asks) assert.equal(check(`${when(language)}. ${ask}`, slotFacts(language)), 'valid', `${language}: ${ask}`);
  }
});

test('moving an appointment: natural questions pass, and a question about booking does not', () => {
  const moves: Record<string, string> = { en: 'Shall I change it to that?', sv: 'Ska jag ändra till det?', de: 'Soll ich ihn dorthin verlegen?', es: '¿Te la cambio?', fa: 'منتقلش کنم؟', ar: 'هل أنقل الموعد؟' };
  for (const [language, ask] of Object.entries(moves)) {
    assert.equal(check(`${when(language)}. ${ask}`, slotFacts(language, { operation: 'reschedule' })), 'valid', language);
    assert.equal(check(`${when(language)}. ${ask}`, slotFacts(language)), 'required_next_action_missing', language);
    assert.equal(check(`${when(language)}. ${ASKS[language][2]}`, slotFacts(language, { operation: 'reschedule' })), 'required_next_action_missing', language);
  }
});

test('without explicit permission to book, the reply is still rejected', () => {
  const vague: Record<string, string[]> = {
    en: ['Does that time suit you?', 'Can I confirm your name?', 'Is that okay?', 'Shall I book it? It is a good choice.'],
    sv: ['Passar den tiden dig?', 'Kan jag bekräfta ditt namn?', 'Låter det bra?'],
    de: ['Passt Ihnen diese Zeit?', 'Können Sie Ihren Namen bestätigen?', 'Ist das in Ordnung?'],
    es: ['¿Te va bien esa hora?', '¿Me confirmas tu nombre?', '¿Te parece bien?'],
    fa: ['این زمان برایتان مناسب است؟', 'نامتان را ثبت کنم؟', 'خوبه؟'],
    ar: ['هل يناسبك هذا الوقت؟', 'هل تود تأكيد اسمك؟', 'هل هذا جيد؟'],
  };
  for (const [language, asks] of Object.entries(vague)) for (const ask of asks)
    assert.equal(check(`${when(language)}. ${ask}`, slotFacts(language)), 'required_next_action_missing', `${language}: ${ask}`);
});

test('a wrong day, weekday, month or time never passes as the verified slot', () => {
  const wrong: Record<string, string[]> = {
    en: ['Friday 24 December', 'Thursday 25 December', 'Thursday 24 January', 'Friday'], sv: ['fredag 24 december', 'torsdag 25 december', 'fredag'],
    de: ['Freitag, 24. Dezember', 'Donnerstag, 25. Dezember', 'Freitag'], es: ['viernes 24 de diciembre', 'jueves 25 de diciembre', 'viernes'],
    fa: ['جمعه 24 دسامبر', 'پنجشنبه ۲۵ دسامبر', 'شنبه 24 دسامبر', 'شنبه'], ar: ['الجمعة 24 ديسمبر', 'الخميس 25 ديسمبر', 'الجمعة'] };
  for (const [language, days] of Object.entries(wrong)) for (const day of days)
    assert.notEqual(check(`${when(language, day)}. ${ASKS[language][0]}`, slotFacts(language)), 'valid', `${language}: ${day}`);
  for (const language of Object.keys(DAY)) {
    assert.notEqual(check(`${when(language).replace('15:30', '16:30')}. ${ASKS[language][0]}`, slotFacts(language)), 'valid', `${language}: time`);
    assert.notEqual(check(`${S}. ${ASKS[language][0]}`, slotFacts(language)), 'valid', `${language}: no slot named`);
  }
  assert.notEqual(check(`${S} is booked for ${DAY.en} at 15:30. Shall I book it?`, slotFacts('en')), 'valid');
  assert.notEqual(check('لطفاً شماره تلفن را تا ساعت ۱۸:۰۰ بفرستید؟', { kind: 'missing_contact', language: 'fa', missing: ['phone'] }), 'valid', 'Persian digits are checked too');
});

test('several times are named once per day, and a time never moves to another day', () => {
  const en: BookingReplyFacts = { kind: 'availability', language: 'en', service: S, slots: ['2026-12-24 15:30', '2026-12-24 16:00', '2026-12-25 10:00'] };
  assert.equal(check(`For ${S} I have ${DAY.en} at 15:30 or 16:00, and Friday 25 December at 10:00. Which time would you like?`, en), 'valid');
  assert.notEqual(check(`For ${S} I have ${DAY.en} at 15:30 or 10:00, and Friday 25 December at 16:00. Which time would you like?`, en), 'valid');
  assert.notEqual(check(`For ${S} I have ${DAY.en} at 15:30 or 16:00. Which time would you like?`, en), 'valid', 'every offered time');
  const fa: BookingReplyFacts = { kind: 'availability', language: 'fa', service: S, slots: ['2026-12-24 15:30', '2026-12-24 16:00'] };
  assert.equal(check(`برای ${S} پنج‌شنبه ۲۴ دسامبر ساعت ۱۵:۳۰ و ۱۶:۰۰ خالی دارم؛ کدام ساعت را انتخاب می‌کنید؟`, fa), 'valid');
  const none: BookingReplyFacts = { kind: 'availability', language: 'en', service: S, slots: [], constraint: { startDate: '2026-12-24', endDate: '2026-12-24' } };
  assert.equal(check(`I couldn't find a free time on ${DAY.en}. Would another day work?`, none), 'valid');
  assert.notEqual(check(`I couldn't find a free time on Friday 25 December. Would another day work?`, none), 'valid');
});

test('contact details can be asked for naturally', () => {
  const asks: Record<string, string> = { en: 'Could you provide your name and phone number?', sv: 'Vad heter du, och vilket nummer når jag dig på?', de: 'Wie heißen Sie, und unter welcher Nummer erreiche ich Sie?',
    es: '¿Cómo te llamas y cuál es tu número?', fa: 'اسمتون و شماره تماستون رو می‌فرستید؟', ar: 'ما اسمك ورقم هاتفك؟' };
  for (const [language, ask] of Object.entries(asks)) assert.equal(check(ask, { kind: 'missing_contact', language, missing: ['name', 'phone'] }), 'valid', language);
  assert.notEqual(check('Could you provide your name?', { kind: 'missing_contact', language: 'en', missing: ['name', 'phone'] }), 'valid', 'every missing field');
  assert.notEqual(check('We provide free slots. What is your name?', { kind: 'missing_contact', language: 'en', missing: ['name'] }), 'valid');
});

test('the model sees readable days only, and the customer gets its reply unchanged', async () => {
  for (const language of Object.keys(DAY)) {
    const body = bookingReplyBody({ facts: slotFacts(language, { selectedStart: '2026-12-24T14:30:00Z', constraint: { startDate: '2026-12-24' } }), recent: [], latestText: 'ok', repeated: false, previousReply: null }) as any;
    assert.ok(!/\d{4}-\d{2}-\d{2}/u.test(body.instructions + body.input), body.input);
    assert.deepEqual(JSON.parse(body.input).FACTS.times, [{ day: readableBookingDate('2026-12-24', language), times: ['15:30'] }]);
    const reply = `${when(language)}. ${ASKS[language][0]}`;
    const sent = await composeGroundedBookingReply({ scope: `natural-${language}`, facts: slotFacts(language), fallback: 'FALLBACK', history: [], latestText: 'ok', languageMatches: () => true,
      generate: async () => ({ text: JSON.stringify({ reply }), functionCalls: [] }) as any });
    assert.deepEqual([sent.text, sent.source], [reply, 'openai']);
  }
});

// ------------------------------------------------------------------ generated text + the existing deterministic question
const NEXT: Record<string, { choose: string; book: string; other: string; offer: string; own: string; claim: string }> = {
  en: { choose: 'Which proposed time would you like? I can show the list again if you ask.', book: 'Would you like me to book the selected time?', other: 'There is no availability for that same day and time constraint. Would you like to try another day or time?', offer: 'A busy week, I hear you.', own: 'Does one of those suit?', claim: 'Your appointment is booked.' },
  sv: { choose: 'Vilken av de föreslagna tiderna väljer du? Säg till om du vill att jag visar tiderna igen.', book: 'Vill du att jag bokar den valda tiden?', other: 'Det finns ingen ledig tid för samma dag och tidsönskemål. Vill du prova en annan dag eller tid?', offer: 'Jag förstår att veckan är full av annat.', own: 'Passar någon av dem?', claim: 'Din tid är bokad.' },
  de: { choose: 'Welche der vorgeschlagenen Zeiten wählen Sie? Ich kann die Liste auf Wunsch erneut senden.', book: 'Soll ich die ausgewählte Zeit für Sie buchen?', other: 'Für denselben Tag und Zeitwunsch gibt es keinen freien Termin. Möchten Sie einen anderen Tag oder Zeitraum versuchen?', offer: 'Das klingt nach einer vollen Woche.', own: 'Passt Ihnen etwas davon?', claim: 'Ihr Termin ist gebucht.' },
  es: { choose: '¿Cuál de las horas propuestas eliges? Puedo mostrar la lista de nuevo si quieres.', book: '¿Quieres que reserve la hora seleccionada?', other: 'No hay disponibilidad para el mismo día y horario. ¿Quieres probar otro día u horario?', offer: 'Entiendo, vaya semana.', own: '¿Te va bien alguna?', claim: 'Tu cita está reservada.' },
  fa: { choose: 'کدام‌یک از زمان‌های پیشنهادی را انتخاب می‌کنید؟ اگر می‌خواهید فهرست را دوباره بفرستم، بگویید «زمان‌ها را دوباره بفرست».', book: 'می‌خواهید زمان انتخاب‌شده را برایتان رزرو کنم؟', other: 'برای همین روز و محدودیت زمانی، وقت آزادی پیدا نشد. روز یا بازه زمانی دیگری می‌خواهید؟', offer: 'می‌دونم این هفته سرتون شلوغه.', own: 'کدومش براتون بهتره؟', claim: 'وقت شما رزرو شد.' },
  ar: { choose: 'أي وقت من الأوقات المقترحة تختار؟ يمكنني إرسال القائمة مجددًا إذا أردت.', book: 'هل تريد أن أحجز لك الوقت المحدد؟', other: 'لا يوجد موعد متاح لنفس اليوم والقيد الزمني. هل تريد تجربة يوم أو وقت آخر؟', offer: 'أفهم أن أسبوعك مزدحم.', own: 'هل يناسبك أحدها؟', claim: 'تم حجز موعدك.' },
};
const FALLBACK = 'FALLBACK';
const compose = (reply: string, facts: BookingReplyFacts, nextActionText?: string, history: any[] = [], fallback = FALLBACK) => composeGroundedBookingReply({ scope: `two-part-${Math.random()}`, facts, fallback, nextActionText, history, latestText: 'ok',
  languageMatches: text => bookingCompositionLanguageMatches(text, facts.language, () => true), generate: async () => ({ text: JSON.stringify({ reply }), functionCalls: [] }) as any });
const offerFacts = (language: string): BookingReplyFacts => ({ kind: 'availability', language, operation: 'new_booking', service: S, slots: [SLOT, '2026-12-24 16:00'] });
const first = (text: string) => text.match(/^.*?[?؟]/u)![0];

test('a missing question is supplied by the existing localized text, once, in every language', async () => {
  for (const [language, n] of Object.entries(NEXT)) {
    const offer = `${n.offer} ${when(language)}, 16:00.`;
    for (const generated of [offer, `${offer} ${n.own}`]) {
      const sent = await compose(generated, offerFacts(language), n.choose);
      assert.deepEqual([sent.text, sent.source, sent.questionAppended], [`${offer} ${first(n.choose)}`, 'openai', true], `${language}: ${JSON.stringify(sent)}`);
    }
    const chosen = `${n.offer} ${when(language)}.`;
    for (const generated of [chosen, `${chosen} ${n.own}`]) {
      const sent = await compose(generated, slotFacts(language), n.book);
      assert.deepEqual([sent.text, sent.questionAppended], [`${chosen} ${n.book}`, true], `${language}: ${JSON.stringify(sent)}`);
    }
  }
});

test('a reply that already asks is delivered exactly as generated', async () => {
  for (const [language, n] of Object.entries(NEXT)) {
    const offer = `${n.offer} ${when(language)}, 16:00. ${first(n.choose)}`, chosen = `${when(language)}. ${ASKS[language][0]}`;
    for (const [reply, facts, text] of [[offer, offerFacts(language), n.choose], [chosen, slotFacts(language), n.book]] as const) {
      const sent = await compose(reply, facts, text);
      assert.deepEqual([sent.text, sent.source, sent.questionAppended], [reply, 'openai', undefined], `${language}: ${JSON.stringify(sent)}`);
    }
  }
});

test('adding the question never rescues wrong facts, claims or another action', async () => {
  for (const [language, n] of Object.entries(NEXT)) {
    const offer = `${when(language)}, 16:00.`;
    const bad = [offer.replace('16:00', '17:00'), `${when(language)}.`, `${offer} 99 €.`, `${offer} ${n.claim}`, `${offer} https://example.com`, offer.replace(S, 'Massage'),
      `${offer} ${when(language).replace('15:30', '18:00')}?`];
    for (const reply of bad) assert.equal((await compose(reply, offerFacts(language), n.choose)).text, FALLBACK, `${language}: ${reply}`);
    for (const reply of [when(language).replace('15:30', '16:30') + '.', `${when(language)}. ${n.claim}`, `${when(language)}?`])
      assert.equal((await compose(reply, slotFacts(language), n.book)).text, FALLBACK, `${language}: ${reply}`);
  }
  const cancel: Record<string, string> = { en: 'Shall I cancel your appointment?', sv: 'Ska jag avboka din tid?', de: 'Soll ich Ihren Termin stornieren?', es: '¿Cancelo tu cita?', fa: 'وقتتان را لغو کنم؟', ar: 'هل تريد إلغاء الموعد؟' };
  const phone: Record<string, string> = { en: 'Send me your phone number.', sv: 'Skicka ditt telefonnummer.', de: 'Senden Sie mir Ihre Telefonnummer.', es: 'Envíame tu número de teléfono.', fa: 'شماره تلفنتان را بفرستید.', ar: 'أرسل رقم هاتفك.' };
  for (const [language, n] of Object.entries(NEXT)) for (const other of [cancel[language], phone[language]])
    assert.equal((await compose(`${when(language)}. ${other}`, slotFacts(language), n.book)).text, FALLBACK, `${language}: ${other}`);
});

test('no availability and contact requests are completed too; repetition still falls back', async () => {
  const none: BookingReplyFacts = { kind: 'availability', language: 'en', service: S, slots: [], constraint: { startDate: '2026-12-24', endDate: '2026-12-24' } };
  assert.equal((await compose(`Sorry, I couldn't find a free time on ${DAY.en}.`, none, NEXT.en.other)).text, `Sorry, I couldn't find a free time on ${DAY.en}. Would you like to try another day or time?`);
  assert.equal((await compose('I found plenty of free times.', none, NEXT.en.other)).text, FALLBACK);
  const contact: BookingReplyFacts = { kind: 'missing_contact', language: 'en', missing: ['name', 'phone'] };
  assert.equal((await compose('Lovely, nearly there!', contact, undefined, [], 'What are your name and phone number?')).text, 'Lovely, nearly there! What are your name and phone number?');
  const done = `${when('en')}. ${NEXT.en.book}`;
  assert.equal((await compose(`${when('en')}.`, slotFacts('en'), NEXT.en.book, [{ role: 'assistant', content: done }])).fallbackReason, 'repeated_reply');
});

test('the request names no lookup before one was made, and Persian gets its grammar from the request', () => {
  const instructions = (facts: BookingReplyFacts) => (bookingReplyBody({ facts, recent: [], latestText: 'ok', repeated: false, previousReply: null }) as any).instructions as string;
  for (const language of Object.keys(DAY)) {
    assert.match(instructions({ kind: 'missing_service', language }), /name no day, date, time or number/u);
    assert.equal(/Persian sentences/u.test(instructions(slotFacts(language))), language === 'fa');
  }
  assert.match(instructions(slotFacts('fa')), /رزرو کنم/u);
  assert.doesNotMatch(instructions(slotFacts('fa')), /رزرو کردن/u);
  assert.match(instructions(slotFacts('fa', { operation: 'reschedule' })), /منتقل کنم/u);
  // The forms the request asks for are the forms the unchanged validator accepts.
  assert.equal(check(`${when('fa')}. اجازه می‌دهید همین زمان را برایتان رزرو کنم؟`, slotFacts('fa')), 'valid');
  assert.equal(check(`${S} برای ${DAY.fa} ساعت 15:30 و 16:00 آزاد است. کدام ساعت را می‌خواهید؟`,
    { kind: 'availability', language: 'fa', operation: 'new_booking', service: S, slots: [SLOT, '2026-12-24 16:00'] }), 'valid');
});

const contactFacts = (language: string, missing: string[]): BookingReplyFacts => ({ kind: 'missing_contact', language, operation: 'new_booking', missing } as BookingReplyFacts);
test('a natural request for the name is recognised, so no second request is added to it', async () => {
  const natural: Record<string, string[]> = {
    en: ['Great, just send me your name and we can go on 😊', 'Lovely, I just need your name to finish this.', 'Type your name here and we continue.'],
    sv: ['Toppen, skriv ditt namn så går vi vidare 😊', 'Perfekt, ge mig ditt namn så fortsätter vi.', 'Då saknas bara ditt namn.'],
    de: ['Prima, schicken Sie mir einfach Ihren Namen 😊', 'Schreiben Sie mir kurz Ihren Namen.', 'Es fehlt nur noch Ihr Name.'],
    es: ['Perfecto, escríbeme tu nombre y seguimos 😊', 'Indícame tu nombre y continuamos.', 'Solo falta tu nombre.'],
    fa: ['حتماً، فقط نام شما را بفرمایید تا ادامه بدهیم 😊', 'حتماً، فقط نام شما را بفرمایید تا بتوانم ادامه بدهم 😊', 'عالی، نامتان را بنویسید تا ادامه بدهیم.', 'فقط نام‌تان را لازم دارم.'],
    ar: ['رائع، اكتب اسمك لنكمل 😊', 'زودني باسمك لنتابع.', 'ينقص فقط اسمك.'],
  };
  for (const [language, replies] of Object.entries(natural)) for (const reply of replies) {
    assert.equal(check(reply, contactFacts(language, ['name'])), 'valid', `${language}: ${reply}`);
    const sent = await composeGroundedBookingReply({ scope: `natural-${language}-${reply}`, facts: contactFacts(language, ['name']), fallback: 'FALLBACK?', history: [], latestText: 'ok',
      generate: async () => ({ text: JSON.stringify({ reply }) }), languageMatches: () => true } as any);
    assert.deepEqual([sent.text, sent.questionAppended], [reply, undefined], JSON.stringify(sent));
  }
});
test('a reply that does not ask for the missing detail, or claims to have it, is still not accepted', () => {
  const bad: Record<string, string[]> = { en: ['Your name is lovely.', 'Thanks, I have your name.', 'Just send me your phone number.'], sv: ['Ditt namn är fint.', 'Tack, jag har fått ditt namn.', 'Skriv ditt telefonnummer.'],
    de: ['Ihr Name ist schön.', 'Danke, ich habe Ihren Namen notiert.', 'Schicken Sie mir Ihre Telefonnummer.'], es: ['Tu nombre es bonito.', 'Gracias, tengo tu nombre.', 'Escríbeme tu teléfono.'],
    fa: ['نام شما زیباست.', 'نام شما را دریافت کردم.', 'شماره تلفن را بفرمایید.'], ar: ['اسمك جميل.', 'استلمت اسمك.', 'اكتب رقم هاتفك.'] };
  for (const [language, replies] of Object.entries(bad)) for (const reply of replies) assert.notEqual(check(reply, contactFacts(language, ['name'])), 'valid', `${language}: ${reply}`);
});

test('what the business itself will send is not a request for contact details', () => {
  const own: Record<string, string[]> = { en: ['I will send the confirmation to your phone number.', "We'll then write your name down."], sv: ['Jag ska skriva ditt namn i bokningen.', 'Vi kan dela ditt namn med teamet.'],
    de: ['Wir schicken die Bestätigung an Ihre Telefonnummer.', 'Ich schreibe Ihren Namen auf.'], es: ['Te envío un mensaje a tu teléfono.', 'Te enviaremos un mensaje con tu nombre.'],
    fa: ['تأیید را به شماره تلفن شما می‌فرستم.', 'نام شما را می‌نویسم.'], ar: ['سنكتب اسمك في الحجز.', 'أكتب اسمك الآن.'] };
  for (const [language, replies] of Object.entries(own)) for (const reply of replies) for (const missing of [['name'], ['phone']])
    assert.notEqual(check(reply, contactFacts(language, missing)), 'valid', `${language}: ${reply}`);
});
