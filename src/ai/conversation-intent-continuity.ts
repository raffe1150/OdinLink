import { hasIntroducedReferent } from './information-request-contract';
import { isBusinessInformationQuestion, isExplicitBusinessActionRequest } from './business-information';

/** A conjunction followed by the customer's own contact field ("my name and number")
 * continues a noun list; it never starts a separate information clause. */
const CONTACT_FIELD_CONTINUATION = /^(?:(?:my|mitt|min|mina|meine?n?|mi)\s+)?(?:(?:phone|mobile|cell|telephone|telefon|mobil|handy)[\s-]*)?(?:numbers?|no\.|nummer\w*|numret|nr\.?|número|numero|e-?mail\w*|e-?post\w*|mejl\w*|phone|mobile|telefon|mobil|handy|teléfono|telefono|celular|correo)(?![\p{L}\p{N}])|^(?:شماره|تلفن|موبایل|ایمیل|رقم|هاتف|جوال|بريد)/iu;

/** Exact clause cuts used by the shared routing guard. A cut does not
 * determine how many semantic requests or conditions the text contains. */
export function informationClauseBoundaries(text: string) {
  return text.matchAll(/(?<=[.!?؟؛;])\s+|\n+|\s+(?:and|och|und|y|و)\s+/giu);
}

/** Only separate independently understood literal clauses. Never synthesize an
 * action, infer its target from the question, or execute multiple action clauses. */
export function splitMixedBusinessRequest(text: string, isAction = isExplicitBusinessActionRequest): { action: string; information: string } | null {
  const clauses: Array<{ text: string; start: number; before: number }> = [];
  let start = 0, before = 0;
  for (const boundary of informationClauseBoundaries(text)) {
    if (/^\s+\S+\s+$/u.test(boundary[0]) && CONTACT_FIELD_CONTINUATION.test(text.slice(boundary.index + boundary[0].length))) continue;
    clauses.push({ text: text.slice(start, boundary.index).trim(), start, before });
    before = boundary.index;
    start = boundary.index + boundary[0].length;
  }
  clauses.push({ text: text.slice(start).trim(), start, before });
  if (clauses.length < 2 || clauses.length > 6) return null;
  const actions = clauses.map((s,i) => isAction(s.text) ? i : -1).filter(i => i >= 0);
  const information = clauses.map((s,i) => !isAction(s.text) && isBusinessInformationQuestion(s.text) ? i : -1).filter(i => i >= 0);
  if (actions.length !== 1 || !information.length) return null;
  const actionIndex = actions[0];
  // Slice original spans, rather than rejoining clauses: "between Tuesday and
  // Friday" and catalog labels containing conjunctions must stay byte-for-byte.
  if (actionIndex < information[0]) return {
    action: text.slice(0, clauses[information[0]].before).trim(),
    information: text.slice(clauses[information[0]].start).trim(),
  };
  if (actionIndex > information.at(-1)!) return {
    action: text.slice(clauses[actionIndex].start).trim(),
    information: text.slice(0, clauses[actionIndex].before).trim(),
  };
  return null;
}

function hasArabicObjectReference(text: string): boolean {
  return /(?<![\p{L}\p{M}])(?:[وف])?(?:إحضار|احضار|تقديم|إبراز|ابراز)(?:ها|ه)(?![\p{L}\p{M}])/u.test(text.replace(/[\u064b-\u065f\u0670]/gu, ''));
}

/** Reference recognition is not reference resolution and never supplies facts. */
export function hasConversationReference(text: string): boolean {
  // Arabic object suffixes can carry the reference without a standalone pronoun.
  if (hasArabicObjectReference(text)) return true;
  // In Swedish arrival-policy questions, dummy "det" introduces the explicit
  // action after "att". Ignore only that pronoun in the reference probe.
  const probe = text.replace(/(^|[.!?؟]\s*|(?:,|\boch)\s+)(är\s+)det(?=\s+(?:ett\s+(?:krav|måste)|en\s+rekommendation|nödvändigt|obligatoriskt|rekommenderat)\s+att\s+(?![^.!?؟]*\b(?:dit|hit)\b)(?:komma|anlända|vara\s+på\s+plats|infinna\s+sig)(?![\p{L}\p{M}]))/giu, '$1$2');
  return /(?<![\p{L}\p{M}])(?:it|that|there|this|them|same\s+place|det|den|där|samma\s+plats|das|dort|demselben\s+ort|eso|all[ií]|mismo\s+lugar|آنجا|آن|همان\s+مکان|هناك|ذلك|نفس\s+المكان)(?![\p{L}\p{M}])/iu.test(probe);
}

/** Ignore a Persian pronoun only within a receive-and-follow conditional
 * naming the instruction. This probe never rewrites the customer request. */
