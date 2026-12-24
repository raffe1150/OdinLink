import { CORRECTNESS_FIRST, correctnessTask } from './correctness-first';
import { configuredResultProtocol, type ConfiguredResult } from './configured-result-envelope';
import { knowledgeOperation, knowledgeOperationSignal, knowledgeExecutionDeadline, KNOWLEDGE_OPERATION_LIMITS, KnowledgeProviderUnavailable } from './knowledge-operation';
import { runOptionalDiagnostic } from '../ai/business-information-timing';
import { durableTiming, durableTraceFor, emitDurableExecutionSummary, emitDurableTiming, inDurableTrace, timeDurableWork } from './durable-knowledge-trace';
import { boundedInteger, type KnowledgeFinalizationOutcome, captureVerified, safeUnavailableKnowledge, resultDigest, requireId, snapshot, type Checkpoint, type DeliveryOutcome, type DeliveryToken,
  type KnowledgeAuthority, type KnowledgeDelivery, type KnowledgeLifecycleRepository, type KnowledgeScope, type KnowledgeTask,
  type TaskToken, type VerifiedKnowledge } from './knowledge-lifecycle';

/** A server-only Knowledge entry point. Must reuse the existing evidence-first
 * path; no Booking executor, recipient, authority boolean or raw model output.
 * Each real provider invocation must reserve an attempt immediately beforehand.
 * Checkpoints are markers, not cached planner/evidence/verification artifacts.
 */
export type KnowledgeExecutor = (task: KnowledgeTask, context: Readonly<{
  signal: AbortSignal; expiresAt: number;
  /** The worker's real compute deadline (knowledgeExecutionDeadline): `signal` aborts at it. Executors size their stages from this, never
   * from `expiresAt` (which still includes the finalization and delivery reserve). */
  deadlineAt?: number;
  progress?(stage: 'extraction' | 'verification' | null, labels?: readonly string[]): void;
  ownsLease?(): Promise<boolean>;
  reserveModelAttempt(): Promise<void>;
  checkpoint(stage: Checkpoint): Promise<void>;
}>) => Promise<VerifiedKnowledge | ConfiguredResult | null>;
export type RunnerEvent = Readonly<{ turnId: string; channel: KnowledgeScope['channel'];
  fence: number; attempt: number;
  stage: 'claimed' | 'execution_error' | 'lease_lost' | 'failed' | 'verified' | 'finalized' | 'stopped' | 'send_claimed' | 'transport_result' | 'settlement_failed' | 'settled';
  artifact?: 'fallback' | 'factually_verified';
  outcome?: DeliveryOutcome['kind']; settled?:boolean; durationMs?:number; customerDelivery: 'UNCONFIRMED' }>;

/** Inactive bounded executor, not a queue or a durable scheduler. A host must
 * discover durable work and call run/recover after startup; no constructor side
 * effects or production feature flag is enabled by this module. */
