/**
 * C4 receptionist conduct (2026-12-10): ONE shared conversation-conduct policy for every OdinLink reply that speaks socially, used
 * verbatim by the managed general-conversation stage and by the Knowledge Reference Engine's social segments. No channel or adapter
 * reads it; no fixed greeting templates; no language-specific phrases. Behaviour is selected per EXACT owner conversation only.
 *
 * Also here: the deterministic, language-independent repetition measure (normalized token overlap against the recent assistant turns
 * of the same conversation) and the deterministic safety gate for a Knowledge social segment, which reuses the managed stage's
 * fact-free output boundary (assessGeneralReply) and the shared booking-success guard rather than a second rule set.
 */
import { containsUnverifiedBookingSuccessClaim } from '../../reliability';
import { assessGeneralReply, type SupportedLanguage } from './managed-general';

export { RECEPTIONIST_CONDUCT, RECEPTIONIST_CONDUCT_VERSION } from './conduct-policy';

// ------------------------------------------------------------------------------------------------ rollout authority (exact owner)
/** <businessId>:<channel>:<durable conversation UUID> — the AUTHENTICATED durable conversation (odin_conversations.id), as the
 * Reference owner allowlist uses it. Channels: the three owner-canary channels only. */
const CONDUCT_SCOPE = /^([1-9]\d{0,9}):(whatsapp|telegram|messenger):([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
export const RECEPTIONIST_CONDUCT_ENV = 'ODINLINK_RECEPTIONIST_CONDUCT_OWNER_CONVERSATIONS';
export type ConductScope = Readonly<{ businessId: number; channel: string; conversationId: string }>;

/** C2 revision 2 (number-free restatement, protocol extension q1): the same exact owner-conversation authority, declared separately so
 * either correction can be rolled back on its own. */
export const NUMBER_FREE_RESTATEMENT_ENV = 'ODINLINK_NUMBER_FREE_RESTATEMENT_OWNER_CONVERSATIONS';
/** The exact owner conversations with C4 enabled. Empty (C4 OFF everywhere) when unset, or when ANY entry is malformed or duplicated:
 * a damaged declaration never widens behaviour. */
export function receptionistConductScopes(env: Readonly<Record<string, string | undefined>> = process.env, name = RECEPTIONIST_CONDUCT_ENV): ReadonlySet<string> {
  const raw = (env[name] ?? '').trim();
  if (!raw) return new Set();
  const entries = raw.split(',').map(entry => entry.trim());
  if (entries.some(entry => !CONDUCT_SCOPE.test(entry)) || new Set(entries).size !== entries.length) return new Set();
  return new Set(entries);
}
export function receptionistConductSelected(scope: ConductScope, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return Number.isSafeInteger(scope.businessId) && receptionistConductScopes(env).has(`${scope.businessId}:${scope.channel}:${scope.conversationId}`);
}
export function numberFreeRestatementSelected(scope: ConductScope, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return Number.isSafeInteger(scope.businessId) &&
    receptionistConductScopes(env, NUMBER_FREE_RESTATEMENT_ENV).has(`${scope.businessId}:${scope.channel}:${scope.conversationId}`);
}

// ------------------------------------------------------------------------------------------------ repetition (language-independent)
export type RecentTurn = Readonly<{ role: string; text: string }>;
/** How many recent assistant turns a new social sentence is compared with. */
export const REPETITION_WINDOW = 2;
/** Normalized token-set overlap (Jaccard) at or above which two sentences are the same utterance. Calibrated on paraphrase-free
 * re-sends ("How can I help you today?" vs "How can I help you?" = 0.83) against distinct questions sharing function words
 * ("Which day suits you?" vs "How can I help you today?" = 0.11). */
export const REPETITION_THRESHOLD = 0.6;
const tokens = (text: string) => new Set(text.normalize('NFKC').toLowerCase().replace(/[ً-ٰٟ‌‍]/gu, '')
  .match(/[\p{L}\p{N}]+/gu) ?? []);
export const sentencesOf = (text: string) => text.split(/(?<=[.!?؟。])\s+|\n+/u).map(s => s.trim()).filter(Boolean);
export function similarity(a: string, b: string): number {
  const x = tokens(a), y = tokens(b);
  if (x.size < 2 || y.size < 2) return 0; // one-word social tokens ("Thanks!") carry no repetition evidence
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}
const recentAssistantSentences = (history: readonly RecentTurn[]) =>
  history.filter(t => t.role === 'assistant').slice(-REPETITION_WINDOW).flatMap(t => sentencesOf(t.text));
/** True when `sentence` restates a sentence of the recent assistant turns of THIS conversation (the actual context). A question that
 * asks something new — a clarification or a relevant follow-up — shares too little with earlier sentences to count, whatever its
 * punctuation; whether a differently worded offer is a repetition in meaning is the verifier's semantic judgment. */
export function repeatsRecentAssistant(sentence: string, history: readonly RecentTurn[]): boolean {
  return recentAssistantSentences(history).some(previous => similarity(sentence, previous) >= REPETITION_THRESHOLD);
}
/** General lane: removes sentences that restate a recent assistant sentence, only when other content remains (never an empty reply). */
export function withoutRepeatedSentences(reply: string, history: readonly RecentTurn[]): Readonly<{ text: string; removed: number }> {
  const all = sentencesOf(reply);
  const kept = all.filter(s => !repeatsRecentAssistant(s, history));
  return kept.length && kept.length < all.length ? { text: kept.join(' '), removed: all.length - kept.length } : { text: reply, removed: 0 };
}

/**
 * The shared conduct decision for a reply that restates a recent assistant reply (the adapter-level repetition guard, for replies the
 * conduct stage produced). Never a fixed greeting and never an empty reply: repeated sentences are removed when other content remains;
 * otherwise the reply is kept as written — it is the conduct-instructed answer in the customer's language, and a repeated clarification
 * or an answer to a repeated question is legitimate. The customer-repeated case is recorded separately for diagnosis only.
 */
export type ConductRepetitionAction = 'sentences_removed' | 'kept_customer_repeated' | 'kept_whole_reply';
export function conductRepetitionOutcome(reply: string, history: readonly RecentTurn[], latestCustomerMessage = ''):
  Readonly<{ text: string; action: ConductRepetitionAction }> {
  const trimmed = withoutRepeatedSentences(reply, history);
  if (trimmed.removed) return { text: trimmed.text, action: 'sentences_removed' };
  const customerRepeated = history.filter(t => t.role === 'user').slice(-REPETITION_WINDOW)
    .some(t => similarity(t.text, latestCustomerMessage) >= REPETITION_THRESHOLD);
  return { text: reply, action: customerRepeated ? 'kept_customer_repeated' : 'kept_whole_reply' };
}

// ------------------------------------------------------------------------------------------------ Knowledge social segment gate
export const SOCIAL_REJECTIONS = ['shape', 'position', 'unsafe_content', 'booking_claim', 'length', 'quantity', 'repetition', 'secret',
  'language', 'not_fact_free', 'context', 'repeated_offer', 'covers_obligation', 'candidate'] as const;
export type SocialRejection = typeof SOCIAL_REJECTIONS[number];
export const SOCIAL_LIMITS = Object.freeze({ chars: 240, sentences: 2 });
/** Deterministic content gate for one social segment's text (shape and position are checked by the pipeline). The same fact-free
 * boundary the managed general stage enforces: no digits, currency, prices, links, markup, internal disclosure, action/booking claims or
 * business-fact vocabulary, and the right script/language; plus the shared booking-success guard, a length bound and the context
 * repetition measure. */
export function socialSegmentRejection(text: string, language: SupportedLanguage, history: readonly RecentTurn[]): SocialRejection | null {
  const value = text.replace(/\s+/gu, ' ').trim();
  if (!value || value.length > SOCIAL_LIMITS.chars || sentencesOf(value).length > SOCIAL_LIMITS.sentences) return 'length';
  const assessed = assessGeneralReply(value, language);
  if (!assessed.ok) return (assessed as { reason: string }).reason === 'language_mismatch' ? 'language' : 'unsafe_content';
  if (containsUnverifiedBookingSuccessClaim(value)) return 'booking_claim';
  if (sentencesOf(value).some(s => repeatsRecentAssistant(s, history))) return 'repetition';
  return null;
}
