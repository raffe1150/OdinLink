/** Regression for the live Telegram conversation of 2026-12-24 (Persian), checked in every supported language. No network, no paid call. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { getBookingDateConflict, parseBookingDate, parseNamedBookingDateRange, resolveYearlessDate } from './booking-intelligence';
import { composeGroundedBookingReply, validateGroundedBookingReplyDetailed, type BookingReplyFacts } from './grounded-booking-composition';
import { readLabeledBookingContact } from './labeled-booking-contact';
import { approvesProposedMove } from './reschedule-consent';

const any = () => true;
const missing = (language: string, ...fields: string[]): BookingReplyFacts => ({ kind: 'missing_contact', language, missing: fields });
const reason = (reply: string, facts: BookingReplyFacts) => { const r = validateGroundedBookingReplyDetailed(reply, facts, any); return r.valid === false ? r.reason : 'valid'; };

const FALSE_CLAIM: Record<string, string[]> = {
  fa: ['ممنون سارا جان، شماره‌تان را هم دریافت کردم و اطلاعات لازم کامل است. لطفاً شماره موبایل‌تان را بفرستید؟', 'ممنون از شماره‌تان! شماره موبایل‌تان چیست؟', 'اطلاعات شما کامله. شماره تلفن‌تان را می‌فرستید؟'],
  en: ["Thanks, I've got your name and number. Could you share your phone number?", 'I have everything I need. What is your phone number?', 'Thank you for your number! Which phone number can we use?', 'Your details are complete. What is your phone number?'],
  sv: ['Tack, jag har fått ditt namn och nummer. Vad är ditt telefonnummer?', 'Nu har jag alla uppgifter. Vilket telefonnummer har du?', 'Tack för numret! Vilket telefonnummer når vi dig på?'],
  de: ['Danke, ich habe Ihren Namen und Ihre Nummer erhalten. Wie lautet Ihre Telefonnummer?', 'Ihre Angaben sind vollständig. Wie lautet Ihre Telefonnummer?', 'Danke für Ihre Nummer! Wie lautet Ihre Telefonnummer?'],
  es: ['Gracias, ya tengo tu nombre y tu número. ¿Cuál es tu número de teléfono?', 'Los datos están completos. ¿Cuál es tu teléfono?', 'Gracias por tu número. ¿Cuál es tu teléfono?'],
  ar: ['شكرًا، استلمت اسمك ورقم هاتفك. ما رقم هاتفك؟', 'المعلومات مكتملة. ما رقم هاتفك؟', 'شكرًا على رقمك! ما رقم هاتفك؟'],
};
const HONEST: Record<string, string[]> = {
  fa: ['ممنون سارا جان، اسم‌تان را دریافت کردم. حالا شماره موبایل‌تان را هم می‌فرستید؟', 'خوشحالم که این ساعت برایتان مناسب است. لطفاً شماره تماس‌تان را بفرستید تا همه‌چیز کامل شود.', 'اسم‌تان را ثبت کردم و فقط شماره تلفن‌تان را نیاز دارم؟'],
  en: ["Thanks Sara, I've got your name. What is your phone number?", "I have your name, and now I just need your phone number.", 'Lovely, Sara! Could you share your phone number so I have everything I need?', 'To complete your booking, could you send me your phone number?'],
  sv: ['Tack Sara, jag har fått ditt namn. Vilket telefonnummer når vi dig på?', 'Tack! Jag har ditt namn och behöver bara ditt telefonnummer.', 'Kan du skicka ditt telefonnummer, så har jag allt?'],
  de: ['Danke, Sara, Ihren Namen habe ich notiert. Wie lautet Ihre Telefonnummer?', 'Ich habe Ihren Namen und benötige nur noch Ihre Telefonnummer.', 'Nennen Sie mir bitte Ihre Telefonnummer, dann habe ich alles?'],
  es: ['Gracias, Sara, ya tengo tu nombre. ¿Cuál es tu número de teléfono?', 'Tengo tu nombre y solo necesito tu número de teléfono.', '¿Me envías tu teléfono, así tengo todo?'],
  ar: ['شكرًا سارة، استلمت اسمك. ما رقم هاتفك؟', 'لدي اسمك، وأحتاج فقط إلى رقم هاتفك.', 'يرجى إرسال رقم هاتفك، حتى تكتمل البيانات؟'],
};
for (const [language, replies] of Object.entries(FALSE_CLAIM)) test(`${language}: a missing phone number is never confirmed as received`, async () => {
  for (const reply of replies) {
    assert.equal(reason(reply, missing(language, 'phone')), 'missing_contact_claimed', reply);
    const fallback = 'DETERMINISTIC?';
    const composed = await composeGroundedBookingReply({ scope: `claim-${reply}`, facts: missing(language, 'phone'), fallback, history: [], latestText: 'x', languageMatches: any,
      generate: async () => ({ text: JSON.stringify({ reply }) }) as any });
    assert.deepEqual([composed.source, composed.text], ['deterministic', fallback]);
  }
});
for (const [language, replies] of Object.entries(HONEST)) test(`${language}: acknowledging what did arrive stays allowed`, () => {
  for (const reply of replies) assert.notEqual(reason(reply, missing(language, 'phone')), 'missing_contact_claimed', reply);
});
test('the incident reply is also refused when its question has to be appended', async () => {
  const composed = await composeGroundedBookingReply({ scope: 'incident', facts: missing('fa', 'phone'), fallback: 'لطفاً شماره موبایل‌تان را بفرستید.', history: [], latestText: 'x', languageMatches: any,
    generate: async () => ({ text: JSON.stringify({ reply: 'ممنون سارا جان، شماره‌تان را هم دریافت کردم و اطلاعات لازم کامل است.' }) }) as any });
  assert.equal(composed.source, 'deterministic');
});

const APPROVE = ['بله، منتقلش کن', 'بله، جابه‌جاش کن', 'بله جابجاش کنید', 'بله، عوضش کن', 'آره انتقالش بده', 'بله، لطفاً تغییرش بده', 'Ja, verschieben Sie ihn', 'Ja, bitte verlegen Sie ihn', 'Sí, muévela', 'Sí, cámbiala',
  'Sí, por favor, cámbialo', 'نعم، غيّره', 'نعم، انقلها', 'نعم من فضلك عدّله', 'Yes, move it', 'Ja, flytta den'];
const NOT_APPROVED = ['منتقلش نکن', 'بله، ولی منتقلش نکن', 'بله، منتقلش کن به ساعت ۱۷', 'بله، اگر ارزون‌تره منتقلش کن', 'بله، منتقلش کنم؟', 'عوضش کن', 'بله، این جا', 'بله، لغوش کن', 'Ja, verschieben Sie ihn nicht', 'Ja, verschieben Sie ihn auf 17 Uhr',
  'Ja, stornieren Sie ihn', 'Sí, no la muevas', 'Sí, muévela a las 17', 'Sí, cancélala', 'Cámbiala', 'نعم، لا تغيّره', 'نعم، غيره', 'نعم، غيّره إلى الخامسة', 'نعم، ألغه', 'Yes, but move it later', 'Ja, flytta den inte'];
test('natural forms of "yes, move it" approve the offered move', () => { for (const text of APPROVE) assert.equal(approvesProposedMove(text), true, text); });
test('a refusal, condition, question or other target never approves', () => { for (const text of NOT_APPROVED) assert.equal(approvesProposedMove(text), false, text); });

const JANUARY: Record<string, string> = { sv: '2 januari', en: '2 January', de: '2. Januar', es: '2 de enero', fa: '۲ ژانویه', ar: '2 يناير' };
const NOW = new Date('2026-12-24T10:00:00Z'), TZ = 'Europe/Stockholm';
for (const [language, text] of Object.entries(JANUARY)) test(`${language}: a yearless January date in late December is next January`, () => {
  assert.equal(parseBookingDate(text, TZ, NOW)?.value, '2027-01-02');
  assert.equal(parseBookingDate(text, TZ, new Date('2026-12-31T22:30:00Z'))?.value, '2027-01-02');
  assert.equal(parseBookingDate(text, TZ, new Date('2027-01-01T10:00:00Z'))?.value, '2027-01-02');
  assert.equal(parseBookingDate(text, TZ, new Date('2026-06-10T10:00:00Z'))?.value, undefined, 'half a year or more ahead stays unread');
});
test('yearless dates: this year first, written year always, no invented day', () => {
  assert.equal(parseBookingDate('28 december', TZ, NOW)?.value, '2026-12-28');
  assert.equal(parseBookingDate('24 december', TZ, NOW)?.value, '2026-12-24');
  assert.equal(parseBookingDate('23 december', TZ, NOW)?.value, undefined, 'yesterday is not next year');
  assert.equal(parseBookingDate('31 augusti', TZ, NOW)?.value, undefined);
  assert.equal(parseBookingDate('2 januari 2026', TZ, NOW)?.value, undefined);
  assert.equal(parseBookingDate('2 januari 2028', TZ, NOW)?.value, '2028-01-02');
  assert.equal(parseBookingDate('31 februari', TZ, NOW)?.value, undefined);
  assert.equal(resolveYearlessDate(2, 29, '2027-12-24'), '2028-02-29');
  assert.deepEqual(parseNamedBookingDateRange('2 till 5 januari', TZ, NOW), { startDate: '2027-01-02', endDate: '2027-01-05' });
  assert.deepEqual(parseNamedBookingDateRange('20 till 27 december', TZ, NOW), { startDate: '2026-12-20', endDate: '2026-12-27' });
  assert.equal(getBookingDateConflict('lördag 2 januari', TZ, NOW), undefined);
  assert.equal(getBookingDateConflict('fredag 2 januari', TZ, NOW)?.explicitDate, '2027-01-02');
});

test('the Persian possessive phone label', () => {
  for (const text of ['اسمم سارا محمدی است و شماره‌ام 0701740605', 'اسمم سارا محمدی است و شماره ام ۰۷۰۱۷۴۰۶۰۵ است', 'نامم سارا محمدی و شمارم 0701740605'])
    assert.deepEqual(readLabeledBookingContact(text), { name: 'سارا محمدی', phone: '0701740605' }, text);
});

test('a bare name and phone in Persian or Arabic, and nothing else', () => {
  for (const text of ['سارا محمدی 0701740605', 'سارا محمدی، ۰۷۰۱۷۴۰۶۰۵', 'سارا محمدی هستم و شماره من 0701740605', 'سارا محمدی شماره‌ام: 0701740605'])
    assert.deepEqual(readLabeledBookingContact(text), { name: 'سارا محمدی', phone: '0701740605' }, text);
  assert.deepEqual(readLabeledBookingContact('سارة محمد ورقمي 0701740605'), { name: 'سارة محمد', phone: '0701740605' });
  for (const text of ['شماره ام 0701740605', 'شماره من 0701740605', 'بله لطفا 0701740605', 'رزرو کنید 0701740605', 'شماره سفارش 0701740605', 'رقم الطلب 0701740605', 'سارا محمدی 2027-01-02', 'سارا محمدی 0701740605 یا 0701740606', 'سارا محمدی 12345678'])
    assert.equal(readLabeledBookingContact(text), null, text);
});
