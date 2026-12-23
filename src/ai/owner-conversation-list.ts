/**
 * The one parser for exact owner-conversation settings: one to four comma-separated `<business>:<channel>:<durable conversation id>`
 * entries, matched exactly. One malformed, blank, wildcard, duplicate or surplus entry selects nobody, never the valid remainder, and
 * there is no tenant-wide mode. A single entry means what it always did. Being listed grants nothing by itself: every caller keeps its
 * own channel, owner-canary, publication and money gates.
 */
export const OWNER_CONVERSATION_LIST_MAX = 4;
export type OwnerConversationScope = Readonly<{ businessId: number; channel: string; conversationId: string }>;

const DURABLE = /^[1-9]\d{0,9}:(?:telegram|whatsapp|messenger|instagram):[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** The booking-reply pilot predates the UUID-only form and keeps its wider id alphabet. */
const OPAQUE = /^[1-9]\d{0,9}:(?:telegram|whatsapp|messenger|instagram):[A-Za-z0-9-]{1,128}$/u;

export function ownerConversationList(raw: string | undefined, id: 'uuid' | 'opaque' = 'uuid'): ReadonlySet<string> {
  const entries = String(raw ?? '').split(',').map(entry => entry.trim()), pattern = id === 'uuid' ? DURABLE : OPAQUE;
  const listed = new Set(entries);
  return entries.length <= OWNER_CONVERSATION_LIST_MAX && listed.size === entries.length && entries.every(entry => pattern.test(entry))
    ? listed : new Set();
}
export function ownerConversationListed(raw: string | undefined, scope: OwnerConversationScope, id: 'uuid' | 'opaque' = 'uuid'): boolean {
  return ownerConversationList(raw, id).has(`${scope.businessId}:${scope.channel}:${scope.conversationId}`);
}
