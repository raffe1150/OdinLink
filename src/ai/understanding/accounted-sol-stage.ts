/**
 * One financially accounted Sol dispatch through the EXISTING odin_ai_money_v1 durable authority, shared by semantic routing and
 * managed general conversation. Reserve the conservative maximum before dispatch; one dispatch, no retries; verify the provider
 * project; validate the receipt; settle the exact receipt; retain the FULL reservation as unknown exposure after any uncertain outcome.
 * The sequence and checks are exactly the ones semantic routing has used since sol-routing-stage-v1; only the stage, its output limit,
 * its per-request cap, the turn bound and the error mapping are parameters.
 */
import { createHash } from 'node:crypto';
import { assertMetaCanaryDispatchCurrent, assertMetaCanarySpendKey, metaOwnerCanarySpendActive } from '../owner-canary-spend';
import { abortKnowledgeWork } from '../knowledge-timing-policy';

/** The deployed Sol card (openai-sol-standard-30m-2026-10-28), nano-USD per token; mirrors the SQL rows exactly. */
export const SOL_MONEY = Object.freeze({ model: 'gpt-6.1-sol' as const, ratesVersion: 'openai-sol-standard-30m-2026-10-28' as const,
  framingBytes: 2048, maxInputTokenProxy: 272_000, price: Object.freeze({ input: 2000, read: 100, write: 2500, output: 10000 }) });

/** A rate card of the durable authority. Sol is the default; another card needs its own approved SQL row. */
export type MoneyCard = Readonly<{ model: string; ratesVersion: string; framingBytes: number; maxInputTokenProxy: number;
  price: Readonly<{ input: number; read: number; write: number; output: number }> }>;
/** The exact settled receipt of one dispatch (content-free). */
export type SettledStageUsage = Readonly<{ inputTokens: number; outputTokens: number; reasoningTokens: number; cachedTokens: number;
  cacheWriteTokens: number; estimatedNanoUsd: number }>;

