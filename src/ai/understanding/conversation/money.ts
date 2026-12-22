/**
 * Managed general conversation: the financially accounted Sol stage `conversation` (docs/designs/conversation-ai-money-migration-package,
 * PREPARED, NOT APPLIED). It reuses the shared accounted Sol executor (src/ai/understanding/accounted-sol-stage.ts) exactly as semantic
 * routing does: full conservative reservation before the single dispatch, no retries, provider project bound to the reserving
 * authority, exact receipt settlement, unknown exposure retained after any uncertain outcome. The database additionally requires this
 * message's settled routing row and refuses any other paid stage for the message.
 *
 * Dispatch needs a server-minted, single-use permit bound to the exact tenant, canonical request key, turn, stage, model, provider
 * project and request body hash. A boolean or a forged object never authorizes a dispatch.
 */
import { createHash } from 'node:crypto';
import { runMetaCanaryPaidStage, metaOwnerCanarySpendActive } from '../../owner-canary-spend';
import { runAccountedSolStage, SOL_MONEY, solMaximumNanoUsd, type SolMoneyAuthority, type SolStageCompletion, type SolStageFailure,
  type SolStageIdentity, type SolTransport } from '../accounted-sol-stage';

export const CONVERSATION_MONEY = Object.freeze({
  stage: 'conversation' as const, model: SOL_MONEY.model, ratesVersion: SOL_MONEY.ratesVersion, reasoningEffort: 'low' as const,
  /** Must equal the SQL row's output limit; bounds visible AND reasoning output. */
  outputTokenLimit: 1024 as const,
  /** USD 0.05 per conversation request (the SQL row denies above it). */
  requestCapNanoUsd: 50_000_000,
  /** Bound on the serialized request body (UTF-8 bytes); the worst case is solMaximumNanoUsd(12000, 1024) = 45,360,000 nano-USD. */
  maxBodyBytes: 12_000,
  /** Reservation-local turn bound: routing allowance (USD 0.10) + one conversation request (USD 0.05). Applies only to the conversation
   * reservation's own check; it is not an account, operator, plan or tenant ceiling and never affects another stage. */
  generalTurnBoundNanoUsd: 150_000_000,
});
export const conversationMaximumNanoUsd = (bodyBytes: number) => solMaximumNanoUsd(bodyBytes, CONVERSATION_MONEY.outputTokenLimit);

/** Truthful, content-free categories for every managed-conversation refusal or failure (AiReliabilityError-compatible). */
export type ConversationFailure = 'BUDGET_REFUSED' | 'RESERVATION_UNCERTAIN' | 'INVALID_PERMIT' | 'PROVIDER_FAILURE' | 'TIMEOUT' |
  'RECEIPT_INVALID' | 'SETTLEMENT_UNCERTAIN' | 'UNSAFE_OUTPUT' | 'NOT_INSTALLED' | 'REQUEST_TOO_LARGE';
export class ConversationStageError extends Error {
  constructor(readonly failure: ConversationFailure, readonly reason: string) { super(`conversation_${reason}`); this.name = 'ConversationStageError'; }
}
const FAILURES: Readonly<Record<SolStageFailure, [ConversationFailure, string]>> = Object.freeze({
  model: ['INVALID_PERMIT', 'model_mismatch'], owner: ['BUDGET_REFUSED', 'money_owner_missing'], project: ['BUDGET_REFUSED', 'provider_project_missing'],
  request_key: ['INVALID_PERMIT', 'request_key_invalid'], request_budget: ['BUDGET_REFUSED', 'request_budget'],
  reserve_uncertain: ['RESERVATION_UNCERTAIN', 'reserve_uncertain'], denied: ['BUDGET_REFUSED', 'money_denied'],
  transport_deadline: ['TIMEOUT', 'transport_deadline'], receipt_invalid: ['RECEIPT_INVALID', 'provider_receipt_invalid'],
  settlement_unconfirmed: ['SETTLEMENT_UNCERTAIN', 'settlement_unconfirmed'], incomplete: ['PROVIDER_FAILURE', 'provider_incomplete'],
  output_missing: ['PROVIDER_FAILURE', 'output_missing'],
});
/** Error mapping shared by every accounted reply stage. */
export const CONVERSATION_STAGE_ERRORS = Object.freeze({
  fail: (kind: SolStageFailure) => new ConversationStageError(...FAILURES[kind]),
  // Phase decides the category: a failure after a validated receipt is settlement uncertainty (never a provider failure or timeout);
  // before a receipt it is a dispatch failure or timeout. The exposure is retained in both, by the shared executor.
  classify: (phase: 'dispatch' | 'settlement', error: unknown, unknownRecorded: boolean, aborted: boolean) => {
    const suffix = unknownRecorded ? '' : '_unknown_unrecorded';
    if (phase === 'settlement') {
      const kind = error instanceof ConversationStageError ? error.reason : aborted || /abort|timeout|deadline/iu.test(String((error as any)?.message ?? error))
        ? 'settlement_timeout' : 'settlement_error';
      return new ConversationStageError('SETTLEMENT_UNCERTAIN', kind + suffix);
    }
    if (error instanceof ConversationStageError) return unknownRecorded ? error : new ConversationStageError(error.failure, error.reason + suffix);
    // The generator's existing dispatch mapping, unchanged: aborted or timed out -> TIMEOUT, otherwise PROVIDER_FAILURE.
    const timeout = aborted || /abort|timeout|deadline/iu.test(String((error as any)?.message ?? error));
    return new ConversationStageError(timeout ? 'TIMEOUT' : 'PROVIDER_FAILURE', (aborted ? 'aborted' : timeout ? 'provider_timeout' : 'provider_error') + suffix);
  } });
