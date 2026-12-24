export function hasAppointmentReference(text: string): boolean {
  return /\b(?:appointments?|bookings?|scheduled\s+time|bokning\p{L}*|bokade\s+tid|termin\p{L}*|buchung\p{L}*|citas?|reservas?)\b|نوبت|وقت|رزرو|موعد|حجز/iu.test(text);
}

/** Documentary access directions, distinct from structured business contact details. */
export function hasDocumentaryVisitAccess(text: string): boolean {
  if (/\b(?:address|adresse|adress|direcci[oó]n|phone|email|e-mail|website|telephone|telefon|webbplats|kontaktuppgifter|teléfono|correo|webseite)\b|آدرس|تلفن|ایمیل|وب.?سایت|عنوان|هاتف|بريد|موقع\s+إلكتروني/iu.test(text)) return false;
  return /(?<![\p{L}\p{M}])(?:entrance\p{L}*|entry|elevator\p{L}*|lift|accessib\p{L}*|ingång\p{L}*|entré\p{L}*|kundentré\p{L}*|hiss\p{L}*|tillgänglig\p{L}*|eingang\p{L}*|kundeneingang\p{L}*|aufzug\p{L}*|fahrstuhl\p{L}*|barrierefrei\p{L}*|entrada\p{L}*|ascensor\p{L}*|accesib\p{L}*)(?![\p{L}\p{M}])|ورودی|آسانسور|دسترس.?پذیر|مدخل|مصعد|إمكانية\s+الوصول/iu.test(text);
}

/** Classify the policy workflow, never a policy fact or permission to act. */
export function isArrivalInformationQuestion(text: string): boolean {
  const late = /\b(?:late|lateness|tardy|delays?|delayed|försen\p{L}*|sen|sent|verspät\p{L}*|spät|tarde|retras\p{L}*)\b|دیر|تاخیر|تأخیر|تأخر|تأخير/iu.test(text);
  const arrival = /\b(?:arriv\p{L}*|come|coming|visit|kom\p{L}*|besök\p{L}*|anländ\p{L}*|ankomm\p{L}*|besuch\p{L}*|lleg\p{L}*|visita\p{L}*|cita)\b|برس|مراجعه|رسید|زيار|الوصول|أصل|موعد/iu.test(text);
  const feeOrNotice = /\b(?:fees?|free|notice|deadline|avgift\p{L}*|gratis|varsel|frist|gebühr\p{L}*|kostenlos|cargo\p{L}*|tarifa\p{L}*|aviso|antelación|plazo)\b|هزینه|رایگان|مهلت|رسوم|غرامة|إشعار|اشعار|مهلة/iu.test(text);
  // Relative arrival wording need not contain a literal "late" word. Match a
  // duration AFTER an appointment, never an actual date/time to operate on.
  const relative = /\b(?:minutes?|hours?|minuter|halvtimme|timme|timmar|minuten|stunden?)\b[^.!?؟\n]{0,25}\b(?:after|efter|nach)\b[^.!?؟\n]{0,45}(?:appointment\p{L}*|booking\p{L}*|scheduled\s+time|bokning\p{L}*|bokade\s+tid|termin\p{L}*|buchung\p{L}*)\b|\b(?:minutos?|horas?)\b[^.!?؟\n]{0,25}después\s+de[^.!?؟\n]{0,35}\b(?:cita|reserva)\b|(?:دقیقه|ساعت)[^.!?؟\n]{0,20}بعد\s+از[^.!?؟\n]{0,25}(?:نوبت|وقت|رزرو)|(?:دقيقة|دقائق|ساعة|ساعات)[^.!?؟\n]{0,20}بعد[^.!?؟\n]{0,25}(?:موعد|حجز)/iu.test(text);
  const consequence = /\b(?:automatic\p{L}*|automatisk\p{L}*|automatisch\p{L}*|automátic\p{L}*|staff|personalen|personal|employees|mitarbeiter\p{L}*|what\s+happens|vad\s+händer|was\s+(?:passiert|geschieht)|qué\s+(?:pasa|ocurre))\b|خودکار|کارکنان|چه\s+می|تلقائ|الموظف|ماذا\s+يحدث/iu.test(text);
  const recordLookup = /\b(?:check|look\s+up|status|already|bereits|prüf\p{L}*|kontrollera|redan|verifica\p{L}*|ya\s+(?:está|se))\b|استعلام|قبلاً|بالفعل|تحقق/iu.test(text);
  return !feeOrNotice && (late && arrival || !recordLookup && hasAppointmentReference(text) && consequence && (late || relative));
}

