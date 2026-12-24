import assert from 'node:assert/strict';
import test from 'node:test';
import { assessNumericalConstraint } from './numerical-constraints';

// "Five minutes on foot to the studio" states a distance. The word for "to" (تا, hasta, حتى, bis zu) also means "up to", and the Arabic word for
// "at a distance of" also means "after". Read as a limit, a correct answer was dropped because the source states no limit.
const SOURCE = 'Kundparkering finns i Nordpark. Infart via Stjärngatan 14, ungefär fem minuters promenad från studion.';
const assess = (claim: string, quote: string) => assessNumericalConstraint(claim, claim, [{ source: 'retrieved_knowledge', quote }]);

const DISTANCES: Record<string, string[]> = {
  fa: ['ورودی در Stjärngatan 14 است و حدود پنج دقیقه پیاده تا استودیو فاصله دارد.', 'پارکینگ حدود ۵ دقیقه پیاده‌روی تا استودیو دارد.', 'از پارکینگ تا استودیو پنج دقیقه راه است.',
    'پارکینگ رایگان است و تا استودیو حدود ۱۰ دقیقه با ماشین فاصله دارد.', 'با پای پیاده حدود پنج دقیقه تا درِ استودیو راه است.', 'پنج دقیقه پیاده تا AdMotion Studio راه است.'],
  ar: ['المدخل في Stjärngatan 14، على بعد حوالي خمس دقائق سيرًا على الأقدام من الاستوديو.', 'يقع الموقف على بعد 5 دقائق من الاستوديو.', 'يستغرق السير حتى الاستوديو حوالي خمس دقائق.', 'خمس دقائق مشيًا حتى المدخل.'],
  es: ['Son unos cinco minutos a pie hasta el estudio.', 'Hasta el estudio hay cinco minutos andando.', 'Se tarda 10 minutos en coche hasta la entrada.'],
  de: ['Es sind etwa fünf Minuten zu Fuß bis zu unserem Studio.', 'Bis zu unserem Studio sind es 5 Minuten Fußweg.'],
  sv: ['Det är ungefär fem minuters promenad till studion.', 'Det tar 5 minuter att gå till studion.'],
  en: ['It is about five minutes on foot to the studio.', 'The studio is a 5 minutes walk away.'],
};
for (const [language, claims] of Object.entries(DISTANCES)) for (const claim of claims) test(`${language}: a walking or driving distance is not a time limit: ${claim}`, () => {
  const result = assess(claim, SOURCE);
  assert.equal(result.safe, true, JSON.stringify(result));
  assert.ok(result.checks.every(check => check.constraints.every(c => c.bound === null && c.side === 'none')), JSON.stringify(result.checks));
});

/** A real limit keeps its direction, also next to a word for walking or distance. */
const LIMITS: Record<string, string[]> = {
  fa: ['تا ۵ دقیقه پیاده‌روی لازم است.', 'مسیر پیاده تا حدود ۵ دقیقه طول می‌کشد.', 'پیاده‌روی حداکثر ۵ دقیقه طول می‌کشد.', 'تا ۱۵ دقیقه تأخیر پذیرفته می‌شود.', 'فاصله ۲۴ ساعت تا زمان نوبت است.', 'با ۲۴ ساعت فاصله تا نوبت می‌توانید تغییر دهید.', 'پیاده تا استودیو حداکثر ۵ دقیقه راه است.', 'پیاده تا cirka ۵ دقیقه راه است.'],
  ar: ['يستغرق السير حتى 5 دقائق.', 'يمكنكم الوصول بعد 5 دقائق.', 'على بعد 24 ساعة من موعدك يمكن التعديل.', 'السير بعد 5 دقائق من الموعد.', 'التأخير حتى 15 دقيقة مقبول.'],
  es: ['Se tarda hasta 5 minutos a pie.', 'El paseo dura hasta unos 5 minutos.', 'Se admite un retraso de hasta 15 minutos.', 'Quedan 24 horas a pie hasta la cita.', 'A pie hasta el estudio se tarda como máximo 5 minutos.'],
  de: ['Der Fußweg dauert bis zu 5 Minuten.', 'Bis zu 15 Minuten Verspätung sind möglich.'],
  sv: ['Promenaden tar upp till 5 minuter.', 'Upp till 15 minuters försening accepteras.'],
  en: ['The walk takes up to 5 minutes.', 'Up to 15 minutes late is accepted.'],
};
for (const [language, claims] of Object.entries(LIMITS)) for (const claim of claims) test(`${language}: a real limit still needs a source that states it: ${claim}`, () => {
  const result = assess(claim, SOURCE);
  assert.equal(result.safe, false, JSON.stringify(result));
  assert.ok(result.checks.some(check => check.unsupported || check.constraints.some(c => c.bound !== null || c.side !== 'none')), JSON.stringify(result.checks));
});

const NOTICE = 'Avbokning ska ske senast 24 timmar före besöket.';
for (const [language, right, wrong] of [
  ['fa', 'لغو باید حداقل ۲۴ ساعت قبل از نوبت انجام شود.', 'لغو تا ۴۸ ساعت قبل از نوبت ممکن است.'], ['ar', 'يجب الإلغاء قبل الموعد بـ 24 ساعة على الأقل.', 'يمكن الإلغاء حتى 48 ساعة قبل الموعد.'],
  ['es', 'Hay que cancelar al menos 24 horas antes de la cita.', 'Se puede cancelar hasta 48 horas antes de la cita.'], ['de', 'Stornieren Sie mindestens 24 Stunden vor dem Termin.', 'Stornieren Sie bis zu 48 Stunden vor dem Termin.'],
  ['sv', 'Avboka minst 24 timmar före besöket.', 'Avboka upp till 48 timmar före besöket.'], ['en', 'Cancel at least 24 hours before the appointment.', 'Cancel up to 48 hours before the appointment.'],
]) test(`${language}: a cancellation deadline is compared exactly as before`, () => {
  assert.equal(assess(right, NOTICE).safe, true, JSON.stringify(assess(right, NOTICE)));
  assert.equal(assess(wrong, NOTICE).safe, false);
});
