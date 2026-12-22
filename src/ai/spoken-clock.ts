/**
 * Spoken and bare clock hours in the six supported languages, resolved once for every time parser.
 *
 * "after three", "efter halv fyra", "nach drei", "después de las tres y media", «بعد از ساعت سه», «بعد الثالثة» become an explicit 24-hour
 * clock. An hour from 1 to 11 without a part of day has two readings; evidence decides, in this order: a stated part of day, the times
 * actually offered, the business's opening hours. If both (or neither) reading fits, the hour is ambiguous and is never guessed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type HalfDay = 'am' | 'pm';
type Part = HalfDay | 'night' | 'noon';
export type ClockEvidence = Readonly<{
  /** Opening intervals in minutes after midnight, for the requested day (or any day when none is known). */
  open?: readonly Readonly<{ start: number; end: number }>[];
  /** Start minutes of the offers the customer is choosing from. */
  offered?: readonly number[];
  /** The customer's answer to the AM/PM question. */
  answered?: HalfDay;
}>;
export type AmbiguousClock = Readonly<{ phrase: string; am: number; pm: number }>;
export type ClockReading = Readonly<{ text: string; mentions: number; ambiguous: AmbiguousClock | null }>;

const WORDS = [
  'one|ett|eins|ein|una|یک|yek|(?:ال)?واحد[ةه]', 'two|två|zwei|dos|دو|do|(?:ال)?ثاني[ةه]', 'three|tre|drei|tres|سه|seh?|(?:ال)?ثالث[ةه]',
  'four|fyra|vier|cuatro|چهار|cha+ha?r|(?:ال)?رابع[ةه]', 'five|fem|fünf|cinco|پنج|panj|(?:ال)?خامس[ةه]', 'six|sex|sechs|seis|شش|شیش|shi?e?sh|(?:ال)?سادس[ةه]',
  'seven|sju|sieben|siete|هفت|haft|(?:ال)?سابع[ةه]', 'eight|åtta|acht|ocho|هشت|hasht|(?:ال)?ثامن[ةه]', 'nine|nio|neun|nueve|نه|noh?|(?:ال)?تاسع[ةه]',
  'ten|tio|zehn|diez|ده|dah|(?:ال)?عاشر[ةه]', 'eleven|elva|elf|once|یازده|yazdah|(?:ال)?حادي[ةه] عشر[ةه]?', 'twelve|tolv|zwölf|doce|دوازده|davazdah|(?:ال)?ثاني[ةه] عشر[ةه]?',
  'thirteen|tretton|dreizehn|trece|سیزده', 'fourteen|fjorton|vierzehn|catorce|چهارده', 'fifteen|femton|fünfzehn|quince|پانزده|پونزده', 'sixteen|sexton|sechzehn|dieciséis|شانزده|شونزده',
  'seventeen|sjutton|siebzehn|diecisiete|هفده|هیفده', 'eighteen|arton|achtzehn|dieciocho|هجده|هیجده', 'nineteen|nitton|neunzehn|diecinueve|نوزده', 'twenty|tjugo|zwanzig|veinte|بیست',
];
const WORD = WORDS.flatMap(words => words.split('|')).sort((a, b) => Number(b.includes(' ')) - Number(a.includes(' '))).join('|');
const EXACT_WORD = WORDS.map(words => new RegExp(`^(?:${words})$`, 'iu'));
const B = String.raw`(?<![\p{L}\p{M}\p{N}])`, E = String.raw`(?![\p{L}\p{M}\p{N}])`;

// Before / after a half or quarter; each knows how it changes the named hour.
const HALF_NEXT = 'halv|halb', PAST = 'half past|quarter past|kvart över|viertel nach', TO = 'quarter to|kvart i|viertel vor|(?:یک )?ربع به';
const SUFFIX = String.raw`(?:uhr )?(?:thirty|trettio|dreißig|dreissig)|(?:uhr )?(?:fifteen|femton|fünfzehn)|y media|y cuarto|menos cuarto|و نیم|و ربع|o nim|و ?النصف|و ?الربع|(?:إلا|الا) (?:ال)?ربع`;
const HOUR = String.raw`(?:(?<!\d)\d{1,2}(?:[:.][0-5]\d)?(?!\d|[/:.]\d)|(?:${WORD})(?![\p{L}\p{M}\p{N}]))`;
const CLOCK = String.raw`(?:(?:(?:${HALF_NEXT}|${PAST}|${TO}) )?${HOUR}(?: (?:${SUFFIX})${E})?(?: ?(?:o'?clock|uhr)${E})?)`;

