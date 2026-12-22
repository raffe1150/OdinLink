/**
 * Human-readable dates of the AI-written booking reply, in both directions. The model is given each verified day as a person would write it;
 * the validator turns exactly those days, with their times, back into the canonical "YYYY-MM-DD HH:MM" labels it already checks.
 * Anything that is not one of the verified days stays as written and is rejected there. Nothing here decides or changes a booking fact.
 */
/** The one locale table for dates in booking, selection, rescheduling and cancellation replies. Always Gregorian. */
export const BOOKING_DATE_LOCALES: Record<string, string> = { en: 'en-GB', sv: 'sv-SE', de: 'de-DE', es: 'es-ES', fa: 'fa-IR-u-ca-gregory', ar: 'ar-u-ca-gregory' };
const LOCALES = BOOKING_DATE_LOCALES;
const name = (language: string, date: Date, part: 'weekday' | 'month') =>
  new Intl.DateTimeFormat(LOCALES[language], { [part]: 'long', timeZone: 'UTC' }).format(date);
const parse = (iso: string) => new Date(`${iso}T12:00:00Z`);
const WEEKDAYS = Object.fromEntries(Object.keys(LOCALES).map(language => [language,
  Array.from({ length: 7 }, (_, day) => name(language, new Date(Date.UTC(2026, 1, 1 + day, 12)), 'weekday'))]));

export function readableBookingDate(iso: string, language: string): string {
  if (!LOCALES[language] || !/^\d{4}-\d{2}-\d{2}$/u.test(iso) || Number.isNaN(parse(iso).getTime())) return iso;
  const date = parse(iso), weekday = name(language, date, 'weekday'), month = name(language, date, 'month'), day = date.getUTCDate();
  return language === 'de' ? `${weekday}, ${day}. ${month}` : language === 'es' ? `${weekday} ${day} de ${month}` : `${weekday} ${day} ${month}`;
}

/** Verified slot labels grouped the way a person says them: one day, then its times. */
export function readableBookingSlots(slots: readonly string[], language: string): { day: string; times: string[] }[] {
  const days = new Map<string, string[]>();
  for (const slot of slots) { const [date, time] = slot.split(' '); days.set(date, [...days.get(date) ?? [], time]); }
  return [...days].map(([date, times]) => ({ day: readableBookingDate(date, language), times }));
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
/** Persian compound weekdays are written fused, spaced or with a zero-width non-joiner. */
const weekdayPattern = (value: string) => escape(value.replace(/\u200c/gu, '')).replace(/^(یک|دو|سه|چهار|پنج)(?=شنبه)/u, '$1[\\u200c ]?');
export const latinDigits = (value: string) => value.replace(/[٠-٩۰-۹]/gu, digit => String(digit.charCodeAt(0) & 0xf));

/** The reply with every verified day and time in canonical form. `dates` are the only days it may name. */
export function canonicalBookingReply(reply: string, language: string, dates: readonly string[], slots: readonly string[], exact: readonly string[]): string {
  const text = exact.some(value => latinDigits(value) !== value) ? reply : latinDigits(reply);
  if (!LOCALES[language]) return text;
  const weekdays = WEEKDAYS[language], anyWeekday = [...weekdays].sort((a, b) => b.length - a.length).map(weekdayPattern).join('|');
  let marked = text;
  for (const iso of new Set(dates)) {
    const date = parse(iso);
    if (Number.isNaN(date.getTime())) continue;
    const day = `(?<![\\p{N}:.-])0?${date.getUTCDate()}(?:st|nd|rd|th|\\.|º)?`, month = escape(name(language, date, 'month'));
    const own = new RegExp(`^${weekdayPattern(weekdays[date.getUTCDay()])}`, 'iu');
    const pattern = new RegExp(`(?:(?<![\\p{L}\\p{M}\\u200c])(${anyWeekday})(?:en)?[\\s,،]*(?:(?:the|den|dem|der|el|día|الموافق)\\s+)?)?` +
      `(?:${day}\\s+(?:of\\s+|de\\s+)?${month}${language === 'en' ? `|${month}\\s+${day}` : ''})(?![\\p{L}\\p{M}\\p{N}])(?:,?\\s+(?:de\\s+)?${iso.slice(0, 4)}(?!\\p{N}))?`, 'giu');
    // A weekday that does not belong to this day leaves the whole mention as written.
    marked = marked.replace(pattern, (mention, weekday?: string) => weekday && !own.test(weekday) ? mention : `\u0001${iso}\u0001`);
  }
  const named = [...new Set([...marked.matchAll(/\u0001([\d-]+)\u0001/gu)].map(match => match[1]))];
  if (!named.length) return text;
  // A time belongs to the day named before it, or to the only day named. Any other time stays bare for the validator to judge.
  let current = named.length === 1 ? named[0] : '';
  return marked.replace(/\u0001([\d-]+)\u0001|(?<![\p{N}:.]|\d{4}-\d{2}-\d{2}\s+)(\d{1,2})[:.](\d{2})(?![\p{N}:]|\.\p{N})/gu, (whole, day, hour, minute) => {
    if (day) { current = day; return slots.length ? ' ' : day; }
    const label = `${current} ${hour.padStart(2, '0')}:${minute}`;
    return slots.includes(label) ? label : whole;
  });
}

/** A weekday, or a numbered month, that is still in the text after every verified day was taken out. */
export function namesUnverifiedDate(text: string, language: string): boolean {
  if (!LOCALES[language]) return false;
  const months = Array.from({ length: 12 }, (_, month) => escape(name(language, new Date(Date.UTC(2026, month, 15, 12)), 'month'))).join('|');
  return new RegExp(`(?<![\\p{L}\\p{M}])(?:${WEEKDAYS[language].map(weekdayPattern).join('|')})(?![\\p{L}\\p{M}])|\\p{N}\\.?\\s+(?:of\\s+|de\\s+)?(?:${months})(?![\\p{L}\\p{M}])`, 'iu').test(text);
}
