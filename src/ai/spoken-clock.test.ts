import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimeConstraint } from './booking-intelligence';
import { parseNormalizedTimeRange } from './channel-reliability';
import { answeredHalfDay, clockQuestion, clockTurnScope, readSpokenClock } from './spoken-clock';

const OFFICE = { open: [{ start: 540, end: 1020 }] }, LONG = { open: [{ start: 420, end: 1320 }] };
const minutes = (clock: string) => { const [h, m] = clock.split(':').map(Number); return h * 60 + m; };
const during = <T>(evidence: typeof OFFICE, run: () => T) => clockTurnScope.run({ evidence }, run);

type Row = [text: string, kind: string, start: string | null, end?: string];
const HOURS: Record<string, Row[]> = {
  en: [['after three', 'after', '15:00'], ["before four o'clock", 'before', null, '16:00'], ['at half past two', 'exact', '14:30'], ['between ten and two', 'between', '10:00', '14:00'], ['at ten', 'exact', '10:00'], ['at quarter to four', 'exact', '15:45']],
  sv: [['efter tre', 'after', '15:00'], ['före klockan fyra', 'before', null, '16:00'], ['klockan halv tre', 'exact', '14:30'], ['mellan tio och två', 'between', '10:00', '14:00'], ['klockan tio', 'exact', '10:00'], ['kvart i fyra', 'exact', '15:45']],
  de: [['nach drei', 'after', '15:00'], ['vor vier Uhr', 'before', null, '16:00'], ['um halb drei', 'exact', '14:30'], ['zwischen zehn und zwei', 'between', '10:00', '14:00'], ['um zehn Uhr', 'exact', '10:00'], ['Viertel vor vier', 'exact', '15:45']],
  es: [['después de las tres', 'after', '15:00'], ['antes de las cuatro', 'before', null, '16:00'], ['a las dos y media', 'exact', '14:30'], ['entre las diez y las dos', 'between', '10:00', '14:00'], ['a las diez', 'exact', '10:00'], ['a las cuatro menos cuarto', 'exact', '15:45']],
  fa: [['بعد از ساعت سه', 'after', '15:00'], ['قبل از ساعت چهار', 'before', null, '16:00'], ['ساعت دو و نیم', 'exact', '14:30'], ['بین ده تا دو', 'between', '10:00', '14:00'], ['ساعت ده', 'exact', '10:00'], ['bad az saat se', 'after', '15:00']],
  ar: [['بعد الساعة الثالثة', 'after', '15:00'], ['قبل الرابعة', 'before', null, '16:00'], ['الساعة الثانية والنصف', 'exact', '14:30'], ['بين العاشرة والثانية', 'between', '10:00', '14:00'], ['الساعة العاشرة', 'exact', '10:00'], ['الساعة الرابعة إلا ربع', 'exact', '15:45']],
};
for (const [language, rows] of Object.entries(HOURS)) test(`${language}: spoken hours become the hour the business is open`, () => {
  for (const [text, kind, start, end] of rows) {
    const read = during(OFFICE, () => parseTimeConstraint(text));
    assert.equal(read?.kind, kind, `${text} -> ${JSON.stringify(read)}`);
    if (start) assert.equal(read?.startMinutes, minutes(start), text);
    if (end) assert.equal(read?.endMinutes, minutes(end), text);
  }
});

test('a stated part of day or a written 24-hour clock always decides, whatever the opening hours', () => {
  for (const [text, clock] of [['at eight in the evening', '20:00'], ['at 8 am', '08:00'], ['klockan åtta på kvällen', '20:00'], ['klockan åtta på morgonen', '08:00'],
    ['um acht Uhr abends', '20:00'], ['um acht Uhr morgens', '08:00'], ['a las ocho de la noche', '20:00'], ['a las ocho de la mañana', '08:00'],
    ['ساعت هشت شب', '20:00'], ['ساعت هشت صبح', '08:00'], ['الساعة الثامنة مساء', '20:00'], ['الساعة الثامنة صباحا', '08:00'],
    ['at 08:00', '08:00'], ['klockan 20', '20:00'], ['um 15 Uhr', '15:00'], ['at twelve', '12:00'], ['at 9:30', '09:30']])
    for (const hours of [OFFICE, LONG]) assert.equal(during(hours, () => parseTimeConstraint(text))?.startMinutes, minutes(clock), text);
});

test('an hour that fits twice is reported, never guessed, in every parser', () => {
  for (const text of ['after three', 'after 3', 'efter tre', 'nach drei', 'después de las tres', 'بعد از ساعت سه', 'بعد از ساعت ۳', 'بعد الثالثة']) {
    const wide = { open: [{ start: 0, end: 1439 }] };
    assert.deepEqual([readSpokenClock(text, wide).ambiguous?.am, readSpokenClock(text, wide).ambiguous?.pm], [180, 900], text);
    during(wide, () => { assert.equal(parseTimeConstraint(text), undefined, text); assert.equal(parseNormalizedTimeRange(text), null, text); });
    assert.equal(readSpokenClock(text, { ...wide, offered: [900, 960] }).ambiguous, null, 'the offers on the table settle it');
  }
  assert.ok(readSpokenClock('at nine', LONG).ambiguous);
  assert.ok(readSpokenClock('after eight', OFFICE).ambiguous, 'neither reading fits');
});

test('dates, quantities, names, phone numbers and articles are not hours', () => {
  for (const text of ['after three days', 'from 22 to 26 December', 'after 3 January', 'at one of them', 'call me at 070-123 45 67', 'for two people', 'six sessions',
    'efter tre veckor', 'vid ett tillfälle', 'jag vill ta tre behandlingar', 'den 24 december', 'vor drei Tagen', 'nach drei Wochen', 'después de tres días', 'solo una vez', 'once clases',
    'بعد از سه شنبه', 'بعد از سه‌شنبه', 'سه نفر', 'نه، ممنون', 'بعد از سه روز', 'بعد ثلاثة أيام', 'واحدة فقط'])
    assert.equal(readSpokenClock(text, LONG).mentions, 0, text);
});

test('the answer to the question is read in six languages', () => {
  const asked = { phrase: '', am: 180, pm: 900 };
  for (const text of ['afternoon', 'in the afternoon please', 'pm', 'eftermiddag', 'på eftermiddagen', 'nachmittags', 'am Nachmittag', 'por la tarde', 'بعدازظهر', 'بعد از ظهر', 'بعد الظهر', '15', '15:00', 'ساعت ۱۵']) assert.equal(answeredHalfDay(text, asked), 'pm', text);
  for (const text of ['morning', 'på morgonen', 'morgens', 'de la mañana', 'صبح', 'صباحا', '03:00']) assert.equal(answeredHalfDay(text, asked), 'am', text);
  for (const text of ['yes', 'ja', 'بله', '3', 'morning or afternoon', 'thanks']) assert.equal(answeredHalfDay(text, asked), null, text);
  assert.equal(new Set(['en', 'sv', 'de', 'es', 'fa', 'ar'].map(language => clockQuestion(language, asked))).size, 6);
});
