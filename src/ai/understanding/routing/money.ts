/**
 * Financially accounted semantic-routing dispatch through the EXISTING odin_ai_money_v1 authority (Sol stage 'routing', prepared migration
 * docs/designs/sol-understanding-ai-money-migration-package, NOT applied; the earlier Luna package is superseded). Reserve the conservative maximum before dispatch; one dispatch,
 * no retries; verify the provider project; settle the exact receipt; retain unknown exposure after any uncertain outcome.
 */
import { metaOwnerCanarySpendActive, runMetaCanaryPaidStage } from '../../owner-canary-spend';
import { runAccountedSolStage, solCostNanoUsd, solMaximumNanoUsd, solReservationKey, type SolMoneyAuthority, type SolStageFailure,
  type SolTransport } from '../accounted-sol-stage';
import { questionSegments } from '../../mixed-requirement-partition';
import { INDEXED_REQUIREMENT_INSTRUCTION, MIXED_REQUIREMENT_ROUTING_INSTRUCTION, ROUTING_V3_INSTRUCTION, ROUTING_V4_INSTRUCTION, ROUTING_UNDERSTANDING_VERSION_V3, ROUTING_UNDERSTANDING_VERSION_V4, routingContractVersion,
  routingWireSchema, type RoutingContractVersion } from './contract';
import { BOOKING_SERVICE_INSTRUCTION, SERVICE_SELECTION_INSTRUCTION } from '../../service-selection';
import { ROUTING_SYSTEM_INSTRUCTION, RoutingBudgetRefused, type AccountedRoutingClassifier, type RoutingClassifierInput, type RoutingDispatchIdentity, type RoutingSchemaVariant } from './runtime';

/** Owner decision (Sol-first, Architecture A): semantic understanding runs on gpt-6.1-sol with EXPLICIT low reasoning effort. */
export const ROUTING_MODEL = Object.freeze({ model: 'gpt-6.1-sol' as const, reasoningEffort: 'low' as const, maxOutputTokens: 2048 as const });
/** PREPARED production money stage for Sol Understanding V2 (docs/designs/sol-understanding-ai-money-migration-package, NOT applied):
 * gpt-6.1-sol / routing / the deployed Sol card (openai-sol-standard-30m-2026-10-28), output limit = the body's max_output_tokens.
 * routingAllowanceNanoUsd: the per-message routing carve-out (Option A); the SQL row denies any routing quote above it, and the
 * knowledge-side owner ceilings are reduced by the same amount (knowledge-model-policy.ts configureRoutingTurnAllowance). */
export const ROUTING_MONEY = Object.freeze({
  model: 'gpt-6.1-sol' as const, stage: 'routing' as const, ratesVersion: 'openai-sol-standard-30m-2026-10-28' as const,
  outputTokenLimit: ROUTING_MODEL.maxOutputTokens, framingBytes: 2048, routingAllowanceNanoUsd: 100_000_000,
  // nano-USD per token; mirrors the deployed Sol rows and the prepared SQL row exactly.
  price: Object.freeze({ input: 2000, read: 100, write: 2500, output: 10000 }),
});

/** Narrow accessor shape (generic reserve/settle/unknown transition of the installed durable owner). */
export type RoutingMoneyAuthority = SolMoneyAuthority;
/** projectId: the provider project of the SAME authority that made the reservation (never read from elsewhere at dispatch time). */
export type RoutingTransport = SolTransport;

