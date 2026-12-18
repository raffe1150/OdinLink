/**
 * EXPERIMENTAL (S1) — fixed disclosure copy. Every unresolved material need is named explicitly. The need's name is the AUDITOR's short
 * label, published only if it passes labelSafe() (no numbers, no secrets, plausible language, short); otherwise a generic phrase is used.
 * NEEDS NATIVE REVIEW for all six languages before any customer use.
 */
import type { ConfiguredRow } from './types';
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

const configuredLabels: Record<Language, readonly [price: string, duration: string, minutes: string]> = {
  en: ['Price', 'Duration', 'min'],
  sv: ['Pris', 'Tidsåtgång', 'min'],
  de: ['Preis', 'Dauer', 'Min'],
  es: ['Precio', 'Duración', 'min'],
  fa: ['هزینه', 'مدت‌زمان', 'دقیقه'],
  ar: ['السعر', 'المدة', 'دقيقة'],
};

export function configuredFactText(row: ConfiguredRow, language: Language): string {
  const [price, duration, minutes] = configuredLabels[language];
  const locale = language === 'ar' ? 'ar-u-nu-arab' : language;
  const value = new Intl.NumberFormat(locale, { useGrouping: false, maximumSignificantDigits: 21 }).format(row.value);
  const label = row.attribute === 'price' ? price : duration;
  const unit = row.attribute === 'price' ? row.unit : minutes;
  const rtl = language === 'ar' || language === 'fa';
  const name = rtl ? `\u2068${row.serviceName}\u2069` : row.serviceName;
  const amount = rtl && row.attribute === 'price' ? `\u2066${value} ${unit}\u2069` : `${value} ${unit}`;
  return `${name} — ${label}: ${amount}.`;
}
