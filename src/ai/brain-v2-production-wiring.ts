/**
 * AI Brain V2 production wiring (Sol Understanding V2 + Reference Knowledge Engine). EVERYTHING DEFAULTS OFF.
 *
 * Builds, from server-side environment only, the bindings the hosted runtimes consume:
 *  1. the accounted Sol understanding classifier for SemanticRoutingRuntime (stage 'routing', durable money owner);
 *  2. the Reference Knowledge Engine binding for the durable NativeKnowledgeRuntime (Sol answer + independent Sol verifier);
 *  3. the routing request cap (per-message canonical spend identity becomes active) and the durable resolved-question carriage switch.
 *
 * Managed endpoint (same contract as the existing Knowledge Sol path, src/ai/providers/openai.ts): every credential-bearing client is
 * constructed ONLY with the pinned official endpoint, ONLY after the endpoint, controlled-trial and provider-project checks pass, and
 * every request carries the provider project of the SAME money authority that made its reservation (echo verified before use).
 * Any violation refuses before a client exists: no credential leaves the process.
 *
 * Two bindings depend on a database change this code cannot verify by itself, so each needs an explicit attestation besides its mode flag:
 *  - ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE=sol-routing-v1   (docs/designs/sol-understanding-ai-money-migration-package applied)
 *  - ODINLINK_KNOWLEDGE_INTERPRETATION_CARRIAGE=true        (the durable knowledge input allowlist accepts `interpretation`; keep OFF until a
 *                                                            reviewed migration exists for the verified live contract)
 * Rollback = set the mode flag to off and restart; no deploy needed. Never remove the attestation, the pilot list or the all-tenant cutover
 * while non-terminal durable Knowledge tasks exist (they are the inputs of the canonical spend identity, see knowledge-model-policy.ts).
 *
 * Multi-tenant activation (no per-tenant configuration, no restart): ODINLINK_SEMANTIC_ROUTING_MODE=active and/or
 * ODINLINK_KNOWLEDGE_REFERENCE_ENGINE=active (without a tenant list) together with ODINLINK_BRAIN_V2_TENANT_AUTHORITY=ai-money-entitlements.
 * The authorized tenants are then exactly those the installed durable money owner covers (ai_money.entitlements: active, within validity),
 * re-read periodically by refreshConfiguredKnowledgeBudgetOwner and re-checked atomically by every reservation. Messages of a non-pilot
 * tenant are accounted in the shared per-message bucket only when durably accepted at or after ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM.
 */
import { createAccountedRoutingClassifier, ROUTING_MONEY, type RoutingMoneyAuthority, type RoutingTransport } from './understanding/routing/money';
import { MIXED_TRANSPORT_MAX_MS, readSemanticRoutingConfig, BRAIN_V2_TENANT_AUTHORITY, type AccountedRoutingClassifier } from './understanding/routing/runtime';
import { canonicalSpendCutoverMs, type CanonicalSpendPolicy } from './knowledge-model-policy';
import { referenceAdaptiveExtractionSelected, referenceSharedBudgetSelected, referenceWaitingSelected, referenceEngineConfig, referenceTransportTimeout, type ReferenceExecutorDeps, type ReferenceTransport, type ResponsesClient } from '../p2/reference-knowledge-executor';
import { knowledgeExecutionDeadline } from '../p2/knowledge-operation';
import { createManagedConversationGenerator, type ManagedConversationGenerator } from './understanding/conversation/money';
import { createManagedBookingReplyGenerator, type ManagedBookingReplyGenerator } from './understanding/conversation/managed-booking';
import type { SolTransport } from './understanding/accounted-sol-stage';

export const BRAIN_V2_ATTESTATIONS = Object.freeze({ routingMoneyStage: 'sol-routing-v1' as const,
  /** Database fact: docs/designs/conversation-ai-money-migration-package applied (the `conversation` money stage exists). */
  conversationMoneyStage: 'sol-conversation-v1' as const,
  /** Database fact: docs/designs/booking-reply-ai-money-migration-package applied (the `booking_reply` pilot stage exists). */
  bookingReplyMoneyStage: 'luna-booking-reply-v1' as const });
/** Transport bound of the managed general-conversation stage (new stage; the routing and Knowledge timeouts are unchanged). The
 * caller's absolute deadline (intake deadline minus the delivery reserve) bounds it further. */