export function maskPersianInlineInstructionReference(text: string): string {
  return text.replace(/(^|[،,:?؟]\s*)(اگر\s+(?:دستور(?:العمل)?|راهنمایی)(?:[‌ ]های)?\s+(?:آماده[‌ ]سازی|ایمنی|بهداشتی)\s+(?:را\s+)?(?:دریافت\s+کرده[‌ ](?:ام|ایم)|گرفته[‌ ](?:ام|ایم))\s+(?:[،,]\s*)?باید\s+)آن(?=\s+را\s+رعایت\s+کن(?:م|یم)\s*[?؟])/gu, '$1$2');
}

/** A coordinated distance predicate refers to the location named in the same
 * sentence. Recognize grammar only: never infer an address or a source fact.
 * Demonstratives, multiple questions and unrelated follow-ups stay unresolved. */
export function hasExternalConversationReference(text: string): boolean {
  // A demonstrative naming the current medium and a reporting complementizer
  // do not refer to a missing earlier turn. This is a grammar-only probe: keep
  // the full original question, including any reported premise, in every model
  // and verification request. Other pronouns still require their antecedent.
  // A single explicitly named appointment operation in an inline conditional
  // supplies its own event antecedent. Mask only its demonstrative in this
  // reference probe; the original question is never rewritten or resolved to
  // an appointment identity. Alternatives and external references stay closed.
  const inlineCapability = maskPersianInlineInstructionReference(text).replace(/^(\s*(?:wenn|falls)\s+ich\s+(?:meinen|einen|den)\s+Termin\s+(?:(?!(?:und|oder|das|dort|sein|ihr|absagen|stornieren|verschieben)\b)\p{L}+\s+){0,3}(?:absagen|stornieren|verschieben)\s+(?:muss|müsste),\s*(?:kann|könnte|darf)\s+ich)\s+das(?=\s+[^?؟.!;\n]{1,65}[?؟])/iu, '$1');
  const referenceText = inlineCapability
    .replace(/\b(?:this|that)\s+(?:chat|conversation)\b/giu, 'the chat')
    .replace(/\b((?:I|we)\s+(?:heard|read|understand)|(?:you|they)\s+said)\s+that\b/giu, '$1')
    .replace(/\band\s+that(?=\s+(?:I|we|you|they)\b)/giu, 'and');
  if (referenceText !== text) return hasExternalConversationReference(referenceText);
  if (hasIntroducedReferent(text) && !/\b(?:there|där|dort|all[ií]|same\s+place)\b|آنجا/iu.test(text)) return false;
  const clauses = text.split(/\s+(?:and|och|und)\s+/iu);
  if (clauses.length === 2 && !hasConversationReference(clauses[0]) &&
      /^(?:where\s+is|var\s+(?:ligger|finns)|wo\s+(?:ist|befindet))/iu.test(clauses[0]) &&
      /\b(?:garage|car\s*park|parkeringsgarage|parkhaus|tiefgarage)\b/iu.test(clauses[0]) &&
      !/[?؟]/u.test(clauses[0]) &&
      /^(?:how\s+far\s+is\s+it\s+from|hur\s+långt\s+är\s+det\s+från|wie\s+weit\s+ist\s+es\s+von)\s+(?:the\s+|your\s+|our\s+|der\s+|dem\s+)?(?:studio|studion|praxis|salon)\s*[?؟]?$/iu.test(clauses[1])) return false;
  return hasConversationReference(text.replace(/\b(?:is|are)\s+there\b/giu, '').replace(/\bfinns\s+det\b/giu, ''));
}

export function continuesReferenceClarification(text: string): boolean {
  return !isBusinessInformationQuestion(text) || hasExternalConversationReference(text) ||
    /^(?:i\s+mean|jag\s+menar|ich\s+meine|me\s+refiero|منظورم|أقصد)\b/iu.test(text.trim());
}

/** No factual or booking claims: these are requests for a missing referent. The
 * second attempt gives a concrete instruction instead of repeating the question. */
export function referenceClarificationReply(language: string, repeated = false, question = ''): string {
  if (language === 'sv' && /\bdet\s+(?:första|andra|tredje|fjärde|sista)\b/iu.test(question))
    return repeated ? 'Ange vilken av frågorna du menar, så hjälper jag dig.' : 'Vad syftar du på? Vilken av frågorna menar du?';
  if (language === 'ar' && hasArabicObjectReference(question))
    return repeated ? 'يرجى ذكر الشيء الذي تقصد إحضاره أو تقديمه.' : 'ما المقصود تحديدًا؟ ما الشيء الذي تسأل عنه؟';
  const copy: Record<string, [string, string]> = {
    en: ['What are you referring to, and which place do you mean?', 'Please name what you mean and the specific place so I can help.'],
    sv: ['Vad syftar du på, och vilken plats menar du?', 'Ange det du syftar på och den specifika platsen, så att jag kan besvara frågan.'],
    de: ['Worauf beziehen Sie sich, und welchen Ort meinen Sie?', 'Bitte nennen Sie den konkreten Gegenstand und Ort Ihrer Frage, damit ich sie beantworten kann.'],
    es: ['¿A qué te refieres y de qué lugar hablas?', 'Indica concretamente a qué te refieres y el lugar para que pueda responder.'],
    fa: ['منظورتان چه چیزی و کدام مکان است؟ لطفاً مشخص کنید تا بتوانم پاسخ بدهم.', 'لطفاً موضوع و مکان مورد نظرتان را به‌طور مشخص نام ببرید تا بتوانم پاسخ بدهم.'],
    ar: ['ما المقصود، وأي مكان تعني؟ يرجى تحديدهما حتى أتمكن من الإجابة عن سؤالك.', 'يرجى ذكر الموضوع والمكان المقصودين تحديدًا حتى أتمكن من الإجابة.'],
  };
  return (copy[language] || copy.en)[repeated ? 1 : 0];
}

