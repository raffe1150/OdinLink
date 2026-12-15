import { CORRECTNESS_FIRST } from '../p2/correctness-first';
import { assertMetaCanaryDispatchCurrent, assertMetaCanarySpendKey, failMetaCanaryPaidStage, metaOwnerCanarySpendActive } from './owner-canary-spend';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { knowledgeSchemaOptionsFromWire, knowledgeStructuredOutput } from './knowledge-answer-protocol';
import { isSourceExhaustiveProtocol, SOURCE_EXHAUSTIVE_V2_PROTOCOL } from './source-exhaustive-coverage';
import type { UnifiedAiGenerationRequest } from './providers/provider';
import { managedKnowledgeDefault } from './model-routing';
import { ACCURACY_FIRST_POLICY, CORRECTNESS_STAGE_TIMING, type DurableStageTiming, durableStageCapMs, knowledgeStageCapMs } from './knowledge-timing-policy';
import { durableTiming, timeDurableWork } from '../p2/durable-knowledge-trace';

export const KNOWLEDGE_SOL_PROFILE = 'sol-low-v1' as const;
/** Extraction-only canary: Sol for extraction and one budget-owned re_extraction;
 * verification stays on the default (Luna) source-exhaustive verifier. */
export const KNOWLEDGE_SOL_EXTRACTION_PROFILE = 'sol-extraction-v1' as const;
/** Production-wide managed Knowledge profile, selected by central model routing
 * (no tenant model allowlist). Stage set, verifier protocol and owner are
 * captured pre-turn; supports the source-exhaustive verifier. */
export const KNOWLEDGE_SOL_PRODUCTION_PROFILE = 'sol-knowledge-v2' as const;
type SolProfile = typeof KNOWLEDGE_SOL_PROFILE | typeof KNOWLEDGE_SOL_EXTRACTION_PROFILE | typeof KNOWLEDGE_SOL_PRODUCTION_PROFILE;
export const KNOWLEDGE_SOL_RATES = Object.freeze({
  version: 'openai-sol-standard-30m-2026-10-28', input: 2, cacheRead: .1, cacheWrite: 2.5, output: 10,
});
type Stage = 'extraction' | 're_extraction' | 'verification';
export type KnowledgeSolStage = Stage;
export type KnowledgeModelBinding = Readonly<{ businessId: number; turnId: string; requestKey: string }>;
export type KnowledgeCostQuote = KnowledgeModelBinding & Readonly<{
  stage: Stage; model: 'gpt-6.1-sol'; requestSha256: string; reservationKey: string;
  inputTokenProxy: number; outputTokenLimit: 8192; maximumNanoUsd: number; ratesVersion: string;
  providerProjectId?: string;
  ownerId: string; approvalReference: string; maximumRequestNanoUsd: number; maximumTurnNanoUsd: number;
}>;
export type KnowledgeUsage = Readonly<{
  model: 'gpt-6.1-sol'; ownerId: string; ratesVersion: string; requestSha256: string;
  inputTokens: number; outputTokens: number; reasoningTokens: number;
  cachedTokens: number; cacheWriteTokens: number; estimatedNanoUsd: number;
  /** Authentic provider receipt identity; required by the durable owner. */
  providerResponseId?: string; providerProjectId?: string;
}>;
/** REQUIRED external trust boundary, not an implementation of durable accounting.
 * reserve must atomically enforce approved aggregate/operator/tenant/turn limits
 * and unique reservationKey across workers. Null means no hold/no admission.
 * A thrown/uncertain reserve must retain any possible hold on the owner's side.
 * settle must be atomic/idempotent; retainUnknown must NEVER release a hold.
 * No production implementation or financial approval is installed by default.
 */
