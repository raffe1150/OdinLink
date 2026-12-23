import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBookingDate, parseRelativeBookingWeekRange } from './booking-intelligence';

const ZONE = 'Europe/Stockholm';
const iso = (date: Date) => date.toISOString().slice(0, 10);
const plus = (day: string, days: number) => iso(new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000));
/** "<weekday> next week", Monday first, as customers of each language write it. */
const PHRASES: Record<string, { days: string[]; say: ((day: string) => string)[] }> = {
  en: { days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], say: [d => `Do you have any times on ${d} next week?`, d => `next week ${d}`] },
  sv: { days: ['måndag', 'tisdag', 'onsdag', 'torsdag', 'fredag', 'lördag', 'söndag'], say: [d => `Har ni lediga tider på ${d} nästa vecka?`, d => `nästa vecka, ${d}`] },
  de: { days: ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'], say: [d => `Haben Sie am ${d} nächste Woche freie Termine?`, d => `nächste Woche ${d}`] },
  es: { days: ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'], say: [d => `¿Tienen horas libres el ${d} de la próxima semana?`, d => `la próxima semana, el ${d}`] },
  fa: { days: ['دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه', 'شنبه', 'یک‌شنبه'],
    say: [d => `سلام، برای ${d}ٔ هفتهٔ آینده چه وقت‌های خالی دارید؟`, d => `${d} هفته آینده`, d => `${d} هفته‌ی آینده`, d => `${d} هفتۀ آینده`, d => `${d} هفته بعد`, d => `هفته بعد ${d}`] },
  ar: { days: ['الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت', 'الأحد'], say: [d => `هل لديكم مواعيد يوم ${d} الأسبوع القادم؟`, d => `يوم ${d} من الأسبوع المقبل`] },
};
// Monday 21 to Sunday 27 December 2026: the following week also crosses into the new year.
const TODAY = Array.from({ length: 7 }, (_, i) => plus('2026-12-21', i));

for (const [language, { days, say }] of Object.entries(PHRASES)) test(`${language}: a weekday "next week" is that day of the next calendar week, whatever day it is asked`, () => {
  for (const today of TODAY) for (const [index, day] of days.entries()) for (const phrase of say.map(write => write(day))) {
    const date = parseBookingDate(phrase, ZONE, new Date(`${today}T11:00:00Z`));
    assert.equal(date?.value, plus('2026-12-28', index), `${phrase} (asked ${today})`);
    assert.equal(date?.kind, 'weekday');
  }
});

test('the business timezone decides which week is current', () => {
  // Sunday 23:30 UTC is already Monday 28 December in Stockholm.
  assert.equal(parseBookingDate('Tuesday next week', ZONE, new Date('2026-12-27T23:30:00Z'))?.value, '2027-01-05');
  assert.equal(parseBookingDate('Tuesday next week', 'UTC', new Date('2026-12-27T23:30:00Z'))?.value, '2026-12-29');
});

test('phrases that do not name next week are unchanged, and a week without a day stays a whole week', () => {
  const now = new Date('2026-12-23T11:00:00Z');
  for (const [phrase, value] of [['Tuesday', '2026-12-29'], ['سه‌شنبه', '2026-12-29'], ['next Tuesday', '2027-01-05'], ['nästa tisdag', '2027-01-05'],
    ['سه‌شنبه آینده', '2027-01-05'], ['this Friday', '2026-12-25'], ['tomorrow', '2026-12-24']] as const)
    assert.equal(parseBookingDate(phrase, ZONE, now)?.value, value, phrase);
  for (const phrase of ['next week', 'nästa vecka', 'nächste Woche', 'la próxima semana', 'هفته آینده', 'هفتهٔ آینده', 'هفته‌ی بعد', 'الأسبوع القادم'])
    assert.deepEqual(parseRelativeBookingWeekRange(phrase, ZONE, now), { startDate: '2026-12-28', endDate: '2027-01-03' }, phrase);
});