export const CONVERSATION_TRANSPORT_TIMEOUT_MS = 15_000;
/** The only endpoint a Brain V2 credential may reach (identical to the managed Knowledge Sol contract). */
export const MANAGED_OPENAI_BASE_URL = 'https://api.openai.com/v1';

type Env = Readonly<Record<string, string | undefined>>;
export type ClientOptions = Readonly<{ apiKey: string; baseURL: string; maxRetries: 0 }>;
export type BrainV2WiringDeps = Readonly<{
  /** Constructs the credential-bearing SDK client. Called only after every pre-dispatch check passed, per request, never at boot. */
  createClient: (options: ClientOptions) => ResponsesClient;
  /** Controlled-trial mode (src/runtime/controlled-knowledge-trial.ts trialEnforced): Brain V2 never dispatches inside a trial. */
  trialEnforced: () => boolean;
  routingAuthority: (businessId: number) => RoutingMoneyAuthority | undefined;
  referenceOwner: ReferenceExecutorDeps['owner'];
  now?: () => number;
}>;
export type BrainV2Status = Readonly<{ routing: 'off' | 'not_attested' | 'no_credential' | 'endpoint_refused' | 'installed';
  conversation: 'off' | 'not_attested' | 'installed';
  bookingReply: 'off' | 'not_attested' | 'installed';
  reference: 'off' | 'no_credential' | 'endpoint_refused' | 'installed'; interpretationCarriage: boolean; routingRequestCapNanoUsd: number; canonicalSpendTenant: number | null;
  /** Routing / Reference mode actually configured (content-free) and the tenant authority used by ACTIVE (null = pilot lists only). */
  routingMode: 'off' | 'shadow' | 'owner' | 'active'; referenceMode: 'off' | 'owner' | 'active'; tenantAuthority: typeof BRAIN_V2_TENANT_AUTHORITY | null;
  /** All-tenant canonical spend cutover (ISO, or null = legacy pilot rule only). */
  canonicalSpendAllTenantsFrom: string | null }>;
export type BrainV2Wiring = Readonly<{
  routingClassifier: AccountedRoutingClassifier | null;
  /** Managed general conversation (null unless routing is installed AND the conversation money stage is attested). */
  conversationGenerator: ManagedConversationGenerator | null;
  /** Owner-only booking-reply pilot (same conditions, own attestation). Installed is not selected: one exact conversation must be named. */
  bookingReplyGenerator: ManagedBookingReplyGenerator | null;
  /** Per-request routing bound (0 when routing is not installed). */
  routingAllowanceNanoUsd: number;
  /** The legacy pilot tenant using the canonical per-message spend identity (attested money stage + pilot tenant; independent of mode flags). */
  canonicalSpendTenant: number | null;
  /** Full canonical spend policy for configureCanonicalMessageSpend (null without the attestation). Never depends on a mode flag or on
   * tenant authorization: only the database fact, the legacy pilot tenant and the one-time all-tenant cutover instant. */
  canonicalSpend: CanonicalSpendPolicy | null;
  /** True when ACTIVE Reference selects tenants dynamically from the money authority (no tenant list). */
  referenceDynamicTenants: boolean;
  /** Raw ODINLINK_DURABLE_PUBLICATION_SCOPE (database attestation of publication-v2-tenant-general-v1; see durable-publication-scope.ts). */
  durablePublicationAttestation: string | undefined;
  referenceBinding: Pick<ReferenceExecutorDeps, 'owner' | 'transport' | 'remainingMs' | 'adaptiveExtraction' | 'sharedBudget' | 'progressReporting'> | undefined;
  interpretationCarriage: boolean;
  /** Content-free status for the boot log and deployed-commit verification. */
  status: BrainV2Status;
}>;

/** The managed-endpoint contract: no override, or exactly the official endpoint. */
export function managedEndpointConfigured(env: Env): boolean {
  const base = env.OPENAI_BASE_URL;
  return base === undefined || base === '' || base.replace(/\/$/u, '') === MANAGED_OPENAI_BASE_URL;
}

