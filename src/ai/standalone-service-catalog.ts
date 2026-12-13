import { detectExplicitLanguageSwitch } from './channel-reliability';
import { normalizeForQuote } from './understanding/routing/contract';

// Require the entire request to name the collection. Topic words alone can
// also occur in questions about availability, eligibility or document facts.
const collectionQuestions = [
  /^(?:(?:(?:can|could|would) you (?:please )?(?:tell me |show me |list )|please (?:tell me |show me |list ))?(?:what|which) (?:services|offerings) (?:(?:do |does )?(?:you|tenantname) (?:offer|provide|have)|(?:are )?offered)|(?:(?:can|could|would) you (?:please )?(?:list|show me)|please (?:list|show me)) (?:your|the) (?:services|offerings)(?: you (?:offer|provide))?|what (?:services|offerings) are available|(?:(?:can|could|would) you (?:please )?tell me |please tell me )?what (?:(?:do you|you|does tenantname|tenantname) (?:offer|offers|provide|provides)))$/u,
  /^(?:(?:kan ni |kan du )?(?:berätta )?(?:vilka|vad för) tjänster (?:erbjuder ni|erbjuder du|ni erbjuder|du erbjuder|har ni|ni har|erbjuds)|(?:kan ni |kan du )?(?:visa|lista) (?:era|dina) tjänster)$/u,
  /^(?:(?:können sie mir sagen )?welche (?:dienstleistungen|leistungen|services) (?:bieten sie an|bietet ihr an|sie anbieten|werden angeboten|bietet tenantname an)|(?:können sie mir )?(?:ihre|die) (?:dienstleistungen|leistungen|services) (?:zeigen|auflisten))$/u,
  /^(?:(?:me puede(?:s|n)? decir |podría(?:s|n)? decirme )?(?:qué|cuáles) (?:servicios|prestaciones) (?:ofrecen|ofreces|ofrece tenantname|tienen|hay disponibles)|(?:puede(?:s|n)? |podría(?:s|n)? )?(?:mostrarme|enumerar) (?:sus|tus|los) servicios)$/u,
  /^(?:(?:لطفا )?(?:می توانید بگویید |میشه بگید )?چه (?:خدماتی|سرویس هایی) (?:ارائه می دهید|ارائه می کنید|دارید|دارین|ارائه می شود)|(?:لطفا )?فهرست خدمات(?: خود را| تان را| را)? (?:بگویید|نشان دهید))$/u,
  /^(?:(?:من فضلك )?(?:هل يمكنك إخباري )?(?:ما|ما هي) (?:الخدمات|خدمات) (?:التي )?(?:تقدمونها|تقدمها|تقدمون|تقدم|المتاحة|المقدمة)|(?:هل يمكنك )?(?:عرض|ذكر) (?:قائمة )?خدماتكم)$/u,
];
const greeting = /^(?:hi|hello|hey|hej|hallå|hallo|guten tag|hola|سلام|درود|مرحبا|أهلا|السلام عليكم)$/u;
const catalogIntroduction = /^(?:i ?(?:am|m) interested in your (?:services|offerings)|jag är intresserad av era tjänster|ich interessiere mich für ihre dienstleistungen|me interesan sus servicios|به خدمات شما علاقه دارم|أنا مهتم بخدماتكم)$/u;
const languagePreference = /^(?:please )?(?:answer|reply|respond) in \p{L}+$|^(?:vänligen )?svara på \p{L}+$|^(?:bitte )?(?:antworte|antworten sie) auf \p{L}+$|^(?:por favor )?(?:responde|responda) en \p{L}+$|^(?:لطفا )?به \p{L}+ جواب (?:بدهید|بده)$|^(?:من فضلك )?(?:أجب|رد) (?:ب|باللغة )\p{L}+$/u;

export function isStandaloneServiceCatalogQuestion(text: string, businessName: string): boolean {
  const tenantName = normalizeForQuote(businessName);
  const clauses = text.split(/[.!?؟,،;؛\n]+/u).map(clause => normalizeForQuote(clause.replace(/['’]/gu, ''))).filter(Boolean);
  if (clauses.length > 4) return false;
  if (greeting.test(clauses[0] ?? '')) clauses.shift();
  if (catalogIntroduction.test(clauses[0] ?? '')) clauses.shift();
  const first = clauses[0];
  if (first && languagePreference.test(first) && detectExplicitLanguageSwitch(first)) clauses.shift();
  const last = clauses.at(-1);
  if (last && languagePreference.test(last) && detectExplicitLanguageSwitch(last)) clauses.pop();
  if (clauses.length !== 1) return false;
  const [question] = clauses;
  const scopedQuestion = tenantName ? ` ${question} `.replace(` ${tenantName} `, ' tenantname ').trim() : question;
  return collectionQuestions.some(pattern => pattern.test(scopedQuestion));
}

const catalogGaps = {
  en: ['There are no bookable services listed right now.', 'I can’t access the current service list right now.'],
  sv: ['Det finns inga bokningsbara tjänster listade just nu.', 'Jag kan inte komma åt den aktuella tjänstelistan just nu.'],
  de: ['Derzeit sind keine buchbaren Leistungen aufgeführt.', 'Ich kann gerade nicht auf die aktuelle Liste der Leistungen zugreifen.'],
  es: ['En este momento no hay servicios disponibles para reservar en la lista.', 'Ahora mismo no puedo consultar la lista actual de servicios.'],
  fa: ['در حال حاضر هیچ خدمت قابل رزروی در فهرست نیست.', 'در حال حاضر به فهرست خدمات دسترسی ندارم.'],
  ar: ['لا توجد خدمات مدرجة للحجز حاليًا.', 'لا أستطيع الوصول إلى قائمة الخدمات الحالية الآن.'],
} as const;

export function standaloneCatalogGap(language: keyof typeof catalogGaps, available: boolean): string {
  return catalogGaps[language][available ? 0 : 1];
}
