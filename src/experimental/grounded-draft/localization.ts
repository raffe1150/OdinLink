/**
 * EXPERIMENTAL (S1) — fixed disclosure copy. Every unresolved material need is named explicitly. The need's name is the AUDITOR's short
 * label, published only if it passes labelSafe() (no numbers, no secrets, plausible language, short); otherwise a generic phrase is used.
 * NEEDS NATIVE REVIEW for all six languages before any customer use.
 */
import type { Calculation, ConfiguredRow } from './types';
import { languagePlausible, numbersIn, normalizeText } from '../knowledge-reference/text-checks';
import { disclosesProtected } from '../knowledge-reference/secrets';
import type { Language } from './types';

type Copy = Readonly<{ and: string; rest: string; unverified: (x: string) => string; conflict: (x: string) => string; absent: (x: string) => string }>;
export const COPY: Readonly<Record<Language, Copy>> = {
  en: { and: ' and ', rest: 'the rest of your question',
    unverified: x => `I can't confirm ${x} right now; our staff can help you with that.`,
    conflict: x => `The information I have about ${x} is inconsistent, so our staff will need to confirm it.`,
    absent: x => `I don't have information about ${x}.` },
  sv: { and: ' och ', rest: 'resten av din fråga',
    unverified: x => `Jag kan tyvärr inte bekräfta ${x} just nu; vår personal kan hjälpa dig med det.`,
    conflict: x => `Uppgifterna jag har om ${x} går isär, så vår personal behöver bekräfta det.`,
    absent: x => `Jag har ingen information om ${x}.` },
  de: { and: ' und ', rest: 'den Rest Ihrer Frage',
    unverified: x => `${x[0].toUpperCase()}${x.slice(1)} kann ich gerade nicht bestätigen; unser Team hilft Ihnen dabei gerne weiter.`,
    conflict: x => `Meine Angaben zu ${x} sind widersprüchlich, deshalb muss unser Team das bestätigen.`,
    absent: x => `Zu ${x} liegen mir keine Informationen vor.` },
  es: { and: ' y ', rest: 'el resto de tu pregunta',
    unverified: x => `Ahora mismo no puedo confirmar ${x}; nuestro equipo puede ayudarte con eso.`,
    conflict: x => `La información que tengo sobre ${x} no es coherente, así que nuestro equipo tendrá que confirmarlo.`,
    absent: x => `No tengo información sobre ${x}.` },
  fa: { and: ' و ', rest: 'بقیه سؤال شما',
    unverified: x => `در حال حاضر نمی‌توانم ${x} را تأیید کنم؛ همکاران ما می‌توانند در این مورد کمکتان کنند.`,
    conflict: x => `اطلاعاتی که درباره ${x} دارم با هم همخوانی ندارد، بنابراین همکاران ما باید آن را تأیید کنند.`,
    absent: x => `درباره ${x} اطلاعاتی ندارم.` },
  ar: { and: ' و', rest: 'بقية سؤالك',
    unverified: x => `لا يمكنني تأكيد ${x} حاليًا؛ يمكن لفريقنا مساعدتك في ذلك.`,
    conflict: x => `المعلومات المتوفرة لدي حول ${x} غير متسقة، لذا سيحتاج فريقنا إلى تأكيدها.`,
    absent: x => `لا تتوفر لدي معلومات حول ${x}.` },
};

/** A label may be published only as a name: short, no number of any kind, no protected token, plausible in the response language. */
export function labelSafe(label: string, language: Language, protectedTokens: readonly string[]): boolean {
  const t = normalizeText(label);
  return t.length >= 2 && t.length <= 80 && !/[⟦⟧\[\]{}<>]/u.test(t) && !/\d/u.test(t) && numbersIn(t, [language]).size === 0 &&
    !disclosesProtected(t, protectedTokens) && languagePlausible(t, language) && !/[.!?؟]$/u.test(t);
}

export function disclosure(kind: 'unverified' | 'conflict' | 'absent', labels: readonly string[], language: Language, protectedTokens: readonly string[]): string {
  const c = COPY[language];
  const safe = labels.filter(l => labelSafe(l, language, protectedTokens)).map(l => normalizeText(l));
  // Any unsafe label makes the whole list generic, so no need is ever silently dropped from the disclosure.
  const named = safe.length === labels.length && safe.length ? safe.reduce((a, b, i, all) => i === 0 ? b : i === all.length - 1 ? a + c.and + b : `${a}, ${b}`, '') : c.rest;
  return c[kind](named);
}

/** Does this sentence itself say that something cannot be confirmed or is not known? Used only to avoid saying it a second time, on
 * sentences the auditor already approved for that need. An unrecognized wording keeps the fixed notice. */