/** One credential-bearing dispatch under the managed contract. Every check precedes client construction. */
function managedDispatch(env: Env, deps: BrainV2WiringDeps, name: 'routing' | 'reference' | 'conversation' | 'booking_reply', routingTimeoutMs?: number) {
  return async (body: unknown, signal: AbortSignal, projectId: string, deadlineAt?: number, milestones?: Readonly<{ dispatched(): void; headers(): void }>, adaptive = false): Promise<Readonly<{ status: number; json: any }>> => {
    if (deps.trialEnforced()) throw new Error(`${name}_controlled_trial_refused`);
    if (!managedEndpointConfigured(env)) throw new Error(`${name}_endpoint_mismatch`);
    if (typeof projectId !== 'string' || !/^proj_[A-Za-z0-9_-]+$/u.test(projectId)) throw new Error(`${name}_provider_project_missing`);
    const apiKey = env.OPENAI_API_KEY;
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error(`${name}_credential_missing`);
    signal.throwIfAborted();
    const timeout = name === 'reference' ? referenceTransportTimeout(deadlineAt, deps.now ?? Date.now)
      : deadlineAt === undefined ? routingTimeoutMs! : Math.min(routingTimeoutMs!, deadlineAt - Date.now());
    if (timeout <= 0) throw new Error(`${name}_transport_deadline`);
    const client = deps.createClient(Object.freeze({ apiKey, baseURL: MANAGED_OPENAI_BASE_URL, maxRetries: 0 as const }));
    let sdkTimeout = timeout;
    if (name === 'routing' && adaptive) {
      signal.throwIfAborted();
      sdkTimeout = Math.min(MIXED_TRANSPORT_MAX_MS, (deadlineAt ?? NaN) - Date.now());
      if (!Number.isSafeInteger(sdkTimeout) || sdkTimeout <= 0) throw new Error('routing_transport_deadline');
    }
    if (name === 'routing') milestones?.dispatched();
    const request = client.responses.create(body, { signal, timeout: sdkTimeout, maxRetries: 0, headers: { 'OpenAI-Project': projectId } });
    // Both SDK views share a single HTTP request. Observe headers while the same response is decoded.
    if (name === 'routing' && milestones && request.asResponse) void request.asResponse().then(milestones.headers, () => undefined);
    const { data, response } = await request.withResponse();
    // The provider must answer for the reserving owner's project; a mismatch is an uncertain outcome (exposure retained by the caller).
    if (response.headers.get('openai-project') !== projectId) throw new Error(`${name}_project_mismatch`);
    return { status: response.status, json: data };
  };
}

