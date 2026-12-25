import { hasAppointmentReference, isArrivalInformationQuestion } from './information-request-contract';
/** A conservative literal grammar, not a translator or an entailment substitute.
 * It can veto temporal inequalities; it never grants factual support. Unknown
 * quantified constraints fail closed. Ordinary unqualified durations still use
 * the existing citation, structured-authority and semantic verification gates.
 */
type Bound = 'minimum' | 'maximum' | 'strict_minimum' | 'strict_maximum';
type Side = 'before' | 'after' | 'none';
type Constraint = { seconds: number; bound: Bound | null; side: Side; ambiguous: boolean;
  cancellationKind?: 'free_window' | 'notice' };
type BoundMarkerDiagnostic = {
  boundTriggerCategory: 'persian_ta' | 'explicit_maximum' | 'explicit_minimum' |
    'strict_maximum' | 'strict_minimum' | 'earliest' | 'latest' | 'notice_requirement' | 'none';
  boundTriggerPosition: 'before_quantity' | 'after_quantity' | 'other' | 'unknown';
  purposeClauseGuardMatched: boolean;
  purposeClauseCategory?: 'time_opportunity' | 'finite_preparation' | 'both';
  boundDecisionBranch: 'explicit_bound' | 'temporal_bound' | 'implicit_notice' | 'unbounded';
};
// Only the bounded comparison projection exposes this candidate metadata.
export type NumericalAmbiguityReason = 'oversized_clause' | 'opposed_anchors' | 'unanchored_temporal_bound' |
  'conflicting_bounds' | 'comparison_symbol' | 'alternative' | 'negation' | 'extra_digit' | 'exactness';
const appointmentAnchored = new WeakSet<Constraint>();
const candidateAmbiguityReasons = new WeakMap<Constraint, readonly NumericalAmbiguityReason[]>();
const boundMarkers = new WeakMap<Constraint, BoundMarkerDiagnostic>();
/** What the parser's own grammar found in an input, for rejection diagnostics.
 * It never reads number words: "no digits" is all it can say about them. */
export type ClaimNumericForm = 'parsed' | 'digits_unit_unpaired' | 'digits_no_unit' | 'unit_no_digits' | 'neither' | 'oversized';
const numericForms = new WeakMap<object, ClaimNumericForm>();
const independentlySupported = new WeakMap<object, number>();

