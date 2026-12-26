import { clockText } from './spoken-clock';

/**
 * "11:00 sounds good! Before I commit: what does it cost?" - the words that choose the time, when a customer also asks something.
 *
 * Every word of the choosing part must belong to one of the closed groups below. A refusal, a condition, a question about the time, a second
 * time or simply an unknown word means that nothing was chosen. This only reads the words: the caller still matches them with the times this
 * conversation was offered, and a match is only kept and asked about - it is never consent and never books.
 */
const words = (text: string) => new Set(text.trim().split(/\s+/u));
const CHOICE = words(`works work good great fine perfect ideal suits suit fits fit take nice lovely better best prefer excellent like want choose chosen pick brilliant amazing perfectly
  passar passa bra perfekt utmarkt funkar fungerar tar ta valjer toppen jattebra fint hellre helst battre bast vill valt sager foredrar idealiskt idealisk
  passt passen gut super prima klingt nehme nehm nehmen wunderbar lieber besser optimal geht klappt toll wahle will mochte mocht hervorragend gewahlt bevorzuge entscheide ordnung recht sagt
  bien va viene perfecto perfecta genial estupendo prefiero quiero quedo elijo escojo mejor excelente suena encaja sirve funciona perfectas perfectos ideales geniales
  conviene convienen encajan suenan sirven funcionan perfectamente apunto gustaria cojo tomo elegiria escogeria elegido escogido
  خوبه خوب عالیه عالی مناسبه مناسب میخوام میخام خوام میخواهم خواهم بهتره بهتر انتخاب اوکیه ترجیح ایده ایدهاله برمی برمیدارم خوره میخوره راحته راحت حله
  مناسبه جید جیده ممتاز ممتازه رایع رایعه یناسبنی تناسبنی ساخذ اخذ اختار ساختار افضل ارید اود
  مثالی مثالیه اخترت خلینا کویس کویسه یناسبنا تناسبنا ملایم ملایمه حلو حلوه بدی ناخذ نختار`);
const FILLER = words(`i ll d m would be is s it that this the for me us my at o clock on time slot one please yes yeah yep ok okay sounds sound very really well so then
  with just to go let have thanks thank you hi hello pretty absolutely definitely sure think looks look seems and but great
  jag det den de denna tiden tid kl klockan mig oss ar vore skulle vara ha mycket valdigt later ja japp tack garna da sa pa blir och men hej
  ich wir das der die dem um uhr ist ware wurde mir uns fur sehr gern gerne bitte danke dann also am termin zeit hort sich an ganz und es klar hallo mich hatte aber
  las la a los el me nos mi para de hora seria muy si por favor gracias con pues entonces que esta vale claro creo hola y estaria quedaria cita parece parecen son serian estarian pero
  ساعت من برای برام را رو این اون همین همون همان است هست بله اره خیلی می با پس لطفا ممنون مرسی وقت زمان به نظرم نظر واسه واسم باشه اوکی سلام روز کاملا میکنم کنم و ولی اما
  الساعه ساعه لی لنا هذا هذه الموعد موعد الوقت نعم جدا فضلک شکرا یبدو هو هی فی علی بالنسبه اذن انا ان یکون سیکون یوم مرحبا عند تماما حسنا تمام لکن`);
/** Known only beside a word of choice: "me vienen genial" and "ich habe 11:00 gewählt" choose, "ich habe um 11:00 Termin" does not. */
const HELPER = words(`ve habe zu in har vi van vienen quedan کردم میشه بهم دارم دم میدم اله ال منه`);
/** "He" is Spanish only beside these; "he works at 11:00" is about someone else. */
const CHOSEN = words(`elegido escogido`);
const DAY = words(`monday tuesday wednesday thursday friday saturday sunday mandag tisdag onsdag torsdag fredag lordag sondag
  montag dienstag mittwoch donnerstag freitag samstag sonnabend sonntag lunes martes miercoles jueves viernes sabado domingo
  شنبه یکشنبه یک دوشنبه دو سه چهارشنبه چهار پنجشنبه پنج جمعه الاثنین الثلاثاء الاربعاء الخمیس الجمعه السبت الاحد`);
const MONTH = words(`january february march april may june july august september october november december januari februari mars maj juni juli augusti oktober
  januar februar marz mai august dezember enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre
  ژانویه فوریه مارس اوریل مه ژوین ژوییه اوت سپتامبر اکتبر نوامبر دسامبر ینایر فبرایر ابریل مایو یونیو یولیو اغسطس سبتمبر اکتوبر نوفمبر دیسمبر`);
/** Said first, these make a question of the same words ("is 11:00 good", "passt 11:00"), also without a question mark. */
const ASKS = words(`is are does do would will can could ist sind passt passen geht klappt ware wurde kann konnte wollen ar passar funkar fungerar gar kan skulle vore finns هل ایا`);
const LEAD = words(`but aber men pero ولی اما لکن and und och y و`);
const IF = words(`if unless provided wenn falls sofern solange vorausgesetzt om ifall forutsatt si siempre اگر اگه بشرطی شرطی اذا لو بشرط`);
const ONLY = words(`only nur bara endast solo solamente فقط`);
const OR = words(`or oder eller o یا او`);
const NO = words(`no nope nein nej nee خیر نه لا`);
const NOT = words(`not dont nicht inte nunca لیس نیست`);