/** An existing conditional-language signal. A condition alone never authorizes an action. */
export function hasConditionalWording(text: string): boolean {
  return /\b(?:if|om|wenn|falls|si)\b|اگر|إذا|اذا/iu.test(text);
}

/** Future/passive automatic-cancellation questions describe policy, not a
 * request to execute cancellation. Recognize the speech act only; no threshold,
 * booking identity or policy answer is inferred. Past/completed status wording
 * and independent operation clauses retain their existing routing. */
export function isPassiveCancellationPolicyQuestion(text: string): boolean {
  const automatic = /automatic\p{L}*|automatisk\p{L}*|automatisch\p{L}*|automátic\p{L}*|خودکار|تلقائي/iu.test(text);
  const conditionalDelay = hasConditionalWording(text) &&
    /\b(?:late|delay\p{L}*|sen|sent|försen\p{L}*|spät|verspät\p{L}*|tarde|retras\p{L}*)\b|دیر|تأخیر|تاخیر|تأخر|تأخير/iu.test(text);
  if (!automatic && !conditionalDelay) return false;
  return [
    /\b(?:will|would)\s+(?:my|our|the|an?)\s+(?:appointment|booking|visit)[^.!?؟\n]{0,70}\b(?:be\s+)?cancel(?:led|ed)\b/iu,
    /\b(?:blir|skulle)\s+(?:(?:min|vår|en|den)\s+)?(?:tid|bokning|besök)[^.!?؟\n]{0,60}\bavbokad\p{L}*\b|\bavbokas\s+(?:min|vår|en|den)\s+(?:tid|bokning)\b/iu,
    /\b(?:wird|würde)\s+(?:mein|unser|der|ein)\s+(?:Termin|Besuch|Buchung)[^.!?؟\n]{0,60}\b(?:storniert|abgesagt)\b/iu,
    /\b(?:se\s+cancela(?:ría)?|la\s+cancelan|cancelan\s+(?:mi|la)\s+cita)\b/iu,
    /آیا[^.!?؟\n]{0,50}(?:رزرو|نوبت|وقت)[^.!?؟\n]{0,70}لغو\s+(?:می[‌\s]?شود|خواهد\s+شد)/u,
    /هل\s+(?:سيتم|يتم)\s+إلغاء\s+(?:موعدي|حجزي|الموعد|الحجز)/u,
  ].some(pattern => pattern.test(text));
}

/** "Until when can I cancel my appointment?" asks for the rule. It names a time as unknown and speaks of the customer's own (or anyone's)
 * ability; it never tells the business to act. A turn that also asks the business to cancel keeps its appointment operation. Speech-act
 * recognition only: no deadline, permission or booking identity is inferred. */
export function isCancellationLimitQuestion(text: string): boolean {
  const value = text.normalize('NFKC').replace(/[\u064b-\u065f]/gu, '').replace(/\u200c/gu, ' ');
  if (/(?:لغو|کنسل)(?:\s*(?:ش|شو|شون|شان))?\s*(?:(?:را|رو)\s+)?(?:کن(?:ید|ین|ی)?|بفرمایید)(?![\p{L}])|(?<![\p{L}])[أا]لغ(?:ه|ها|يه|يها|وا|وه|وها)?(?![\p{L}])|\bstornier(?:e|en\s+sie)\s+(?:ihn|sie|das|den|meinen)\b|\bsag(?:e|en\s+sie)?\b[^.!?\n]{0,40}\bab\b/iu.test(value)) return false;
  return [
    /(?<![\p{L}])(?:تا\s+(?:کی|چه\s+(?:زمان|ساعت|وقت|موقع|روز)ی?|چند\s+(?:دقیقه|ساعت|روز))|چه\s+(?:زمان|وقت|موقع|ساعت)ی?)(?![\p{L}])[^.!?؟\n]{0,40}(?<![\p{L}])(?:می\s?(?:توانم|تونم|توان|شود|شه)|میشه|(?:وقت|فرصت|مهلت)\s+(?:دارم|داریم|هست))(?![\p{L}])[^.!?؟\n]{0,40}(?:لغو|کنسل)(?:ش)?\s*(?:کنم|کنیم|کرد|کردن)?(?![\p{L}])/u,
    /(?<![\p{L}])(?:متى|كم\s+(?:دقيقة|ساعة|يوم))(?![\p{L}])[^.!?؟\n]{0,40}(?:يمكنني|يمكن|[أا]ستطيع|[أا]قدر|ب[إا]مكاني|يحق\s+لي|يسمح)(?![\p{L}])[^.!?؟\n]{0,30}(?:إلغاء|الغاء|الإلغاء|الالغاء)/u,
    /\b(?:wann|wie\s+(?:lange|spät|kurzfristig))\b[^.!?\n]{0,30}\b(?:kann|darf|könnte|dürfte)\s+(?:ich|man)\b[^.!?\n]{0,50}\b(?:absagen|stornieren)\b/iu,
  ].some(pattern => pattern.test(value));
}