const cancellationClaim = /cancel|avbok|absag|stornier|لغو|إلغاء|الغاء/iu;
const freeClaim = /\b(?:free|gratis|avgiftsfri\w*|kostenlos\w*|gratuit\w*)\b|رایگان|مجاني|المجاني/iu;
const canonical = (s: string) => s.normalize('NFKC').toLocaleLowerCase()
  .replace(/[۰-۹]/gu, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
  .replace(/[٠-٩]/gu, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
  .replace(/[\u064b-\u065f\u200c]/gu, ' ').replace(/\s+/gu, ' ').trim();
const rules: Array<[Bound | 'latest' | 'earliest', string[]]> = [
  ['minimum', ['at least', 'not less than', 'minimum', 'minst', 'minimi', 'inte mindre än', 'mindestens', 'nicht weniger als', 'al menos', 'como mínimo', 'mínimo', 'no menos de', 'حداقل', 'دست کم', 'على الأقل', 'لا يقل عن']],
  ['maximum', ['at most', 'up to', 'not more than', 'maximum', 'högst', 'upp till', 'maximalt', 'inte mer än', 'höchstens', 'bis zu', 'maximal', 'nicht mehr als', 'como máximo', 'hasta', 'máximo', 'a lo sumo', 'no más de', 'حداکثر', 'حد اکثر', 'تا', 'على الأكثر', 'حتى', 'تصل إلى', 'تصل الى', 'يصل إلى', 'يصل الى', 'بحد أقصى', 'بحد اقصى', 'كحد أقصى', 'كحد اقصى', 'لا يزيد عن']],
  ['latest', ['no later than', 'senast', 'spätestens', 'a más tardar', 'نه دیرتر از', 'في موعد أقصاه']],
  ['earliest', ['no earlier than', 'tidigast', 'frühestens', 'no antes de', 'نه زودتر از', 'ليس قبل']],
  // Consume inclusive negated phrases above before their strict substrings.
  // More than N excludes N; it must never equal "at least N".
  ['strict_minimum', ['more than', 'greater than', 'mer än', 'mehr als', 'más de', 'بیش از', 'أكثر من']],
  ['strict_maximum', ['less than', 'fewer than', 'mindre än', 'weniger als', 'menos de', 'کمتر از', 'أقل من']],
];
const boundary = (phrase: string) => new RegExp(`(?<![\\p{L}\\p{N}])${phrase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu');
const before = ['before', 'ahead of', 'in advance', 'i förväg', 'im voraus', 'vorab', 'de antelación', 'före', 'innan', 'vor', 'vorher', 'antes', 'قبل', 'پیش از', 'پیش'];
const after = ['after', 'efter', 'nach', 'después', 'بعد', 'پس از'];
const hasPhrase = (s: string, list: string[]) => list.some(p => boundary(p).test(s));
// Arabic "يصل/تصل إلى" is an upper limit ("up to N") only when it introduces the
// quantity, optionally approximated; otherwise it is the arrival verb "arrives at".
const quantityLed = new Set(['تصل إلى', 'تصل الى', 'يصل إلى', 'يصل الى']);
const rulePattern = (phrase: string) => quantityLed.has(phrase)
  ? new RegExp(`${boundary(phrase).source}(?=\\s*(?:(?:حوالي|حوالى|نحو|قرابة)\\s+)?[0-9])`, 'gu') : boundary(phrase);
const unitGroups: Array<[number, string[]]> = [
  [60, ['minute', 'minutes', 'minuter', 'minut', 'minuters', 'minuten', 'minuto', 'minutos', 'دقیقه', 'دقيقة', 'دقائق']],
  [3600, ['hour', 'hours', 'timme', 'timmar', 'timmars', 'stunde', 'stunden', 'hora', 'horas', 'ساعت', 'ساعة', 'ساعات']],
  [86400, ['day', 'days', 'dag', 'dagar', 'dagars', 'tag', 'tage', 'tagen', 'día', 'días', 'روز', 'يوم', 'يوما', 'أيام']],
];
const units: Record<string, number> = Object.fromEntries(unitGroups.flatMap(([factor, names]) => names.map(name => [name, factor])));

/** Unambiguous cardinal number words, rewritten to digits ONLY when directly
 * followed by a known time unit, in the parser's copy. Claims, citations and
 * published text are never rewritten. Articles (a/an, en/ett, ein/eine, un/una,
 * Persian یک) and Persian نه (also "no/not") are deliberately absent, so those
 * forms keep failing closed. This changes only the digit form of an adjacent
 * quantity: it never adds, removes or moves an anchor, bound, negation or modality. */
const numberWords: Record<string, number> = Object.fromEntries(Object.entries({
  en: 'one 1 two 2 three 3 four 4 five 5 six 6 seven 7 eight 8 nine 9 ten 10 eleven 11 twelve 12 thirteen 13 fourteen 14 fifteen 15 sixteen 16 seventeen 17 eighteen 18 nineteen 19 twenty 20 twenty-four 24 twenty_four 24 twenty-five 25 twenty_five 25 thirty 30 forty 40 forty-five 45 forty_five 45 fifty 50 sixty 60 ninety 90',
  sv: 'två 2 tre 3 fyra 4 fem 5 sex 6 sju 7 åtta 8 nio 9 tio 10 elva 11 tolv 12 tretton 13 fjorton 14 femton 15 sexton 16 sjutton 17 arton 18 nitton 19 tjugo 20 tjugofyra 24 tjugofem 25 trettio 30 fyrtio 40 fyrtiofem 45 femtio 50 sextio 60 nittio 90',
  de: 'zwei 2 drei 3 vier 4 fünf 5 sechs 6 sieben 7 acht 8 neun 9 zehn 10 elf 11 zwölf 12 dreizehn 13 vierzehn 14 fünfzehn 15 sechzehn 16 siebzehn 17 achtzehn 18 neunzehn 19 zwanzig 20 vierundzwanzig 24 fünfundzwanzig 25 dreißig 30 vierzig 40 fünfundvierzig 45 fünfzig 50 sechzig 60 neunzig 90',
  es: 'dos 2 tres 3 cuatro 4 cinco 5 seis 6 siete 7 ocho 8 nueve 9 diez 10 once 11 doce 12 trece 13 catorce 14 quince 15 dieciséis 16 diecisiete 17 dieciocho 18 diecinueve 19 veinte 20 veinticuatro 24 veinticinco 25 treinta 30 cuarenta 40 cuarenta_y_cinco 45 cincuenta 50 sesenta 60 noventa 90',
  fa: 'دو 2 سه 3 چهار 4 پنج 5 شش 6 هفت 7 هشت 8 ده 10 یازده 11 دوازده 12 سیزده 13 چهارده 14 پانزده 15 شانزده 16 هفده 17 هجده 18 نوزده 19 بیست 20 بیست_و_چهار 24 بیست_و_پنج 25 سی 30 چهل 40 چهل_و_پنج 45 پنجاه 50 شصت 60 نود 90',
  ar: 'ثلاث 3 ثلاثة 3 أربع 4 اربع 4 أربعة 4 اربعة 4 خمس 5 خمسة 5 ست 6 ستة 6 سبع 7 سبعة 7 ثماني 8 ثمانية 8 تسع 9 تسعة 9 عشر 10 عشرة 10 ' +
    'إحدى_عشرة 11 احدى_عشرة 11 أحد_عشر 11 احد_عشر 11 اثنتا_عشرة 12 اثنا_عشر 12 اثني_عشر 12 ثلاث_عشرة 13 ثلاثة_عشر 13 أربع_عشرة 14 أربعة_عشر 14 ' +
    'خمس_عشرة 15 خمسة_عشر 15 ست_عشرة 16 ستة_عشر 16 سبع_عشرة 17 سبعة_عشر 17 ثماني_عشرة 18 ثمانية_عشر 18 تسع_عشرة 19 تسعة_عشر 19 ' +
    'عشرون 20 عشرين 20 ثلاثون 30 ثلاثين 30 أربعون 40 أربعين 40 اربعين 40 خمس_وأربعون 45 خمس_وأربعين 45 خمسة_وأربعون 45 خمسة_وأربعين 45 ' +
    'خمسون 50 خمسين 50 ستون 60 ستين 60 تسعون 90 تسعين 90',
}).flatMap(([, list]) => { const parts = list.split(/\s+/u); const pairs: [string, number][] = [];
  for (let i = 0; i < parts.length; i += 2) pairs.push([parts[i].replace(/_/gu, ' '), Number(parts[i + 1])]); return pairs; }));
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const numberWordAlternation = Object.keys(numberWords).sort((a, b) => b.length - a.length)
  .map(word => escapeRegex(word).replace(/ /gu, '\\s+')).join('|');
const unitAlternation = Object.keys(units).sort((a, b) => b.length - a.length).join('|');
// Arabic numerals may carry the proclitic ب ("by"); keep it as a separate token.
const writtenQuantity = new RegExp(`(?<![\\p{L}\\p{N}])(ب)?(${numberWordAlternation})(\\s+)(${unitAlternation})(?![\\p{L}\\p{N}])`, 'gu');
const arabicDual = /(?<![\p{L}\p{N}])(ب)?(دقيقتين|دقيقتان|ساعتين|ساعتان|يومين|يومان)(?![\p{L}\p{N}])/gu;
const arabicDualUnit: Record<string, string> = { دقيقتين: 'دقيقة', دقيقتان: 'دقيقة', ساعتين: 'ساعة', ساعتان: 'ساعة', يومين: 'يوم', يومان: 'يوم' };
function writtenQuantities(text: string): string {
  return text
    .replace(writtenQuantity, (_m, proclitic: string | undefined, word: string, space: string, unit: string) =>
      `${proclitic ? proclitic + ' ' : ''}${numberWords[word.replace(/\s+/gu, ' ')]}${space}${unit}`)
    .replace(arabicDual, (_m, proclitic: string | undefined, dual: string) => `${proclitic ? proclitic + ' ' : ''}2 ${arabicDualUnit[dual]}`);
}

/** A compared quantity written as one adjective ("more than 15-minute delay", "mehr als 15-minütige Verspätung") is the same quantity as
 * "15 minutes". Only directly after a known comparison, and only in the parser's copy: value, bound, anchor and source checks are unchanged. */
const comparisonPhrases = rules.flatMap(([, phrases]) => phrases).sort((a, b) => b.length - a.length).map(escapeRegex).join('|');
const compoundQuantity = new RegExp(`(?<=(?<![\\p{L}\\p{N}])(?:${comparisonPhrases})\\s+)([0-9]+)-(?:(minute|hour|day)|(minütig|stündig|tägig)(?:e[rnms]?)?)(?![\\p{L}\\p{N}-])`, 'gu');
const compoundUnit: Record<string, string> = { minütig: 'minuten', stündig: 'stunden', tägig: 'tage' };
const compoundQuantities = (text: string) => text.replace(compoundQuantity,
  (_m, amount: string, english: string | undefined, german: string | undefined) => `${amount} ${english ?? compoundUnit[german!]}`);

/** Typography around a standalone numeric temporal literal is not a changed
 * policy quantity. Remove only matched quote pairs immediately before a known
 * time unit, in the parser's copy. Claims/citations are never rewritten, and
 * all comparison, anchor, ambiguity and source checks still run unchanged. */
function quotedTemporalNumbers(text:string):string {
  const pairs:readonly (readonly [string,string])[]=[['"','"'],["'","'"],['“','”'],['‘','’'],['«','»'],['„','“']];
  for(const [open,close] of pairs){
    const literal=new RegExp(`(?<![\\p{L}\\p{N}_-])${open}([0-9]+(?:[.,][0-9]+)?)${close}(?=\\s+(?:${Object.keys(units).join('|')})(?![\\p{L}\\p{N}]))`,'gu');
    text=text.replace(literal,'$1');
  }
  return text;
}

/** A closed spatial grammar, not a general exemption for hasta/تا. Quantified,
 * conditional, fee/notice and ambiguous clauses keep the original strict path.
 * Only the parser's copy changes; citations and published text stay untouched. */
function spatialConnectives(text: string): string {
  // A walking-time description can use Persian "تا" for a destination.
  // Normalize only this narrow spatial pattern in the parser's copy.
  // Policy, deadline, conditional and fee clauses remain unchanged.
  const walkingDestination = /(?<![\p{L}\p{N}])تا(?=\s+(?:ورودی|پذیرش|خروجی)(?:\s+[\p{L}]+){0,3}\s+حدود\s+(?:[0-9]+|یک|دو|سه|چهار|پنج|شش|هفت|هشت|نه|ده)\s+دقیقه\s+پیاده\s+روی(?![\p{L}\p{N}]))/gu;
  text = text.replace(/[^.!?؟؛;\n]+/gu, clause => {
    if (cancellationClaim.test(clause) ||
        /باید|نباید|اگر|شرط|مهلت|هزینه|جریمه|حداقل|حداکثر|قبل|پیش|بعد|لغو|رایگان/u.test(clause)) return clause;
    return clause.replace(walkingDestination, 'به');
  });
  return text.replace(/[^.!?؟؛;\n]+/gu, clause => {
    if (clause.length > 500 || cancellationClaim.test(clause) || hasPhrase(clause, Object.keys(units)) ||
        /[<>≤≥%]|\b(?:not|never|must|require\w*|deadline|fees?|no|nunca|si|durante|por|antes|después|plazo|aviso|debe\w*|oblig\w*|requier\w*|pagar|pago|tarifa\w*|cargo\w*|gratis|semanas?|mes(?:es)?|años?|quincenas?|weeks?|months?|years?|fortnights?|fecha|hoy|mañana|ayer|lunes|martes|miércoles|jueves|viernes|sábado|domingo)\b|(?:باید|نباید|نکن|شرط|اگر|برای|مدت|هزینه|جریمه|رایگان|مهلت|زمان|قبل|پیش|بعد|هفته|ماه|سال|امروز|فردا|دیروز)/u.test(clause)) return clause;
    // Digits are permitted only in an explicitly marked location identifier.
    // This does not validate the identifier: exact citation + entailment still do.
    const withoutLabels = clause.replace(/(?:\bmarcad[oa]|نشان|علامت|کد)\s+[\p{L}\p{N}_-]+(?:\s+[0-9]+)?/gu, ' ');
    if (/[0-9]/u.test(withoutLabels)) return clause;
    if (/\b(?:sigue|siga|sigan|seguir|camina|camine|caminar|ve|vaya|dirígete|diríjase|continúa|continúe)\b/u.test(clause))
      clause = clause.replace(/\bhasta(?=\s+(?:(?:el|la|los|las|un|una)\s+)?(?:recepción|entrada|salida|puerta|ascensor|escaleras?|piso|planta|mostrador|sala|oficina|pasillo)(?![\p{L}\p{N}]))/gu, 'hacia');
    if (/(?:وارد شوید|دنبال کنید|ادامه دهید|حرکت کنید|بروید|برو)(?![\p{L}\p{N}])/u.test(clause))
      clause = clause.replace(/(?<![\p{L}\p{N}])تا(?=\s+(?:پذیرش|ورودی|خروجی|آسانسور|پله|طبقه|اتاق|دفتر|راهرو)(?![\p{L}\p{N}]))/gu, 'به');
    return clause;
  });
}

const TRAVEL = /(?<![\p{L}\p{N}])(?:پیاده|با (?:ماشین|خودرو|اتوبوس|دوچرخه)|رانندگی|فاصله|راه|السير|سير|سيرا|المشي|مشي|مشيا|بالسيارة|بالحافلة|a pie|andando|caminando|en (?:coche|auto|autobús|bicicleta)|zu fuß|fußweg|gehweg|mit dem (?:auto|bus|fahrrad))(?![\p{L}\p{N}])/u;
const NOT_TRAVEL = /نوبت|رزرو|قرار|تأخیر|تاخیر|دیر|مهلت|هزینه|جریمه|قبل|پیش از|پس از|موعد|حجز|تأخير|تاخير|تأخر|مهلة|رسوم|غرامة|\b(?:citas?|reservas?|retras\w*|tarde|plazo|tarifa\w*|multa|antes|después|termin\w*|buchung\w*|verspät\w*|frist\w*|gebühr\w*|vor|nach)\b/u;
const PLACE_FA_AR = '(?:در |درب )?(?:(?:ال)?(?:استودیو|استوديو|ستوديو)|سالن|کلینیک|مطب|مغازه|فروشگاه|رستوران|دفتر|ساختمان|پارکینگ|ورودی|خروجی|پذیرش|ایستگاه|محل|ما|المدخل|مدخل|العيادة|الصالون|المتجر|المطعم|المكتب|المبنى|الموقف|المحطة|الاستقبال|(?!max|min)[a-zåäöüé]{3,}(?! [0-9]+ (?:دقیقه|ساعت|روز|دقيقة|دقائق|ساعة|ساعات|يوم|أيام)))(?![\\p{L}\\p{N}])';
const PLACE_ES = '(?:(?:el|la|nuestro|nuestra) )?(?:estudio|entrada|salida|recepción|clínica|salón|tienda|restaurante|oficina|edificio|local|aparcamiento|estación|puerta)(?![\\p{L}\\p{N}])';
const PLACE_DE = '(?:zum|zur|zu (?:unserem|unserer|dem|der)) (?:studio|eingang|ausgang|empfang|rezeption|praxis|klinik|salon|geschäft|laden|restaurant|büro|gebäude|parkplatz|parkhaus|bahnhof|haltestelle)(?![\\p{L}\\p{N}])';
const DESTINATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`(?<![\\p{L}\\p{N}])تا(?= ${PLACE_FA_AR})`, 'gu'), 'به'],
  [new RegExp(`(?<![\\p{L}\\p{N}])حتى(?= ${PLACE_FA_AR})`, 'gu'), 'نحو'],
  [new RegExp(`(?<![\\p{L}\\p{N}])hasta(?= ${PLACE_ES})`, 'gu'), 'hacia'],
  [new RegExp(`(?<![\\p{L}\\p{N}])bis(?= ${PLACE_DE})`, 'gu'), 'hin'],
];
const ARABIC_DISTANCE = /(?<![\p{L}\p{N}])على بعد(?= (?:(?:حوالي|حوالى|نحو|قرابة|تقريبا) )?[0-9]+ (?:دقيقة|دقائق|ساعة|ساعات)(?![\p{L}\p{N}]))/gu;

/** How long it takes to reach a named place is a distance, not a limit. "To the studio" (تا, حتى, hasta, bis zu) and the Arabic
 * "at a distance of" (على بعد) share their words with "up to" and "after". Only a connective that leads to a place is read as a
 * direction, only in a clause about travel, and never beside an appointment, lateness, deadline or fee. A connective that leads
 * to a quantity ("up to 5 minutes") stays a limit. Only the parser's copy changes. */
function travelDistance(text: string): string {
  return text.replace(/[^.!?؟؛;\n]+/gu, clause => {
    if (clause.length > 500 || cancellationClaim.test(clause) || NOT_TRAVEL.test(clause)) return clause;
    const located = clause.replace(ARABIC_DISTANCE, 'على مسافة');
    if (located === clause && !TRAVEL.test(clause)) return clause;
    return DESTINATIONS.reduce((current, [connective, direction]) => current.replace(connective, direction), located);
  });
}

/** In a descriptive numeric condition, negating an automatic event does not
 * negate the comparison. Consume only closed indicative verb/adverb forms in
 * the parser's copy; leave other negators, quantities and published text intact.
 * Notice/fee, modal and before/after statements retain the conservative path. */
function indicativeActionNegation(text:string,context:string):string {
  if (freeClaim.test(context) || /\b(?:must|shall|should|require\w*|notice|deadline|fee\w*|debe\w*|oblig\w*|aviso|plazo|tarifa\w*|måste|ska|kräver|varsel|avgift\w*|muss|darf|soll|vorlauf|gebühr\w*)\b|باید|نباید|مهلت|هزینه|جریمه|يجب|إشعار|رسوم/iu.test(context)) return text;
  const forms:readonly [RegExp,RegExp][] = [
    [/\bno\s+(?:se\s+)?cancel(?:a|an)\s+automáticamente\b/gu,/\bno\b/u],
    [/\bnot\s+automatically\s+cancel(?:led|ed)\b|\bdoes\s+not\s+(?:automatically\s+cancel|cancel\s+automatically)\b/gu,/\bnot\b/u],
    [/\bavbokas\s+(?:(?:besöket|tiden|bokningen|mötet)\s+)?inte\s+automatiskt\b/gu,/\binte\b/u],
    [/\bnicht\s+automatisch\s+(?:storniert|abgesagt)\b/gu,/\bnicht\b/u],
    [/(?<![\p{L}\p{N}])خودکار\s+لغو\s+نمی\s*شود(?![\p{L}\p{N}])/gu,/نمی/u],
    [/(?<![\p{L}\p{N}])لا\s+(?:يلغى|تلغى)\s+(?:(?:الموعد|الحجز)\s+)?تلقائيا(?![\p{L}\p{N}])/gu,/لا/u],
  ];
  for(const [form,negator] of forms)text=text.replace(form,match=>match.replace(negator,' '));
  return text;
}

const MAX_NUMERICAL_TEXT_LENGTH = 20_000;
function parse(input: string, diagnoseBound = false): { constraints: Constraint[]; unsupported: boolean } {
  if (input.length > MAX_NUMERICAL_TEXT_LENGTH) {
    const oversized = { constraints: [], unsupported: true };
    numericForms.set(oversized, 'oversized');
    return oversized;
  }
  // German source attribution ("according to the test terms") is not an
  // after-event anchor. Quantified temporal uses of nach remain untouched.
  const text = travelDistance(spatialConnectives(quotedTemporalNumbers(compoundQuantities(writtenQuantities(canonical(input)))))).replace(/\bnach\s+(?:(?:den|dem|diesen|unseren|fiktiven|vorliegenden|genannten)\s+){0,3}(?:testbedingungen|angaben|informationen|dokumenten|dokument)\b/gu, 'laut Quelle');
  const constraints: Constraint[] = [];
  const quantities = [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])([0-9]+(?:[.,][0-9]+)?)\\s+(${Object.keys(units).join('|')})(?![\\p{L}\\p{N}])`, 'gu'))];
  for (const quantity of quantities) {
    const start = quantity.index!; const end = start + quantity[0].length;
    // One sentence/semicolon clause owns the quantifier. Do not import a bound
    // from another factual clause or from a later numerical quantity.
    const left = text.slice(0, start).split(/[.!?؟؛;\n]/u).at(-1)!;
    const right = text.slice(end).split(/[.!?؟؛;\n]/u)[0];
    const context = left + quantity[0] + right;
    // A visitor arriving N minutes earlier is relative to the appointment.
    // Keep this narrow: never reinterpret cancellation or policy deadlines.
    const persianEarlyArrival = !cancellationClaim.test(context) &&
      /^\s*زودتر\s+(?:برسید|برسم|برسد|برسند|بیایید|بیام|تشریف\s+بیاورید|حاضر\s+شوید)(?![\p{L}\p{N}])/u.test(right);
    // Narrow arrival-only equivalences. These identify temporal direction,
    // not source entailment, eligibility, modality or publication authority.
    const additionalArrivalBefore = !cancellationClaim.test(context) && (
      /^\s*early(?![\p{L}\p{N}])/u.test(right) &&
        /\b(?:arriv\w*|come|be there|show up|check in)\b/u.test(left) ||
      /^\s*con antelación(?![\p{L}\p{N}])/u.test(right) &&
        /(?:preséntese|preséntate|llegue|llegar|acuda)/u.test(left) ||
      /^\s*زودتر\s+در\s+محل\s+حضور\s+داشته\s+باشید/u.test(right) ||
      // German/Swedish comparative "earlier" after the quantity, only with an arrival verb.
      /^\s*(?:früher|eher)(?![\p{L}\p{N}])/u.test(right) &&
        /(?:komm|ankunft|da\s+(?:zu\s+)?sein|vor\s+ort|erschein|eintreff|einzutreff)/u.test(context) ||
      /^\s*tidigare(?![\p{L}\p{N}])/u.test(right) &&
        /(?:(?<![\p{L}])kom(?:ma|mer|mit)?(?![\p{L}])|anländ|på\s+plats|infinn)/u.test(context) ||
      /(?:الوصول|الحضور)\s+مبكرا\s+بـ?\s*$/u.test(left)
    );
    const anchoredBefore = hasPhrase(context, before) || /^ زودتر از /u.test(right) ||
      persianEarlyArrival || additionalArrivalBefore;
    const anchoredAfter = hasPhrase(context, after) || /^ دیرتر از /u.test(right);
    const side: Side = anchoredBefore ? 'before' : anchoredAfter ? 'after' : 'none';
    // After the quantity, Persian "تا فرصت ..." introduces a purpose
    // ("so there is time to ..."), rather than a maximum on that quantity.
    let timeOpportunityMatched = false;
    let finitePreparationMatched = false;
    let boundSuffix = side === 'none' ? right : right.replace(boundary('تا فرصت'), () => {
      timeOpportunityMatched = true;
      return ' فرصت';
    });
    // An arrival verb followed by a finite preparation-purpose clause (enough
    // time, or (ability to) get ready, optionally calmly) does not set a bound. Consume only its
    // post-quantity connective; retain real bounds and the rest of the clause.
    if (side === 'before' && !anchoredAfter && !cancellationClaim.test(context) &&
        !/مهلت|هزینه|جریمه/u.test(context)) {
      boundSuffix = boundSuffix.replace(/(?<![\p{L}\p{N}])((?:حاضر\s+شو(?:ند|ید|د|یم|م)|برس(?:ند|ید|د|یم|م))(?:\s*[،,])?\s+)تا(?=\s+(?:(?:(?:زمان|فرصت)\s+کافی\s+برای\s+آماده\s+شدن|برای\s+آماده\s+شدن\s+(?:زمان|فرصت)\s+کافی)\s+داشته\s+باش(?:ند|ید|د|یم|م)|(?:بتوان(?:ند|ید|د|یم|م)\s+)?(?:با\s+آرامش\s+)?آماده\s+شو(?:ند|ید|د|یم|م))(?![\p{L}\p{N}]))/gu, (_, arrival: string) => {
        finitePreparationMatched = true;
        return arrival;
      });
    }
    let remaining = left + quantity[0] + boundSuffix;
    const bounds: Array<Bound | 'latest' | 'earliest'> = [];
    // Long negated phrases are consumed before looking for remaining negation.
    const quantityStart = left.length;
    const quantityEnd = quantityStart + quantity[0].length;
    let firstMarker: Pick<BoundMarkerDiagnostic, 'boundTriggerCategory' | 'boundTriggerPosition' | 'boundDecisionBranch'> | undefined;
    for (const [kind, phrases] of rules) for (const phrase of [...phrases].sort((a, b) => b.length - a.length)) {
      remaining = remaining.replace(rulePattern(phrase), (match: string, offset: number) => {
        if (diagnoseBound && !firstMarker) {
          // The mapped bound uses the first rule match in scan order.
          const temporal = kind === 'earliest' || kind === 'latest';
          firstMarker = {
            boundTriggerCategory: phrase === 'تا' ? 'persian_ta' :
              kind === 'maximum' ? 'explicit_maximum' : kind === 'minimum' ? 'explicit_minimum' : kind,
            boundTriggerPosition: offset + match.length <= quantityStart ? 'before_quantity' :
              offset >= quantityEnd ? 'after_quantity' : 'other',
            boundDecisionBranch: temporal ? 'temporal_bound' : 'explicit_bound',
          };
        }
        bounds.push(kind);
        return ' ';
      });
    }
    const mapped = bounds.map(b => b === 'latest' ? side === 'before' ? 'minimum' : 'maximum'
      : b === 'earliest' ? side === 'before' ? 'maximum' : 'minimum' : b);
    // A literal advance-notice requirement denotes a minimum notice, unlike a
    // bare "91 hours before" statement. Other implicit quantities stay unknown.
    const noticeRequirement = side === 'before' &&
      /requires?|needs?|kräver|behöver|erfordert|benötigt|requiere|necesita|نیاز دارد|يتطلب/u.test(context) &&
      /notice|varsel|förvarning|vorlauf|ankündigung|aviso|اطلاع|إشعار/u.test(context);
    if (!mapped.length && noticeRequirement) mapped.push('minimum');
    const ambiguityText = side === 'none' && mapped.length === 1 ? indicativeActionNegation(remaining,context) : remaining;
    const ambiguityReasons: NumericalAmbiguityReason[] = [];
    if (context.length > 500) ambiguityReasons.push('oversized_clause');
    if (anchoredBefore && anchoredAfter) ambiguityReasons.push('opposed_anchors');
    if (bounds.some(b => (b === 'latest' || b === 'earliest') && side === 'none')) ambiguityReasons.push('unanchored_temporal_bound');
    if (new Set(mapped).size > 1) ambiguityReasons.push('conflicting_bounds');
    if (/[<>≤≥]/u.test(ambiguityText)) ambiguityReasons.push('comparison_symbol');
    if (/\b(?:between|or|eller|oder|o)\b|(?<![\p{L}])(?:یا|أو)(?![\p{L}])/u.test(ambiguityText)) ambiguityReasons.push('alternative');
    if (/\b(?:inte|nicht|not|no|never)\b|(?<![\p{L}])(?:ليس|ليست|نباید|هرگز)(?![\p{L}])|(?<![\p{L}])نمی|(?<![\p{L}])لا(?![\p{L}])/u.test(ambiguityText)) ambiguityReasons.push('negation');
    if (/[0-9]/u.test(left + right)) ambiguityReasons.push('extra_digit');
    if (/exactly|precisely|exakt|genau|exactamente|دقیقا|بالضبط/u.test(context)) ambiguityReasons.push('exactness');
    const ambiguous = ambiguityReasons.length > 0;
    const constraint: Constraint = { seconds: Number(quantity[1].replace(',', '.')) * units[quantity[2]], bound: mapped[0] || null, side, ambiguous,
      ...(cancellationClaim.test(context) ? { cancellationKind: freeClaim.test(context) ? 'free_window' as const : 'notice' as const } : {}) };
    constraints.push(constraint);
    if (hasAppointmentReference(context)) appointmentAnchored.add(constraint);
    if (diagnoseBound) {
      if (ambiguous) candidateAmbiguityReasons.set(constraint, ambiguityReasons);
      const purposeClauseCategory = finitePreparationMatched
        ? timeOpportunityMatched ? 'both' : 'finite_preparation'
        : timeOpportunityMatched ? 'time_opportunity' : undefined;
      boundMarkers.set(constraint, {
        ...(firstMarker ?? {
          boundTriggerCategory: noticeRequirement ? 'notice_requirement' : 'none',
          boundTriggerPosition: 'unknown',
          boundDecisionBranch: noticeRequirement ? 'implicit_notice' : 'unbounded',
        }),
        purposeClauseGuardMatched: timeOpportunityMatched || finitePreparationMatched,
        ...(purposeClauseCategory ? { purposeClauseCategory } : {}),
      });
    }
  }
  // Recognized comparative wording with an unknown unit/quantity must not be
  // approved merely because a model copies the same number into a citation.
  const incompleteDeadline = /cancel|avbok|absag|stornier|لغو|إلغاء/iu.test(text) &&
    (hasPhrase(text, before) || hasPhrase(text, after)) &&
    (/(?<![\p{L}\p{N}-])[0-9]+(?![\p{L}\p{N}-])/u.test(text) || hasPhrase(text, Object.keys(units)));
  const marked = rules.some(([, phrases]) => phrases.some(phrase => rulePattern(phrase).test(text))) || /[<>≤≥]/u.test(text) || incompleteDeadline;
  const parsed = { constraints, unsupported: marked && !quantities.length };
  // Diagnostic side table only; the parse result above is returned unchanged.
  const digits = !quantities.length && /[0-9]/u.test(text), knownUnit = !quantities.length && hasPhrase(text, Object.keys(units));
  numericForms.set(parsed, quantities.length ? 'parsed' : digits && knownUnit ? 'digits_unit_unpaired' :
    digits ? 'digits_no_unit' : knownUnit ? 'unit_no_digits' : 'neither');
  return parsed;
}