const STAGE = Object.freeze({ stage: CONVERSATION_MONEY.stage, outputTokenLimit: CONVERSATION_MONEY.outputTokenLimit,
  stageCapNanoUsd: CONVERSATION_MONEY.requestCapNanoUsd, turnBoundNanoUsd: CONVERSATION_MONEY.generalTurnBoundNanoUsd,
  ...CONVERSATION_STAGE_ERRORS });

// ------------------------------------------------------------------------------------------------ single-use permit
export type ConversationPermit = Readonly<{ kind: 'managed-conversation-permit'; requestKey: string }>;
type PermitState = { identity: SolStageIdentity; providerProjectId: string; requestSha256: string; consumed: boolean };
const permits = new WeakMap<object, PermitState>();
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
/** Server-side only: binds one dispatch to the exact tenant, canonical request, turn, provider project and request body. */
export function mintConversationPermit(identity: SolStageIdentity, owner: SolMoneyAuthority, body: Record<string, unknown>): ConversationPermit {
  if (!owner.providerProjectId) throw new ConversationStageError('BUDGET_REFUSED', 'provider_project_missing');
  const permit = Object.freeze({ kind: 'managed-conversation-permit' as const, requestKey: identity.requestKey });
  permits.set(permit, { identity: Object.freeze({ ...identity }), providerProjectId: owner.providerProjectId, requestSha256: sha(JSON.stringify(body)), consumed: false });
  return permit;
}
function consumePermit(permit: ConversationPermit | undefined, identity: SolStageIdentity, owner: SolMoneyAuthority | undefined, body: Record<string, unknown>): void {
  const state = permit && permits.get(permit);
  if (!state) throw new ConversationStageError('INVALID_PERMIT', 'permit_missing');
  if (state.consumed) throw new ConversationStageError('INVALID_PERMIT', 'permit_reused');
  if (state.identity.businessId !== identity.businessId || state.identity.requestKey !== identity.requestKey || state.identity.turnId !== identity.turnId ||
      !owner || owner.providerProjectId !== state.providerProjectId || state.requestSha256 !== sha(JSON.stringify(body)) ||
      body.model !== CONVERSATION_MONEY.model || (Array.isArray(body.tools) && body.tools.length > 0) || 'tools' in body)
    throw new ConversationStageError('INVALID_PERMIT', 'permit_mismatch');
  state.consumed = true;
}

export type ManagedConversationGenerator = Readonly<{
  generate(body: Record<string, unknown>, identity: SolStageIdentity, permit: ConversationPermit, signal: AbortSignal,
    completion: SolStageCompletion): Promise<unknown>;
  owner(businessId: number): SolMoneyAuthority | undefined;
}>;

/** The accounted generator. Inside a Meta owner scope a failure marks the scope's paid stages failed (exactly as routing). */
export function createManagedConversationGenerator(deps: Readonly<{ authority: (businessId: number) => SolMoneyAuthority | undefined;
  transport: SolTransport }>): ManagedConversationGenerator {
  const run = async (body: Record<string, unknown>, identity: SolStageIdentity, permit: ConversationPermit, signal: AbortSignal,
    completion: SolStageCompletion) => {
    const owner = deps.authority(identity.businessId);
    consumePermit(permit, identity, owner, body);
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > CONVERSATION_MONEY.maxBodyBytes) throw new ConversationStageError('REQUEST_TOO_LARGE', 'request_too_large');
    try {
      return (await runAccountedSolStage({ stage: STAGE, body, identity, owner, transport: deps.transport, signal, completion })).output;
    } catch (error) {
      if (error instanceof ConversationStageError) throw error;
      // A dispatched request that failed or timed out: exposure already retained as unknown by the shared executor.
      const message = String((error as any)?.message ?? error);
      throw new ConversationStageError(signal.aborted || /abort|timeout|deadline/iu.test(message) ? 'TIMEOUT' : 'PROVIDER_FAILURE',
        signal.aborted ? 'aborted' : 'provider_error');
    }
  };
  return Object.freeze({
    owner: deps.authority,
    generate: (body: Record<string, unknown>, identity: SolStageIdentity, permit: ConversationPermit, signal: AbortSignal, completion: SolStageCompletion) =>
      metaOwnerCanarySpendActive() ? runMetaCanaryPaidStage(() => run(body, identity, permit, signal, completion)) : run(body, identity, permit, signal, completion),
  });
}