/** Context is quoted conversation text. Require whole, plain phrases from the last reply and never publish model-written prose. */
export function semanticClarificationReply(language: string, previousReply: string, candidates?: readonly string[]): string {
  const subject = /^[\p{L}\p{M}][\p{L}\p{M} ‌’'-]{1,59}$/u;
  const boundedReply = previousReply.slice(0, 1200);
  const words = (value: string) => value.toLocaleLowerCase().split(/[^\p{L}\p{M}‌’'-]+/u).filter(Boolean).join(' ');
  const quoted = candidates?.map(value => value.trim());
  const a = quoted?.[0], b = quoted?.[1];
  const script = language === 'ar' || language === 'fa' ? /\p{Script=Arabic}/u : /\p{Script=Latin}/u;
  const contains = (label: string, source: string) => {
    const haystack = ` ${words(source)} `, phrase = words(label);
    // Arabic attaches the coordinating conjunction to the following noun.
    return haystack.includes(` ${phrase} `) || language === 'ar' && haystack.includes(` و${phrase} `);
  };
  const contextual = a && b && [a, b].every(label => subject.test(label) && script.test(label) && contains(label, boundedReply) &&
    label.split(/ +/u).length <= 7) && !contains(a, b) && !contains(b, a);
  const copy: Record<string, [string, (a: string, b: string) => string]> = {
    en: ['Could you tell me what you’re referring to?', (a, b) => `Do you mean “${a}” or “${b}”?`],
    sv: ['Vad syftar du på?', (a, b) => `Menar du ”${a}” eller ”${b}”?`],
    de: ['Worauf beziehen Sie sich genau?', (a, b) => `Meinen Sie „${a}“ oder „${b}“?`],
    es: ['¿A qué te refieres exactamente?', (a, b) => `¿Te refieres a «${a}» o a «${b}»?`],
    fa: ['منظورتان دقیقاً چیست؟', (a, b) => `منظورتان «${a}» است یا «${b}»؟`],
    ar: ['ما الذي تقصده بالتحديد؟', (a, b) => `هل تقصد «${a}» أم «${b}»؟`],
  };
  const [generic, question] = copy[language] || copy.en;
  return contextual ? question(a, b) : generic;
}

export function mixedActionClarificationReply(language: string): string {
  const copy: Record<string, string> = {
    en: 'Which service or appointment would you like help with?',
    sv: 'Vilken tjänst eller bokning vill du ha hjälp med?',
    de: 'Bei welcher Leistung oder welchem Termin möchten Sie Hilfe?',
    es: 'Para realizar lo que pides, ¿a qué servicio o cita te refieres?',
    fa: 'برای انجام درخواستتان، منظورتان کدام خدمت یا نوبت است؟',
    ar: 'لتنفيذ طلبك، أي خدمة أو موعد تقصد؟',
  };
  return copy[language] || copy.en;
}

/** Literal preparation only. Semantic reference resolution and mutation
 * authorization remain in their existing engines; this is not a TurnDecision. */
export type LiteralTurnPreparation = Readonly<{
  kind: 'single' | 'mixed';
  clauses: readonly Readonly<{ kind: 'action' | 'information' | 'unclassified'; text: string }>[];
  executionOrder: readonly number[];
}>;

export function prepareLiteralTurn(text: string, isAction = isExplicitBusinessActionRequest): LiteralTurnPreparation {
  const mixed = splitMixedBusinessRequest(text, isAction);
  if (!mixed) return Object.freeze({ kind: 'single', clauses: Object.freeze([
    Object.freeze({ kind: 'unclassified' as const, text }),
  ]), executionOrder: Object.freeze([0]) });
  const actionFirst = text.startsWith(mixed.action);
  const action = Object.freeze({ kind: 'action' as const, text: mixed.action });
  const information = Object.freeze({ kind: 'information' as const, text: mixed.information });
  return Object.freeze({ kind: 'mixed',
    clauses: Object.freeze(actionFirst ? [action, information] : [information, action]),
    executionOrder: Object.freeze(actionFirst ? [0, 1] : [1, 0]),
  });
}

export type SharedTurnExecutionResult =
  | Readonly<{ kind: 'handled'; preparation: LiteralTurnPreparation }>
  | Readonly<{ kind: 'information_prepared'; preparation: LiteralTurnPreparation; question: string }>
  | Readonly<{ kind: 'continue_conversation'; preparation: LiteralTurnPreparation }>;
