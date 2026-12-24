/**
 * "Yes, please make this change" during a pending reschedule confirmation. Naming the change is the subject of the question there, not a new
 * request, so the general confirmation check (which refuses any word for change) cannot decide it.
 *
 * Every word must belong to one of the closed groups below. A condition, a negation, a date, a time, another service or simply an unknown
 * word leaves the reply undecided and the question is asked again. The caller still owns the offer, its owner and the availability check.
 */
const words = (text: string) => new Set(text.split(/\s+/u));
const YES = words(`yes yeah yep sure ok okay ja japp absolut gerne si claro vale بله اره باشه حتما اوکی نعم اجل موافق bale baleh are bashe`);
const POLITE = words(`please thanks thank you tack garna snalla vanligen bitte danke por favor gracias لطفا ممنون مرسی متشکرم سپاس من فضلک شکرا رجاء lotfan mersi`);
/** Carrying it out. */
const DO = words(`do make go ahead proceed apply confirm gor genomfor bekrafta machen mache fuhren nehmen bestatigen haz haga hazlo realiza realice confirma confirme adelante
  انجام اعمال ثبت تایید نفذ قم اجر اجراء باجراء اکد anjam`);
/** The change itself. */
const CHANGE = words(`change move reschedule andra andring andringen flytta flytten boka om ombokning ombokningen anderung verschiebung umbuchung andern verschieben cambio cambia cambie cambiar mueve mueva
  cambiala cambialo cambiela cambielo muevela muevelo muevala muevalo pasala pasalo trasladala trasladalo reprogramala reprogramalo
  verlegen verlege verschiebe umbuchen jabeja
  تغییر جابجایی جابجا منتقل انتقال عوض تغییرش جابجاش منتقلش انتقالش عوضش التغییر التعدیل النقل انقل انقله انقلها عدله عدلها حوله حولها taghir`);
/** Points at the change that was offered. */
const DEFINITE = words(`this that the den det denna detta andringen ombokningen flytten diese dieser diesen die das den ese este esa el la همین این همان همون اون رو را ro hamin in
  هذا هذه التغییر التعدیل النقل`);
const FILLER = words(`it my appointment booking exactly with so and min bokning tid har at sie es ihn meinen termin buchung durch vor so genau mi cita reserva lo con
  نوبت نوبتم وقت وقتم رزرو رزروم کن کنید کنین بده بدید بدین بدهید دهید موعدی الموعد الحجز حجزی kon konid bedid bede`);

export function approvesProposedMove(text: string): boolean {
  if (/[?؟]/u.test(text)) return false;
  // Without its doubling mark the Arabic word for "change it" also reads "another one", so only the marked spelling counts as the change.
  const tokens = text.replace(/غي\u0651ر(?:ه|ها)?(?!\p{L})/gu, 'انقله').normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f\u064B-\u065F\u0670]/gu, '').replace(/[يى]/gu, 'ی').replace(/ك/gu, 'ک')
    .replace(/\u200c/gu, ' ').replace(/جابه جا/gu, 'جابجا').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ');
  const has = (group: Set<string>) => tokens.some(token => group.has(token));
  if (tokens.length > 12 || !tokens.every(token => [YES, POLITE, DO, CHANGE, DEFINITE, FILLER].some(group => group.has(token)))) return false;
  // "Change my appointment" alone could be a new request; without a yes it must be "make this change".
  return YES.has(tokens[0]) ? has(CHANGE) || has(DO) : has(DO) && has(CHANGE) && has(DEFINITE);
}

/**
 * "No, don't cancel it" or "no, leave it as it is" while a cancellation or a move waits for an answer.
 *
 * The whole reply must be made of the closed pieces below, so "no, cancel it", "no, at four instead" or an unknown addition stays undecided
 * and the question is asked again. Declining changes nothing; it never needs the strictness that consent does, but it must not swallow a request.
 */