const AM = String.raw`a\.?m\.?(?! (?:\p{L}*tag|\p{L}*tags|mittwoch|morgen|abend|\d))|(?:in the )?morning|(?:på )?(?:morgonen|förmiddagen)|på förmiddag|fm|morgens|vormittags|am (?:morgen|vormittag)|früh|(?:de|por|en) la mañana|صبح|بامداد|sobh|صباحا|(?:في )?الصباح|فجرا`;
const PM = String.raw`p\.?m\.?|(?:in the )?(?:afternoon|evening)|(?:på |i )?(?:eftermiddag(?:en)?|kväll(?:en)?)|em|nachmittags?|abends?|am (?:nachmittag|abend)|(?:de|por|en) la tarde|بعدازظهر|عصر|غروب|asr|bada?zohr|(?:ب?عد ?الظهر)|عصرا|العصر|مساء|(?:في )?المساء`;
const NIGHT = String.raw`at night|på natten|nachts|in der nacht|(?:de|por|en) la noche|شب|shab|ليلا|(?:في )?الليل`;
const NOON = String.raw`at noon|ظهرا?|الظهر|zohr`;
const PART: [Part, RegExp][] = [['am', new RegExp(`^(?:${AM})$`, 'iu')], ['pm', new RegExp(`^(?:${PM})$`, 'iu')], ['night', new RegExp(`^(?:${NIGHT})$`, 'iu')], ['noon', new RegExp(`^(?:${NOON})$`, 'iu')]];
const DAYPART = `(?:${AM}|${PM}|${NIGHT}|${NOON})${E}`;
// A part of day stated elsewhere in the message. Words that also mean "tomorrow" (morgen, mañana, i morgon) are not evidence.
const ELSEWHERE: [HalfDay, RegExp][] = [
  ['am', new RegExp(`${B}(?:morning|morgonen|förmiddag(?:en)?|vormittags?|am morgen|morgens|(?:por|en|de) la mañana|صبح|sobh|صباحا|الصباح)${E}`, 'iu')],
  ['pm', new RegExp(`${B}(?:afternoon|evening|tonight|eftermiddag(?:en)?|i?kväll(?:en)?|nachmittags?|abends?|(?:por|en|de) la (?:tarde|noche)|esta (?:tarde|noche)|بعدازظهر|عصر|غروب|امشب|شب|bada?zohr|asr|بعد ?الظهر|عصرا|مساء|المساء|الليلة)${E}`, 'iu')],
];
const GREETING = /good (?:morning|afternoon|evening)|god (?:morgon|förmiddag|eftermiddag|kväll)|guten (?:morgen|tag|abend)|buen[oa]s (?:d[ií]as|tardes|noches)|(?:صبح|عصر|شب|وقت) ?(?:بخیر|خوش)|صباح (?:الخير|النور)|مساء (?:الخير|النور)/giu;