export function routingRequestBody(input: RoutingClassifierInput, version: RoutingContractVersion = routingContractVersion()): Record<string, unknown> {
  const v3 = version === ROUTING_UNDERSTANDING_VERSION_V3, v4 = version === ROUTING_UNDERSTANDING_VERSION_V4;
  const { mixedRequirements, serviceInventory, ...wireInput } = input;
  const indexed = v4 && mixedRequirements === 'indexed-v1';
  const mixed = v4 && mixedRequirements === true;
  if (indexed && input.message.length > 4000) throw new RoutingBudgetRefused('routing_indexed_message_limit');
  // Closed-set service selection v1: routing-v4 only, and only when the host offered a non-empty inventory (default off).
  const offered = v4 && serviceInventory?.services.length ? serviceInventory : undefined;
  const refs = offered?.services.map(service => service.ref);
  const extra = [indexed ? INDEXED_REQUIREMENT_INSTRUCTION : mixed ? MIXED_REQUIREMENT_ROUTING_INSTRUCTION : '',
    offered ? SERVICE_SELECTION_INSTRUCTION : '', offered?.bookingServiceRef ? BOOKING_SERVICE_INSTRUCTION : ''].filter(Boolean).join('\n');
  const name = (indexed ? 'odinlink_semantic_routing_v4_mixed_indexed_v1' : mixed ? 'odinlink_semantic_routing_v4_mixed'
    : v4 ? 'odinlink_semantic_routing_v4' : v3 ? 'odinlink_semantic_routing_v3' : 'odinlink_semantic_routing_v2') + (offered ? '_svcsel_v1' : '');
  const base = indexed ? { ...wireInput, segments: questionSegments(input.message).map(({ text }, i) => [i, text]) } : wireInput;
  const payload = offered ? { ...base, services: offered.services, servicesComplete: offered.complete,
    ...(offered.bookingServiceRef ? { bookingServiceRef: offered.bookingServiceRef } : {}) } : base;
  // Model, reasoning effort, output limit and money stage are unchanged; routing-v3 only adds one schema field and its instruction;
  // routing-v4 adds the nested premise proposal and its instruction. v2 and v3 bodies are byte-identical to before.
  return { model: ROUTING_MODEL.model, instructions: v4 ? ROUTING_SYSTEM_INSTRUCTION + '\n' + ROUTING_V3_INSTRUCTION + '\n' + ROUTING_V4_INSTRUCTION + (extra ? '\n' + extra : '')
      : v3 ? ROUTING_SYSTEM_INSTRUCTION + '\n' + ROUTING_V3_INSTRUCTION : ROUTING_SYSTEM_INSTRUCTION,
    input: JSON.stringify(payload), store: false,
    reasoning: { effort: ROUTING_MODEL.reasoningEffort }, max_output_tokens: ROUTING_MODEL.maxOutputTokens,
    text: { format: { type: 'json_schema', name, schema: routingWireSchema(version, mixedRequirements, refs), strict: true } } };
}
export const routingMaximumNanoUsd = (bodyBytes: number) => solMaximumNanoUsd(bodyBytes, ROUTING_MONEY.outputTokenLimit);
export const routingCostNanoUsd = solCostNanoUsd;
/** Production reservation-key formula (businessId, requestKey, stage), deterministic across recovery. */
export const routingReservationKey = (businessId: number, requestKey: string) => solReservationKey(businessId, requestKey, ROUTING_MONEY.stage);

/** Routing's own error contract on the shared accounted Sol stage (unchanged messages and classes). */
const ROUTING_FAILURES: Readonly<Record<SolStageFailure, () => Error>> = Object.freeze({
  // The prepared money stage prices ROUTING_MONEY.model only. A body for any other model (today: Sol) is refused before any hold.
  model: () => new RoutingBudgetRefused('routing_money_stage_not_prepared_for_model'),
  owner: () => new RoutingBudgetRefused('routing_money_owner_missing'),
  project: () => new RoutingBudgetRefused('routing_provider_project_missing'),
  request_key: () => new RoutingBudgetRefused('routing_request_key_invalid'),
  request_budget: () => new RoutingBudgetRefused('routing_request_budget'),
  reserve_uncertain: () => new RoutingBudgetRefused('routing_reserve_uncertain'),
  denied: () => new RoutingBudgetRefused('routing_money_denied'),
  transport_deadline: () => new Error('routing_transport_deadline'),
  receipt_invalid: () => new Error('routing_provider_receipt_invalid'),
  settlement_unconfirmed: () => new Error('routing_settlement_unconfirmed'),
  incomplete: () => new Error('routing_provider_incomplete'),
  output_missing: () => new Error('routing_output_missing'),
});
const ROUTING_STAGE = Object.freeze({ stage: ROUTING_MONEY.stage, outputTokenLimit: ROUTING_MONEY.outputTokenLimit,
  stageCapNanoUsd: ROUTING_MONEY.routingAllowanceNanoUsd, fail: (kind: SolStageFailure) => ROUTING_FAILURES[kind]() });