/** Literal identity for completeness checks, never authority to publish a fact. */
export function temporalConstraintSignature(text: string): string | null {
  const result = parse(text);
  const constraint = result.constraints[0];
  return !result.unsupported && result.constraints.length === 1 && !constraint.ambiguous &&
    constraint.bound !== null && constraint.side !== 'none'
    ? JSON.stringify([constraint.seconds, constraint.bound, constraint.side]) : null;
}

/** Count recognized durations. A provisional semantic reading can defer unrecognized comparative wording to the verifier.
 * Recognized competing durations and the input length bound still apply. */
export function durationExpressionCount(text: string, options?: { provisionalSemantic: boolean }): number | null {
  if (text.length > MAX_NUMERICAL_TEXT_LENGTH) return null;
  const { constraints, unsupported } = parse(text);
  return unsupported && !options?.provisionalSemantic ? null : constraints.length;
}
export function literalDurationSeconds(text: string): number | null {
  const { constraints, unsupported } = parse(text);
  const constraint = constraints[0];
  return !unsupported && constraints.length === 1 && !constraint.ambiguous && constraint.bound === null && constraint.side === 'none'
    ? constraint.seconds : null;
}

export type NumericalConstraintAssessment = Readonly<{safe:boolean;reason:string;checks:readonly ReturnType<typeof parse>[];sources:readonly ReturnType<typeof parse>[]}>;