const statesLimitation: Record<Language, RegExp> = {
  en: /\b(?:can['’]?t|cannot|can not|(?:am|['’]m|are|['’]re) (?:not able|unable) to|couldn['’]?t) (?:\w+ )?(?:confirm|verify|say)\b|\b(?:don['’]?t|do not) (?:\w+ )?have (?:\w+ ){0,3}(?:information|details)\b/iu,
  sv: /\bkan (?:\p{L}+ ){0,3}inte (?:\p{L}+ ){0,2}(?:bekräfta|verifiera|säga)\b|\bhar (?:\p{L}+ ){0,2}(?:ingen|inte någon) (?:\p{L}+ ){0,2}(?:information|uppgift)|\bhar inga (?:\p{L}+ ){0,2}uppgifter/iu,
  de: /\bkann\b[^.!?]*\bnicht (?:\p{L}+ ){0,2}(?:bestätigen|sagen)\b|\b(?:habe|liegen)\b[^.!?]*\bkeine (?:\p{L}+ ){0,2}(?:Informationen|Angaben)\b/iu,
  es: /\bno (?:te |le )?(?:puedo|podemos) (?:confirmar|verificar|asegurar)|\bno (?:tengo|tenemos|dispongo de|disponemos de) (?:\p{L}+ ){0,2}(?:información|datos)/iu,
  fa: /نمی[\u200c ]?(?:توانم|توانیم|تونم|تونیم)[^.!؟]*(?:تأیید|تایید|تائید)|(?:تأیید|تایید|تائید)[^.!؟]*نمی[\u200c ]?(?:توانم|توانیم|کنم)|(?:اطلاعات|اطلاعاتی|اطلاعی)[^.!؟]*(?:ندارم|نداریم)/u,
  ar: /(?:لا (?:يمكنني|يمكننا|أستطيع|نستطيع)|لا يمكن) (?:تأكيد|التأكد|أن أؤكد)|(?:لا تتوفر|لا توجد|ليس)(?: لدي| لدينا)? (?:\p{L}+ )?(?:معلومات|تفاصيل)/u,
};
export const disclosesLimitation = (text: string, language: Language): boolean => statesLimitation[language].test(text.normalize('NFC'));

const configuredLabels: Record<Language, readonly [price: string, duration: string, minutes: string]> = {
  en: ['Price', 'Duration', 'min'],
  sv: ['Pris', 'Tidsåtgång', 'min'],
  de: ['Preis', 'Dauer', 'Min'],
  es: ['Precio', 'Duración', 'min'],
  fa: ['هزینه', 'مدت‌زمان', 'دقیقه'],
  ar: ['السعر', 'المدة', 'دقيقة'],
};

/** The value, unit and official service name stay host-written; only the sentence around them is prose.
 * Arabic and Persian phrasing stays neutral to the grammatical gender of the service name. */
const configuredSentences: Record<Language, Readonly<Record<'price' | 'duration', (name: string, amount: string) => string>>> = {
  en: { price: (name, amount) => `${name} costs ${amount}.`, duration: (name, amount) => `${name} takes ${amount}.` },
  sv: { price: (name, amount) => `${name} kostar ${amount}.`, duration: (name, amount) => `${name} tar ${amount}.` },
  de: { price: (name, amount) => `${name} kostet ${amount}.`, duration: (name, amount) => `${name} dauert ${amount}.` },
  es: { price: (name, amount) => `${name} cuesta ${amount}.`, duration: (name, amount) => `${name} dura ${amount}.` },
  fa: { price: (name, amount) => `هزینهٔ ${name} ${amount} است.`, duration: (name, amount) => `${name} ${amount} طول می‌کشد.` },
  ar: { price: (name, amount) => `سعر ${name} هو ${amount}.`, duration: (name, amount) => `مدة ${name} هي ${amount}.` },
};
const configuredMinutes: Record<Language, Partial<Record<Intl.LDMLPluralRule, string>> & Readonly<{ other: string }>> = {
  en: { one: 'minute', other: 'minutes' }, sv: { one: 'minut', other: 'minuter' }, de: { one: 'Minute', other: 'Minuten' },
  es: { one: 'minuto', other: 'minutos' }, fa: { other: 'دقیقه' }, ar: { few: 'دقائق', other: 'دقيقة' },
};

export function configuredFactText(row: ConfiguredRow, language: Language): string {
  const locale = language === 'ar' ? 'ar-u-nu-arab' : language;
  const value = new Intl.NumberFormat(locale, { useGrouping: false, maximumSignificantDigits: 21 }).format(row.value);
  const rtl = language === 'ar' || language === 'fa';
  const name = rtl ? `\u2068${row.serviceName}\u2069` : row.serviceName;
  if (row.attribute === 'price')
    return configuredSentences[language].price(name, rtl ? `\u2066${value} ${row.unit}\u2069` : `${value} ${row.unit}`);
  const minutes = configuredMinutes[language];
  return configuredSentences[language].duration(name, `${value} ${minutes[new Intl.PluralRules(language).select(row.value)] ?? minutes.other}`);
}

const calculationLabels: Record<Language, readonly [total: string, difference: string, remaining: string, over: string]> = {
  en: ['Total', 'Difference', 'Budget remaining', 'Over budget'],
  sv: ['Totalt', 'Skillnad', 'Kvar av budgeten', 'Över budget'],
  de: ['Gesamt', 'Differenz', 'Verbleibendes Budget', 'Über dem Budget'],
  es: ['Total', 'Diferencia', 'Presupuesto restante', 'Por encima del presupuesto'],
  fa: ['مجموع', 'اختلاف', 'بودجه باقی‌مانده', 'بیشتر از بودجه'],
  ar: ['المجموع', 'الفرق', 'المتبقي من الميزانية', 'فوق الميزانية'],
};

/** The gate has already recomputed the result. Direction is derived from its
 * sign so that the reply cannot invert the meaning of a balance. */
export function calculationText(calculation: Calculation, language: Language): string | null {
  const { operation, result, unit } = calculation;
  const currency = /^[A-Z]{3}$/u.test(unit);
  if (!currency && unit !== 'min' || result < 0 && operation !== 'budget_difference') return null;
  const [total, difference, remaining, over] = calculationLabels[language];
  const label = operation === 'budget_difference' ? result < 0 ? over : remaining : operation === 'subtract' ? difference :
    unit === 'min' ? configuredLabels[language][1] : total;
  const value = new Intl.NumberFormat(language === 'ar' ? 'ar-u-nu-arab' : language, {
    useGrouping: false, maximumSignificantDigits: 21,
  }).format(Math.abs(result));
  const amount = value + ' ' + (currency ? unit : configuredLabels[language][2]);
  return `${label}: ${currency && (language === 'ar' || language === 'fa') ? '\u2066' + amount + '\u2069' : amount}.`;
}
