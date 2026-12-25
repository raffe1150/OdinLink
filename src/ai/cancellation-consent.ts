/**
 * "Yes, please go ahead and cancel it" as the answer to "Do you want to cancel your appointment ... ?".
 *
 * Every word must belong to one of the closed groups below. A condition, a negation, a day, a time, another appointment or simply an unknown
 * word leaves the reply undecided and the question is asked again. This only reads the words: the delivered question, its age, its owner, the
 * policy and the calendar are still checked by the caller before anything is cancelled.
 */
const words = (text: string) => new Set(text.trim().split(/\s+/u));
const YES = words(`yes yeah yep sure ja japp jo absolut gerne si claro بله اره نعم اجل bale baleh are`);
/** Also said just to acknowledge, so these need the action itself next to them. */
const WEAK_YES = words(`ok okay okej alright vale حتما باشه اوکی موافق حسنا تمام bashe`);
const POLITE = words(`please thanks thank you tack garna snalla vanligen bitte danke por favor gracias لطفا ممنون مرسی متشکرم سپاس من فضلک شکرا رجاء lotfan mersi merci`);
/** Carrying out what was asked. "Confirm my appointment" is stopped by the appointment word below; words that also mean "book" are left out. */
const DO = words(`do go ahead proceed gor adelante hazlo hagalo machen mache انجام انجامش تفضل تفضلی قم anjam anjamesh
  confirm bekrafta bestatigen bestatige confirmo confirma تایید تاکید اوکد`);
/** The cancellation itself, never a negated form. */
const CANCEL = words(`cancel cancellation avboka avbokar avbokningen avbokning stornieren storniere stornier stornierung absagen ab
  cancela cancele cancelar cancelen cancelacion anula anule anular لغو کنسل الغ الغی الغاء الالغاء بالالغاء الغوا laghv kansel konsel`);
/** The cancellation together with "it". */
const CANCEL_IT = words(`cancelala cancelalo cancelela cancelelo cancelarla cancelarlo anulala anulalo anulela anulelo anularla لغوش کنسلش الغه الغها الغیه الغیها الغایه بالغایه الغاءه بالغاءه laghvesh cancelesh kanselesh`);
const POINTER = words(`it that this den det denna ihn es sie das diesen la lo esta رو را اون این همین همون هذا هذه ro`);
/** Say nothing about cancelling on their own: "yes, my appointment" or "yes, I want it" may just as well mean keeping it. */
const NEEDS_CANCEL = words(`my the appointment booking want would like d to min tiden tid bokning bokningen jag vill skulle vilja kan meinen meine termin buchung ich mochte will sagen sage sag konnen
  mi cita reserva quiero quisiera deseo puede puedes
  نوبت نوبتم نوبتمو وقت وقتم وقتمو رزرو رزروم میخوام میخواهم می خوام خواهم موعدی الموعد الحجز حجزی ارید اود can you could`);
const FILLER = words(`i and so with now just then nu da och jetzt und dann ahora y ya con mal بشه بشود شه شود کن کنید کنین کنم بده بدید بدین بدهید ش و الان ب kon konid konin beshe`);
const GROUPS = [YES, WEAK_YES, POLITE, DO, CANCEL, CANCEL_IT, POINTER, NEEDS_CANCEL, FILLER];

export function approvesPendingCancellation(text: string): boolean {
  if (/[?؟]/u.test(text)) return false;
  const tokens = text.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f\u064B-\u065F\u0670]/gu, '').replace(/[يى]/gu, 'ی').replace(/ك/gu, 'ک')
    .replace(/\u0640/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ');
  if (!tokens[0] || tokens.length > 14 || !tokens.every(token => GROUPS.some(group => group.has(token)))) return false;
  const has = (group: Set<string>) => tokens.some(token => group.has(token));
  const cancels = has(CANCEL) || has(CANCEL_IT);
  if (has(NEEDS_CANCEL) && !cancels) return false;
  const first = tokens.find(token => !POLITE.has(token));
  if (first === undefined) return false;
  if (YES.has(first)) return true;
  if (WEAK_YES.has(first)) return cancels || has(DO);
  // Without a yes, "cancel my appointment" could be a request of its own; it must point at the appointment in the question.
  return has(DO) || has(CANCEL_IT) || (has(CANCEL) && has(POINTER) && !has(NEEDS_CANCEL));
}