export function brainV2ProductionWiring(env: Env, deps: BrainV2WiringDeps): BrainV2Wiring {
  const now = deps.now ?? Date.now;
  const credential = typeof env.OPENAI_API_KEY === 'string' && env.OPENAI_API_KEY.trim().length > 0;
  const endpointOk = managedEndpointConfigured(env);
  // ---- 1. Sol Understanding V2
  const routingConfig = readSemanticRoutingConfig(env as Record<string, string | undefined>);
  let routing: BrainV2Status['routing'] = 'off';
  let routingClassifier: AccountedRoutingClassifier | null = null;
  if (routingConfig.mode !== 'off') {
    if (env.ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE !== BRAIN_V2_ATTESTATIONS.routingMoneyStage) routing = 'not_attested';
    else if (!credential) routing = 'no_credential';
    else if (!endpointOk) routing = 'endpoint_refused';
    else {
      routing = 'installed';
      routingClassifier = createAccountedRoutingClassifier({ authority: deps.routingAuthority,
        transport: managedDispatch(env, deps, 'routing', routingConfig.timeoutMs) as RoutingTransport });
    }
  }
  // ---- 2. Reference Knowledge Engine (durable NativeKnowledgeRuntime)
  const referenceConfig = referenceEngineConfig(env);
  let reference: BrainV2Status['reference'] = 'off';
  let referenceBinding: BrainV2Wiring['referenceBinding'];
  if (referenceConfig.mode !== 'off') {
    if (!credential) reference = 'no_credential';
    else if (!endpointOk) reference = 'endpoint_refused';
    else {
      reference = 'installed';
      referenceBinding = Object.freeze({
        owner: deps.referenceOwner,
        transport: managedDispatch(env, deps, 'reference') as ReferenceTransport,
        adaptiveExtraction: task => referenceAdaptiveExtractionSelected(task, referenceConfig),
        // Phase 7A canary: shared answer/verifier budget, exact owner conversation only (default OFF).
        sharedBudget: task => referenceSharedBudgetSelected(task, referenceConfig),
        // Phase 7A.1 canary: Reference stage progress for the owner-scoped waiting acknowledgement (default OFF).
        progressReporting: task => referenceWaitingSelected(task, referenceConfig),
        // The worker's real compute deadline (finalization/delivery reserve excluded), never task expiry.
        remainingMs: task => Math.max(0, knowledgeExecutionDeadline(task) - now()),
      });
    }
  }
  // ---- 3. Managed general conversation: requires the installed routing stage (the database orders conversation after this message's
  // settled routing row) and its own database attestation. Without it owner-canary general turns get the unpaid recovery reply.
  let conversation: BrainV2Status['conversation'] = 'off';
  let conversationGenerator: ManagedConversationGenerator | null = null;
  if (routingClassifier) {
    if (env.ODINLINK_CONVERSATION_MONEY_STAGE !== BRAIN_V2_ATTESTATIONS.conversationMoneyStage) conversation = 'not_attested';
    else {
      conversation = 'installed';
      conversationGenerator = createManagedConversationGenerator({ authority: deps.routingAuthority,
        transport: managedDispatch(env, deps, 'conversation', CONVERSATION_TRANSPORT_TIMEOUT_MS) as SolTransport });
    }
  }
  // ---- 4. Owner-only booking-reply pilot (Luna).
  let bookingReply: BrainV2Status['bookingReply'] = 'off';
  let bookingReplyGenerator: ManagedBookingReplyGenerator | null = null;
  if (routingClassifier) {
    if (env.ODINLINK_BOOKING_REPLY_MONEY_STAGE !== BRAIN_V2_ATTESTATIONS.bookingReplyMoneyStage) bookingReply = 'not_attested';
    else {
      bookingReply = 'installed';
      bookingReplyGenerator = createManagedBookingReplyGenerator({ authority: deps.routingAuthority,
        transport: managedDispatch(env, deps, 'booking_reply', CONVERSATION_TRANSPORT_TIMEOUT_MS) as SolTransport });
    }
  }
  const interpretationCarriage = env.ODINLINK_KNOWLEDGE_INTERPRETATION_CARRIAGE === 'true';
  const routingAllowanceNanoUsd = routingClassifier ? ROUTING_MONEY.routingAllowanceNanoUsd : 0;
  // Canonical per-message spend identity: bound to the database fact (money stage attested) and the single pilot tenant, independent of
  // the routing MODE and the Reference flag, so disabling feature flags, restarting or recovering never gives an admitted message a
  // second bucket. Without the attestation (OFF deployment) every key is the baseline key.
  // The legacy pilot tenant is read from the pilot list directly (NOT through the mode-dependent config), so switching the routing mode
  // (e.g. owner → active, or → off) never changes the pilot's keys while its list is kept.
  const attested = env.ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE === BRAIN_V2_ATTESTATIONS.routingMoneyStage;
  const pilotText = String(env.ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS || '').trim();
  const canonicalSpendTenant = attested && /^[1-9]\d{0,9}$/u.test(pilotText) ? Number(pilotText) : null;
  const allTenantsFromMs = attested ? canonicalSpendCutoverMs(env.ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM) : null;
  const canonicalSpend: CanonicalSpendPolicy | null = canonicalSpendTenant !== null || allTenantsFromMs !== null
    ? Object.freeze({ legacyTenant: canonicalSpendTenant, allTenantsFromMs }) : null;
  const tenantAuthority = routingConfig.mode === 'active' || referenceConfig.dynamic ? BRAIN_V2_TENANT_AUTHORITY : null;
  return Object.freeze({ routingClassifier, conversationGenerator, bookingReplyGenerator, routingAllowanceNanoUsd, referenceBinding, interpretationCarriage, canonicalSpendTenant, canonicalSpend,
    referenceDynamicTenants: referenceConfig.dynamic === true, durablePublicationAttestation: env.ODINLINK_DURABLE_PUBLICATION_SCOPE,
    status: Object.freeze({ routing, conversation, bookingReply, reference, interpretationCarriage, routingRequestCapNanoUsd: routingAllowanceNanoUsd, canonicalSpendTenant,
      routingMode: routingConfig.mode, referenceMode: referenceConfig.mode, tenantAuthority,
      canonicalSpendAllTenantsFrom: allTenantsFromMs === null ? null : new Date(allTenantsFromMs).toISOString().replace('.000Z', 'Z') }) });
}