export class KnowledgeRunner {
  private active = new Map<string, { abort: AbortController; claiming: boolean }>();
  private stopped = false;
  private readonly providerWork = new Set<Promise<unknown>>();
  constructor(private readonly repository: KnowledgeLifecycleRepository, private readonly execute: KnowledgeExecutor,
    private readonly owner: string, private readonly concurrency = 2,
    private readonly telemetry?: (event: RunnerEvent) => unknown, private readonly leaseMs = 15000) {
    requireId(owner); boundedInteger(concurrency, 1, 8); boundedInteger(leaseMs, 30, 30000);
  }
  private event(task: KnowledgeTask, stage: RunnerEvent['stage'], artifact?: RunnerEvent['artifact']) {
    runOptionalDiagnostic(() => this.telemetry?.({ turnId: task.turnId, channel: task.scope.channel, fence: task.fence, attempt: task.runAttempts, stage, ...(artifact ? { artifact } : {}), customerDelivery: 'UNCONFIRMED' }));
  }
  get capacity(): number { return this.concurrency; }
  stop(): void {
    this.stopped = true;
    // A claim in flight can already have committed. Let its bounded read return
    // the fence so this worker can relinquish it without entering execution.
    for (const run of this.active.values()) if (!run.claiming) run.abort.abort();
  }
  /** Includes provider cleanup that outlived an already finalized or interrupted turn. */
  async drainProviderWork(): Promise<void> {
    await Promise.allSettled(this.providerWork);
  }
  async recover(scope: KnowledgeScope): Promise<void> {
    const tasks = await knowledgeOperation(()=>this.repository.recover(scope));
    // Bounded one scan; no recursive polling or detached retries.
    for (let i = 0; i < tasks.length; i += this.concurrency) {
      await Promise.all(tasks.slice(i, i + this.concurrency).filter(t => ['ACCEPTED', 'RUNNING', 'VERIFIED'].includes(t.state))
        .map(t => this.run(scope, t.id)));
    }
  }
  async run(scope: KnowledgeScope, taskId: string): Promise<KnowledgeDelivery | null> {
    scope = snapshot(scope);
    const key = JSON.stringify([scope, taskId]);
    if (this.stopped || this.active.has(key) || this.active.size >= this.concurrency) return null;
    const abort = new AbortController();
    const run = { abort, claiming: true };
    this.active.set(key, run);
    const inherited=knowledgeOperationSignal();const signal=AbortSignal.any([abort.signal,...(inherited?[inherited]:[])]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let leaseGuard: ReturnType<typeof setTimeout> | undefined;
    let renewing = false; let heartbeatFailure: unknown; let primaryFailure: unknown; let renewal: Promise<void> | undefined;
    let task: KnowledgeTask | null = null;
    let trace: ReturnType<typeof durableTraceFor> | undefined;
    const claimStarted = Date.now();
    try {
      const claimed = await knowledgeOperation(()=>this.repository.claim(scope, taskId, this.owner, this.leaseMs),{signal});
      run.claiming = false;
      if (!claimed) return null;
      task = claimed;
      const claimedTrace = durableTraceFor(claimed, this.providerWork);
      trace = claimedTrace;
      emitDurableTiming(claimedTrace.turn, 'worker_claimed', { durationMs: Date.now() - claimStarted, expiresAt: claimed.expiresAt,
        executionDeadlineAt: knowledgeExecutionDeadline(claimed), leaseUntil: claimed.lease?.until, priorModelAttempts: claimed.modelAttempts });
      if (this.stopped) abort.abort();
      const token: TaskToken = { taskId: claimed.id, owner: this.owner, fence: claimed.fence };
      const current = () => {
        if (signal.aborted || Date.now() >= claimed.expiresAt) throw new Error('knowledge_runner_stopped');
      };
      current();
      timer = setTimeout(() => abort.abort(), Math.max(1, claimed.expiresAt - Date.now()));
      // Last AUTHORITATIVELY confirmed lease expiry, on this host's clock: the start of the confirming request plus leaseMs (the
      // database lease begins no earlier), capped by the task expiry. Only a claim or a renewal that returned true advances it.
      let leaseConfirmedUntil = Math.min(claimStarted + this.leaseMs, claimed.expiresAt);
      const leaseMarginMs = Math.min(1000, Math.floor(this.leaseMs / 10));
      const leaseFresh = () => Date.now() + leaseMarginMs < leaseConfirmedUntil;
      // Set while the latest renewal is uncertain (errored or timed out). Only then does this worker rely on its own confirmed expiry;
      // otherwise behaviour is unchanged and the database lease remains the only authority.
      let uncertainRenewal: unknown;
      const leaseUsable = () => uncertainRenewal === undefined || leaseFresh();
      // Uncertain renewal: stop before the confirmed lease lapses (less the margin) unless a later renewal confirms it first.
      const guardLease = () => {
        if (leaseGuard) clearTimeout(leaseGuard);
        leaseGuard = setTimeout(() => {
          if (signal.aborted || leaseUsable()) return;
          heartbeatFailure ??= uncertainRenewal; this.event(claimed, 'lease_lost'); abort.abort();
        }, Math.max(1, leaseConfirmedUntil - leaseMarginMs - Date.now()));
      };
      heartbeat = setInterval(() => {
        if (renewing || signal.aborted) return;   // never overlapping renewals
        renewing = true;
        const started = Date.now();
        const record = (renewed: boolean, uncertain = false) => emitDurableTiming(claimedTrace.turn, 'worker_renewal',
          { renewed, durationMs: Date.now() - started, ...(uncertain ? { uncertain: true } : {}) });
        renewal = knowledgeOperation(()=>this.repository.renew(scope, token, this.leaseMs),{signal}).then(ok => {
          record(ok);
          if (!ok) { this.event(claimed, 'lease_lost'); abort.abort(); return; }   // explicit rejection: stop now
          leaseConfirmedUntil = Math.max(leaseConfirmedUntil, Math.min(started + this.leaseMs, claimed.expiresAt));
          uncertainRenewal = undefined; if (leaseGuard) clearTimeout(leaseGuard);
        }, error => {
          // A failed or timed-out renewal is not a renewal: the confirmed expiry stays unchanged and the lease guard still stops
          // this worker before it lapses. The next heartbeat retries; the database fences every transition meanwhile.
          if (signal.aborted) { record(false); heartbeatFailure = error; return; }   // this run is already stopping: unchanged
          record(false, true); uncertainRenewal = error;
          if (!leaseFresh()) { heartbeatFailure = error; abort.abort(); } else guardLease();
        }).finally(() => { renewing = false; });
      }, Math.max(10, Math.floor(this.leaseMs / 3)));
      this.event(claimed, 'claimed');
      return await inDurableTrace(claimedTrace, async () => {
        if (claimed.state !== 'VERIFIED') {
          let executing = true;
          let checkpoint = claimed.checkpoint;
          const order: Checkpoint[] = ['planning', 'retrieval', 'extraction'];
          const deadlineAt = knowledgeExecutionDeadline(claimed);
          const fallback = () => claimed.publicationV2 ? safeUnavailableKnowledge(claimed.input.language) : null;
          // The persisted counter cannot distinguish pre-SDK cancellation from
          // a dispatched request. A new owner must not repeat uncertain work,
          // even if its configured model or financial owner has since changed.
          const priorAttempt = claimed.runAttempts > 1 && claimed.modelAttempts > 0;
          if (claimed.publicationV2 && priorAttempt) durableTiming('recovery_final_only', { priorModelAttempts: claimed.modelAttempts });
          let result: VerifiedKnowledge | ConfiguredResult | null;
          try {
            result = claimed.publicationV2 && (claimed.finalOnly || priorAttempt || Date.now() >= deadlineAt) ? fallback()
              : await knowledgeOperation(executionSignal=>this.execute(claimed, { signal: executionSignal, expiresAt: claimed.expiresAt, deadlineAt,
                ownsLease: async () => {
                  if (executionSignal.aborted || !leaseUsable()) return false;
                  if (this.repository.ownsLease) {
                    const owned = await knowledgeOperation(() => this.repository.ownsLease!(scope, token), { signal: executionSignal });
                    return !executionSignal.aborted && owned;
                  }
                  const latest = await knowledgeOperation(() => this.repository.get(scope, taskId), { signal: executionSignal });
                  return !executionSignal.aborted && latest?.state === 'RUNNING' && latest.fence === token.fence &&
                    latest.lease?.owner === token.owner && latest.lease.until > Date.now() && latest.expiresAt > Date.now();
                },
                reserveModelAttempt: async () => {
                  if(executionSignal.aborted)throw new Error('knowledge_runner_stopped');
                  current();
                  if (!leaseUsable()) throw new Error('knowledge_lease_unconfirmed');
                  if (!await timeDurableWork('model_attempt_reservation', () =>
                    knowledgeOperation(()=>this.repository.reserveModelAttempt(scope, token),{signal:executionSignal}))) {
                    if (!claimed.publicationV2) abort.abort();
                    throw new Error('knowledge_attempt_not_reserved');
                  }
                  current();
                },
                checkpoint: async stage => {
                  if(executionSignal.aborted)throw new Error('knowledge_runner_stopped');
                  current();
                  // Recovery may recompute earlier stages, without regressing markers.
                  if (order.indexOf(stage) <= order.indexOf(checkpoint!)) return;
                  if (!await timeDurableWork('checkpoint', () =>
                    knowledgeOperation(()=>this.repository.checkpoint(scope, token, stage),{signal:executionSignal}), { stage })) {
                    // A detached optional checkpoint may race a completed execution's VERIFIED transition.
                    if (executing) abort.abort();
                    throw new Error('knowledge_checkpoint_rejected');
                  }
                  checkpoint = stage; current();
                },
              }),{signal,deadlineAt,timeoutMs:120000});
          } catch (error) {
            if (!claimed.publicationV2 || signal.aborted) throw error;
            this.event(claimed, 'execution_error');
            result = fallback();
          } finally { executing = false; }
          result ??= fallback();
          current();
          if (!result) { this.event(claimed, await knowledgeOperation(()=>this.repository.fail(scope, token),{signal}) ? 'failed' : 'lease_lost'); return null; }
          const typed = result.protocol === configuredResultProtocol;
          const accepted = await timeDurableWork('persist_result', () => knowledgeOperation(
            ()=>this.repository.verified(scope, token, result.protocol === configuredResultProtocol ? result : captureVerified(result)),{signal}),
            { independentlyVerified: result.independentlyVerified });
          if (!accepted && (!typed || !claimed.publicationV2 || !await knowledgeOperation(
            ()=>this.repository.verified(scope, token, safeUnavailableKnowledge(claimed.input.language)),{signal}))) return null;
          this.event(claimed, 'verified', !accepted || result.protocol === 'safe-unavailable-v1' ? 'fallback' : 'factually_verified');
        }
        current();
        // Repository invokes its trusted live authority dependency anew here,
        // including for recovered VERIFIED tasks. Stored flags grant no authority.
        // Phase 7D: the finalization deadline is absolute (expiry − delivery slice) for both 120 s policies; only its start moves.
        const finalizeBy = correctnessTask(claimed) ? claimed.expiresAt - CORRECTNESS_FIRST.deliveryMs : claimed.expiresAt;
        const finalizeStarted = Date.now();
        const outcome = await timeDurableWork('finalize', () =>
          knowledgeOperation(async (): Promise<KnowledgeFinalizationOutcome> => {
            if (claimed.finalizationOutcomeV1 && this.repository.finalizeWithOutcome) return this.repository.finalizeWithOutcome(scope, token);
            const delivery = await this.repository.finalize(scope, token);
            return delivery ? { kind: 'COMMITTED', delivery } : { kind: 'REFUSED', reason: 'LEGACY_UNCLASSIFIED' };
          }, { signal, deadlineAt: finalizeBy, timeoutMs: 15000 }));
        emitDurableTiming(claimedTrace.turn, 'finalization_outcome', {
          outcome: outcome.kind, ...(outcome.kind === 'REFUSED' ? { reason: outcome.reason } : {}),
          durationMs: Date.now() - finalizeStarted, sliceRemainingMs: finalizeBy - Date.now(),
        });
        if (outcome.kind === 'COMMITTED') {
          this.event(claimed, 'finalized');
          return outcome.delivery;
        }
        // Discovery owns an existing outbox. The fenced fail transition cannot
        // change a committed task if the RPC response was ambiguous.
        if (outcome.kind !== 'ALREADY_COMMITTED')
          this.event(claimed,await knowledgeOperation(()=>this.repository.fail(scope,token),{signal})?'failed':'lease_lost');
        return null;
      });
    } catch (error) {
      primaryFailure = error;
      if (task) {
        if (!this.stopped) this.event(task, 'execution_error');
        if (heartbeat) clearInterval(heartbeat);
        const token:TaskToken={taskId:task.id,owner:this.owner,fence:task.fence};
        const started = Date.now();
        let released = false;
        try {
          released = await knowledgeOperation(()=>this.repository.interrupt?.(scope,token)??Promise.resolve(false),{independent:true});
        } catch { /* If relinquishment is uncertain, recovery still uses the original lease. */ }
        if (trace) emitDurableTiming(trace.turn, 'worker_interrupted', { controlled: this.stopped, released, durationMs: Date.now() - started });
      }
      throw error;
    }
    finally {
      if (timer) clearTimeout(timer);
      if (heartbeat) clearInterval(heartbeat);
      if (leaseGuard) clearTimeout(leaseGuard);
      abort.abort();
      await renewal;
      // Content-free per-turn counters (database operations, checkpoints, renewals, reservations). Never throws.
      if (trace) emitDurableExecutionSummary(trace, { failed: primaryFailure !== undefined });
      // The host's shutdown grace bounds this wait. Let in-flight managed calls
      // record an authentic receipt or retain their hold before process exit.
      if (this.stopped && trace) await this.drainProviderWork();
      this.active.delete(key);
      if (task) this.event(task, 'stopped');
      // Repository/heartbeat errors are business errors, not swallowed telemetry.
      if (heartbeatFailure && !primaryFailure) throw heartbeatFailure;
    }
  }
}

/** Resolved only by authenticated server-side provider context. A conversation
 * key, task input, or unvalidated stored artifact cannot be used as a recipient.
 * The future native bridge must enforce channel eligibility and account binding.
 */
export type TrustedDeliveryTarget = Readonly<{ recipient: string; channel: KnowledgeScope['channel']; providerAccount: string; businessId?: number; conversationId?: string; taskId?: string }>;
export interface GuardedKnowledgeTransport {
  authorize: KnowledgeAuthority;
  resolve(task: KnowledgeTask): Promise<TrustedDeliveryTarget | null>;
  eligible(task: KnowledgeTask, target: TrustedDeliveryTarget): Promise<boolean>;
  send(target: TrustedDeliveryTarget, text: string, signal: AbortSignal, token?: DeliveryToken, beginDispatch?: () => boolean): Promise<DeliveryOutcome>;
  /** Declares that send calls beginDispatch synchronously, immediately before its one provider request, and makes no request when it
   * returns false. Only then can an interrupted send be told apart: never requested (retryable) or possibly accepted (never re-sent). */
  readonly reportsDispatch?: true;
  /** Declares that send itself calls authorize(task, 'send') after re-reading
   * its target and before any provider request, and that a denial or an
   * authority exception returns DEFINITIVELY_UNSENT, retryable exactly when the
   * result is a sourced publication-v2 result (one that may be withdrawn) or the
   * provider itself could not be asked. A
   * runner check just before send would repeat that full provider
   * authorization with the same outcome. */
  readonly authorizesDispatch?: true;
}

/** One bounded delivery attempt. Only definitively-unsent outcomes may retry;
 * factual settlement has its own bounded window and grants no send authority. */
export async function deliverKnowledge(repository: KnowledgeLifecycleRepository, transport: GuardedKnowledgeTransport,
  scope: KnowledgeScope, taskId: string, deliveryId: string, owner: string,
  telemetry?: (event: RunnerEvent) => unknown, stopSignal?: AbortSignal): Promise<Readonly<{ outcome: DeliveryOutcome; settled: boolean; settlementError?: unknown }> | null> {
  requireId(owner); scope=snapshot(scope);
  const started=Date.now();const inherited=knowledgeOperationSignal();
  const signal=AbortSignal.any([...(stopSignal?[stopSignal]:[]),...(inherited?[inherited]:[])]);
  if(signal.aborted)return null;
  let deadlineAt=started+KNOWLEDGE_OPERATION_LIMITS.deliveryMs;
  const step=<T>(work:(signal:AbortSignal)=>PromiseLike<T>)=>knowledgeOperation(work,{signal,deadlineAt,timeoutMs:KNOWLEDGE_OPERATION_LIMITS.deliveryMs});
  let task:KnowledgeTask|null;
  let target:TrustedDeliveryTarget|null;
  let delivery:KnowledgeDelivery|null;
  const canWithdraw = () => !!task?.publicationV2 && !!task.result?.sources.length && !!repository.withdrawFinal;
  const authorized = (candidate: KnowledgeTask) => step(async () => {
    try { return await transport.authorize(candidate, 'send'); }
    catch (error) { if (canWithdraw() && !(error instanceof KnowledgeProviderUnavailable)) return false; throw error; }
  });
  try {
    task=await step(()=>repository.get(scope,taskId));
    if(!task){
      if(repository.rejectDelivery)await knowledgeOperation(()=>repository.rejectDelivery!(scope,taskId,deliveryId),{independent:true});
      return null;
    }
    deadlineAt=Math.min(deadlineAt,task.expiresAt);
    emitDurableTiming({ turnId: task.turnId, acceptedAt: task.acceptedAt, channel: scope.channel },
      'delivery_started', { durationMs: Date.now() - started, deadlineAt });
    const reject=async()=>{if(repository.rejectDelivery)await knowledgeOperation(()=>repository.rejectDelivery!(scope,taskId,deliveryId),{independent:true});return null;};
    const resolved=await step(()=>transport.resolve(task));
    target=resolved?Object.freeze({recipient:resolved.recipient,channel:resolved.channel,providerAccount:resolved.providerAccount,
    ...(resolved.businessId!==undefined?{businessId:resolved.businessId}:{}),...(resolved.conversationId?{conversationId:resolved.conversationId}:{}),
    ...(resolved.taskId?{taskId:resolved.taskId}:{})}):null;
    if(!target || typeof target.recipient!=='string' || !/^[^\u0000-\u0020\u007f]{1,256}$/u.test(target.recipient) || target.channel!==scope.channel || target.providerAccount!==scope.providerAccount ||
    !await step(()=>transport.eligible(task,target)))return reject();
    // A claim lease and a withdrawal each require this same authority's live
    // approval (of the stored result, or of the safe result), so a granted
    // claim or withdrawal is that check. Only a refusal pays for a separate
    // evaluation, to tell stale facts or an unauthorizable safe result apart
    // from a lost claim or transition.
    const claimAuthorized = repository.claimAuthority !== undefined && repository.claimAuthority === transport.authorize;
    const withdraw = async () => {
      if (!canWithdraw()) { await reject(); return false; }
      const safe = safeUnavailableKnowledge(task!.input.language);
      const safeAuthorized = () => step(() => transport.authorize({ ...task!, result: safe, resultDigest: resultDigest(safe) }, 'send'));
      if (!claimAuthorized && !await safeAuthorized()) { await reject(); return false; }
      const withdrawn = await step(() => repository.withdrawFinal!(scope, taskId, deliveryId));
      if (!withdrawn) {
        if (claimAuthorized && !await safeAuthorized()) await reject();
        return false;
      }
      task = withdrawn; return true;
    };
    const claim = () => step(() => repository.claimDelivery(scope, deliveryId, owner, 15000));
    if (!claimAuthorized && !await authorized(task) && !await withdraw()) return null;
    delivery = await claim();
    if (!delivery && claimAuthorized && !await authorized(task)) {
      if (!await withdraw()) return null;
      delivery = await claim();
    }
    if(!delivery || delivery.taskId!==taskId || !delivery.lease)return null;
    emitDurableTiming({ turnId: task.turnId, acceptedAt: task.acceptedAt, channel: scope.channel },
      'delivery_claimed', { durationMs: Date.now() - started, deliveryFence: delivery.fence, deliveryAttempt: delivery.attempts });
    deadlineAt=Math.min(deadlineAt,delivery.lease.until);
  } catch(error) {
    try { await knowledgeOperation(()=>repository.deferDelivery?.(scope,taskId,deliveryId)??Promise.resolve(false),{independent:true}); } catch {}
    throw error;
  }
  const token={deliveryId,owner,fence:delivery.fence};
  const event=(stage:RunnerEvent['stage'],outcome?:DeliveryOutcome['kind'],settled?:boolean)=>{
    const durationMs = Date.now() - started;
    emitDurableTiming({ turnId: task.turnId, acceptedAt: task.acceptedAt, channel: scope.channel }, `delivery_${stage}`,
      { durationMs, deliveryFence: delivery.fence, deliveryAttempt: delivery.attempts, outcome, settled, deadlineAt });
    runOptionalDiagnostic(()=>telemetry?.({turnId:task.turnId,channel:scope.channel,fence:delivery.fence,attempt:delivery.attempts,stage,
      ...(outcome?{outcome}:{}),...(settled!==undefined?{settled}:{}),durationMs,customerDelivery:'UNCONFIRMED'}));
  };
  const settle=async(outcome:DeliveryOutcome)=>{
    try {
      const settled=await knowledgeOperation(()=>repository.settleDelivery(scope,token,outcome),{independent:true});
      event(settled?'settled':'settlement_failed',outcome.kind,settled);return {outcome,settled};
    } catch(settlementError){event('settlement_failed',outcome.kind,false);return {outcome,settled:false,settlementError};}
  };
  // Another worker may have withdrawn stale facts between our task read and claim.
  if (delivery.kind === 'final' && task.publicationV2 && delivery.text !== task.result?.text) {
    try { task = await step(() => repository.get(scope, taskId)) ?? task; }
    catch { return settle({ kind: 'DEFINITIVELY_UNSENT', retryable: true }); }
  }
  if(delivery.kind!=='final' || !task.result || delivery.text!==task.result.text){
    await settle({kind:'DEFINITIVELY_UNSENT',retryable:false});return null;
  }
  let entered=false;
  // Without the transport's declaration, entering it may already have reached the provider.
  let dispatched=false;let closed=false;
  const beginDispatch=()=>{if(closed)return false;dispatched=true;return true;};
  const interrupted=()=>signal.aborted || Date.now()>=deadlineAt;
  // Running out of time before the provider request says nothing against the stored answer. A retry repeats every check.
  const neverRequested:DeliveryOutcome={kind:'DEFINITIVELY_UNSENT',retryable:true};
  try {
    if(interrupted())return settle(neverRequested);
    if(!await step(()=>transport.eligible(task,target)))
      return settle({kind:'DEFINITIVELY_UNSENT',retryable:false});
    // A dispatch-authorizing transport performs this exact check closer to the
    // provider request, with the same DEFINITIVELY_UNSENT outcomes.
    if (transport.authorizesDispatch !== true && !await authorized(task))
      return settle({kind:'DEFINITIVELY_UNSENT',retryable:canWithdraw()});
    if (interrupted()) return settle(neverRequested);
    event('send_claimed');entered=true;
    const outcome=await knowledgeOperation(sendSignal=>transport.send(target!,delivery!.text,sendSignal,token,beginDispatch),{signal,deadlineAt,timeoutMs:KNOWLEDGE_OPERATION_LIMITS.deliveryMs,factualResult:true});
    event('transport_result',outcome.kind);return settle(outcome);
  } catch(error){
    // Timeouts/exceptions after the provider request can follow remote acceptance.
    // No retry is authorized then, including when settlement itself is unavailable.
    // Closing first keeps a send that is still running from starting its request later.
    closed=true;
    await settle(entered && (dispatched || transport.reportsDispatch!==true)?{kind:'AMBIGUOUS'}:neverRequested);
    throw error;
  }
}