export function assessNumericalConstraint(candidateQuote: string, atomicClaim: string, evidence: Array<string | { quote: string; source: string }>, structuredBusinessConfig?: string,
  citationScope: 'quotation' | 'whole_source' = 'quotation'): NumericalConstraintAssessment {
  let checks: ReturnType<typeof parse>[] = [], sources: ReturnType<typeof parse>[] = [];
  const result = (safe: boolean, reason: string): NumericalConstraintAssessment => ({safe,reason,checks,sources});
  let policy: any, services: any[] = [];
  if (structuredBusinessConfig) {
    try { const config = JSON.parse(structuredBusinessConfig); policy = config?.cancellation; services = Array.isArray(config?.services) ? config.services : []; } catch { return result(false,'CONFIGURATION_INVALID'); }
  }
  const typedPolicy = policy?.available === true;
  const structuredPolicyCitation = evidence.some(item => typeof item !== 'string' && item.source === 'structured_business_config' &&
    /"(?:freeCancellationDeadlineMinutes|lateFeeEnabled|automaticCancellationEnabled)"\s*:/u.test(item.quote));
  checks = [parse(candidateQuote, true), parse(atomicClaim, true)];
  // A verified service name can itself contain "Cancellation". Its ordinary
  // duration remains a service attribute, not a cancellation-policy interval.
  const namedServiceDuration = services.some(service => typeof service.name === 'string' && service.name.length > 0 &&
    candidateQuote.includes(service.name) && atomicClaim.includes(service.name)) &&
    checks.every(check => check.constraints.length === 1 && check.constraints[0].bound === null && check.constraints[0].side === 'none') &&
    /lasts|duration|varar|längd|dauert|dauer|dura|duración|مدت|مدة/iu.test(candidateQuote + ' ' + atomicClaim);
  const policyClaim = !namedServiceDuration && !isArrivalInformationQuestion(candidateQuote + ' ' + atomicClaim) && cancellationClaim.test(candidateQuote + ' ' + atomicClaim);
  if (typedPolicy && policyClaim && structuredPolicyCitation) {
    // A configured fee boundary cannot support a mandatory cancellation notice
    // or prohibition. Both the original quotation and extracted claim must
    // name the free-cancellation attribute; the model cannot drop that qualifier.
    if (checks.some(c => c.constraints.length > 0) &&
      (!freeClaim.test(candidateQuote) || !freeClaim.test(atomicClaim))) return result(false,'FREE_WINDOW_SCOPE_MISMATCH');
    if ((!policy.lateFeeEnabled || typeof policy.freeCancellationDeadlineMinutes !== 'number' || policy.freeCancellationDeadlineMinutes <= 0) &&
      checks.some(c => c.constraints.length > 0)) return result(false,'DISABLED_OR_INVALID_FREE_WINDOW');
    if (policy.hardCancellationCutoffMinutes === null || policy.hardCancellationCutoffMinutes === undefined) {
      const text = canonical(candidateQuote + ' ' + atomicClaim);
      const automaticScope = /automatic|automatis|automátic|خودکار|تلقائي/iu;
      const disabledAutomation = policy.automaticCancellationEnabled === false &&
        automaticScope.test(candidateQuote) && automaticScope.test(atomicClaim) &&
        !freeClaim.test(candidateQuote + ' ' + atomicClaim);
      // Mentioning "free" elsewhere cannot hide an affirmative prohibition.
      if (!disabledAutomation && /\b(?:prohibited|forbidden|cannot cancel|can't cancel|not allowed to cancel|no longer cancel|får inte avboka|nicht (?:mehr )?stornieren|no puedes cancelar|prohibid\w*)\b|لغو.{0,30}ممنوع|نمی\s?توان.{0,35}لغو|لا يمكن.{0,25}إلغاء|إلغاء.{0,30}(?:ممنوع|محظور)/iu.test(text)) return result(false,'UNSUPPORTED_CANCELLATION_RESTRICTION');
      if (!freeClaim.test(candidateQuote) && !freeClaim.test(atomicClaim) &&
        /\b(?:must cancel|must be cancel(?:led|ed)|muss\w*.*stornier|måste.*avbok|debes? cancelar)\b|باید.*لغو|يجب.*إلغاء/iu.test(text)) return result(false,'UNSUPPORTED_CANCELLATION_RESTRICTION');
    }
  }
  sources = evidence.map(item => {
    const text = typeof item === 'string' ? item : item.quote;
    const parsed = parse(text);
    // Only a typed free-cancellation field can establish the free-fee boundary.
    // Editable document JSON is not allowed to acquire this structured meaning.
    if (typeof item !== 'string' && item.source === 'structured_business_config') {
      const deadline = text.match(/"freeCancellationDeadlineMinutes"\s*:\s*([0-9]+)(?=\s*[,}\n]|\s*$)/u);
      if (deadline) parsed.constraints.push({ seconds: Number(deadline[1]) * 60, bound: 'minimum', side: 'before', ambiguous: false, cancellationKind: 'free_window' });
    }
    return parsed;
  });
  if (policyClaim && evidence.some(item => typeof item !== 'string' && item.source === 'structured_business_config' &&
    /"freeCancellationDeadlineMinutes"\s*:/u.test(item.quote)) &&
    (!freeClaim.test(candidateQuote) || !freeClaim.test(atomicClaim))) return result(false,'FREE_WINDOW_SCOPE_MISMATCH');
  const authoritative = sources.flatMap(s => s.constraints).filter(c => c.bound !== null || c.side !== 'none');
  if (checks.some(c => c.unsupported)) return result(false,'UNSUPPORTED_CLAIM_COMPARISON');
  // ID-only transport binds a complete source item, which can contain unrelated
  // temporal statements. It must not turn a gate/elevator fact into a deadline.
  // Still compare every asserted bound/anchor and any matching source quantity:
  // removing "up to" from the same 21-day limit must remain a rejection.
  const sourceRelevant = authoritative.length > 0 && (citationScope === 'quotation' ||
    checks.some(c => c.constraints.some(q => authoritative.some(a => a.seconds === q.seconds))));
  const relevant = sourceRelevant || checks.some(c => c.constraints.some(q => q.bound !== null || q.side !== 'none')) ||
    (policyClaim && checks.some(c => c.constraints.length > 0));
  if (!relevant) return result(true,'NO_RELEVANT_CONSTRAINT');
  if (sources.some(s => s.unsupported) || !authoritative.length) return result(false,'SOURCE_CONSTRAINT_UNAVAILABLE');
  let configuredDeadline: number | null = null;
  if (typedPolicy && policyClaim && freeClaim.test(candidateQuote + ' ' + atomicClaim) &&
      (typeof policy.freeCancellationDeadlineMinutes === 'number' || policy.lateFeeEnabled === false)) {
    const value = policy.freeCancellationDeadlineMinutes;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return result(false,'CONFIGURED_DEADLINE_INVALID');
    configuredDeadline = value * 60;
  }
  let mismatchReason = 'CLAIM_QUANTITY_COUNT';
  const mismatch = (reason:string) => { mismatchReason=reason;return false; };
  // Pure per-quantity judgement (null = supported). The decision below applies
  // it exactly as before; the diagnostic count reuses it without side effects.
  const quantityMismatch = (c: Constraint): string | null => {
    if (c.ambiguous) return 'CLAIM_AMBIGUOUS';
    if (!Number.isFinite(c.seconds) || c.seconds <= 0) return 'CLAIM_VALUE_INVALID';
    // An ordinary relative time is not an inequality. Match its exact value
    // and temporal anchor against equally unbounded explicit source wording.
    if (!c.bound) return (!policyClaim && configuredDeadline === null &&
      authoritative.some(a => !a.ambiguous && a.bound === null && a.seconds === c.seconds && a.side === c.side) &&
      authoritative.filter(a => a.seconds === c.seconds).every(a => !a.ambiguous && a.bound === null && a.side === c.side)) ? null : 'UNBOUNDED_CLAIM_NOT_SUPPORTED';
    if (configuredDeadline !== null && (c.seconds !== configuredDeadline || c.bound !== 'minimum' || c.side !== 'before')) return 'CONFIGURED_DEADLINE_MISMATCH';
    const sameValue = authoritative.filter(a => a.seconds === c.seconds);
    // Equal intervals cannot turn an optional free-fee window into mandatory
    // notice (or vice versa), even when the citation is documentary prose.
    // Keep the attribute clause-local so unrelated policy sentences do not
    // donate or erase the free qualifier.
    if (!sameValue.length) return 'SOURCE_VALUE_MISSING';
    return sameValue.every(a => !a.ambiguous && a.bound === c.bound && a.side === c.side &&
      (!a.cancellationKind || a.cancellationKind === c.cancellationKind)) ? null : 'SOURCE_BOUND_ANCHOR_OR_SCOPE_MISMATCH';
  };
  const safe = checks.every(check => check.constraints.length === 1 && check.constraints.every(c => {
    const reason = quantityMismatch(c);
    return reason === null || mismatch(reason);
  }));
  const assessment = result(safe,safe?'CONSTRAINT_MATCH':mismatchReason);
  // Diagnostic only, computed after the decision: claim quantities that would
  // each pass the single-quantity rule on their own. Grants no authority.
  independentlySupported.set(assessment, checks[1].constraints.filter(c => quantityMismatch(c) === null).length);
  return assessment;
}

export function numericalConstraintSafe(candidateQuote:string,atomicClaim:string,evidence:Array<string|{quote:string;source:string}>,structuredBusinessConfig?:string,
  citationScope:'quotation'|'whole_source'='quotation'):boolean {
  return assessNumericalConstraint(candidateQuote,atomicClaim,evidence,structuredBusinessConfig,citationScope).safe;
}

/** Claim-to-citation quantity support. Every temporal quantity the candidate
 * asserts must appear (same duration, any wording/unit) in at least one of the
 * candidate's OWN cited quotes. Uses only this parser's existing multilingual
 * grammar; adds no patterns. Bounds/anchors are judged by the assessor itself. */
export function citedQuantitiesSupported(assessment: NumericalConstraintAssessment, citedQuotes: readonly string[]): boolean {
  const cited = new Set(assessment.sources.flatMap(source => source.constraints.map(c => c.seconds)));
  // Unit spellings the grammar does not know ("60 min", "1 h") still support the
  // same numeric value; digits are normalised exactly as the parser does.
  const literals = new Set(citedQuotes.flatMap(quote => [...canonical(quote).matchAll(/(?<![\p{N}.,])([0-9]+(?:[.,][0-9]+)?)(?![\p{N}])/gu)]
    .map(match => Number(match[1].replace(',', '.')))));
  return assessment.checks.every(check => check.constraints.every(c => cited.has(c.seconds) ||
    [60, 3600, 86400].some(factor => literals.has(c.seconds / factor))));
}

/** Fixed parser categories, deduplicated across the two candidate inputs. */
export function numericalAmbiguityReasons(assessment: NumericalConstraintAssessment): NumericalAmbiguityReason[] {
  if (assessment.reason !== 'CLAIM_AMBIGUOUS') return [];
  return [...new Set(assessment.checks.flatMap(check =>
    check.constraints.length === 1 ? candidateAmbiguityReasons.get(check.constraints[0]) ?? [] : []))];
}

/** Recovery eligibility only. This never accepts a numerical claim. */
export function hasMatchingExactnessRecoveryAnchor(assessment: NumericalConstraintAssessment): boolean {
  const reasons = numericalAmbiguityReasons(assessment);
  if (reasons.length !== 1 || reasons[0] !== 'exactness' || assessment.sources.length !== 1) return false;
  const [source] = assessment.sources;
  if (source.unsupported || source.constraints.length !== 1) return false;
  const [fact] = source.constraints;
  return !fact.ambiguous && !fact.cancellationKind && fact.side === 'before' &&
    appointmentAnchored.has(fact) && Number.isFinite(fact.seconds) && fact.seconds > 0 &&
    assessment.checks.length === 2 && assessment.checks.every(check => {
      const [candidate] = check.constraints;
      return !check.unsupported && check.constraints.length === 1 && candidate.ambiguous &&
        !candidate.cancellationKind && appointmentAnchored.has(candidate) && candidate.seconds === fact.seconds &&
        candidate.side === fact.side && candidate.bound === fact.bound;
    });
}

export type NumericalRepresentationRepair = 'anchor_omitted' | 'redundant_restatement';
/** Recovery eligibility only; this never accepts a numerical claim. The unit's
 * single cited source must hold exactly one appointment-anchored, unambiguous,
 * non-policy quantity, and the claim must repeat exactly that value while either
 * (a) omitting its temporal anchor, or (b) restating the identical quantity two
 * or three times, ambiguous only through those repeats. Different values,
 * bounds or directions, policy quantities, zero quantities and any other
 * ambiguity are not repairable: they keep failing closed. */
export function numericalRepresentationRepair(assessment: NumericalConstraintAssessment): NumericalRepresentationRepair | null {
  if (assessment.sources.length !== 1 || assessment.checks.length !== 2 || assessment.checks.some(check => check.unsupported)) return null;
  const [source] = assessment.sources;
  const facts = source.constraints.filter(c => c.bound !== null || c.side !== 'none');
  if (source.unsupported || facts.length !== 1) return null;
  const [fact] = facts;
  if (fact.ambiguous || fact.cancellationKind || fact.side === 'none' || !appointmentAnchored.has(fact) ||
      !Number.isFinite(fact.seconds) || fact.seconds <= 0 || source.constraints.some(c => c !== fact && c.seconds === fact.seconds)) return null;
  if (assessment.reason === 'UNBOUNDED_CLAIM_NOT_SUPPORTED') {
    return fact.bound === null && assessment.checks.every(check => check.constraints.length === 1 && !check.constraints[0].ambiguous &&
      !check.constraints[0].cancellationKind && check.constraints[0].bound === null && check.constraints[0].side === 'none' &&
      check.constraints[0].seconds === fact.seconds) ? 'anchor_omitted' : null;
  }
  if (assessment.reason === 'CLAIM_QUANTITY_COUNT') {
    return assessment.checks.every(check => check.constraints.length >= 2 && check.constraints.length <= 3 && check.constraints.every(c =>
      !c.cancellationKind && c.seconds === fact.seconds && c.bound === fact.bound && c.side === fact.side &&
      (!c.ambiguous || (candidateAmbiguityReasons.get(c) ?? ['unknown']).every(reason => reason === 'extra_digit')))) ? 'redundant_restatement' : null;
  }
  return null;
}

/** Diagnostic projection only. Ordinals refer to assessor inputs; no quantities,
 * text or quotations leave this projection. Never used to decide acceptance. */
export function numericalComparisonShapes(assessment: NumericalConstraintAssessment) {
  type Shape = Partial<BoundMarkerDiagnostic> & { candidateIndex:number; sourceIndex:number;
    candidateBound:Bound|'unbounded'; sourceBound:Bound|'unbounded'; candidateSide:Side; sourceSide:Side;
    candidateAmbiguous:boolean; sourceAmbiguous:boolean;
    candidateCancellationKind:'none'|'notice'|'free_window'; sourceCancellationKind:'none'|'notice'|'free_window';
    boundCompatible:boolean; temporalAnchorCompatible:boolean; cancellationKindCompatible:boolean };
  const shapes: Shape[] = [];
  for (const [candidateIndex,check] of assessment.checks.slice(0,2).entries()) {
    if (check.constraints.length !== 1) continue;
    const candidate=check.constraints[0];
    for (const [sourceIndex,source] of assessment.sources.slice(0,4).entries()) {
      for (const constraint of source.constraints.filter(s => s.seconds===candidate.seconds && (s.bound!==null||s.side!=='none')).slice(0,2)) {
        if (shapes.length===8) return shapes;
        shapes.push({candidateIndex,sourceIndex,candidateBound:candidate.bound??'unbounded',sourceBound:constraint.bound??'unbounded',
          candidateSide:candidate.side,sourceSide:constraint.side,candidateAmbiguous:candidate.ambiguous,sourceAmbiguous:constraint.ambiguous,
          candidateCancellationKind:candidate.cancellationKind??'none',sourceCancellationKind:constraint.cancellationKind??'none',
          boundCompatible:candidate.bound===constraint.bound,temporalAnchorCompatible:candidate.side===constraint.side,
          cancellationKindCompatible:!constraint.cancellationKind||constraint.cancellationKind===candidate.cancellationKind,
          ...boundMarkers.get(candidate)});
      }
    }
  }
  return shapes;
}

const capCount = (n: number) => Math.min(n, 4);
/** Bounded rejection diagnostic. Counts are capped at 4 (meaning "4 or more").
 * claim* fields describe the atomic-claim input; in Extraction both assessor
 * inputs are the same unit text. supportedAlone counts claim quantities that
 * each pass the single-quantity rule (null: rejected before that stage).
 * source* counts are null unless the caller verified same-tenant metadata for
 * every cited item. No values, text, quotes, tokens or parser structures leave
 * this projection, and it never decides anything. */
export type NumericalRejectionShape = Readonly<{
  claimCount: number; claimAmbiguous: number; claimDistinct: number; repeated: boolean; claimForm: ClaimNumericForm;
  supportedAlone: number | null; sourceCount: number | null; sourceAuthoritative: number | null;
}>;
export function numericalRejectionShape(assessment: NumericalConstraintAssessment, sourceMetadataTrusted: boolean): NumericalRejectionShape {
  const claim = assessment.checks[1] ?? { constraints: [], unsupported: false };
  const shapes = new Set(claim.constraints.map(c => JSON.stringify([c.seconds, c.bound, c.side, c.cancellationKind ?? null])));
  const supported = independentlySupported.get(assessment);
  const sourceConstraints = assessment.sources.flatMap(s => s.constraints);
  return Object.freeze({
    claimCount: capCount(claim.constraints.length),
    claimAmbiguous: capCount(claim.constraints.filter(c => c.ambiguous).length),
    claimDistinct: capCount(shapes.size),
    repeated: claim.constraints.length >= 2 && shapes.size < claim.constraints.length,
    claimForm: numericForms.get(claim) ?? 'neither',
    supportedAlone: supported === undefined ? null : capCount(supported),
    sourceCount: sourceMetadataTrusted ? capCount(sourceConstraints.length) : null,
    sourceAuthoritative: sourceMetadataTrusted ? capCount(sourceConstraints.filter(c => c.bound !== null || c.side !== 'none').length) : null,
  });
}

export const NUMERICAL_DIRECTION_GUIDANCE = `Preserve numerical constraint direction, not just values: minimum/at least is not maximum/at most; before is not after. A cancellation deadline no later than N hours before a visit means at least N hours of advance notice, not at most N. Preserve no earlier/no later distinctions relative to the event. In Persian use حداقل for minimum notice and حداکثر for maximum; Arabic على الأقل/على الأكثر, Swedish minst/högst, German mindestens/höchstens, Spanish al menos/como máximo, English at least/at most. Ambiguous or reversed inequality, temporal anchor or unit cannot be stated as a verified policy. Exact matching numbers are never sufficient support.`;
