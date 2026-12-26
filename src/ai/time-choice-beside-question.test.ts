import test from 'node:test';
import assert from 'node:assert/strict';
import { timeChoiceBesideQuestion } from './time-choice-beside-question';

const CHOSEN: Record<string, string[]> = {
  de: ['11:00 Uhr klingt gut! Bevor ich fest zusage: Was kostet das, wie lange dauert es, und kann ich auch noch am selben Tag kostenlos absagen, falls mir etwas dazwischenkommt?',
    'Super, 11:00 passt mir gut, aber was kostet das?', 'Ich nehme 11:00. Wie lange dauert es?', 'Am Mittwoch um 11:00 passt es mir. Was kostet das?',
    'Mittwoch, 30. Dezember um 11:00 passt gut. Was kostet das?', '11:00, bitte. Was kostet das?', 'Um 11:00 wäre super, nur noch eine Frage: Was kostet das?', '11:00 hört sich gut an und was kostet das?'],
  en: ['11:00 sounds good! Before I commit, what does it cost?', 'I’ll take 11:00. How long is it?', '11:00 works for me but can I cancel for free?', "I'd like the 11:00 slot please. What does it cost?",
    '11.00 is perfect. If I get ill, can I cancel?', 'Great, 11:00 works for me how much is it?', '11:00 please! How much is it?'],
  sv: ['11:00 passar bra! Innan jag bestämmer mig: vad kostar det?', 'Jag tar 11:00. Hur lång tid tar det?', 'Kl 11:00 passar mig bra men vad kostar det?', 'Vad bra, 11:00 funkar fint! Kan jag avboka gratis?', '11:00 låter bra! Vad kostar det?'],
  es: ['¡Las 11:00 me va bien! Antes de confirmar, ¿cuánto cuesta?', 'A las 11:00 me viene perfecto. ¿Cuánto dura?', 'Me quedo con las 11:00, pero ¿puedo cancelar gratis?', 'Prefiero a las 11:00. ¿Cuánto cuesta?', '¡Perfecto, las 11:00 suena bien! ¿Cuánto cuesta?'],
  fa: ['ساعت 11:00 خوبه! قبل از اینکه قطعی کنم، قیمتش چنده؟', 'ساعت ۱۱:۰۰ عالیه، فقط چقدر طول می‌کشه؟', '11:00 رو می‌خوام. هزینه‌اش چقدره؟', 'ساعت ۱۱:۰۰ برای من مناسبه ولی چقدر طول می‌کشه؟', 'همون ۱۱:۰۰ خوبه. می‌تونم رایگان لغو کنم؟'],
  ar: ['الساعة 11:00 مناسبة لي! قبل أن أؤكد، كم السعر؟', '١١:٠٠ ممتاز. كم المدة؟', 'سآخذ موعد الساعة 11:00، ولكن كم السعر؟', 'أريد الساعة 11:00. هل يمكنني الإلغاء مجانا؟', '11:00 مناسب لي وكم السعر؟', 'الساعة 11:00 تناسبني لكن كم السعر؟'],
};
const NOT_CHOSEN: Record<string, string[]> = {
  de: ['11:00 kann ich nicht. Was kostet das?', '11:00 passt mir nicht. Was kostet das?', 'Wie lange dauert es um 11:00?', 'Passt 11:00 gut?', 'Ist 11:00 gut, und was kostet das?', '11:00 passt, wenn mein Hund mitdarf. Darf er?',
    '11:00 passt gut. Aber nur wenn es unter 300 kostet. Was kostet es?', '11:00 oder 11:15 passt. Was kostet das?', '11:00 passt gut, oder doch später? Was kostet das?', '11:00 passt gut. Nein, doch nicht. Was kostet das?',
    'Mein Arzttermin ist um 11:00. Was kostet das?', 'Was kostet das?', '11:00 klingt gut?', '11:00 klingt teuer. Was kostet das?', 'Vor 11:00 passt gut. Was kostet das?', 'Ab 11:00 passt es mir. Was kostet das?'],
  en: ["11:00 doesn't work. What does it cost?", 'Is 11:00 good for a beginner?', 'How long is the 11:00 one?', '11:00 works if I can bring my dog. Can I?', '11:00 works, but only if it is cheap. What does it cost?', 'My meeting ends at 11:00. What does it cost?',
    'After 11:00 works for me. What does it cost?', '11:00 works, but not on Wednesday. What does it cost?', 'Not 11:00 please. What does it cost?', '11:00 or 11:15 is fine. What does it cost?', '11:00 is great. No, wait. What does it cost?', 'Do you close at 11:00?'],
  sv: ['11:00 passar inte. Vad kostar det?', 'Passar 11:00 bra?', '11:00 passar om jag får ta med min hund. Får jag det?', 'Efter 11:00 passar bra. Vad kostar det?', 'Hur lång tid tar det kl 11:00?', 'Jag slutar jobbet 11:00. Vad kostar det?'],
  es: ['Las 11:00 no me va bien. ¿Cuánto cuesta?', '¿Las 11:00 está bien, y cuánto cuesta?', 'Las 11:00 me va bien si puedo llevar a mi perro. ¿Puedo?', 'Después de las 11:00 me va bien. ¿Cuánto cuesta?', '¿Cuánto dura a las 11:00?'],
  fa: ['ساعت ۱۱:۰۰ نمی‌تونم. قیمتش چنده؟', '۱۱:۰۰ خوب نیست. قیمتش چنده؟', 'ساعت ۱۱:۰۰ خوبه؟', 'ساعت ۱۱:۰۰ خوبه اگه بتونم سگم رو بیارم. می‌تونم؟', 'بعد از ۱۱:۰۰ خوبه. قیمتش چنده؟', 'ساعت ۱۱:۰۰ جلسه دارم. قیمتش چنده؟', 'ساعت ۱۱:۰۰ چقدر طول می‌کشه؟'],
  ar: ['11:00 لا يناسبني. كم السعر؟', 'هل الساعة 11:00 مناسبة؟', '11:00 مناسب إذا أمكنني إحضار كلبي. هل يمكن؟', 'بعد الساعة 11:00 مناسب لي. كم السعر؟', 'كم المدة الساعة 11:00؟', 'ليس الساعة 11:00. كم السعر؟'],
};
for (const [language, all] of Object.entries(CHOSEN)) for (const text of all) test(`${language}: chooses: ${text}`, () => {
  const words = timeChoiceBesideQuestion(text); assert.ok(words); assert.match(words!, /11[:.]00/u); });