const TIME = /(?<![\d:.])(?:[01]?\d|2[0-3])(?:[:.][0-5]\d)?(?![\d:]|\.\d)/gu;
const QUESTION_WORD = 'how|what|when|where|which|wie|was|wann|wo|welche|hur|vad|när|vilken|vilket|cuánto|cuanto|cuánta|cuanta|dónde|donde|cuándo|چقدر|چقد|چند|کجا|آیا|كم|هل|متى|أين|اين|كيف';
const BREAK = new RegExp(String.raw`\s+(?=(?:but|aber|men|pero|ولی|اما|لكن|لکن|and|und|och|y|و|${QUESTION_WORD})(?![\p{L}\p{M}\p{N}]))|\s+(?=و(?:كم|هل|متى|أين|كيف|ما)(?![\p{L}\p{M}\p{N}]))`, 'giu');

const tokensOf = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f\u064B-\u065F\u0670\u0640]/gu, '')
  .replace(/[يى]/gu, 'ی').replace(/ك/gu, 'ک').replace(/ة/gu, 'ه').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
type Clause = Readonly<{ text: string; tokens: string[]; end: string; asks: boolean }>;

function clausesOf(text: string): Clause[] {
  // A full stop or colon inside "14.15" ends nothing. A break before "but", "and" or a question word has no sign of its own.
  const marked = text.replace(BREAK, '\u0001');
  return [...marked.matchAll(/((?:[^.!?؟;؛,،:\n\u0001–—¿¡]|(?<=\d)[.:](?=\d))+)([.!?؟;؛,،:\n\u0001–—¿¡]?)/gu)]
    .map(m => ({ text: m[1].trim(), tokens: tokensOf(m[1]), end: m[2],
      // Spanish opens a question with "¿": everything up to its "?" is asked, not said.
      asks: /[?؟]/u.test(m[2]) || marked.lastIndexOf('¿', m.index) > marked.lastIndexOf('?', m.index) })).filter(clause => clause.tokens.length > 0);
}

/** The customer's own words that choose one time next to a question; null when the message does not clearly do that. */
export function timeChoiceBesideQuestion(message: string): string | null {
  const text = clockText(message.normalize('NFKC')).replace(/[۰-۹]/gu, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/gu, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const clauses = clausesOf(text);
  // "Las 11:00" and "11.00" are one time; two different full clock times leave the choice open.
  const clocks = new Set([...text.matchAll(/(?<!\d)([01]?\d|2[0-3])[:.]([0-5]\d)(?!\d)/gu)].map(m => `${Number(m[1])}:${m[2]}`));
  if (clocks.size > 1) return null;
  const known = (token: string) => CHOICE.has(token) || FILLER.has(token) || DAY.has(token) || MONTH.has(token);
  const index = clauses.findIndex((clause, i) => {
    const times = [...clause.text.matchAll(TIME)], dated = clause.tokens.some(token => MONTH.has(token));
    if (!times.length || times.length > (dated ? 2 : 1)) return false;
    if (clocks.size && !/\d[:.]\d/u.test(clause.text)) return false;
    const spoken = tokensOf(clause.text.replace(TIME, ' ')).filter(token => !(dated && /^(?:[12]?\d|3[01])$/u.test(token)));
    const chooses = spoken.some(token => CHOICE.has(token));
    if (!spoken.every(token => known(token) || chooses && HELPER.has(token) || token === 'he' && spoken.some(other => CHOSEN.has(other)))) return false;
    const first = clause.tokens.find(token => !LEAD.has(token));
    if (clause.asks || first !== undefined && ASKS.has(first)) return false;
    if (chooses) return true;
    // Only the time itself: an answer to "which time?", so it comes first and ends there.
    return clause.end !== '' && clause.end !== '\u0001' && clauses.slice(0, i).every(earlier => earlier.tokens.every(token => FILLER.has(token)));
  });
  if (index < 0) return null;
  const [chosen, next] = [clauses[index], clauses[index + 1]];
  if (next) {
    const start = next.tokens.filter((token, i) => i > 0 || !LEAD.has(token)).slice(0, 3), sameSentence = /^[,،;؛:–—\u0001]?$/u.test(chosen.end);
    if (OR.has(start[0])) return null;
    // "11:00 works, if I can bring my dog" and "11:00 works. But only if ..." depend on something; "Can I cancel if ...?" does not.
    if (start.some((token, i) => IF.has(token) && (sameSentence || i > 0 && ONLY.has(start[i - 1])))) return null;
    if (sameSentence && !next.asks && start.some(token => NOT.has(token))) return null;
  }
  if (clauses.slice(index + 1).some(later => !later.asks && later.tokens.slice(0, 3).some(token => NO.has(token)))) return null;
  return chosen.text;
}