/** Narrow accessor shape (generic reserve/settle/unknown transition of the installed durable owner). */
export type SolMoneyAuthority = Readonly<{
  id: string; approvalReference: string; providerProjectId?: string; maximumRequestNanoUsd: number; maximumTurnNanoUsd: number;
  transition(command: 'reserve' | 'settle' | 'unknown', payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}>;
/** projectId: the provider project of the SAME authority that made the reservation (never read from elsewhere at dispatch time). */
export type SolTransport = (body: Record<string, unknown>, signal: AbortSignal, projectId: string, deadlineAt?: number, milestones?: Readonly<{ dispatched(): void; headers(): void }>,
  adaptiveRouting?: boolean) => Promise<Readonly<{ status: number; json: any }>>;
export type SolStageIdentity = Readonly<{ businessId: number; requestKey: string; turnId: string }>;
export type SolStageFailure = 'model' | 'owner' | 'project' | 'request_key' | 'request_budget' | 'reserve_uncertain' | 'denied' |
  'transport_deadline' | 'receipt_invalid' | 'settlement_unconfirmed' | 'incomplete' | 'output_missing';
export type SolRoutingMilestone = 'authorization_start' | 'authorized' | 'reservation_start' | 'reservation_ok' | 'reservation_refused' | 'reservation_uncertain' |
  'binding_start' | 'binding_ok' | 'binding_failed' | 'transport_start' | 'provider_dispatch' | 'response_headers' | 'receipt_complete' | 'receipt_valid' |
  'settlement_start' | 'settlement_ok' | 'settlement_failed' | 'transport_failed' | 'sdk_timeout';
export type SolStageCompletion = Readonly<{ mixedCurrent?: () => Promise<boolean>; transportDeadlineAt: number; signal?: AbortSignal; acceptReceipt(): void;
  observe?: (stage: SolRoutingMilestone) => void }>;

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const bytes = (v: string) => Buffer.byteLength(v, 'utf8');
/** Conservative maximum: every input token proxied by one UTF-8 byte of the wire body plus framing, priced at the cache-write rate
 * (the highest input rate), plus the full output limit (visible AND reasoning tokens on the Responses API) at the output rate. */
export const solMaximumNanoUsd = (bodyBytes: number, outputTokenLimit: number, card: MoneyCard = SOL_MONEY) =>
  (bodyBytes + card.framingBytes) * card.price.write + outputTokenLimit * card.price.output;
export function solCostNanoUsd(u: Readonly<{ inputTokens: number; cachedTokens: number; cacheWriteTokens: number; outputTokens: number }>,
  card: MoneyCard = SOL_MONEY) {
  const p = card.price;
  return (u.inputTokens - u.cachedTokens - u.cacheWriteTokens) * p.input + u.cachedTokens * p.read + u.cacheWriteTokens * p.write + u.outputTokens * p.output;
}
/** Production reservation-key formula (businessId, requestKey, stage), deterministic across recovery and replay. */
export const solReservationKey = (businessId: number, requestKey: string, stage: string) => sha(JSON.stringify([businessId, requestKey, stage]));

export type AccountedSolStage = Readonly<{
  stage: string; outputTokenLimit: number; stageCapNanoUsd: number;
  /** Extra per-reservation turn bound (the quote's maximumTurnNanoUsd is least(owner turn cap, this)). Omit for the owner cap. */
  turnBoundNanoUsd?: number;
  /** Omit for the Sol card. */
  card?: MoneyCard;
  /** Called once with the receipt after it settled, also when the reply itself is then unusable. */
  settled?: (usage: SettledStageUsage) => void;
  fail: (kind: SolStageFailure) => Error;
  /** Optional classification of a failure after the reservation, by execution phase ('dispatch': the provider request, before a
   * receipt; 'settlement': the settle transition of a validated receipt). `unknownRecorded` is false when the unknown transition
   * itself failed (the hold then stays counted at its full maximum). Omitted (semantic routing): the error is rethrown unchanged. */
  classify?: (phase: 'dispatch' | 'settlement', error: unknown, unknownRecorded: boolean, aborted: boolean) => Error;
}>;

/** Returns the parsed structured output of exactly one accounted dispatch. */
export async function runAccountedSolStage(input: Readonly<{ stage: AccountedSolStage; body: Record<string, unknown>; identity: SolStageIdentity;
  owner: SolMoneyAuthority | undefined; transport: SolTransport; signal: AbortSignal; completion?: SolStageCompletion }>): Promise<{ output: unknown; requestSha256: string }> {
  const { stage, body, identity, owner, signal, completion } = input;
  const observe = completion?.observe, card = stage.card ?? SOL_MONEY;
  observe?.('authorization_start');
  if (body.model !== card.model) throw stage.fail('model');
  if (!owner) throw stage.fail('owner');
  // The provider project is bound to the reserving authority; without one nothing is reserved or dispatched.
  if (!owner.providerProjectId || !/^proj_[A-Za-z0-9_-]+$/u.test(owner.providerProjectId)) throw stage.fail('project');
  if (!/^[a-f0-9]{64}$/.test(identity.requestKey)) throw stage.fail('request_key');
  assertMetaCanarySpendKey(identity.businessId, identity.requestKey, owner.providerProjectId);
  const text = JSON.stringify(body), requestSha256 = sha(text);
  const turnBound = stage.turnBoundNanoUsd === undefined ? owner.maximumTurnNanoUsd : Math.min(owner.maximumTurnNanoUsd, stage.turnBoundNanoUsd);
  const quote = { ownerId: owner.id, approvalReference: owner.approvalReference, ratesVersion: card.ratesVersion, model: card.model,
    stage: stage.stage, businessId: identity.businessId, requestKey: identity.requestKey, requestSha256,
    reservationKey: solReservationKey(identity.businessId, identity.requestKey, stage.stage), turnId: identity.turnId,
    inputTokenProxy: bytes(text) + card.framingBytes, outputTokenLimit: stage.outputTokenLimit,
    maximumNanoUsd: solMaximumNanoUsd(bytes(text), stage.outputTokenLimit, card), maximumRequestNanoUsd: owner.maximumRequestNanoUsd, maximumTurnNanoUsd: turnBound,
    ...(owner.providerProjectId ? { providerProjectId: owner.providerProjectId } : {}) };
  if (quote.inputTokenProxy > card.maxInputTokenProxy || quote.maximumNanoUsd > owner.maximumRequestNanoUsd || quote.maximumNanoUsd > turnBound ||
    quote.maximumNanoUsd > stage.stageCapNanoUsd) throw stage.fail('request_budget');
  observe?.('authorized');
  signal.throwIfAborted();
  let hold: any;
  observe?.('reservation_start');
  try { hold = await abortKnowledgeWork(owner.transition('reserve', { quote }, signal), signal); }
  catch {
    observe?.('reservation_uncertain');
    await owner.transition('unknown', { id: null, quote }).catch(() => undefined);
    throw stage.fail('reserve_uncertain');
  }
  if (!hold || typeof hold.id !== 'string' && typeof hold.id !== 'number' || hold.denied) {
    observe?.('reservation_refused');
    throw stage.fail('denied');
  }
  observe?.('reservation_ok');
  const id = String(hold.id);
  let response: Readonly<{ status: number; json: any }>;
  let transportStarted = false;
  try {
    // Keep the existing Meta binding check last, immediately before dispatch.
    const mixedCurrent = stage.stage === 'routing' ? completion?.mixedCurrent : undefined;
    if (mixedCurrent && !await abortKnowledgeWork(mixedCurrent(), signal)) throw new Error('routing_intake_stale');
    if (metaOwnerCanarySpendActive()) {
      observe?.('binding_start');
      try {
        await abortKnowledgeWork(assertMetaCanaryDispatchCurrent(), signal);
        observe?.('binding_ok');
      } catch (error) {
        observe?.('binding_failed');
        throw error;
      }
    }
    signal.throwIfAborted();
    if (completion && Date.now() >= completion.transportDeadlineAt) throw stage.fail('transport_deadline');
    transportStarted = true;
    observe?.('transport_start');
    response = await abortKnowledgeWork(input.transport(body, signal, owner.providerProjectId, completion?.transportDeadlineAt,
      observe ? { dispatched: () => observe('provider_dispatch'), headers: () => observe('response_headers') } : undefined, !!mixedCurrent), signal);
    observe?.('receipt_complete');
    completion?.acceptReceipt();
  }
  catch (error) { // uncertain exposure: never release
    if (transportStarted) observe?.(error instanceof Error && error.constructor.name === 'APIConnectionTimeoutError' ? 'sdk_timeout' : 'transport_failed');
    const recorded = await owner.transition('unknown', { id, quote }).then(() => true, () => false);
    throw stage.classify ? stage.classify('dispatch', error, recorded, signal.aborted) : error;
  }
  const j = response.json, u = j?.usage;
  const n = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : NaN);
  const usageCore = { inputTokens: n(u?.input_tokens), outputTokens: n(u?.output_tokens ?? 0), reasoningTokens: n(u?.output_tokens_details?.reasoning_tokens ?? 0),
    cachedTokens: n(u?.input_tokens_details?.cached_tokens ?? 0), cacheWriteTokens: n(u?.input_tokens_details?.cache_write_tokens ?? 0) };
  const valid = response.status === 200 && typeof j?.id === 'string' && /^resp_[A-Za-z0-9_-]+$/.test(j.id) && Object.values(usageCore).every(Number.isFinite) &&
    usageCore.inputTokens <= quote.inputTokenProxy && usageCore.outputTokens <= stage.outputTokenLimit &&
    usageCore.cachedTokens + usageCore.cacheWriteTokens <= usageCore.inputTokens && usageCore.reasoningTokens <= usageCore.outputTokens;
  if (!valid) { await owner.transition('unknown', { id, quote }).catch(() => undefined); throw stage.fail('receipt_invalid'); }
  observe?.('receipt_valid');
  const usage = { model: card.model, ownerId: owner.id, ratesVersion: card.ratesVersion, requestSha256, ...usageCore,
    estimatedNanoUsd: solCostNanoUsd(usageCore, card), providerResponseId: j.id, ...(owner.providerProjectId ? { providerProjectId: owner.providerProjectId } : {}) };
  observe?.('settlement_start');
  try {
    const settlementSignal = completion?.signal ?? signal;
    settlementSignal.throwIfAborted();
    const settled: any = await abortKnowledgeWork(owner.transition('settle', { id, quote, usage }, settlementSignal), settlementSignal);
    if (!settled || settled.settled !== true) throw stage.fail('settlement_unconfirmed');
    observe?.('settlement_ok');
  } catch (error) {
    observe?.('settlement_failed');
    const recorded = await owner.transition('unknown', { id, quote }).then(() => true, () => false);
    throw stage.classify ? stage.classify('settlement', error, recorded, (completion?.signal ?? signal).aborted) : error;
  }
  stage.settled?.(Object.freeze({ ...usageCore, estimatedNanoUsd: usage.estimatedNanoUsd }));
  if (j.status !== 'completed') throw stage.fail('incomplete');
  const out = (j.output ?? []).flatMap((o: any) => o.content ?? []).find((c: any) => c.type === 'output_text')?.text;
  if (typeof out !== 'string') throw stage.fail('output_missing');
  return { output: JSON.parse(out), requestSha256 };
}