for (const [language, all] of Object.entries(NOT_CHOSEN)) for (const text of all) test(`${language}: does not choose: ${text}`, () => assert.equal(timeChoiceBesideQuestion(text), null));
/** Everyday ways to choose that the first list missed (2026-12-26); each is followed by a question in the same language. */
const EVERYDAY: Record<string, [string, string[]]> = {
  es: ['Antes de confirmar: ¿cuánto cuesta y podría cancelar gratis una hora antes si me surge algo?', ['¡Las 11:00 me vienen genial!', 'Las 11:00 me van bien.', 'Las 11:00 me quedan bien.', 'Me conviene a las 11:00.', 'Las 11:00 son perfectas.', 'Las 11:00 estarían bien.', 'Me gustaría a las 11:00.', 'He elegido las 11:00.', 'Las 11:00 me parecen bien.']],
  ar: ['كم السعر؟', ['موعد 11:00 مثالي.', 'اخترت الساعة 11:00.', 'خلينا على 11:00.', '11:00 كويس.', 'الساعة 11:00 ملائمة لي.', '11:00 يناسبنا.', 'بدي الساعة 11:00.']],
  fa: ['قیمتش چنده؟', ['ساعت ۱۱:۰۰ رو انتخاب کردم.', '۱۱:۰۰ بهم می‌خوره.', '۱۱:۰۰ رو ترجیح می‌دم.', 'ساعت ۱۱:۰۰ ایده‌آله.', 'ساعت ۱۱:۰۰ عالی میشه.', '۱۱:۰۰ برام راحته.']],
  sv: ['Vad kostar det?', ['Jag har valt 11:00.', 'Vi säger 11:00.', 'Jag föredrar 11:00.', '11:00 är idealiskt.']],
  de: ['Was kostet das?', ['Ich habe 11:00 gewählt.', 'Ich bevorzuge 11:00.', '11:00 ist in Ordnung.', 'Ich entscheide mich für 11:00.', '11:00 Uhr wäre mir recht.']],
  en: ['How much is it?', ["I've chosen 11:00.", 'I choose 11:00.', "I'll pick 11:00.", '11:00 works perfectly.', '11:00 is brilliant.']],
};
const STILL_NOT = ['He works at 11:00. How much is it?', 'He is fine with 11:00. How much is it?', 'Ich habe um 11:00 Termin. Was kostet das?', 'Ich habe 11:00 nicht gewählt. Was kostet das?', 'Las 11:00 no me vienen bien. ¿Cuánto cuesta?', 'No me van bien las 11:00. ¿Cuánto cuesta?',
  '¿Me conviene a las 11:00?', 'Las 11:00 me quedan lejos. ¿Cuánto cuesta?', 'Jag har inte valt 11:00. Vad kostar det?', 'Jag har jobb 11:00. Vad kostar det?', 'لم أختر الساعة 11:00. كم السعر؟', '11:00 مش كويس. كم السعر؟', 'ساعت ۱۱:۰۰ رو انتخاب نکردم. قیمتش چنده؟', '۱۱:۰۰ بهم نمی‌خوره. قیمتش چنده؟', "I haven't chosen 11:00. How much is it?", 'ساعت ۱۱:۰۰ کلاس دارم. قیمتش چنده؟'];
for (const [language, [question, all]] of Object.entries(EVERYDAY)) for (const text of all) test(`${language}: chooses, everyday: ${text}`, () =>
  assert.match(timeChoiceBesideQuestion(`${text} ${question}`) ?? '', /11:00/u));
for (const text of STILL_NOT) test(`does not choose: ${text}`, () => assert.equal(timeChoiceBesideQuestion(text), null));
