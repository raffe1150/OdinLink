import { ownerConversationList } from './owner-conversation-list';
import { canonicalInboundSpendKey } from './knowledge-model-policy';
import type { NativeKnowledgeBindings } from '../p2/native-knowledge-binding';
import { validNativeRecipient } from '../p2/native-knowledge-binding';
import { withMetaOwnerCanarySpend } from './owner-canary-spend';
import type { KnowledgeTask } from '../p2/knowledge-lifecycle';
import type { KnowledgeScope } from '../p2/knowledge-lifecycle';

export type MetaOwnerConversation = Readonly<{
  businessId: number;
  channel: 'whatsapp' | 'instagram' | 'messenger';
  providerAccount: string;
  recipient: string;
  conversationId: string;
}>;

const META_CANARY_ENTRY =
  /^([1-9][0-9]{0,9}):(whatsapp|instagram|messenger):([1-9][0-9]{0,29}):([1-9][0-9]{0,29}):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;
function parseMetaOwnerCanaryEntry(entry: string): MetaOwnerConversation | null {
  const m = META_CANARY_ENTRY.exec(entry.trim());
  if (!m) return null;
  const [, id, rawChannel, providerAccount, recipient, conversationId] = m;
  const channel = rawChannel as MetaOwnerConversation['channel'];
  return validNativeRecipient(channel, recipient)
    ? Object.freeze({ businessId: Number(id), channel, providerAccount, recipient, conversationId }) : null;
}

// Empty configuration disables the protection. A configured but invalid list
// must never silently turn a protected owner back into ordinary paid traffic.
export function readMetaOwnerCanaries(raw = process.env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS): readonly MetaOwnerConversation[] {
  if (!raw?.trim()) return [];
  const targets = new Set<string>();
  const conversations = new Set<string>();
  return raw.split(',').map(entry => {
    const parsed = parseMetaOwnerCanaryEntry(entry);
    if (!parsed) throw new Error('meta_canary_configuration_invalid');
    const target = JSON.stringify([parsed.channel, parsed.providerAccount, parsed.recipient]);
    if (targets.has(target) || conversations.has(parsed.conversationId))
      throw new Error('meta_canary_configuration_invalid');
    targets.add(target);
    conversations.add(parsed.conversationId);
    return parsed;
  });
}

/** Sanitized configuration finding: a code, the list it concerns and the entry position. Never an identifier or credential. */
export type MetaRolloutIssue = Readonly<{ code: string; list: 'canary' | 'routing' | 'reference' | 'mixed' | 'mode'; entry?: number; channel?: string }>;
/** A Meta request or task identity. Fields not yet established (tenant before connection evidence, durable conversation before
 * intake) are omitted. */
export type MetaRolloutScope = Readonly<{ businessId?: number; channel: string; account?: string; recipient?: string; conversationId?: string }>;
/** A refused scope. Omitted fields are wildcards: a malformed declaration keeps every selector that can still be recovered. */
type MetaRolloutSelector = Readonly<{ businessId?: number; channel?: string; account?: string; recipient?: string; conversationId?: string }>;
export type MetaRolloutConfiguration = Readonly<{
  /** False when any Meta rollout entry is malformed, ambiguous, duplicated, partial or contradicts the routing/Reference modes. */
  valid: boolean;
  /** Managed-only protected owner conversations. Empty whenever the configuration is invalid. */
  targets: readonly MetaOwnerConversation[];
  issues: readonly MetaRolloutIssue[];
  /** Meta owner conversations with routing + Reference activated (valid configuration only). */
  activated: number;
  /** True for a Meta conversation named by an invalid rollout: it is refused before any paid or legacy work. */
  blocks(scope: MetaRolloutScope): boolean;
}>;

/** Once tenant resolution has been attempted, an unknown tenant cannot clear a
 * matching refusal. Unknown sender, account or conversation cannot match an
 * identifier-specific selector. */
function selectorMatches(selector: MetaRolloutSelector, scope: MetaRolloutScope): boolean {
  if (!META_CHANNELS.has(scope.channel) || selector.channel !== undefined && selector.channel !== scope.channel) return false;
  if (selector.businessId !== undefined && scope.businessId !== undefined && scope.businessId !== selector.businessId) return false;
  return (['account', 'recipient', 'conversationId'] as const).every(field =>
    selector[field] === undefined || scope[field] !== undefined && scope[field] === selector[field]);
}