/** "How many minutes / how early before my appointment should I arrive (be
 * there)?" asks for a documented arrival recommendation, not for a time to book.
 * Speech-act recognition only: no quantity, rule or booking identity is inferred,
 * and cancellation/rescheduling deadlines keep their own workflows. */
export function isArrivalLeadTimeQuestion(text:string):boolean {
  if(/\b(?:cancel\p{L}*|reschedul\p{L}*|avbok\p{L}*|ombok\p{L}*|stornier\p{L}*|absag\p{L}*|verschieb\p{L}*|cancela\p{L}*|reprogram\p{L}*)\b|لغو|تغییر\s+(?:وقت|نوبت)|إلغاء|الغاء|تأجيل/iu.test(text))return false;
  return /\bhow\s+(?:many\s+minutes|early)\b[^.!?\n]{0,60}\b(?:before|ahead\s+of|prior\s+to)\b[^.!?\n]{0,30}\b(?:my|the|our)?\s*(?:appointment|booking|booked\s+time|visit)\b/iu.test(text) ||
    /\bhur\s+(?:många\s+minuter|tidigt)\b[^.!?\n]{0,60}\b(?:före|innan)\b[^.!?\n]{0,30}\b(?:min|mitt|den|vår)?\s*(?:bokade\s+tid|bokning\p{L}*|tid|besök\p{L}*)\b/iu.test(text) ||
    /\bwie\s+(?:viele\s+minuten|früh)\b[^.!?\n]{0,60}\bvor\b[^.!?\n]{0,30}\b(?:meinem|dem|unserem)?\s*(?:Termin\p{L}*|Besuch\p{L}*)\b/iu.test(text) ||
    /\b(?:cu[aá]ntos\s+minutos\s+antes|con\s+cu[aá]nta\s+antelaci[oó]n)\b[^.!?\n]{0,30}\b(?:de\s+)?(?:mi|la|nuestra)?\s*(?:cita|reserva|visita)\b/iu.test(text) ||
    /چند\s+دقیقه\s+(?:قبل|زودتر|پیش)\s+(?:از\s+)?(?:وقت|نوبت|رزرو|زمان)/u.test(text) ||
    /كم\s+دقيقة\s+قبل\s+(?:موعد|الموعد|حجز|الحجز)/u.test(text);
}

/** Bounded visit-policy context, not a question/action classifier or authority
 * for any business fact. Callers still require a question and reject actions. */
export function hasVisitInformationContext(text:string):boolean {
  return isArrivalInformationQuestion(text) || isArrivalLeadTimeQuestion(text) ||
    /\b(?:first[ -](?:visit|time)|första\s+(?:besök\p{L}*|gången)|ersten?\s+(?:Besuch|Mal)|primera\s+(?:visita|vez))\b|اولین\s+(?:مراجعه|بار)|بار اول|للمرة\s+الأولى|ل[أا]ول\s+مرة|زيار\p{L}*\s+الأولى/iu.test(text) ||
    /\b(?:lost\s+(?:propert\p{L}*|items?|valuables?)|(?:leave|forget|forgot|left).{0,45}(?:items?|valuabl\p{L}*)|kvarglömd\p{L}*|glömmer.{0,30}(?:något|värde\p{L}*)|(?:Wertgegenstand|Fundsach\p{L}*).{0,35}vergess\p{L}*|olvid\p{L}*.{0,35}(?:objeto|pertenencia))\b|وسیله.{0,35}جا بگذار|نسيت.{0,35}(?:غرض|شيء|متعلقات)|(?:غرض|أغراض|ممتلكات).{0,25}(?:منسي|مفقود)/iu.test(text);
}

/** A hypothetical arrival policy does not ask whether an existing booking
 * succeeded. Callers must still reject explicit actions and real status queries. */