const piece = (...sources: string[]) => new RegExp(`^(?:${sources.join('|')})(?= |$)`, 'u');
const NO = piece('no', 'nope', 'nah', 'nej', 'nein', 'na', 'نه', 'خیر', 'نخیر', 'لا', 'کلا');
const EN_IT = '(?: (?:it|that|this|(?:my|the|this) (?:appointment|booking)))?';
const SV_IT = '(?: (?:den|det|tiden|bokningen|min tid|min bokning))?';
const DE_IT = '(?:ihn|es|sie|das|(?:den|meinen) termin|(?:die|meine) buchung)';
const ES_IT = '(?: (?:la|mi) (?:cita|reserva))?';
const FA_IT = '(?:(?:نوبت|وقت|رزرو)(?:م| من)? (?:رو |را )?)?';
const AR_IT = '(?: (?:الموعد|موعدی|الحجز|حجزی|هذا الموعد))?';
const KEEPS = piece(
  `(?:do not|don t|dont) (?:cancel|change|move|reschedule|do)${EN_IT}`, `(?:i (?:want|would like|d like) to |i ll |i d rather )?keep${EN_IT}`, `(?:leave|let)${EN_IT}(?: be| alone)?(?: as (?:it )?is)?`,
  `(?:avboka|andra|flytta|gor)${SV_IT} inte${SV_IT}`, `(?:jag (?:vill )?)?(?:behall|behalla|behaller)${SV_IT}`, `lat${SV_IT} (?:vara(?: kvar)?|sta kvar|ligga kvar)`,
  `(?:stornieren|stornier|storniere|verschieben|verschiebe|andern|andere) (?:sie )?(?:${DE_IT} )?(?:bitte )?nicht`, `sag(?:en|e)? (?:sie )?${DE_IT} (?:bitte )?nicht ab`, 'nicht (?:stornieren|absagen|verschieben|andern)',
  `lass(?:en)? (?:sie )?${DE_IT}(?: bitte)?(?: so| bestehen| stehen)?(?: wie (?:er|es|sie) ist)?`, `(?:ich (?:mochte|will) )?${DE_IT} (?:bitte )?behalten`, `behalten (?:sie )?${DE_IT}`,
  `no (?:la |lo )?(?:canceles|cancele|cancelen|anules|anule|cambies|cambie|muevas|mueva)${ES_IT}`, `(?:dejala|dejalo|dejela|dejelo|deja|deje)${ES_IT}(?: asi| como esta)?`, `(?:mantenla|mantengala|manten|mantenga)${ES_IT}`,
  `(?:quiero |prefiero )?(?:mantenerla|conservarla|(?:mantener|conservar)${ES_IT})`,
  `${FA_IT}(?:لغو|کنسل|عوض|منتقل|جابجا|جابه جا)(?:ش| ش)?(?: رو| را)? (?:نکن|نکنید|نکنین)`, `${FA_IT}تغییر(?:ش| ش)? (?:نده|ندید|ندین|ندهید)`,
  `(?:نمی خوام|نمیخوام|نمی خواهم) ${FA_IT}(?:لغو|کنسل|عوض|منتقل|جابجا|جابه جا)(?:ش| ش)? (?:کنم|کنی|کنید|بشه|شود)`,
  `(?:بذار|بزار|بگذار|بذارید|بذارین|بزارید|بگذارید) ${FA_IT}(?:(?:همون طور|همونطور|همین طور|همینطور|همون جوری|همونجوری|همین جوری|همینجوری|سر جاش|سر جایش|که هست) ?)*(?:باشه|باشد|بمونه|بماند)`,
  `${FA_IT}(?:نگهش|نگه) (?:دار|دارید|دارین)`, `${FA_IT}(?:سر جاش |سر جایش )?(?:بمونه|بماند)`,
  `لا (?:تلغ|تلغی|تلغه|تلغها|تلغیه|تلغیها|تغیر|تغیره|تغیرها|تنقل|تنقله|تنقلها)${AR_IT}`, `(?:ابق|ابقه|ابقها|ابقیه|اترک|اترکه|اترکها)${AR_IT}(?: کما (?:هو|هی))?`,
  `(?:ارید|اود|افضل) (?:الاحتفاظ (?:به|بها|بالموعد|بموعدی|بالحجز|بحجزی)|ابقاء(?:ه|ها|${AR_IT}))`);
/** Alone these may just as well be the reason for a cancellation, so they only support a "no" or a "keep it". */
const ASIDE = piece('i(?: ve)? changed my mind', 'never ?mind', 'jag (?:har )?(?:angrade|angrat) mig', 'ich habe (?:es )?mir (?:es )?anders uberlegt', '(?:he cambiado|cambie) de (?:idea|opinion)',
  '(?:پشیمون|پشیمان|منصرف) شدم', 'بی ?خیال', 'غیرت رایی', 'please', 'thanks', 'thank you', 'tack', 'snalla', 'bitte', 'danke', 'por favor', 'gracias', 'لطفا', 'ممنون', 'مرسی', 'متشکرم', 'من فضلک', 'شکرا', 'and', 'och', 'und', 'y', 'و', 'mejor');

export function declinesPendingChange(text: string): boolean {
  if (/[?؟]/u.test(text)) return false;
  let rest = text.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f\u064B-\u065F\u0670]/gu, '').replace(/[يى]/gu, 'ی').replace(/ك/gu, 'ک')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  let declined = false;
  while (rest) {
    // "No la canceles" and "لا تلغه" open with the same word as a plain "no", so the longer piece is read first.
    const decisive = KEEPS.exec(rest) ?? NO.exec(rest), found = decisive ?? ASIDE.exec(rest);
    if (!found) return false;
    declined ||= Boolean(decisive);
    rest = rest.slice(found[0].length).trim();
  }
  return declined;
}