// text.format.name must match ^[A-Za-z0-9_-]{1,64}$ (OpenAI Responses). The 66-character indexed service-selection name was rejected
// before inference in production (deploy 66afdc6); routing-contract.test.ts asserts every variant against the provider contract.
const schemaVariants = new Map<string, RoutingSchemaVariant>([
  ['odinlink_semantic_routing_v2', 'routing-v2'], ['odinlink_semantic_routing_v3', 'routing-v3'],
  ['odinlink_semantic_routing_v4_mixed_indexed_v1', 'routing-v4-mixed-indexed-v1'],
  ['odinlink_semantic_routing_v4', 'routing-v4'], ['odinlink_semantic_routing_v4_mixed', 'routing-v4-mixed'],
  ['odinlink_semantic_routing_v4_svcsel_v1', 'routing-v4-service-selection-v1'],
  ['odinlink_semantic_routing_v4_mixed_svcsel_v1', 'routing-v4-mixed-service-selection-v1'],
  ['odinlink_semantic_routing_v4_mixed_indexed_v1_svcsel_v1', 'routing-v4-mixed-indexed-v1-service-selection-v1'],
]);

/** Diagnostic variant reported for a request's text.format.name (undefined: not a known routing schema). */
export const routingSchemaVariantOf = (name: string): RoutingSchemaVariant | undefined => schemaVariants.get(name);

export function createAccountedRoutingClassifier(deps: Readonly<{ authority: (businessId: number) => RoutingMoneyAuthority | undefined; transport: RoutingTransport;
  /** Request body builder (default: the Sol understanding body). The money stage must match the body's model exactly. */
  body?: (input: RoutingClassifierInput) => Record<string, unknown> }>):
  AccountedRoutingClassifier {
  const classifier: AccountedRoutingClassifier = {
    async classify(input, identity: RoutingDispatchIdentity, signal, completion) {
      const body = (deps.body ?? routingRequestBody)(input);
      try {
        const name = (body.text as { format?: { name?: unknown } } | undefined)?.format?.name;
        completion?.observeSchema?.(typeof name === 'string' ? schemaVariants.get(name) ?? 'other' : 'other');
      } catch { /* Diagnostics cannot change the outcome. */ }
      const { output } = await runAccountedSolStage({ stage: ROUTING_STAGE, body, identity, owner: body.model === ROUTING_MONEY.model
        ? deps.authority(identity.businessId) : undefined, transport: deps.transport, signal, completion });
      return { output };
    },
  };
  return {
    classify: (input, identity, signal, completion) => metaOwnerCanarySpendActive()
      ? runMetaCanaryPaidStage(() => classifier.classify(input, identity, signal, completion))
      : classifier.classify(input, identity, signal, completion),
  };
}

/** One dispatch, no SDK retries, project header + echo check (a mismatch is an uncertain outcome: exposure retained by the caller). */
export function createRoutingResponsesTransport(input: Readonly<{ projectId: string; timeoutMs: number;
  client: () => { responses: { create(body: any, options: any): { withResponse(): Promise<{ data: any; response: { status: number; headers: { get(n: string): string | null } } }> } } } }>): RoutingTransport {
  return async (body, signal, projectId) => {
    // Bound to the reserving authority's project: a different project is refused before any client or dispatch.
    if (projectId !== input.projectId) throw new Error('routing_project_binding');
    const { data, response } = await input.client().responses.create(body, { signal, timeout: input.timeoutMs, maxRetries: 0,
      headers: { 'OpenAI-Project': input.projectId } }).withResponse();
    if (response.headers.get('openai-project') !== input.projectId) throw new Error('routing_project_mismatch');
    return { status: response.status, json: data };
  };
}