export function isConditionalArrivalInformationQuestion(text:string):boolean {
  return isArrivalInformationQuestion(text)&&/[?؟]/u.test(text)&&
    // Only the hypothetical automatic consequence can override an attributive
    // booking-status match. A real confirmation/lookup retains its authority.
    /automatic\p{L}*|automatisk\p{L}*|automatisch\p{L}*|automátic\p{L}*|خودکار|تلقائ/iu.test(text)&&
    /^(?:(?:okay|ok|okej|well)[,،]?\s*(?:(?:and|och)\s+)?)?(?:if|om|wenn|falls|si)\b|^\s*(?:اگر|إذا|اذا)\s/iu.test(text);
}

/** A prior indefinite/possessive noun phrase can introduce a referent in the
 * same question. This grammar supplies no source facts and never resolves a
 * bare deictic such as "it there" from document contents. */
export function hasIntroducedReferent(text: string): boolean {
  const reference = /(?<![\p{L}\p{M}])(?:it|that|them|det|den|das|eso|آن)(?![\p{L}\p{M}])/iu.exec(text);
  if (!reference) return false;
  const prefix = text.slice(0, reference.index);
  // A new clause must follow the introduced subject before an anaphor can
  // reuse it; an indefinite object cannot resolve 'that place' in its clause.
  if (!/[.,;،؛?؟]|\b(?:and|och|und)\b|(?:^|\s)و(?:\s|$)/iu.test(prefix)) {
    // An inline conditional also starts a clause: "my appointment ... if it
    // is a follow-up" retains its explicitly introduced event. This is reference
    // grammar only, not a first-visit rule or an inferred booking identity.
    // Do not let this additional boundary resolve quoted subjects or any
    // further pronoun whose antecedent has not independently been established.
    if (!/\b(?:if|when|om|när|wenn|falls|si)\s*$/iu.test(prefix) ||
        !/^(?:['’]s|\s+(?:is|är|ist|es))\s+(?:my|our|your|an?|the|min|mitt|vår|vårt|din|ditt|en|ett|mein\p{L}*|ein\p{L}*|mi|un[ao]?)\s+[\p{L}\p{M}]/iu.test(text.slice(reference.index + reference[0].length)) ||
        /"[^"]*"|“[^”]*”|«[^»]*»|‘[^’]*’|'[^']*'/u.test(prefix) ||
        /(?<![\p{L}\p{M}])(?:it|that|there|this|them|same\s+place|det|den|där|samma\s+plats|das|dort|demselben\s+ort|eso|all[ií]|mismo\s+lugar|آنجا|آن|همان\s+مکان|هناك|ذلك|نفس\s+المكان)(?![\p{L}\p{M}])/iu.test(text.slice(reference.index + reference[0].length))) return false;
  }
  if (/^\s+[\p{L}\p{M}]/u.test(text.slice(reference.index + reference[0].length)) && /^(?:that|das|eso)$/iu.test(reference[0])) return false;
  if (/\b(?:there|där|dort|all[ií])\b|آنجا/iu.test(prefix)) return false;
  if (/\b\p{Lu}\p{Ll}+\s+\p{Lu}\p{Ll}+/u.test(prefix)) return true;
  if (/^\s*اگر\s/u.test(prefix) && /[\p{Script=Arabic}]{2,}ی(?=\s)/u.test(prefix)) return true;
  return /(?<![\p{L}\p{M}])(?:something|anything|något|någonting|etwas|چیزی|یک)(?![\p{L}\p{M}])|\b(?:an?|my|our|your|en|ett|min|mitt|vår|vårt|einen?|mein\p{L}*)\s+[\p{L}\p{M}]+(?:\s+[\p{L}\p{M}]+)?/iu.test(prefix);
}

/** Classification-only projection for explicitly attached parking fees. Never
 * use this text for retrieval, extraction or verification: amounts, conditions
 * and the complete original question must remain available to those stages. */
export function withoutExplicitParkingFeeTerms(text:string):string {
 return text.replace(/\b(?:parking(?:[ -]space)?|car park)\s+fees?\b|\bfees?\s+(?:for|of)\s+(?:parking|the car park)\b|\bparkeringsavgift\p{L}*\b|\bavgift\p{L}*\s+för\s+parkering\p{L}*\b|\bparkgebühr\p{L}*\b|\bgebühr\p{L}*\s+für\s+(?:(?:das|den)\s+)?(?:parken|parkplatz|parkhaus)\b|\bcargos?\s+(?:de|por)\s+(?:aparcamiento|estacionamiento)\b|هزینه(?:ٔ|‌ی| ی|ی)?\s*پارکینگ|رسوم\s+(?:(?:ال)?موقف|(?:ال)?مواقف|ركن\s+السيارات|وقوف\s+السيارات)/giu,' ');
}
