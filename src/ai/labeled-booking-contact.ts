import { extractStandaloneArabicScriptCustomerName } from './arabic-customer-name';
import { normalizeConversationText } from './booking-intelligence';

const languages = [
  { name: /^(?:mitt namn är|jag heter)\s+/iu, phone: ['mitt nummer', 'mitt telefonnummer', 'mitt mobilnummer', 'telefonnumret'], link: 'och', verb: 'är' },
  { name: /^(?:my name is|name is)\s+/iu, phone: ['my phone number', 'my mobile number', 'my number', 'my phone'], link: 'and', verb: 'is' },
  { name: /^(?:mein name ist|ich hei(?:ß|ss)e)\s+/iu, phone: ['meine telefonnummer', 'meine handynummer', 'meine nummer'], link: 'und', verb: 'ist' },
  { name: /^(?:mi nombre es|me llamo)\s+/iu, phone: ['mi número de teléfono', 'mi número', 'mi teléfono', 'mi móvil'], link: 'y', verb: 'es' },
  { name: /^(?:(?:نام|اسم) من|نامم|اسمم)\s+/u, phone: ['شماره ام', 'شماره م', 'شمارم', 'شماره تلفنم', 'شماره تلفن من', 'شماره من', 'شماره تماس من', 'شماره تماسم', 'شماره موبایل من', 'شماره موبایلم', 'موبایلم'], link: 'و', verb: 'است' },
  { name: /^(?:(?:أنا|انا)\s+)?(?:اسمي|إسمي)\s+/u, phone: ['رقم هاتفي', 'رقم الهاتف', 'رقم جوالي', 'هاتفي', 'رقمي'], link: 'و', verb: 'هو' },
] as const;

const words = (value: string) => value.toLocaleLowerCase().split(/\s+/u);
function withinEdits(value: string, expected: string, limit: number): boolean {
  if (Math.abs(value.length - expected.length) > limit) return false;
  let previous = Array.from({ length: expected.length + 1 }, (_, index) => index);
  for (const [index, letter] of [...value].entries()) {
    const next = [index + 1];
    for (const [position, target] of [...expected].entries()) {
      next.push(Math.min(next[position] + 1, previous[position + 1] + 1, previous[position] + Number(letter !== target)));
    }
    previous = next;
  }
  return previous[expected.length] <= limit;
}

const NOT_A_NAME = /(?<!\p{L})(?:و?شماره|شمارم|تلفن|تلفنم|موبایل|موبایلم|تماس|کد|سفارش|بله|آره|اره|باشه|نه|لطفا|لطفاً|ممنون|مرسی|سلام|رزرو|نوبت|وقت|ساعت|کن|کنید|و?رقم|و?رقمي|هاتف|هاتفي|جوال|جوالي|طلب|شكرا|شكرًا|مرحبا|تمام|حسنا)(?!\p{L})/u;
/** "Sara Mohammadi 070…": the compact form that capital letters mark in Latin script. The whole message must be a short name and one phone number. */
function readCompactArabicScriptContact(raw: string): { name: string; phone: string } | null {
  const match = raw.match(/^([\p{Script=Arabic}\p{M}\s]+?)(?:\s+هستم)?\s*[،,;:]?\s*(?:و?\s*(?:شماره\s?(?:ام|م|من)|شمارم|شماره\s(?:تلفن|موبایل|تماس)(?:م|\sمن)|رقمي|رقم\s(?:هاتفي|جوالي)|هاتفي)\s*(?:هو\s*)?[:：]?\s*)?((?:\+|0)\d[\d \-()]{5,}\d)\s*(?:است|هست)?[.!]*$/u);
  if (!match || NOT_A_NAME.test(match[1])) return null;
  const name = extractStandaloneArabicScriptCustomerName(match[1].trim()), phone = match[2].replace(/[^\d+]/gu, '');
  return name && /^\+?\d{7,15}$/u.test(phone) ? { name, phone } : null;
}

/** Explicit combined fields, used only while collecting contact for a new
 * booking. The typo allowance applies to labels and separators only. */
export function readLabeledBookingContact(text: string): { name: string | null; phone: string | null } | null {
  const raw = normalizeConversationText(text);
  if (raw.length > 240) return null;
  const language = languages.find(fields => fields.name.test(raw));
  if (!language) return readCompactArabicScriptContact(raw);

  const payload = raw.replace(language.name, '');
  const numbers = [...payload.matchAll(/(?<![\p{L}\d])\+?\d[\d \-()]{6,}\d(?![\p{L}\d])/gu)];
  const first = numbers[0];
  if (!first) return null;
  const labels = payload.slice(0, first.index).replace(/[:=：]\s*$/u, '').trimEnd().split(/\s+/u);
  if (labels.at(-1)?.toLocaleLowerCase() === language.verb) labels.pop();

  // Match a complete field label immediately before the numeric value. Long
  // labels take priority over shorter alternatives with the same ending.
  const label = language.phone.map(words).sort((a, b) => b.length - a.length).find(expected => {
    const actual = labels.slice(-expected.length).map(word => word.toLocaleLowerCase());
    if (language.link === 'و' && actual[0]?.startsWith(language.link)) actual[0] = actual[0].slice(1);
    const mismatches = expected.filter((word, index) => word !== actual[index]);
    return actual.length === expected.length && mismatches.length <= 1 &&
      expected.every((word, index) => word === actual[index] || word.length >= 3 && withinEdits(actual[index], word, 1));
  });
  if (!label) return null;

  const nameParts = labels.slice(0, -label.length);
  const last = nameParts.at(-1)?.replace(/^[,;]+|[,;]+$/gu, '');
  if (last === language.link || last && nameParts.length > 1 && language.link.length >= 3 &&
      /^[a-z]+$/u.test(last) && last[0] === language.link[0] &&
      // Two edits recognize a mistyped connector only when casing also marks
      // the end of a proper name and a full phone label followed it.
      /^\p{Lu}/u.test(nameParts.at(-2)!) && withinEdits(last, language.link, 2)) nameParts.pop();
  if (language.verb === 'است' && /^(?:هست|است)$/u.test(nameParts.at(-1) ?? '')) nameParts.pop();
  const candidate = nameParts.join(' ').replace(/[.,;:!?]+$/u, '').trim();
  const name = /^[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*(?:\s+[\p{L}\p{M}]+(?:['’\-][\p{L}\p{M}]+)*){0,2}$/u.test(candidate)
    && !nameParts.some(part => part.toLocaleLowerCase() === language.link)
    && !/(?:^|\s)(?:or|eller|oder|o|یا|أو|او)(?:\s|$)/iu.test(candidate) ? candidate : null;
  const suffix = payload.slice(first.index + first[0].length).trim().replace(/[.!?؟]+$/u, '').trimEnd();
  const validSuffix = !suffix || language.verb === 'است' && /^(?:هست|است)$/u.test(suffix);
  if (numbers.length === 1 && !validSuffix) return null;
  const phone = first[0].replace(/[^\d+]/gu, '');
  return { name, phone: numbers.length === 1 && /^\+?\d{7,15}$/u.test(phone) ? phone : null };
}