export interface KnowledgeBudgetOwner {
  readonly id: string;
  readonly approvalReference: string;
  readonly accounting: 'atomic-durable';
  readonly ratesVersion: string;
  /** Approved centrally owned provider project; never a per-customer API key. */
  readonly providerProjectId?: string;
  readonly businessIds: readonly number[];
  readonly maximumRequestNanoUsd: number;
  readonly maximumTurnNanoUsd: number;
  reserve(quote: KnowledgeCostQuote, signal: AbortSignal): Promise<Readonly<{ id: string; reservationKey: string; maximumNanoUsd: number }> | null>;
  settle(id: string, quote: KnowledgeCostQuote, usage: KnowledgeUsage): Promise<void>;
  retainUnknown(quote: KnowledgeCostQuote, reservationId: string | null): Promise<void>;
  /** Optional: the SAME durable authority for the Tier B natural stages (reserve/settle/unknown only). */
  naturalTransition?(command: 'reserve' | 'settle' | 'unknown', payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}
type Owner = Readonly<KnowledgeBudgetOwner>;
let installedOwner: Owner | undefined;
function check(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(`knowledge_sol_${code}`); }
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function withinSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('knowledge_sol_cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** Backend bootstrap only. No HTTP/customer/model caller; no owner is installed
 * in server.ts. A type/approval label is not proof of an owner's durability.
 * Installing a real owner requires separate operational review and limits.
 */
/** Aggregate per-message spending invariant (Sol Understanding V2).
 * The deployed authority enforces the per-turn ceiling on the counter bucket ('turn', business, requestKey) with
 * least(operator turn cap, PLAN turn cap, quote limit), atomically, and unique(account, business, request_key, stage).
 * While routing is accounted, EVERY paid phase of one inbound message — Sol understanding, the Reference Engine, the foreground or
 * durable legacy engine, Tier B — reserves under ONE canonical, authenticated inbound identity (inboundMessageSpendKey). The database
 * then sums them in a single bucket under the effective (plan-aware) ceiling, and stage uniqueness makes Reference and legacy
 * mutually exclusive for the message (the second reservation of a stage is refused before dispatch). No application carve-out from
 * the operator ceiling is involved. routingRequestCapNanoUsd is only the per-request routing bound (the SQL row denies above it). */
let routingRequestCapNanoUsd = 0;
export function configureRoutingTurnAllowance(nanoUsd: number): void {
  check(integer(nanoUsd), 'routing_allowance');
  routingRequestCapNanoUsd = nanoUsd;
}
export function routingTurnAllowance(): number { return routingRequestCapNanoUsd; }
/** Which messages' paid phases use the canonical inbound message identity. Bound ONLY to immutable facts — the DATABASE fact (the routing
 * money stage attestation), the legacy pilot tenant, the one-time all-tenant cutover instant and each message's own durable acceptance time
 * — NEVER to a routing mode, the Reference flag or a tenant's (mutable) activation or entitlement. So an admitted or partially processed
 * message keeps the same bucket when feature flags or tenant authorization change, across restarts, duplicate deliveries and durable
 * recovery. null = baseline keys everywhere (OFF deployment, no attestation).
 *  - legacyTenant: the single pilot tenant of the owner pilot; canonical for every one of its messages (unchanged pilot rule).
 *  - allTenantsFromMs: one-time cutover. Every tenant's message whose DURABLE acceptance time (intake identity / task.acceptedAt, the same
 *    database row for foreground and recovery) is at or after this instant is canonical. A message accepted before it, or with no durable
 *    acceptance time, keeps its baseline keys forever — so a task admitted before the cutover can never acquire a second bucket. */
export type CanonicalSpendPolicy = Readonly<{ legacyTenant: number | null; allTenantsFromMs: number | null }>;
let canonicalSpend: CanonicalSpendPolicy | null = null;
export function configureCanonicalMessageSpend(policy: number | null | CanonicalSpendPolicy): void {
  const p: CanonicalSpendPolicy | null = policy === null ? null : typeof policy === 'number' ? { legacyTenant: policy, allTenantsFromMs: null } : policy;
  check(p === null || ((p.legacyTenant === null || (integer(p.legacyTenant) && p.legacyTenant > 0)) &&
    (p.allTenantsFromMs === null || (integer(p.allTenantsFromMs) && p.allTenantsFromMs > 0))), 'canonical_spend_tenant');
  canonicalSpend = p && (p.legacyTenant !== null || p.allTenantsFromMs !== null) ? Object.freeze({ ...p }) : null;
}
/** The configured canonical spend policy (status and tests). */
export function canonicalMessageSpendPolicy(): CanonicalSpendPolicy | null { return canonicalSpend; }
/** True when this message's paid phases must use the canonical inbound message identity. acceptedAtMs is the message's durable acceptance
 * time (database clock, identical for the foreground turn and every recovery of its task); omitted/unknown → only the legacy pilot rule. */
export function canonicalMessageSpendActive(businessId: number, acceptedAtMs?: number | null): boolean {
  const p = canonicalSpend;
  if (!p || !Number.isSafeInteger(businessId) || businessId <= 0) return false;
  if (p.legacyTenant !== null && businessId === p.legacyTenant) return true;
  return p.allTenantsFromMs !== null && typeof acceptedAtMs === 'number' && Number.isFinite(acceptedAtMs) && acceptedAtMs >= p.allTenantsFromMs;
}
/** True when SOME message of this tenant could be canonical now (eligibility pre-check only; never selects a key). */
export function canonicalMessageSpendPossible(businessId: number, nowMs: number = Date.now()): boolean {
  return canonicalMessageSpendActive(businessId, nowMs);
}
/** requestKey of one paid Knowledge phase: the canonical inbound identity when the message is canonical (see above) and the authenticated
 * event is known, otherwise the caller's baseline key (unchanged). Pure: the same message always maps to the same key under the same facts. */
export function knowledgeMessageRequestKey(i: Readonly<{ businessId: number;
  spend: Readonly<{ channel: string; account: string; eventId: string; acceptedAt?: number | null }> | null; baselineKey: string }>): string {
  return Number.isSafeInteger(i.businessId) && i.spend && canonicalMessageSpendActive(i.businessId, i.spend.acceptedAt)
    ? inboundMessageSpendKey({ businessId: i.businessId, channel: i.spend.channel, account: i.spend.account, eventId: i.spend.eventId }) : i.baselineKey;
}
/** The canonical inbound key of an authenticated message, or undefined when the message is not canonical (its paid phases would use
 * baseline keys, so no stage may be accounted in the shared per-message bucket — e.g. routing refuses before any hold). */
export function canonicalInboundSpendKey(i: Readonly<{ businessId: number; channel: string; account: string; eventId: string; acceptedAt?: number | null }>): string | undefined {
  if (!canonicalMessageSpendActive(i.businessId, i.acceptedAt)) return undefined;
  try { return inboundMessageSpendKey(i); } catch { return undefined; }
}
/** ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM: one exact UTC instant `YYYY-MM-DDTHH:MM:SSZ`. Anything else (absent, malformed, invalid
 * date) → null (no all-tenant cutover: only the legacy pilot rule applies, so no other tenant can be accounted in a shared bucket). */
export function canonicalSpendCutoverMs(value: string | undefined): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isSafeInteger(ms) && ms > 0 && new Date(ms).toISOString().replace('.000Z', 'Z') === value ? ms : null;
}
/** Canonical spend identity of one authenticated inbound provider event (deterministic across duplicates, recovery and restarts). */
export function inboundMessageSpendKey(i: Readonly<{ businessId: number; channel: string; account: string; eventId: string }>): string {
  check(Number.isSafeInteger(i.businessId) && i.businessId > 0 && /^(telegram|whatsapp|instagram|messenger)$/u.test(i.channel) &&
    typeof i.account === 'string' && i.account.length > 0 && typeof i.eventId === 'string' && i.eventId.length > 0, 'message_identity');
  return digest(JSON.stringify(['odinlink-inbound-message-v1', i.businessId, i.channel, i.account, i.eventId]));
}
export function configureKnowledgeBudgetOwner(owner?: KnowledgeBudgetOwner): void {
  if (!owner) { installedOwner = undefined; return; }
  check(owner.id.trim() && owner.approvalReference.trim() && owner.accounting === 'atomic-durable', 'owner_identity');
  check(owner.ratesVersion === KNOWLEDGE_SOL_RATES.version, 'owner_rates');
  check(owner.providerProjectId === undefined || /^proj_[A-Za-z0-9_-]+$/u.test(owner.providerProjectId), 'owner_project');
  check(integer(owner.maximumRequestNanoUsd) && owner.maximumRequestNanoUsd > 0 &&
    integer(owner.maximumTurnNanoUsd) && owner.maximumTurnNanoUsd >= owner.maximumRequestNanoUsd, 'owner_limits');
  check(owner.businessIds.length && owner.businessIds.every(id => integer(id) && id > 0), 'owner_tenants');
  installedOwner = Object.freeze({ id: owner.id, approvalReference: owner.approvalReference, accounting: owner.accounting,
    ratesVersion: owner.ratesVersion, ...(owner.providerProjectId ? { providerProjectId: owner.providerProjectId } : {}), businessIds: Object.freeze([...owner.businessIds]),
    maximumRequestNanoUsd: owner.maximumRequestNanoUsd, maximumTurnNanoUsd: owner.maximumTurnNanoUsd,
    reserve: owner.reserve.bind(owner), settle: owner.settle.bind(owner), retainUnknown: owner.retainUnknown.bind(owner),
    ...(owner.naturalTransition ? { naturalTransition: owner.naturalTransition.bind(owner) } : {}) });
}
/** Read-only view of the installed durable owner for the Tier B budget adapter (never an experiment ledger). */
/** Narrow money authority for the Reference Knowledge adapter (src/p2/reference-knowledge-executor.ts). Exposes ONLY the installed
 * durable owner's reserve / settle / retainUnknown and its identity and limits, and only for a tenant the owner covers. The database
 * (odin_ai_money_v1) still validates every quote atomically. No owner installed or tenant not covered → undefined. */
export function knowledgeReferenceMoneyAuthority(businessId: number): Readonly<Pick<KnowledgeBudgetOwner, 'id' | 'approvalReference' |
  'providerProjectId' | 'businessIds' | 'maximumRequestNanoUsd' | 'maximumTurnNanoUsd' | 'reserve' | 'settle' | 'retainUnknown'>> | undefined {
  const owner = installedOwner;
  if (!owner || !Number.isSafeInteger(businessId) || !owner.businessIds.includes(businessId)) return undefined;
  return Object.freeze({ id: owner.id, approvalReference: owner.approvalReference, ...(owner.providerProjectId ? { providerProjectId: owner.providerProjectId } : {}),
    businessIds: Object.freeze([businessId]), maximumRequestNanoUsd: owner.maximumRequestNanoUsd, maximumTurnNanoUsd: owner.maximumTurnNanoUsd,
    reserve: owner.reserve, settle: owner.settle, retainUnknown: owner.retainUnknown });
}
/** Routing money authority (Sol Understanding V2, stage 'routing'): the SAME installed durable owner's generic transition, limited to the
 * routing allowance. Undefined when routing is not accounted, no owner is installed, the tenant is not covered, or the owner has no
 * generic transition. The database re-checks every quote (stage, model, rates, envelope, routing allowance, all caps) atomically. */
export function knowledgeRoutingMoneyAuthority(businessId: number): Readonly<{ id: string; approvalReference: string; providerProjectId?: string;
  maximumRequestNanoUsd: number; maximumTurnNanoUsd: number;
  transition(command: 'reserve' | 'settle' | 'unknown', payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> }> | undefined {
  const owner = installedOwner, cap = routingRequestCapNanoUsd;
  if (!owner || !cap || !owner.naturalTransition || !Number.isSafeInteger(businessId) || !owner.businessIds.includes(businessId)) return undefined;
  // The turn limit is the owner's (the database applies the plan-aware effective ceiling to the shared per-message bucket).
  return Object.freeze({ id: owner.id, approvalReference: owner.approvalReference, ...(owner.providerProjectId ? { providerProjectId: owner.providerProjectId } : {}),
    maximumRequestNanoUsd: Math.min(owner.maximumRequestNanoUsd, cap), maximumTurnNanoUsd: owner.maximumTurnNanoUsd, transition: owner.naturalTransition });
}
export function installedKnowledgeBudgetOwner(): Readonly<Pick<KnowledgeBudgetOwner, 'id' | 'approvalReference' | 'accounting' | 'providerProjectId' |
  'businessIds' | 'maximumRequestNanoUsd' | 'maximumTurnNanoUsd' | 'naturalTransition'>> | undefined {
  return installedOwner;
}
export type KnowledgeModelProfile = Readonly<{ id: 'default' | SolProfile; activationBlock?: string;
  /** Pre-turn canary fallback reason (content-free). The turn runs entirely on Luna. */ canaryFallback?: string;
  /** Pre-turn production-routing fallback reason (content-free). Every Knowledge
   * stage of the turn then runs on the routing fallback model. */ managedFallback?: string }>;
/** The evidence a Sol request actually carries (id, tenant, exact text). */
export type KnowledgeRequestEvidence = Readonly<{ id: string; businessId: number; text: string }>;
type CurrentCheck = (sent: readonly KnowledgeRequestEvidence[]) => Promise<boolean>;
/** Post-reservation freshness contract. Every evidence item SENT must be one the
 * host captured for this tenant, byte-identical (tenant, text) to it, and still
 * present with the identical [tenant, source, chunk, version, text] in a fresh
 * revalidation. Sources excluded before the reservation are simply not sent and
 * therefore cannot fail the request; nothing outside the captured set can pass. */
export function sentEvidenceCurrent(sent: readonly KnowledgeRequestEvidence[], captured: readonly Readonly<{ id: string; businessId: number;
  sourceId: string; chunkId: string; version: string; text: string }>[], fresh: typeof captured, businessId: number): boolean {
  const key = (e: typeof captured[number]) => JSON.stringify([e.businessId, e.sourceId, e.chunkId, e.version, e.text]);
  const capturedById = new Map(captured.map(e => [e.id, e])), freshById = new Map(fresh.map(e => [e.id, key(e)]));
  return sent.length > 0 && new Set(sent.map(e => e.id)).size === sent.length && sent.every(item => {
    const original = capturedById.get(item.id);
    return !!original && original.businessId === businessId && item.businessId === businessId && item.text === original.text &&
      freshById.get(item.id) === key(original);
  });
}
type Selection = { binding: KnowledgeModelBinding; owner?: Owner; current?: CurrentCheck; used: Set<Stage>; settled: Set<Stage>; failed: boolean;
  /** Stages this profile dispatches on Sol through owner permits; captured once. */ managed: ReadonlySet<Stage>;
  /** Captured verifier protocol; the Sol verifier schema must match it exactly. */ verificationProtocol: string;
  /** Captured for the durable publication-v2 scope only: the sole selection that may carry a durable stage cap. */ durable?: true; correctness?: true };
const LEGACY_STAGES: ReadonlySet<Stage> = new Set(['extraction', 'verification']);
const CANARY_STAGES: ReadonlySet<Stage> = new Set(['extraction', 're_extraction']);
const profiles = new WeakMap<KnowledgeModelProfile, Selection>();
const defaultProfile: KnowledgeModelProfile = Object.freeze({ id: 'default' });
export function captureKnowledgeModelProfile(input: KnowledgeModelBinding & {
  provider: string; nativeForeground: boolean; natural: boolean; durable: boolean;
  extractionProtocol: string; verificationProtocol: string; documentary: boolean; operational: boolean;
  current?: CurrentCheck;
  durablePublicationV2?: boolean;
  durableTiming?: DurableStageTiming;
}, env: NodeJS.ProcessEnv = process.env): KnowledgeModelProfile {
  if (input.durablePublicationV2) return captureSolProduction(input);
  if ((!env.ODINLINK_KNOWLEDGE_MODEL_PROFILE || env.ODINLINK_KNOWLEDGE_MODEL_PROFILE === 'off') &&
    solExtractionMode(input.businessId, env) === 'active') return captureSolExtraction(input);
  if (!env.ODINLINK_KNOWLEDGE_MODEL_PROFILE || env.ODINLINK_KNOWLEDGE_MODEL_PROFILE === 'off') {
    if (managedKnowledgeDefault(env)) return captureSolProduction(input);
  }
  if (!env.ODINLINK_KNOWLEDGE_MODEL_PROFILE || env.ODINLINK_KNOWLEDGE_MODEL_PROFILE === 'off' ||
    input.provider !== 'openai' || !input.nativeForeground || input.natural || input.durable || !input.documentary || input.operational ||
    input.extractionProtocol !== 'v2' || input.verificationProtocol !== 'v2') return defaultProfile;
  const tenants = (env.ODINLINK_KNOWLEDGE_SOL_TENANT_IDS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!tenants.includes(String(input.businessId))) return defaultProfile;
  check(integer(input.businessId) && input.businessId > 0 && input.turnId.length && /^[a-f0-9]{64}$/u.test(input.requestKey), 'turn_binding');
  const owner = installedOwner;
  const activationBlock = env.ODINLINK_KNOWLEDGE_MODEL_PROFILE !== KNOWLEDGE_SOL_PROFILE ? 'unsupported_profile' :
    !owner ? 'budget_owner_unavailable' : !owner.businessIds.includes(input.businessId) ? 'budget_owner_tenant' :
    typeof input.current !== 'function' ? 'source_check_unavailable' : undefined;
  const profile = Object.freeze({ id: KNOWLEDGE_SOL_PROFILE, ...(activationBlock ? { activationBlock } : {}) });
  profiles.set(profile, { binding: Object.freeze({ businessId: input.businessId, turnId: input.turnId, requestKey: input.requestKey }), owner,
    current: input.current, used: new Set(), settled: new Set(), failed: false, managed: LEGACY_STAGES, verificationProtocol: input.verificationProtocol });
  return profile;
}

const TENANT_LIST = /^[1-9][0-9]{0,15}$/u;
/** Backend configuration only, default OFF. Separate from the legacy managed
 * profile: ODINLINK_KNOWLEDGE_MODEL_PROFILE must stay unset/off (it is
 * process-wide incompatible with the source-exhaustive verifier). Unknown modes,
 * malformed or oversized tenant lists and non-allowlisted tenants are OFF. */
export function solExtractionMode(businessId: number, env: NodeJS.ProcessEnv = process.env): 'off' | 'shadow' | 'active' {
  const mode = env.ODINLINK_SOL_EXTRACTION_MODE;
  if ((mode !== 'shadow' && mode !== 'active') || (env.ODINLINK_KNOWLEDGE_MODEL_PROFILE && env.ODINLINK_KNOWLEDGE_MODEL_PROFILE !== 'off') ||
    !Number.isSafeInteger(businessId) || businessId <= 0) return 'off';
  const tenants = (env.ODINLINK_SOL_EXTRACTION_TENANT_IDS ?? '').split(',').map(s => s.trim());
  if (!tenants.length || tenants.length > 10 || !tenants.every(id => TENANT_LIST.test(id) && Number.isSafeInteger(Number(id)))) return 'off';
  return tenants.includes(String(businessId)) ? mode : 'off';
}
/** Canary eligibility: customer-facing native Knowledge document questions only. */
export function solExtractionEligible(input: { provider: string; nativeForeground: boolean; natural: boolean; durable: boolean;
  extractionProtocol: string; verificationProtocol: string; documentary: boolean; operational: boolean }): boolean {
  return input.provider === 'openai' && input.nativeForeground && !input.natural && !input.durable && input.documentary && !input.operational &&
    input.extractionProtocol === 'v2' && input.verificationProtocol === 'source-exhaustive-v2' && isSourceExhaustiveProtocol(input.verificationProtocol);
}
/** Pre-turn decision only. Any unavailable authority selects the unchanged
 * default (Luna) profile for the WHOLE turn; once Sol is selected, a later
 * failure fails closed and never switches models mid-turn. */
function captureSolExtraction(input: Parameters<typeof captureKnowledgeModelProfile>[0]): KnowledgeModelProfile {
  const fallback = (reason: string): KnowledgeModelProfile => Object.freeze({ id: 'default', canaryFallback: reason });
  if (!solExtractionEligible(input)) return defaultProfile;
  if (!(integer(input.businessId) && input.businessId > 0 && input.turnId.length && /^[a-f0-9]{64}$/u.test(input.requestKey))) return fallback('turn_binding');
  const owner = installedOwner;
  if (!owner) return fallback('budget_owner_unavailable');
  if (!owner.businessIds.includes(input.businessId)) return fallback('budget_owner_tenant');
  if (typeof input.current !== 'function') return fallback('source_check_unavailable');
  const profile: KnowledgeModelProfile = Object.freeze({ id: KNOWLEDGE_SOL_EXTRACTION_PROFILE });
  profiles.set(profile, { binding: Object.freeze({ businessId: input.businessId, turnId: input.turnId, requestKey: input.requestKey }), owner,
    current: input.current, used: new Set(), settled: new Set(), failed: false, managed: CANARY_STAGES, verificationProtocol: input.verificationProtocol });
  return profile;
}
const PRODUCTION_STAGES: ReadonlySet<Stage> = new Set(['extraction', 're_extraction', 'verification']);
/** Production eligibility: the native, accuracy-first, documentary Knowledge
 * path whose strict v2 extraction and v2 / source-exhaustive verifier
 * contracts are validated for owner-metered Sol dispatch. */
export function solProductionEligible(input: { provider: string; nativeForeground: boolean; natural: boolean; durable: boolean;
  extractionProtocol: string; verificationProtocol: string; documentary: boolean; operational: boolean }): boolean {
  return input.provider === 'openai' && input.nativeForeground && !input.natural && !input.durable && input.documentary && !input.operational &&
    input.extractionProtocol === 'v2' && (input.verificationProtocol === 'v2' || isSourceExhaustiveProtocol(input.verificationProtocol));
}
/** Pre-turn decision. Any unavailable authority or ineligible scope selects the
 * routing fallback for the WHOLE turn (never a mid-turn switch); once Sol is
 * selected a later failure fails closed. */
function captureSolProduction(input: Parameters<typeof captureKnowledgeModelProfile>[0]): KnowledgeModelProfile {
  const fallback = (reason: string): KnowledgeModelProfile => Object.freeze({ id: 'default', managedFallback: reason });
  // durablePublicationV2 is derived from the persisted publication-v2 task (DurableKnowledgeBudget); tenant coverage is the owner check below.
  const durableEligible = input.durablePublicationV2 && input.durable &&
    input.provider === 'openai' && !input.natural && !input.operational && input.extractionProtocol === 'v2' &&
    (input.verificationProtocol === 'v2' || isSourceExhaustiveProtocol(input.verificationProtocol));
  if (!durableEligible && !solProductionEligible(input)) return fallback('scope_ineligible');
  if (!(integer(input.businessId) && input.businessId > 0 && input.turnId.length && /^[a-f0-9]{64}$/u.test(input.requestKey))) return fallback('turn_binding');
  const owner = installedOwner;
  if (!owner) return fallback('budget_owner_unavailable');
  if (!owner.businessIds.includes(input.businessId)) return fallback('budget_owner_tenant');
  if (typeof input.current !== 'function') return fallback('source_check_unavailable');
  const profile: KnowledgeModelProfile = Object.freeze({ id: KNOWLEDGE_SOL_PRODUCTION_PROFILE });
  profiles.set(profile, { binding: Object.freeze({ businessId: input.businessId, turnId: input.turnId, requestKey: input.requestKey }), owner,
    current: input.current, used: new Set(), settled: new Set(), failed: false, managed: PRODUCTION_STAGES,
    verificationProtocol: input.verificationProtocol, ...(durableEligible ? { durable: true as const } : {}),
    ...(durableEligible && input.durableTiming === CORRECTNESS_STAGE_TIMING ? { correctness: true as const } : {}) });
  return profile;
}
/** Stages a captured profile dispatches on Sol (content-free diagnostics). */
export function knowledgeManagedStages(profile: KnowledgeModelProfile | undefined): readonly Stage[] {
  const selection = profile && profiles.get(profile);
  return selection ? Object.freeze([...selection.managed]) : Object.freeze([]);
}
/** Shadow mode only: the reply turn stays on the default profile; this captures
 * a SEPARATE Sol selection for a detached, never-published extraction replay
 * of the same message (same request key, so the same per-message limits). */
export function captureSolExtractionShadow(input: Parameters<typeof captureKnowledgeModelProfile>[0], env: NodeJS.ProcessEnv = process.env): KnowledgeModelProfile {
  return solExtractionMode(input.businessId, env) === 'shadow' ? captureSolExtraction(input) : defaultProfile;
}
/** Tier B (active) admission for the durable host: the message binding of a Sol profile that ran through the installed
 * durable owner, whose verification settled and in which no stage failed. The natural stages reuse this request key,
 * so they share the same per-turn cap and the database's composition-after-verification ordering holds. */
export function knowledgeNaturalBinding(profile: KnowledgeModelProfile | undefined): KnowledgeModelBinding | undefined {
  const selection = profile && profile.id !== 'default' ? profiles.get(profile) : undefined;
  return selection && selection.owner && !profile!.activationBlock && !selection.failed && selection.settled.has('verification') ? selection.binding : undefined;
}
/** Re-extraction admission for the host: Sol extraction must have settled and
 * no stage of this turn may have failed. Never consumes or creates a permit. */
export function knowledgeReExtractionAvailable(profile: KnowledgeModelProfile | undefined): boolean {
  const selection = profile && profile.id !== 'default' ? profiles.get(profile) : undefined;
  return !!selection && selection.managed.has('re_extraction') && !selection.failed && selection.settled.has('extraction') && !selection.used.has('re_extraction');
}
export type KnowledgeExecutionPermit = Readonly<{ profile: SolProfile; stage: Stage }>;
type Permit = { selection: Selection; stage: Stage; deadlineAt: number; attempted: boolean; stageCapMs?: number };
const permits = new WeakMap<KnowledgeExecutionPermit, Permit>();
/** stageCapMs: durable-only per-request cap (see DURABLE_EXTENDED_STAGE_TIMING). Accepted only for a durable Sol
 * selection and only with the exact durable cap of that stage; the absolute deadlineAt still bounds it. */
export function knowledgeStageOptions(profile: KnowledgeModelProfile, stage: string, binding: KnowledgeModelBinding, deadlineAt: number, stageCapMs?: number):
  Partial<Pick<UnifiedAiGenerationRequest, 'model' | 'reasoningEffort' | 'knowledgeExecution'>> {
  if (profile.id === 'default' || (stage !== 'extraction' && stage !== 'verification' && stage !== 're_extraction')) return {};
  const selection = profiles.get(profile);
  // Unmanaged stages keep the routing default (e.g. the extraction-only
  // canary's unchanged verifier, or an explicit stage pin to Luna).
  if (selection && stage !== 're_extraction' && !selection.managed.has(stage)) return {};
  check(selection && isDeepStrictEqual(selection.binding, binding), 'turn_binding');
  check(!profile.activationBlock && selection.owner, profile.activationBlock ?? 'budget_owner_unavailable');
  check(stage !== 're_extraction' || selection.managed.has('re_extraction'), 'stage_unsupported');
  check(!selection.failed && !selection.used.has(stage as Stage), 'stage_already_closed');
  check(stage !== 're_extraction' || selection.settled.has('extraction'), 're_extraction_without_extraction');
  const now = Date.now();
  check(Number.isFinite(deadlineAt) && deadlineAt > now, 'deadline');
  check(stageCapMs === undefined || selection.durable === true && stageCapMs === durableStageCapMs(stage, selection.correctness ? CORRECTNESS_STAGE_TIMING : undefined), 'stage_cap');
  const permitDeadlineAt = stageCapMs === undefined ? deadlineAt : Math.min(deadlineAt, now + stageCapMs);
  selection.used.add(stage as Stage);
  const permit = Object.freeze({ profile: profile.id, stage: stage as Stage });
  permits.set(permit, { selection, stage, deadlineAt: permitDeadlineAt, attempted: false, ...(stageCapMs !== undefined ? { stageCapMs } : {}) });
  return { model: 'gpt-6.1-sol', reasoningEffort: 'low', knowledgeExecution: permit };
}

/** The host and managed provider share a single deadline on extended durable turns. */
export function durableManagedStageDeadline(permit: KnowledgeExecutionPermit | undefined): number | undefined {
  const state = permit && permits.get(permit);
  return state?.stageCapMs === undefined ? undefined : state.deadlineAt;
}

function validRequest(request: UnifiedAiGenerationRequest, state: Permit) {
  check(request.model === 'gpt-6.1-sol' && request.reasoningEffort === 'low', 'model_identity');
  const schema = request.structuredOutput;
  check(schema?.strict === true, 'strict_schema');
  const units = object(schema.schema.properties) && schema.schema.properties.units;
  const item = object(units) && object(units.items) && units.items;
  const props = object(item) && object(item.properties) && item.properties;
  const facetIds = object(props) && object(props.facetIds) && props.facetIds;
  const ids = object(facetIds) && object(facetIds.items) && facetIds.items.enum;
  const allowedIds = Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids : undefined;
  const max = object(units) && typeof units.maxItems === 'number' ? units.maxItems : 6;
  // A re-extraction is a complete fresh extraction under the same schema.
  const schemaStage = state.stage === 'verification' ? 'verification' : 'extraction';
  check(!request.tools?.length && request.messages.length === 1 && request.messages[0].role === 'user', 'request_scope');
  const data: unknown = JSON.parse(request.messages[0].content);
  // Phase 2 options are derived from the same request data the adapter used; absent fields rebuild the unchanged schema.
  const schemaOptions = knowledgeSchemaOptionsFromWire(schemaStage, data);
  if (schemaStage === 'extraction') {
    check(allowedIds && (max === 5 || max === 6), 'bounded_extraction');
    check(isDeepStrictEqual(schema, knowledgeStructuredOutput('extraction', false, allowedIds, max, 'v2', undefined, undefined, undefined, schemaOptions)), 'strict_schema');
  }
  check(object(data) && Array.isArray(data.evidence) && data.evidence.length &&
    data.evidence.every(e => object(e) && e.businessId === state.selection.binding.businessId), 'evidence_tenant');
  if (schemaStage === 'verification') {
    const protocol = state.selection.verificationProtocol;
    // Rebuild the bound schema from the tenant-checked request before admitting
    // spend. The adapter also checks the final serialized wire.
    const evidenceIds = protocol === SOURCE_EXHAUSTIVE_V2_PROTOCOL ? data.evidence.map(e => e.id) : undefined;
    check(isDeepStrictEqual(schema, knowledgeStructuredOutput('verification', false, undefined, 6,
      protocol as never, undefined, undefined, evidenceIds, schemaOptions)), 'strict_schema');
  }
}
function usageOf(raw: unknown, quote: KnowledgeCostQuote, owner: Owner): KnowledgeUsage {
  check(object(raw) && raw.model === quote.model && raw.service_tier === 'default', 'receipt_identity');
  check(isDeepStrictEqual(raw.reasoning && object(raw.reasoning) ? { effort: raw.reasoning.effort } : null, { effort: 'low' }) &&
    isDeepStrictEqual(raw.prompt_cache_options, { mode: 'implicit', ttl: '30m' }), 'receipt_billing');
  const u = raw.usage; check(object(u), 'usage_missing');
  const input = u.input_tokens, output = u.output_tokens;
  check(integer(input) && input <= quote.inputTokenProxy && integer(output) && output <= 8192, 'usage_bounds');
  const detail = object(u.input_tokens_details) ? u.input_tokens_details : {};
  const cached = detail.cached_tokens, writes = detail.cache_write_tokens;
  check(integer(cached) && integer(writes) && cached + writes <= input, 'cache_usage');
  const ttl = detail.cache_write_tokens_details;
  check(!object(ttl) || !ttl.ttl_12h_tokens, 'cache_ttl');
  const reasoning = object(u.output_tokens_details) ? u.output_tokens_details.reasoning_tokens ?? 0 : 0;
  check(integer(reasoning) && reasoning <= output, 'reasoning_usage');
  // NanoUSD are exact integers. Missing billing breakdown fails closed and
  // retains the full hold; do not manufacture cache usage or use Luna rates.
  const cost = (input - cached - writes) * 2000 + cached * 100 + writes * 2500 + output * 10000;
  check(integer(cost) && cost <= quote.maximumNanoUsd, 'receipt_cost');
  return Object.freeze({ model: quote.model, ownerId: owner.id, ratesVersion: quote.ratesVersion,
    requestSha256: quote.requestSha256, inputTokens: input, outputTokens: output, reasoningTokens: reasoning,
    cachedTokens: cached, cacheWriteTokens: writes, estimatedNanoUsd: cost,
    ...(quote.providerProjectId ? { providerProjectId: quote.providerProjectId } : {}),
    ...(typeof raw.id === 'string' && /^resp_[A-Za-z0-9_-]+$/u.test(raw.id) ? { providerResponseId: raw.id } : {}) });
}
/** Only the OpenAI adapter calls this with the complete final SDK request. No
 * reserve owner means no SDK dispatch. This is not a replacement budget ledger.
 */
export async function executeKnowledgeGeneration<T>(request: UnifiedAiGenerationRequest, params: Record<string, unknown>,
  send: (wire: Record<string, unknown>, signal: AbortSignal, timeoutMs: number, projectId?: string) => Promise<T>): Promise<{ response: T; usage: KnowledgeUsage }> {
  const state = request.knowledgeExecution && permits.get(request.knowledgeExecution);
  check(state && !state.attempted && !state.selection.failed, 'unowned_or_consumed_permit');
  state.attempted = true;
  const owner = state.selection.owner; check(owner, 'budget_owner_unavailable');
  const timing = { stage: state.stage, correlationId: request.diagnosticContext?.correlationId };
  let quote: KnowledgeCostQuote | undefined, reservationId: string | null = null, settled = false, denied = false;
  try {
    validRequest(request, state);
    assertMetaCanarySpendKey(state.selection.binding.businessId, state.selection.binding.requestKey, owner.providerProjectId);
    check(!owner.providerProjectId || !process.env.OPENAI_PROJECT_ID || process.env.OPENAI_PROJECT_ID === owner.providerProjectId, 'provider_project_mismatch');
    check(request.signal && !request.signal.aborted, 'cancellation');
    // Extended durable stages share the host deadline. Reservation and freshness
    // checks consume that same window before the SDK sees its remainder.
    const deadlineAt = durableManagedStageDeadline(request.knowledgeExecution) ??
      Math.min(state.deadlineAt, Date.now() + (state.stageCapMs ?? knowledgeStageCapMs(state.stage)));
    const margin = state.selection.correctness ? CORRECTNESS_FIRST.settlementMarginMs : 0;
    const dispatchFloorMs = state.selection.correctness ? CORRECTNESS_FIRST.dispatchFloorMs + margin
      : state.stage === 'verification' || state.stageCapMs !== undefined
      ? ACCURACY_FIRST_POLICY.verificationDispatchMs : 1;
    check(deadlineAt - Date.now() >= dispatchFloorMs, 'dispatch_allowance');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()))]);
    check((params.max_output_tokens === undefined || params.max_output_tokens === 8192) &&
      (params.service_tier === undefined || params.service_tier === 'default') &&
      (params.prompt_cache_options === undefined || isDeepStrictEqual(params.prompt_cache_options, { mode: 'implicit', ttl: '30m' })), 'wire_billing');
    check(isDeepStrictEqual(params.text, { format: { type: 'json_schema', ...request.structuredOutput } }), 'wire_schema');
    check(params.instructions === request.systemInstruction && isDeepStrictEqual(params.input,
      [{ role: 'user', content: request.messages[0].content }]) && (!Array.isArray(params.tools) || !params.tools.length), 'wire_content');
    const wire: Record<string, unknown> = JSON.parse(JSON.stringify({ ...params,
      max_output_tokens: 8192, service_tier: 'default', prompt_cache_options: { mode: 'implicit', ttl: '30m' } }));
    check(wire.model === 'gpt-6.1-sol' && isDeepStrictEqual(wire.reasoning, { effort: 'low' }), 'wire_model');
    const serialized = JSON.stringify(wire), inputTokenProxy = Buffer.byteLength(serialized, 'utf8') + 2048;
    check(inputTokenProxy <= 272000, 'unsupported_long_context');
    const maximumNanoUsd = inputTokenProxy * 2500 + 8192 * 10000;
    check(maximumNanoUsd <= owner.maximumRequestNanoUsd && maximumNanoUsd <= owner.maximumTurnNanoUsd, 'request_budget');
    // Stable message key rather than random processing-turn ID prevents an
    // owner from admitting a duplicate message stage in another worker.
    const requestSha256 = digest(serialized), reservationKey = digest(JSON.stringify([
      state.selection.binding.businessId, state.selection.binding.requestKey, state.stage]));
    quote = Object.freeze({ ...state.selection.binding, stage: state.stage, model: 'gpt-6.1-sol',
      requestSha256, reservationKey, inputTokenProxy, outputTokenLimit: 8192, maximumNanoUsd, ratesVersion: KNOWLEDGE_SOL_RATES.version,
      ownerId: owner.id, approvalReference: owner.approvalReference,
      ...(owner.providerProjectId ? { providerProjectId: owner.providerProjectId } : {}),
      maximumRequestNanoUsd: owner.maximumRequestNanoUsd, maximumTurnNanoUsd: owner.maximumTurnNanoUsd });
    signal.throwIfAborted();
    const quoted = quote;
    const receipt = await timeDurableWork('financial_reservation', () => withinSignal(owner.reserve(quoted, signal), signal), timing);
    denied = receipt === null;
    check(receipt, 'reservation_denied'); reservationId = receipt.id;
    check(typeof receipt.id === 'string' && receipt.id.length && receipt.reservationKey === quote.reservationKey && receipt.maximumNanoUsd === maximumNanoUsd, 'reservation_identity');
    signal.throwIfAborted();
    // A monetary reserve is a NEW asynchronous boundary. Recheck the exact
    // evidence this request carries (tenant/source/chunk/version/text) before
    // sending its contents to a model.
    const sent: readonly KnowledgeRequestEvidence[] = Object.freeze((JSON.parse(request.messages[0].content).evidence as any[]).map(e =>
      Object.freeze({ id: String(e.id), businessId: e.businessId, text: String(e.text) })));
    const current = state.selection.current;
    check(current && await timeDurableWork('before_dispatch_authority',
      () => withinSignal(current(sent), signal), timing), 'source_or_turn_changed');
    if (metaOwnerCanarySpendActive()) await withinSignal(assertMetaCanaryDispatchCurrent(), signal);
    signal.throwIfAborted();
    check(deadlineAt - Date.now() >= dispatchFloorMs, 'dispatch_allowance');
    check(sha256Wire(wire) === requestSha256, 'wire_mutated');
    const admittedQuote = quote, admittedReservationId = reservationId;
    const dispatchAt = Date.now();
    const providerTimeoutMs = deadlineAt - dispatchAt - margin;
    durableTiming('provider_dispatch', { ...timing, deadlineAt, providerTimeoutMs,
      requestBytes: inputTokenProxy - 2048, outputTokenLimit: 8192 });
    const pendingResponse = send(wire, signal, providerTimeoutMs, owner.providerProjectId);
    // A late authentic receipt is a monetary fact only. Reconcile it outside
    // the expired customer operation; never revive the answer or permit a retry.
    // An uncertain/invalid late receipt keeps the full durable exposure.
    void pendingResponse.then(async late => {
      const raw: Record<string, unknown> = object(late) ? late : {};
      const usage = object(raw.usage) ? raw.usage : {};
      const outputDetails = object(usage.output_tokens_details) ? usage.output_tokens_details : {};
      const requestId = raw._request_id;
      const responseId = raw.id;
      durableTiming('provider_return', { ...timing, durationMs: Date.now() - dispatchAt, locallyAborted: signal.aborted,
        providerRequestId: typeof requestId === 'string' && /^req_[a-z0-9_-]{1,120}$/iu.test(requestId) ? requestId : undefined,
        providerResponseId: typeof responseId === 'string' && /^resp_[a-z0-9_-]{1,120}$/iu.test(responseId) ? responseId : undefined,
        providerStatus: typeof raw.status === 'string' && ['completed','incomplete','failed','cancelled','in_progress','queued'].includes(raw.status) ? raw.status : undefined,
        providerCreatedAt: integer(raw.created_at) ? Number(raw.created_at) : undefined,
        providerCompletedAt: integer(raw.completed_at) ? Number(raw.completed_at) : undefined,
        inputTokens: integer(usage.input_tokens) ? Number(usage.input_tokens) : undefined,
        outputTokens: integer(usage.output_tokens) ? Number(usage.output_tokens) : undefined,
        reasoningTokens: integer(outputDetails.reasoning_tokens) ? Number(outputDetails.reasoning_tokens) : undefined });
      if (!signal.aborted) return;
      try { await timeDurableWork('late_financial_settlement',
        () => owner.settle(admittedReservationId, admittedQuote, usageOf(late, admittedQuote, owner)), timing); }
      catch { try { await owner.retainUnknown(admittedQuote, admittedReservationId); } catch { /* Durable hold remains. */ } }
    }, error => {
      const requestId: unknown = error?.requestID ?? error?.request_id;
      durableTiming('provider_error', { ...timing, durationMs: Date.now() - dispatchAt, locallyAborted: signal.aborted,
        providerRequestId: typeof requestId === 'string' && /^req_[a-z0-9_-]{1,120}$/iu.test(requestId) ? requestId : undefined });
    });
    const response = await withinSignal(pendingResponse, signal);
    signal.throwIfAborted();
    const usage = usageOf(response, quote, owner);
    await timeDurableWork('financial_settlement',
      () => withinSignal(owner.settle(admittedReservationId, admittedQuote, usage), signal), timing);
    settled = true;
    signal.throwIfAborted();
    state.selection.settled.add(state.stage);
    return { response, usage };
  } catch (error) {
    state.selection.failed = true;
    failMetaCanaryPaidStage();
    if (quote && !settled && !denied) {
      const admittedQuote = quote;
      await timeDurableWork('retain_financial_hold', () => owner.retainUnknown(admittedQuote, reservationId), timing);
    }
    throw error;
  }
}
const sha256Wire = (wire: Record<string, unknown>) => digest(JSON.stringify(wire));