const CLOCK_MARK = String.raw`klockan|kl\.?|sa+te?|ساعت|(?:ال)?ساع[ةه]`;
const LIMIT = String.raw`later than|after|before|starting (?:at|from)|from|until|till|around|at|senare än|efter|före|innan|från|till|runt|omkring|vid|senast|später als|nach|vor|ab|um|gegen|bis|von|(?:después|despues|antes) de las?|a partir de las?|(?:desde|hasta|sobre|hacia|para|a) las?|بعد از|پس از|قبل از|پیش از|از|تا|حدود|ba'?de?(?: az)?|ghabl az|az|ta(?= sa+te? )|hodude?|بعد|قبل|من|حتى|عند|حوالي|في`;
const BETWEEN = String.raw`between|mellan|zwischen|entre(?: las?)?|بین|بين|beyne?`;
const MARKER = `(?:(?:(?:${BETWEEN}|${LIMIT}) )?(?:${CLOCK_MARK})(?: |(?=\\d))|(?:${BETWEEN}|${LIMIT}) )`;
const CLOCK_MARKED = new RegExp(`(?:${CLOCK_MARK}|las?) ?$`, 'iu');
const JOIN = String.raw` ?(?:-|–) ?| (?:to|and|till|och|bis|und|hasta(?: las?)?|a las?|y(?: las?)?|تا|ta|إلى|الى|حتى|و) ?(?:(?:${CLOCK_MARK}) )?`;
// What makes a number after a preposition a quantity, a date or a price rather than an hour («سه شنبه» is Tuesday, not three o'clock).
const NOT_A_CLOCK = String.raw` ?(?:%|€|\$|st|nd|rd|th|days?|weeks?|months?|years?|hours?|minutes?|mins?|people|persons?|guests?|kids|children|sessions?|visits?|treatments?|appointments?|bookings?|times|options?|other|more|different|of|euros?|dollars?|dagar?|veck(?:a|or)|månad(?:er)?|år|timm(?:e|ar)|minuter|personer|besök|behandlingar|gånger|av|olika|andra|kr|kronor|tage?n?|wochen?|monate?n?|jahre?n?|stunden?|minuten|personen|sitzung(?:en)?|termine?n?|mal|von|(?:de )?(?:jan|feb|mar|apr|may|maj|mai|mayo|jun|jul|aug|sep|oct|okt|nov|dec|dez|dic|enero|abril|ago)\p{L}*|märz|شنبه|روز|هفته|ماه|سال|ساعت|دقیقه|نفر|جلسه|بار|مورد|تا|تومان|ریال|فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند|ژانویه|فوریه|مارس|آوریل|مه|ژوئن|ژوئیه|اوت|سپتامبر|اکتبر|نوامبر|دسامبر|shanbe|rooz|hafte|nafar|أيام|ايام|أسابيع|اسابيع|أشهر|اشهر|ساعات|دقائق|أشخاص|اشخاص|جلسات|مرات|يناير|فبراير|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)${E}`;
const MENTION = new RegExp(`${B}(?:(${MARKER})(${CLOCK})(?: ?,? ?(${DAYPART}))?(?:(${JOIN})(${CLOCK})(?: ?,? ?(${DAYPART}))?)?|((?:${HALF_NEXT}|${PAST}|${TO}) ${HOUR}|${HOUR} (?:o'?clock|uhr)(?: (?:${SUFFIX}))?)${E}(?: ?,? ?(${DAYPART}))?)(?!${NOT_A_CLOCK})(?!${JOIN}\\d{1,2}${NOT_A_CLOCK})(?! ?\\d|-\\d)(?![\\p{L}\\p{M}\\p{N}])`, 'giu');

// "one" is also an article ("at one of them", "vid ett tillfälle"); without a clock word it is an hour only at the end of its phrase.
const ONE = new RegExp(`^(?:${WORDS[0]})$`, 'iu');
const AFTER_ONE = /^(?:\s*(?:$|[^\p{L}\s])|\s+(?:on|or|and|if|please|today|tomorrow|works|på|och|eller|idag|i|imorgon|am|und|oder|heute|morgen|bitte|geht|el|y|o|hoy|mañana|por|روز|وقت|و|یا|امروز|فردا|يوم|اليوم|غدا|أو)(?![\p{L}\p{M}]))/iu;

