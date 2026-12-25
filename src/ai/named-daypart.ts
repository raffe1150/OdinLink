/**
 * The part of the day a customer wishes for, in the six supported languages, read once for bookings and moves.
 *
 * Words that also mean "tomorrow" (morgen, mañana, i morgon), greetings ("Guten Morgen"), "later" (más tarde) and "as early as possible" are no
 * wish. "Mornings don't work for me" is the opposite of a wish. Two different parts ("morning or evening") name no single one.
 */
export type Daypart = 'morning' | 'afternoon' | 'evening';

const B = String.raw`(?<![\p{L}\p{M}\p{N}])`, E = String.raw`(?![\p{L}\p{M}\p{N}])`;
const NOT_A_WISH = new RegExp(`${B}(?:good (?:morning|afternoon|evening)|god (?:morgon|förmiddag|eftermiddag|kväll)|guten (?:morgen|tag|abend)|buen[oa]s (?:d[ií]as|tardes|noches)` +
  `|(?:صبح|ظهر|عصر|شب|وقت) ?(?:بخیر|خوش|بخير)|(?:صباح|مساء) (?:ال)?(?:خیر|نور)|(?:m[aá]s|demasiado|muy|llego|llegar|llegar[eé]) tarde|tarde o temprano)${E}`, 'giu');
const NAMES: Record<Daypart, string> = {
  morning: String.raw`mornings?|forenoon|förmiddag(?:en|ar|arna)?|formiddag(?:en)?|(?<!i )morgon|morgonen|morgnar(?:na)?|bitti|(?:på |under |i ?morgon )fm|vormittags?|morgens|am (?:frühen )?morgen|(?:morgen|heute|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag) früh|in der früh` +
    String.raw`|(?:por|en|de) las? mañanas?|(?:por|en|de) la manana|صبح(?: ?(?:ها|ا|ی|ه|و|ش))?|(?:قبل|پیش) از ظهر|بامداد|sobh|ghabl az zohr|(?:ال|بال|لل)?صباح(?:ا|ی)?|قبل الظهر`,
  afternoon: String.raw`afternoons?|eftermiddag(?:en|ar|arna)?|(?:på |under |i ?morgon )em|nachmittags?|(?:por|en|de|esta) las? tardes?|tarde|بعد ?از ?ظهر(?: ?(?:ها|ا|ی|و))?|bad az zohr|badezohr|ba'?d az zohr|بعد ?الظهر|(?:ال)?ظهرا`,
  evening: String.raw`evenings?|tonight|i?kväll(?:en|ar|arna)?|kvall(?:en)?|abends?|(?:por|en|de|esta) las? noches?|noche|عصر(?: ?(?:ها|ا|ی|و))?|غروب|(?:ام)?شب(?: ?(?:ها|ا|ی|و))?|asr|shab|emshab|(?:ال|بال)?(?:مساء|عصر)(?:ا)?|(?:ال)?لیلا|اللیلة|باللیل`,
};
const NAMED = Object.entries(NAMES).map(([part, names]) => [part as Daypart, new RegExp(`${B}(?:${names})${E}`, 'giu')] as const);
/** The clause says this part does not suit the customer. A question ("don't you have anything in the morning?") still wishes for it. */
const REFUSED = new RegExp(`${B}(?:(?:can'?t|cannot|can not|won'?t|not available|not free|unable|(?:does|do|is|are|will) ?n[o']?t (?:work|suit|good|possible|fit))` +
  String.raw`|not (?:in |during )?(?:the )?(?:morning|afternoon|evening)s?|anything but` +
  String.raw`|(?:kan|hinner|passar|funkar|fungerar|går) (?:jag |det |den )?inte|(?:kan|hinner|passar|funkar|fungerar|går)(?: \p{L}+){0,3} inte|inte (?:på |under )?(?:för|efter)?(?:middag|morgon|kväll)(?:en|ar)?` +
  String.raw`|(?:kann|passt|geht|schaffe|klappt)(?: \p{L}+){0,4} nicht|nicht (?:am )?(?:vor|nach)?(?:mittag|morgen|abend)s?` +
  String.raw`|no (?:puedo|me va|me viene|me conviene|estoy|por la|de la|en la)` +
  String.raw`|نمی ?(?:تونم|توانم|رسم|شه|شود|خوام|خواهم)|(?:صبح|ظهر|عصر|شب)(?: ?ها)? (?:نه|نباشه|نباشد)|نه (?:صبح|عصر|شب|بعد ?از ?ظهر)` +
  String.raw`|لا (?:استطیع|یمکننی|یناسبنی|اقدر|ارید)|لیس (?:فی )?)${E}`, 'iu');
const CLAUSES = new RegExp(`[.,;:!\\n،؛]+|(?<=[?؟])|${B}(?:but|instead|men|utan|aber|sondern|pero|sino|ولی|اما|بلکه|لکن|بل)${E}`, 'giu');

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[’`´]/gu, "'").replace(/[\u064B-\u065F\u0670\u0640]/gu, '').replace(/[يى]/gu, 'ی').replace(/ك/gu, 'ک')
  .replace(/[أإآ]/gu, letter => letter === 'آ' ? letter : 'ا').replace(/\u200c/gu, ' ').replace(/[^\S\n]+/gu, ' ');

/** Every part of the day the customer names, split into the ones wished for and the ones refused. */
export function readDayparts(text?: string): { wished: Daypart[]; refused: Daypart[] } {
  const wished = new Set<Daypart>(), refused = new Set<Daypart>();
  for (const clause of normalize(String(text || '')).replace(NOT_A_WISH, ' , ').split(CLAUSES)) {
    const against = !/[?؟]/u.test(clause) && REFUSED.test(clause);
    let rest = clause;
    // "بعد از ظهر" and "eftermiddag" are read before the shorter words inside them could be.
    for (const [part, names] of NAMED) rest = rest.replace(names, () => { (against ? refused : wished).add(part); return ' '; });
  }
  return { wished: [...wished], refused: [...refused].filter(part => !wished.has(part)) };
}

export function namedDaypart(text?: string): Daypart | null {
  const { wished } = readDayparts(text);
  return wished.length === 1 ? wished[0] : null;
}

const NOTHING_FREE: Record<string, (part: Daypart) => string> = {
  en: part => `I don’t have anything free in the ${part} that day.`,
  sv: part => `Jag har tyvärr inget ledigt på ${{ morning: 'förmiddagen', afternoon: 'eftermiddagen', evening: 'kvällen' }[part]} den dagen.`,
  de: part => `Am ${{ morning: 'Vormittag', afternoon: 'Nachmittag', evening: 'Abend' }[part]} ist an diesem Tag leider nichts frei.`,
  es: part => `Ese día no me queda nada libre por la ${{ morning: 'mañana', afternoon: 'tarde', evening: 'noche' }[part]}.`,
  fa: part => `متأسفانه آن روز ${{ morning: 'صبح', afternoon: 'بعدازظهر', evening: 'عصر' }[part]} وقت خالی نداریم.`,
  ar: part => `للأسف لا يوجد موعد متاح ${{ morning: 'صباحًا', afternoon: 'بعد الظهر', evening: 'مساءً' }[part]} في ذلك اليوم.`,
};
/** True both when the part is fully booked and when the business is closed then. */
export const nothingFreeInDaypart = (part: Daypart, language: string): string => (NOTHING_FREE[language] ?? NOTHING_FREE.en)(part);
