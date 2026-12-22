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
