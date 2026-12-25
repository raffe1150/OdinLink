import assert from 'node:assert/strict';
import test from 'node:test';
import { namedDaypart, readDayparts } from './named-daypart';

const WISHES = {
  morning: ['Wednesday in the morning', 'I prefer mornings', 'tomorrow morning', 'på förmiddagen', 'gärna förmiddag', 'på morgonen', 'imorgon förmiddag', 'imorgon bitti', 'på fm', 'tisdag morgon', 'am liebsten vormittags', 'am Vormittag', 'morgens', 'am Morgen', 'morgen früh', 'morgen Vormittag',
    'por la mañana', 'mañana por la mañana', 'por las mañanas', 'صبح', 'صبح‌ها', 'فردا صبح', 'قبل از ظهر', 'sobh', 'صباحًا', 'في الصباح', 'قبل الظهر', 'صباح الأربعاء', 'Guten Morgen, geht es vormittags?', 'Not in the evening, in the morning please', "Don't you have anything in the morning?"],
  afternoon: ['in the afternoon', 'på eftermiddagen', 'eftermiddag', 'på em', 'nachmittags', 'am Nachmittag', 'por la tarde', 'بعدازظهر', 'بعد از ظهر', 'بعد الظهر', 'ظهرًا', 'Vormittags kann ich nicht, lieber nachmittags', 'inte på förmiddagen utan på eftermiddagen', 'صبح نمی‌تونم، بعد از ظهر خوبه'],
  evening: ['in the evening', 'tonight', 'på kvällen', 'ikväll', 'abends', 'heute Abend', 'por la noche', 'esta noche', 'عصر', 'شب', 'امشب', 'مساءً', 'في المساء'],
};
for (const [part, texts] of Object.entries(WISHES)) for (const text of texts) test(`"${text}" wishes for the ${part}`, () => assert.equal(namedDaypart(text), part));
for (const text of ['morgen', 'Morgen bitte', 'Geht es morgen?', 'i morgon', 'imorgon', 'mañana', 'pasado mañana', 'فردا', 'غدًا', 'Good morning, any time on Monday?', 'God morgon!', 'Guten Morgen', 'Guten Abend', 'Buenas tardes', 'Buenas noches', 'صبح بخیر', 'شب بخیر', 'صباح الخير', 'مساء الخير',
  'más tarde', 'so früh wie möglich', 'شنبه', 'یکشنبه', 'صبحانه', 'morning or evening', 'vormittags oder nachmittags', "I can't come in the morning", 'Mornings do not work for me', 'Vormittags kann ich nicht', 'Vormittags passt mir nicht', 'på förmiddagen kan jag inte', 'No puedo por la mañana', 'صبح نمی‌تونم', 'لا أستطيع في الصباح', '', 'Wednesday at 14:00'])
  test(`"${text}" names no single wished part of the day`, () => assert.equal(namedDaypart(text), null));
test('a refused part is told apart from one that was not mentioned', () => {
  assert.deepEqual(readDayparts('Vormittags kann ich nicht'), { wished: [], refused: ['morning'] });
  assert.deepEqual(readDayparts('Mittwoch bitte'), { wished: [], refused: [] });
});