type Clock = { am: number; pm: number; fixed: number | null; digital: boolean };
function readClock(raw: string): Clock | null {
  const text = raw.toLowerCase().trim();
  const lead = new RegExp(`^(?:(${HALF_NEXT})|(half past)|(quarter past|kvart över|viertel nach)|(${TO})) `, 'iu').exec(text);
  const body = lead ? text.slice(lead[0].length) : text;
  const hourText = new RegExp(`^${HOUR}`, 'iu').exec(body)?.[0];
  if (!hourText) return null;
  const digits = /^(\d{1,2})(?:[:.](\d{2}))?$/u.exec(hourText);
  let hour = digits ? Number(digits[1]) : EXACT_WORD.findIndex(word => word.test(hourText)) + 1, minute = Number(digits?.[2] ?? 0);
  if (hour > 23 || (!digits && !hour)) return null;
  const tail = body.slice(hourText.length);
  const explicit = hour > 12 || hour === 0 || /^0\d/u.test(hourText);
  if (lead?.[1]) { hour -= 1; minute = 30; } else if (lead?.[2]) minute = 30; else if (lead?.[3]) minute = 15; else if (lead?.[4]) { hour -= 1; minute = 45; }
  else if (/menos cuarto|(?:إلا|الا) (?:ال)?ربع/u.test(tail)) { hour -= 1; minute = 45; }
  else if (/forty[- ]?five|förtiofem|fyrtiofem|cuarenta y cinco|چهل و پنج/u.test(tail)) minute = 45;
  else if (/cuarto|quince|ربع|rob|fifteen|femton|fünfzehn|پانزده|پونزده/u.test(tail)) minute = 15;
  else if (/media|treinta|نیم|سی|nim|نصف?|thirty|trettio|drei(?:ß|ss)ig/u.test(tail)) minute = 30;
  if (hour < 0) hour += 24;
  if (explicit) return { am: hour * 60 + minute, pm: hour * 60 + minute, fixed: hour * 60 + minute, digital: false };
  // Twelve is noon unless a part of day says otherwise; "halv ett" / "quarter to one" is just after or before noon, not midnight.
  if (hour === 0) hour = 12;
  return { am: (hour % 12) * 60 + minute, pm: (hour % 12) * 60 + 720 + minute, fixed: hour === 12 ? 720 + minute : null, digital: digits?.[2] !== undefined };
}
function withPart(clock: Clock, part: Part): number {
  if (clock.fixed !== null && clock.am === clock.pm) return clock.fixed;
  const hour = Math.floor(clock.am / 60);
  if (part === 'am' || part === 'pm') return clock[part];
  if (part === 'noon') return hour === 10 || hour === 11 ? clock.am : clock.pm;
  return hour >= 6 ? clock.pm : clock.am;
}
const partOf = (text?: string): Part | null => text ? PART.find(([, pattern]) => pattern.test(text.trim()))?.[0] ?? null : null;
const clockLabel = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
export { clockLabel as formatClockMinutes };

type Relation = 'exact' | 'lower' | 'upper';
function decide(clock: Clock, part: Part | null, elsewhere: HalfDay | null, evidence?: ClockEvidence, relation: Relation = 'exact'): number | null {
  if (part) return withPart(clock, part);
  if (clock.fixed !== null) return clock.fixed;
  if (evidence?.answered) return clock[evidence.answered];
  const within = (minutes: number, closing: boolean) => (evidence?.open ?? []).some(({ start, end }) => minutes >= start && (minutes < end || closing && minutes === end));
  // Nothing starts at closing time, so it counts for an exact hour only when the other reading does not fit; as a limit ("until five") it is ordinary.
  const strict = relation === 'exact' && (within(clock.am, false) || within(clock.pm, false));
  const inside = (minutes: number) => within(minutes, !strict);
  const offered = [clock.am, clock.pm].filter(minutes => evidence?.offered?.includes(minutes));
  if (offered.length === 1) return offered[0];
  if (elsewhere && (inside(clock[elsewhere]) || !inside(clock[elsewhere === 'am' ? 'pm' : 'am']))) return clock[elsewhere];
  if (!evidence) return clock.digital ? clock.am : null;
  const am = inside(clock.am), pm = inside(clock.pm);
  if (am !== pm) return am ? clock.am : clock.pm;
  // "9:30" is an ordinary 24-hour clock where both readings are possible.
  return clock.digital ? clock.am : null;
}
/** Keeps the customer's relation (after, before, from …) in a form every existing parser already reads. */
function markerText(marker: string): string {
  const text = marker.trim().toLowerCase();
  if (/^(?:vid|omkring)$/u.test(text)) return text === 'vid' ? 'klockan' : 'cirka';
  if (/^runt/u.test(text)) return 'cirka';
  if (/^(?:hacia|para)/u.test(text)) return text.startsWith('hacia') ? 'sobre las' : 'a las';
  if (/^a partir/u.test(text)) return 'desde las';
  if (/^پس از/u.test(text)) return 'بعد از';
  if (/^پیش از/u.test(text)) return 'قبل از';
  const arabic = /^(بعد|قبل|من|حتى|حوالي|عند|في|بين)(?: (?:ال)?ساع[ةه])?$/u.exec(text);
  if (arabic) return ['عند', 'في'].includes(arabic[1]) ? 'الساعة' : `${arabic[1]} الساعة`;
  return text;
}