const META_CHANNELS = new Set(['whatsapp', 'instagram', 'messenger']);
const ROUTING_ENTRY = /^([1-9]\d{0,9}):(telegram|whatsapp|messenger|instagram):([A-Za-z0-9_.-]{1,128})$/u;
const REFERENCE_ENTRY =
  /^([1-9]\d{0,9}):(whatsapp|telegram|instagram|messenger):([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
const META_ROLLOUT_ENV = ['ODINLINK_META_OWNER_CANARY_CONVERSATIONS', 'ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS',
  'ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS', 'ODINLINK_SEMANTIC_ROUTING_MODE', 'ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS',
  'ODINLINK_SEMANTIC_ROUTING_CONTRACT', 'ODINLINK_KNOWLEDGE_REFERENCE_ENGINE', 'ODINLINK_KNOWLEDGE_REFERENCE_TENANTS',
  'ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION', 'ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1',
  'ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2', 'ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE'] as const;
const listEntries = (raw: string | undefined) => String(raw ?? '').split(',').map(entry => entry.trim());

/** Cross-validates the three owner lists for Meta channels. Telegram entries are left to their existing parsers unchanged.
 * Pure: reads only the given environment, performs no I/O. */
export function validateMetaRolloutConfiguration(env: Readonly<Record<string, string | undefined>> = process.env): MetaRolloutConfiguration {
  const issues: MetaRolloutIssue[] = [];
  // Scopes an invalid rollout refuses: every identity named anywhere, recovered as precisely as a malformed entry allows.
  const named: MetaRolloutSelector[] = [];
  const name = (item: Readonly<{ businessId: number; channel: string; recipient?: string; conversationId?: string }>) => {
    if (item.recipient !== undefined) named.push({ businessId: item.businessId, channel: item.channel, recipient: item.recipient });
    if (item.conversationId !== undefined) named.push({ businessId: item.businessId, channel: item.channel, conversationId: item.conversationId });
  };
  const lenient = (entry: string, list: 'canary' | 'routing' | 'reference') => {
    if (!entry) return; // An empty position declares nobody.
    const parts = entry.split(':').map(part => part.trim());
    const tenant = /^[1-9]\d{0,9}$/u.test(parts[0] ?? '') ? Number(parts[0]) : undefined;
    const channel = META_CHANNELS.has(parts[1] ?? '') ? parts[1] : undefined;
    // Non-Meta routing entries cannot declare Meta protection. An invalid canary still names a protected identity.
    if (list !== 'canary' && channel === undefined && /^(telegram|web|voice)$/u.test(parts[1] ?? '')) return;
    const scope = { ...(tenant !== undefined ? { businessId: tenant } : {}), ...(channel !== undefined ? { channel } : {}) };
    const digits = (value: string | undefined) => value !== undefined && /^[0-9]{1,30}$/u.test(value) ? value : undefined;
    const uuid = parts.find(part => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(part))?.toLowerCase();
    const recipient = digits(list === 'canary' ? parts[3] : list === 'routing' ? parts[2] : undefined);
    const account = list === 'canary' ? digits(parts[2]) : undefined;
    if (recipient !== undefined) named.push({ ...scope, recipient });
    if (uuid !== undefined) named.push({ ...scope, conversationId: uuid });
    // Routing and Reference parsers drop a malformed entry, so it activates nothing; only a protected (canary) declaration
    // must keep a scope when its sender and conversation are unrecoverable: its account, else its tenant and channel, else
    // (nothing recoverable) every Meta conversation.
    if (list === 'canary' && recipient === undefined && uuid === undefined) named.push(account !== undefined ? { ...scope, account } : scope);
  };

  const canaryRaw = String(env.ODINLINK_META_OWNER_CANARY_CONVERSATIONS ?? '');
  const canaries: MetaOwnerConversation[] = [];
  if (canaryRaw.trim()) {
    if (!listEntries(canaryRaw).some(Boolean)) named.push({}); // Delimiters without identities are opaque invalid configuration.
    const targets = new Set<string>(), conversations = new Set<string>(), owners = new Set<string>();
    listEntries(canaryRaw).forEach((entry, index) => {
      const parsed = parseMetaOwnerCanaryEntry(entry);
      if (!parsed) { issues.push({ code: 'entry_malformed', list: 'canary', entry: index }); lenient(entry, 'canary'); return; }
      name(parsed);
      const target = JSON.stringify([parsed.channel, parsed.providerAccount, parsed.recipient]);
      const owner = JSON.stringify([parsed.businessId, parsed.channel, parsed.recipient]);
      if (targets.has(target) || conversations.has(parsed.conversationId))
        issues.push({ code: 'entry_duplicate', list: 'canary', entry: index, channel: parsed.channel });
      else if (owners.has(owner)) issues.push({ code: 'entry_ambiguous', list: 'canary', entry: index, channel: parsed.channel });
      targets.add(target); conversations.add(parsed.conversationId); owners.add(owner);
      canaries.push(parsed);
    });
  }

  const routing: Array<{ businessId: number; channel: string; recipient: string }> = [];
  const routingSeen = new Set<string>();
  listEntries(env.ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS).forEach((entry, index) => {
    if (!entry) return;
    const m = ROUTING_ENTRY.exec(entry);
    if (!m) { issues.push({ code: 'entry_malformed', list: 'routing', entry: index }); lenient(entry, 'routing'); return; }
    if (!META_CHANNELS.has(m[2])) return; // Telegram: unchanged existing contract.
    const item = { businessId: Number(m[1]), channel: m[2], recipient: m[3] };
    name(item);
    if (routingSeen.has(entry)) issues.push({ code: 'entry_duplicate', list: 'routing', entry: index, channel: item.channel });
    routingSeen.add(entry);
    routing.push(item);
  });

  const reference: Array<{ businessId: number; channel: string; conversationId: string }> = [];
  const referenceSeen = new Set<string>();
  listEntries(env.ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS).forEach((entry, index) => {
    if (!entry) return;
    const m = REFERENCE_ENTRY.exec(entry);
    if (!m) { issues.push({ code: 'entry_malformed', list: 'reference', entry: index }); lenient(entry, 'reference'); return; }
    if (!META_CHANNELS.has(m[2])) return;
    const item = { businessId: Number(m[1]), channel: m[2], conversationId: m[3] };
    name(item);
    if (referenceSeen.has(entry)) issues.push({ code: 'entry_duplicate', list: 'reference', entry: index, channel: item.channel });
    referenceSeen.add(entry);
    reference.push(item);
  });

  // Every activated Meta conversation needs verified routing, Reference selection and managed-only protection together.
  const canaryFor = (businessId: number, channel: string, match: (c: MetaOwnerConversation) => boolean) =>
    canaries.filter(c => c.businessId === businessId && c.channel === channel && match(c));
  // The mixed list is judged per entry, and every Meta entry needs the whole list to be well formed: a Meta conversation in a damaged or
  // unpermitted list is refused, never silently downgraded. A list naming only Telegram is left to its own parser.
  const mixedRaw = env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION;
  const mixedList = ownerConversationList(mixedRaw);
  listEntries(mixedRaw).forEach((entry, index) => {
    const mixedChannel = entry.split(':')[1]?.trim();
    if (!META_CHANNELS.has(mixedChannel)) return;
    const target = REFERENCE_ENTRY.exec(entry);
    const tenant = Number(target?.[1]);
    const uuid = target?.[3];
    const owners = canaryFor(tenant, mixedChannel, owner => owner.conversationId === uuid);
    const permitted = mixedChannel === 'whatsapp' && target && mixedList.has(entry) && owners.length === 1 &&
      env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1 === 'true' &&
      env.ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2 === 'true' && env.ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE === 'true' &&
      referenceSeen.has(entry) && routingSeen.has(`${tenant}:${mixedChannel}:${owners[0].recipient}`);
    if (!permitted) {
      issues.push({ code: 'mixed_reference_not_permitted', list: 'mixed', entry: index, channel: mixedChannel });
      lenient(entry, 'reference');
    }
  });

  routing.forEach((item, index) => {
    const owners = canaryFor(item.businessId, item.channel, c => c.recipient === item.recipient);
    if (owners.length !== 1) { issues.push({ code: 'routing_without_managed_protection', list: 'routing', entry: index, channel: item.channel }); return; }
    if (!reference.some(r => r.businessId === item.businessId && r.channel === item.channel && r.conversationId === owners[0].conversationId))
      issues.push({ code: 'routing_without_reference', list: 'routing', entry: index, channel: item.channel });
  });
  reference.forEach((item, index) => {
    const owners = canaryFor(item.businessId, item.channel, c => c.conversationId === item.conversationId);
    if (owners.length !== 1) { issues.push({ code: 'reference_without_managed_protection', list: 'reference', entry: index, channel: item.channel }); return; }
    if (!routing.some(r => r.businessId === item.businessId && r.channel === item.channel && r.recipient === owners[0].recipient))
      issues.push({ code: 'reference_without_routing', list: 'reference', entry: index, channel: item.channel });
  });

  // Activated Meta conversations require the owner routing-v4 and owner Reference modes for exactly their one tenant.
  if (routing.length || reference.length) {
    const tenants = new Set([...canaries, ...routing, ...reference].map(item => item.businessId));
    const tenant = tenants.size === 1 ? String([...tenants][0]) : null;
    if (!tenant) issues.push({ code: 'tenant_mismatch', list: 'mode' });
    if (String(env.ODINLINK_SEMANTIC_ROUTING_MODE ?? '').trim().toLowerCase() !== 'owner')
      issues.push({ code: 'routing_mode_not_owner', list: 'mode' });
    if (env.ODINLINK_SEMANTIC_ROUTING_CONTRACT !== 'routing-v4') issues.push({ code: 'routing_contract_not_v4', list: 'mode' });
    if (tenant && String(env.ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS ?? '').trim() !== tenant)
      issues.push({ code: 'routing_tenant_mismatch', list: 'mode' });
    if (env.ODINLINK_KNOWLEDGE_REFERENCE_ENGINE !== 'owner') issues.push({ code: 'reference_mode_not_owner', list: 'mode' });
    if (tenant && String(env.ODINLINK_KNOWLEDGE_REFERENCE_TENANTS ?? '').trim() !== tenant)
      issues.push({ code: 'reference_tenant_mismatch', list: 'mode' });
  }

  const valid = issues.length === 0;
  const blocked = valid ? [] : named;
  return Object.freeze({
    valid, issues: Object.freeze(issues), targets: Object.freeze(valid ? canaries : []), activated: valid ? routing.length : 0,
    blocks: (scope: MetaRolloutScope) => blocked.some(selector => selectorMatches(selector, scope)),
  });
}

let memo: { key: string; value: MetaRolloutConfiguration } | undefined;
/** Validated once per distinct configuration; reports one sanitized diagnostic (codes, list positions, counts) per change. */
export function metaRolloutConfiguration(env: Readonly<Record<string, string | undefined>> = process.env,
  report: (diagnostic: Readonly<Record<string, unknown>>) => void = d => console.warn('[MetaRolloutConfiguration]', JSON.stringify(d))): MetaRolloutConfiguration {
  const key = JSON.stringify(META_ROLLOUT_ENV.map(name => env[name] ?? null));
  if (memo?.key === key) return memo.value;
  const value = validateMetaRolloutConfiguration(env);
  memo = { key, value };
  if (!value.valid || value.targets.length) {
    try { report(Object.freeze({ valid: value.valid, protected: value.targets.length, activated: value.activated, issues: value.issues })); }
    catch { /* diagnostics are optional */ }
  }
  return value;
}

export function metaOwnerBindingMatches(target: MetaOwnerConversation, scope: KnowledgeScope, recipient: string): boolean {
  return scope.businessId === target.businessId && scope.channel === target.channel &&
    scope.providerAccount === target.providerAccount && scope.conversationId === target.conversationId &&
    recipient === target.recipient;
}

type Bound = NonNullable<Awaited<ReturnType<NativeKnowledgeBindings['resolve']>>>;

// Both callers use the durable database acceptance time. Even a legacy pilot
// tenant needs an actual accepted event, never a synthesized turn key.
export function metaOwnerSpendEvidence(input: Readonly<{
  target: MetaOwnerConversation;
  scope: KnowledgeScope;
  bound: Bound;
  eventId: string;
  eventAt: number;
  acceptedAt: number;
  expiresAt: number;
  resolve: NativeKnowledgeBindings['resolve'];
}>) {
  const { target, scope, bound, eventId, eventAt, acceptedAt, expiresAt, resolve } = input;
  const fresh = () => Date.now() >= eventAt && Date.now() - eventAt < 86400000 && Date.now() < expiresAt;
  if (!metaOwnerBindingMatches(target, scope, bound.binding.recipient) ||
      bound.binding.businessId !== scope.businessId || bound.binding.channel !== scope.channel ||
      bound.binding.account !== scope.providerAccount || bound.binding.connectionId !== bound.connection.id ||
      bound.connection.businessId !== scope.businessId || bound.connection.provider !== scope.channel ||
      bound.connection.providerAccountId !== scope.providerAccount || !/^[A-Za-z0-9_:.=+\/-]{1,512}$/u.test(eventId) ||
      ![eventAt, acceptedAt, expiresAt].every(value => Number.isSafeInteger(value) && value > 0) ||
      acceptedAt >= expiresAt || acceptedAt > Date.now() || !fresh()) return null;

  const requestKey = canonicalInboundSpendKey({
    businessId: scope.businessId, channel: scope.channel, account: scope.providerAccount, eventId, acceptedAt,
  });
  if (!requestKey) return null;
  return { businessId: scope.businessId, requestKey, current: async () => {
    if (!fresh()) return false;
    const live = await resolve(scope);
    return !!live && live.binding.mac === bound.binding.mac &&
      live.connection.id === bound.connection.id && live.connection.businessId === scope.businessId &&
      live.connection.provider === scope.channel &&
      live.connection.providerAccountId === bound.connection.providerAccountId &&
      live.connection.providerConnectionId === bound.connection.providerConnectionId &&
      live.connection.credential.accessToken === bound.connection.credential.accessToken &&
      JSON.stringify(live.connection.grantedScopes) === JSON.stringify(bound.connection.grantedScopes) &&
      live.connection.tokenExpiresAt === bound.connection.tokenExpiresAt && fresh();
  } };
}

export type MetaOwnerDecision = Readonly<{ kind: 'unrelated' } | { kind: 'owner'; target: MetaOwnerConversation } |
  { kind: 'deny'; reason: 'invalid_configuration' | 'owner_identity_mismatch' }>;
/** The one request-level financial scope decision, used at foreground intake, before owner routing and in durable recovery.
 * `owner` only when every established field (tenant, channel, provider account, signed sender, durable conversation) equals
 * exactly one protected declaration; any partial match is a protected owner on a stale or conflicting identity and is denied. */
export function authorizeMetaOwner(rollout: MetaRolloutConfiguration, identity: MetaRolloutScope): MetaOwnerDecision {
  if (!META_CHANNELS.has(identity.channel)) return { kind: 'unrelated' };
  if (rollout.blocks(identity)) return { kind: 'deny', reason: 'invalid_configuration' };
  const related = rollout.targets.filter(target => target.channel === identity.channel &&
    (identity.businessId === undefined || target.businessId === identity.businessId) &&
    (identity.recipient !== undefined && target.recipient === identity.recipient ||
      identity.conversationId !== undefined && target.conversationId === identity.conversationId ||
      // Without an established sender, a protected account cannot be proven unrelated.
      identity.recipient === undefined && target.providerAccount === identity.account));
  if (!related.length) return { kind: 'unrelated' };
  const [target] = related;
  return related.length === 1 && target.providerAccount === identity.account && target.recipient === identity.recipient &&
    (identity.businessId === undefined || target.businessId === identity.businessId) &&
    (identity.conversationId === undefined || target.conversationId === identity.conversationId)
    ? { kind: 'owner', target } : { kind: 'deny', reason: 'owner_identity_mismatch' };
}

/** Worker recovery gets the same proof from its persisted signed inbound event. */
export async function runMetaOwnerDurable<T>(
  task: KnowledgeTask, bindings: Pick<NativeKnowledgeBindings, 'resolve' | 'eventTime'>,
  run: () => Promise<T>, rollout: MetaRolloutConfiguration = metaRolloutConfiguration(), requireOwner = false,
): Promise<T | null> {
  const scope = task.scope;
  if (!META_CHANNELS.has(scope.channel)) return run();
  // Only a tenant/channel the rollout names, or a protected durable conversation under any scope, can hold a protected owner;
  // any other task keeps its existing path unchanged.
  if (rollout.valid && !rollout.targets.some(target => target.conversationId === scope.conversationId ||
      target.businessId === scope.businessId && target.channel === scope.channel)) return requireOwner ? null : run();
  // Resolve the authoritative signed sender BEFORE deciding scope: a protected owner must not escape through a stale or different
  // provider account or durable conversation. An unresolvable binding cannot be delivered and is not run.
  const bound = await bindings.resolve(scope);
  if (!bound || bound.binding.businessId !== scope.businessId || bound.binding.channel !== scope.channel ||
      bound.binding.account !== scope.providerAccount) return null;
  const decision = authorizeMetaOwner(rollout, { businessId: scope.businessId, channel: scope.channel, account: scope.providerAccount,
    recipient: bound.binding.recipient, conversationId: scope.conversationId });
  if (decision.kind === 'deny') return null;
  if (decision.kind === 'unrelated') return requireOwner ? null : run();
  const target = decision.target;
  // A protected owner's task created before publication v2 has no audited managed contract: never run it.
  if (!task.publicationV2) return null;
  const eventAt = await bindings.eventTime(task);
  if (eventAt === null) return null;
  const proof = metaOwnerSpendEvidence({ target, scope, bound, eventId: task.eventId, eventAt,
    acceptedAt: task.acceptedAt, expiresAt: task.expiresAt, resolve: scope => bindings.resolve(scope) });
  return proof && await proof.current() ? withMetaOwnerCanarySpend(proof, run) : null;
}
