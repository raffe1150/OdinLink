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