const normalize = (text: string) => text.normalize('NFKC').replace(/[۰-۹]/gu, digit => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit))).replace(/[٠-٩]/gu, digit => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
  .replace(/\u200c/gu, ' ').replace(/\s+/gu, ' ').replace(/[\u064B-\u065F\u0670]/gu, '').replace(/(?<![\p{L}\p{M}])بعد از ظهر(?![\p{L}\p{M}])/gu, 'بعدازظهر');
const relationOf = (marker: string): Relation => /^(?:after|later|from|starting|efter|senare|från|nach|später|ab|von|desp|desde|بعد|از|bad?'?de?|az|من)/u.test(marker) ? 'lower'
  : /^(?:before|until|till|före|innan|senast|vor|bis|antes|hasta|قبل|تا|حتى|ghabl|ta)/u.test(marker) ? 'upper' : 'exact';

// "Half past three suits me" in reply to offered times: no preposition and no "o'clock", but a stated minute. A lone number stays a list position.
const MINUTES = String.raw`thirty|fifteen|forty[- ]?five|trettio|femton|förtiofem|fyrtiofem|y (?:media|cuarto|quince|treinta|cuarenta y cinco)|menos cuarto|و (?:نیم|ربع|سی|پانزده|پونزده|چهل و پنج)(?: دقیقه)?|o (?:nim|rob)|و ?(?:ال)?(?:نصف|نص|ربع)|(?:إلا|الا) (?:ال)?ربع`;
const BARE_OFFER = new RegExp(`${B}((?:\\d{1,2}[:.][0-5]\\d(?!\\d|[/:.]\\d))|(?:\\d{1,2}|${WORD}) (?:${MINUTES}))${E}(?: ?,? ?(${DAYPART}))?(?!${NOT_A_CLOCK})(?! ?\\d|-\\d)`, 'giu');
/** Resolves such a time only when it is exactly one of the offers, and only when the message names no other time. */
function readOfferedTime(source: string, offered: readonly number[]): string | null {
  const found = new Map<number, string>();
  let unmatched = false;
  source.replace(BARE_OFFER, (whole: string, clock: string, part?: string) => {
    const reading = readClock(clock), half = partOf(part);
    const fits = !reading ? [] : [...new Set(half ? [withPart(reading, half)] : [reading.am, reading.pm])].filter(minutes => offered.includes(minutes));
    if (fits.length === 1) found.set(fits[0], whole); else unmatched = true;
    return whole;
  });
  if (unmatched || found.size !== 1) return null;
  const [[minutes, phrase]] = [...found];
  return source.replaceAll(phrase, `klockan ${clockLabel(minutes)}`);
}

/** Pure. Without evidence an undecidable hour is left exactly as written; with evidence it is taken out of the text and reported. */
export function readSpokenClock(text: string, evidence?: ClockEvidence): ClockReading {
  const source = normalize(text);
  const elsewhereText = source.replace(GREETING, ' ');
  const stated = ELSEWHERE.filter(([, pattern]) => pattern.test(elsewhereText)).map(([half]) => half);
  const elsewhere = stated.length === 1 ? stated[0] : null;
  let mentions = 0, ambiguous: AmbiguousClock | null = null;
  const result = source.replace(MENTION, (whole: string, marker?: string, first?: string, firstPart?: string, join?: string, second?: string, secondPart?: string, bare?: string, barePart?: string, ...rest: any[]) => {
    const start = readClock(first ?? bare ?? ''), end = second ? readClock(second) : null;
    if (!start || (second && !end)) return whole;
    if (marker && !second && !firstPart && ONE.test(first!) && !CLOCK_MARKED.test(marker) &&
        !AFTER_ONE.test(source.slice(rest[0] + whole.length))) return whole;
    mentions++;
    const unresolved = (clock: Clock) => {
      if (!evidence) return whole;
      ambiguous ??= { phrase: whole.trim().slice(0, 80), am: clock.am, pm: clock.pm };
      return ' ';
    };
    const prefix = marker ? markerText(marker) : 'klockan';
    if (!end) {
      const minutes = decide(start, partOf(firstPart ?? barePart), elsewhere, evidence, relationOf(prefix));
      return minutes === null ? unresolved(start) : `${prefix} ${clockLabel(minutes)}`;
    }
    const endPart = partOf(secondPart);
    let to = decide(end, endPart, elsewhere, evidence, 'upper'), from = decide(start, partOf(firstPart) ?? endPart, elsewhere, evidence, 'exact');
    // One end can settle the other: a range runs forward ("between ten and two", "from nine to 17").
    if (from !== null && to === null) { const later = [end.am, end.pm].filter(m => m > from!); if (later.length === 1) to = later[0]; }
    if (to !== null && from === null) { const earlier = [start.am, start.pm].filter(m => m < to!); if (earlier.length === 1) from = earlier[0]; }
    if (from !== null && to !== null && from >= to && !firstPart && start.am < to) from = start.am;
    if (from === null || to === null) return unresolved(from === null ? start : end);
    return `${prefix} ${clockLabel(from)}${join!.replace(/\s*[-–]\s*/u, ' - ').trimEnd()} ${clockLabel(to)}`;
  });
  const chosen = !mentions && evidence?.offered?.length ? readOfferedTime(source, evidence.offered) : null;
  if (chosen) return { text: chosen, mentions: 1, ambiguous: null };
  return mentions ? { text: result.replace(/\s+/gu, ' ').trim(), mentions, ambiguous } : { text, mentions, ambiguous };
}

/** The part of day in an answer to the AM/PM question, or the same hour in 24-hour form. */
export function answeredHalfDay(text: string, asked: AmbiguousClock): HalfDay | null {
  const source = normalize(text).toLowerCase();
  const number = /^[^\d]*(\d{1,2})(?:[:.](\d{2}))?[^\d]*$/u.exec(source);
  if (number && Number(number[1]) * 60 + Number(number[2] ?? asked.pm % 60) === asked.pm) return 'pm';
  if (number && /^[^\d]*0\d/u.test(source) && Number(number[1]) * 60 + Number(number[2] ?? asked.am % 60) === asked.am) return 'am';
  const found = new Set<HalfDay>();
  for (const match of source.matchAll(new RegExp(`${B}(?:${DAYPART}|förmiddag|morgon|früh|morgen|mañana|tarde|noche|night|kväll|abend|nacht|natt)${E}`, 'giu'))) {
    const part = partOf(match[0]) ?? (/^(?:förmiddag|morgon|früh|morgen|mañana)/u.test(match[0]) ? 'am' : /^tarde/u.test(match[0]) ? 'pm' : 'night');
    const hour = Math.floor(asked.am / 60);
    found.add(part === 'am' || part === 'pm' ? part : part === 'noon' ? hour >= 10 ? 'am' : 'pm' : hour >= 6 ? 'pm' : 'am');
  }
  return found.size === 1 ? [...found][0] : null;
}

/** One booking turn: the evidence every parser of the turn shares, and, when an answered question resumes the original request, both texts. */
export type ClockTurn = { evidence?: ClockEvidence; resumed?: { answer: string; request: string } };
export const clockTurnScope = new AsyncLocalStorage<ClockTurn>();
/** The text a time parser should read. */
export const clockText = (text: string): string => readSpokenClock(text, clockTurnScope.getStore()?.evidence).text;
/** What the customer actually wrote in this turn, for the conversation record. */
export function customerWords(text: string): string {
  const resumed = clockTurnScope.getStore()?.resumed;
  return resumed && text.trim() === resumed.request.trim() ? resumed.answer : text;
}

export function clockQuestion(language: string, asked: Pick<AmbiguousClock, 'am' | 'pm'>): string {
  const am = clockLabel(asked.am), pm = clockLabel(asked.pm), evening = asked.pm >= 18 * 60;
  switch (language) {
    case 'sv': return `Menar du ${am} på morgonen eller ${pm} på ${evening ? 'kvällen' : 'eftermiddagen'}?`;
    case 'de': return `Meinen Sie ${am} Uhr morgens oder ${pm} Uhr ${evening ? 'abends' : 'nachmittags'}?`;
    case 'es': return `¿Te refieres a las ${am} de la mañana o a las ${pm} de la ${evening ? 'noche' : 'tarde'}?`;
    case 'fa': return `منظورتان ساعت ${am} صبح است یا ${pm} ${evening ? 'شب' : 'بعدازظهر'}؟`;
    case 'ar': return `هل تقصد الساعة ${am} صباحًا أم ${pm} ${evening ? 'مساءً' : 'بعد الظهر'}؟`;
    default: return `Do you mean ${am} in the morning or ${pm} in the ${evening ? 'evening' : 'afternoon'}?`;
  }
}
