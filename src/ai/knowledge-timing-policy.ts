import { CORRECTNESS_FIRST as cf } from '../p2/correctness-first';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { AiRequestQueue } from './request-queue';

/** Experimental, explicit opt-in. No booking, durable, web or voice defaults change. */
export const ACCURACY_FIRST_POLICY = Object.freeze({
  version: 'accuracy-first-v1', turnMs: 45_000, knowledgeMs: 35_000,
  extractionMs: 20_000, verificationReserveMs: 12_000, verificationDispatchMs: 10_000,
  publicationMs: 3_000, deliveryMs: 5_000, cleanupMs: 2_000,
  /** Sol verification per-request cap (was the literal 19999 in executeKnowledgeGeneration / server). */
  verificationMs: 19_999,
  /** Floor applied to the provider timeout of managed Knowledge extraction/verification. 0 = AI_PROVIDER_TIMEOUT_MS as before. */
  knowledgeProviderFloorMs: 0,
});
export type KnowledgeTimingPolicy = Readonly<{ version: string; turnMs: number; knowledgeMs: number; extractionMs: number;
  verificationReserveMs: number; verificationDispatchMs: number; publicationMs: number; deliveryMs: number; cleanupMs: number;
  verificationMs: number; knowledgeProviderFloorMs: number; experiment?: true;
  /** Experiment only: detached Tier B shadow bounds (production keeps NATURAL_COMPOSER_LIMITS 6 s / 4 s). */
  naturalComposerMs?: number; naturalValidatorMs?: number }>;
/** EXPERIMENT ONLY (owner decision 2026-11-18, Option B of the fa-first-visit-sol-sol-20261118-2 timeout diagnosis).
 * A quality-validation profile for ONE authorized Sol-to-Sol run; it is not a production latency policy.
 * Sol extraction and Sol verification each get 45 s; the verification reserve (47 s) keeps the verifier's full 45 s
 * after extraction; the Knowledge window (100 s) and turn (110 s) hold planning + both stages + publication,
 * delivery and cleanup. No environment variable selects it: only runWithExperimentKnowledgeTiming, under NODE_ENV=test,
 * for an fa-first-visit-sol-sol-* authorization, inside an AsyncLocalStorage scope. Everything else is unchanged. */
export const FA_EXTENDED_TIMING: KnowledgeTimingPolicy = Object.freeze({ ...ACCURACY_FIRST_POLICY,
  version: 'fa-sol-sol-extended-timing-v1', turnMs: 110_000, knowledgeMs: 100_000,
  extractionMs: 45_000, verificationMs: 45_000, verificationReserveMs: 47_000, knowledgeProviderFloorMs: 45_000, experiment: true as const,
  naturalComposerMs: 20_000, naturalValidatorMs: 10_000 });
export const EXPERIMENT_TIMING_AUTHORIZATION = /^fa-first-visit-sol-sol-[A-Za-z0-9-]{1,40}$/u;
const experimentTiming = new AsyncLocalStorage<KnowledgeTimingPolicy>();
/** Runs work with the experiment timing profile in scope. Refused outside the offline test boundary, for any other
 * profile or authorization, and when nested. */
export function runWithExperimentKnowledgeTiming<T>(grant: Readonly<{ profile: string; authorizationId: string }>, work: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV !== 'test' || grant?.profile !== FA_EXTENDED_TIMING.version ||
      !EXPERIMENT_TIMING_AUTHORIZATION.test(String(grant?.authorizationId)) || experimentTiming.getStore())
    throw new Error('EXPERIMENT_TIMING_REFUSED');
  return experimentTiming.run(FA_EXTENDED_TIMING, work);
}
/** Tier B shadow bounds inside the experiment scope only; undefined everywhere else (production 6 s / 4 s apply). */
export const experimentNaturalComposerTimeouts = () => { const p = experimentTiming.getStore();
  return p?.naturalComposerMs && p.naturalValidatorMs ? { composerMs: p.naturalComposerMs, validatorMs: p.naturalValidatorMs } : undefined; };
/** Policy for a NEW native turn: the production policy unless the experiment scope is active. */
export const activeKnowledgeTimingPolicy = (): KnowledgeTimingPolicy => experimentTiming.getStore() ?? ACCURACY_FIRST_POLICY;
/** Per-request cap of a managed Sol Knowledge stage, from the current native turn (production: 20000 / 19999). */
export function knowledgeStageCapMs(stage: string): number {
  const policy = nativeKnowledgeTiming()?.policy ?? ACCURACY_FIRST_POLICY;
  return stage === 'verification' ? policy.verificationMs : policy.extractionMs;
}
export class KnowledgeTimingError extends Error {
  constructor(public readonly code: 'deadline' | 'closed' | 'overload' | 'delivery_attempted') {
    super(`knowledge_${code}${code === 'deadline' || code === 'closed' ? ': aborted' : ''}`); this.name = 'KnowledgeTimingError';
  }
}
const context = new AsyncLocalStorage<NativeKnowledgeTiming>();
export const nativeKnowledgeTiming = () => context.getStore();
/** Backend configuration only. The global selector alone never enrolls a tenant.
 * Invalid/absent lists fail closed; language and customer/model text confer no authority. */
export function accuracyFirstEnabled(businessId: number, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ODINLINK_KNOWLEDGE_TIMING_POLICY !== ACCURACY_FIRST_POLICY.version ||
      !Number.isSafeInteger(businessId) || businessId <= 0) return false;
  // Explicit global mode: every authenticated tenant, including newly onboarded
  // ones, with no list to maintain. Eligibility only: admission concurrency and
  // waiting stay bounded by knowledgeAdmission(), provider calls by the shared
  // AI queue, and tenant isolation/evidence/financial checks are unchanged.
  if (env.ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS === 'all') return true;
  const tenants = (env.ODINLINK_KNOWLEDGE_TIMING_TENANT_IDS ?? '').split(',').map(id => id.trim());
  return tenants.length <= 10 && tenants.every(id => /^[1-9]\d*$/u.test(id) && Number.isSafeInteger(Number(id))) &&
    tenants.includes(String(businessId));
}
/** Controlled, default-off, tenant-scoped turn extension for the managed Knowledge
 * path only. Unset keeps 45s/35s. Exactly '5000' adds the SAME 5s to the turn and
 * the Knowledge window, but only for a business explicitly listed in
 * ODINLINK_KNOWLEDGE_TURN_EXTENSION_TENANT_IDS (same strict format as the timing
 * enrollment list, at most 10 IDs, no wildcard). A missing/invalid value or list
 * fails closed to no extension for everyone. businessId must be the authoritative
 * tenant already resolved for timing enrollment. Planning, extraction cap,
 * verification reserve/floor, publication, delivery, cleanup and every financial
 * guard are unchanged; the policy version is unchanged. */
export function knowledgeTurnExtension(businessId: number | undefined, env: NodeJS.ProcessEnv = process.env): Readonly<{ extensionMs: 0 | 5_000; invalid: boolean }> {
  const value = env.ODINLINK_KNOWLEDGE_TURN_EXTENSION_MS;
  if (value === undefined) return { extensionMs: 0, invalid: false };
  if (value !== '5000') return { extensionMs: 0, invalid: true };
  const list = env.ODINLINK_KNOWLEDGE_TURN_EXTENSION_TENANT_IDS;
  const tenants = (list ?? '').split(',').map(id => id.trim());
  if (list === undefined || tenants.length > 10 || !tenants.every(id => /^[1-9]\d*$/u.test(id) && Number.isSafeInteger(Number(id))))
    return { extensionMs: 0, invalid: true };
  const listed = typeof businessId === 'number' && Number.isSafeInteger(businessId) && businessId > 0 && tenants.includes(String(businessId));
  return { extensionMs: listed ? 5_000 : 0, invalid: false };
}
export const accuracyFirstExtractionAllowance = (generationMs: number, policy: KnowledgeTimingPolicy = ACCURACY_FIRST_POLICY) => Number.isFinite(generationMs)
  ? Math.max(0, Math.floor(Math.min(policy.extractionMs, generationMs - policy.verificationReserveMs))) : 0;

/** Durable Async ONLY (never foreground, never the detached shadow). Selected solely by
 * DurableKnowledgeBudget for a publication-v2 task (tenant 3) admitted with the allowlisted 75 s extended window
 * (ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_TENANTS). Every value is an upper bound; each stage is ALSO bounded by the task's
 * persisted execution deadline (expiresAt - 15 s lifecycle reserve) minus the 1.5 s publication reserve.
 * - extractionMs 30 s: the foreground 20 s cap was observed too short for Sol Extraction (2026-11-23 21:14).
 * - verificationReserveMs 22 s: independent verification ceiling, protected during extraction.
 * - betweenStagesMs 2 s: protect the checkpoint and source checks observed between stages.
 * - extractionDispatchMs 12 s: minimum useful extraction window, just above the fast
 *   10.4–11.9 s observed extraction cases. This is an admission floor, not a latency SLO.
 * Model, money limits, reservation keys, attempts and unknown-dispatch handling are unaffected. */
export const DURABLE_EXTENDED_STAGE_TIMING = Object.freeze({
  version: 'durable-extended-stages-v1', windowMs: 75_000, extractionMs: 30_000, verificationReserveMs: 22_000,
  betweenStagesMs: 2_000, extractionDispatchMs: 12_000 });
export const CORRECTNESS_STAGE_TIMING = Object.freeze({
  version: 'correctness-first-v1', windowMs: cf.windowMs, extractionMs: cf.answerMs,
  verificationReserveMs: cf.verifierMs, betweenStagesMs: cf.handoffMs, extractionDispatchMs: cf.dispatchFloorMs });
export type DurableStageTiming = typeof DURABLE_EXTENDED_STAGE_TIMING | typeof CORRECTNESS_STAGE_TIMING;
/** Per-request cap of a managed Sol stage under the durable policy (re_extraction is an extraction). */
export const durableStageCapMs = (stage: string, timing: DurableStageTiming = DURABLE_EXTENDED_STAGE_TIMING): number =>
  stage === 'verification' ? timing.verificationReserveMs : timing.extractionMs;
/** Extraction allowance from the REMAINING durable generation window: never more than the cap and never into the
 * protected verification reserve. Returns 0 (fail closed, no dispatch) when the reserve cannot be kept. */
export const durableExtendedExtractionAllowance = (generationMs: number, timing: DurableStageTiming = DURABLE_EXTENDED_STAGE_TIMING) =>
  Number.isFinite(generationMs)
    ? Math.max(0, Math.floor(Math.min(timing.extractionMs, generationMs - timing.verificationReserveMs - timing.betweenStagesMs))) : 0;

/** Activated only by the isolated two-conversation test boundary. */
export const CONTINUITY_TEST_TIMING = Object.freeze({
  profile: 'continuity-test-v1', planningMs: 8_000, extractionReserveMs: 12_000,
  verificationReserveMs: ACCURACY_FIRST_POLICY.verificationReserveMs,
});
export function continuityTestPlanningAllowance(generationRemainingMs: number): number {
  const { planningMs, extractionReserveMs, verificationReserveMs } = CONTINUITY_TEST_TIMING;
  return Math.max(0, Math.min(planningMs, Math.floor(generationRemainingMs - extractionReserveMs - verificationReserveMs)));
}

/** Contains no question, recipient, tenant, evidence or credentials. Timers never reset on retry. */
export class NativeKnowledgeTiming {
  readonly policy: KnowledgeTimingPolicy = activeKnowledgeTimingPolicy();
  readonly turnId = randomUUID();
  readonly startedAt = Date.now();
  readonly turnExtensionMs: 0 | 5_000;
  /** Effective per-turn durations; frozen at construction, never reset. */
  readonly turnMs: number;
  readonly knowledgeMs: number;
  readonly deadlineAt: number;
  private readonly processing = new AbortController();
  private readonly lifetime = new AbortController();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly pending = new Set<Promise<unknown>>();
  private failed = false;
  private closed = false;
  private attemptedDelivery = false;
  private knowledgeEnd?: number;
  readonly events: Array<Readonly<{ event: string; elapsedMs: number; pending: number; remainingMs: number }>> = [];
  constructor(turnExtensionMs: 0 | 5_000 = 0) {
    this.turnExtensionMs = turnExtensionMs === 5_000 ? 5_000 : 0;
    this.turnMs = this.policy.turnMs + this.turnExtensionMs;
    this.knowledgeMs = this.policy.knowledgeMs + this.turnExtensionMs;
    this.deadlineAt = this.startedAt + this.turnMs;
    for (const key of ['turnExtensionMs', 'turnMs', 'knowledgeMs'] as const) Object.defineProperty(this, key, { writable: false, configurable: false });
    Object.defineProperty(this, 'startedAt', { writable: false, configurable: false });
    Object.defineProperty(this, 'deadlineAt', { writable: false, configurable: false });
    this.at(this.deadlineAt - this.policy.deliveryMs - this.policy.cleanupMs, () => this.fail());
    this.at(this.deadlineAt - this.policy.cleanupMs, () => this.lifetime.abort(new KnowledgeTimingError('deadline')));
    this.record('created');
  }
  get signal() { return this.processing.signal; }
  get deliverySignal() { return this.lifetime.signal; }
  get publicationReserveMs() { return this.policy.publicationMs; }
  get failure() { return this.failed || this.signal.aborted || this.closed ||
    Date.now() >= (this.knowledgeEnd ?? this.deadlineAt - this.policy.deliveryMs - this.policy.cleanupMs); }
  get deliveryAttempted() { return this.attemptedDelivery; }
  remaining() { return Math.max(0, this.deadlineAt - Date.now()); }
  knowledgeDeadline() {
    if (this.knowledgeEnd === undefined) {
      this.knowledgeEnd = Math.min(Date.now() + this.knowledgeMs,
        this.deadlineAt - this.policy.deliveryMs - this.policy.cleanupMs);
      this.at(this.knowledgeEnd, () => this.fail());
      this.record('knowledge_started');
    }
    return this.knowledgeEnd;
  }
  assertProcessing() {
    if (this.closed) throw new KnowledgeTimingError('closed');
    if (this.failed || Date.now() >= (this.knowledgeEnd ?? this.deadlineAt - this.policy.deliveryMs - this.policy.cleanupMs)) this.fail();
    this.signal.throwIfAborted();
  }
  fail(code: 'deadline' | 'overload' = 'deadline') {
    if (this.failed) return;
    this.failed = true; this.processing.abort(new KnowledgeTimingError(code)); this.record(code === 'overload' ? 'admission_overload' : 'processing_aborted');
  }
  private at(deadline: number, work: () => void) {
    const timer = setTimeout(() => { this.timers.delete(timer); work(); }, Math.max(0, deadline - Date.now()));
    this.timers.add(timer);
  }
  record(event: string) {
    // Preserve terminal scheduling/delivery visibility when frequent read events fill the trace.
    if (this.events.length >= 48 && /^(?:operation_|provider_)/u.test(event)) return;
    if (this.events.length < 64) this.events.push(Object.freeze({ event, elapsedMs: Math.max(0, Date.now() - this.startedAt),
      pending: this.pending.size, remainingMs: this.remaining() }));
  }
  /** A raced timeout is not cancellation. Retain admission until underlying work settles. */
  observe<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise); this.record('operation_started');
    void promise.then(() => {}, () => {}).finally(() => { this.pending.delete(promise); this.record('operation_settled'); });
    return promise;
  }
  async drain() { while (this.pending.size) await Promise.allSettled([...this.pending]); }
  async wait<T>(work: () => Promise<T>): Promise<T> {
    this.assertProcessing();
    return abortKnowledgeWork(this.observe(Promise.resolve().then(work)), this.signal);
  }
  async deliver<T>(work: (signal: AbortSignal) => Promise<T>, authorizationDeadlineAt = Infinity): Promise<T> {
    if (this.closed || this.remaining() <= this.policy.cleanupMs) throw new KnowledgeTimingError('deadline');
    if (this.attemptedDelivery) throw new KnowledgeTimingError('delivery_attempted');
    this.lifetime.signal.throwIfAborted();
    this.attemptedDelivery = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    const deadline = Math.min(Date.now() + this.policy.deliveryMs, this.deadlineAt - this.policy.cleanupMs, authorizationDeadlineAt);
    if (deadline <= Date.now() || Number.isNaN(deadline)) throw new KnowledgeTimingError('deadline');
    const timer = setTimeout(() => controller.abort(new KnowledgeTimingError('deadline')), Math.max(0, deadline - Date.now()));
    this.record('delivery_started');
    try {
      const result = await abortKnowledgeWork(this.observe(Promise.resolve().then(() => { signal.throwIfAborted(); return work(signal); })), signal);
      if (Date.now() >= deadline) { controller.abort(new KnowledgeTimingError('deadline')); signal.throwIfAborted(); }
      return result;
    }
    finally { clearTimeout(timer); this.record(signal.aborted ? 'delivery_ambiguous' : 'delivery_settled'); }
  }
  close() {
    this.closed = true;
    this.processing.abort(new KnowledgeTimingError('closed'));
    this.lifetime.abort(new KnowledgeTimingError('closed'));
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear(); this.record('closed');
  }
}

/** Detached, queue-free timing scope for the post-delivery Sol shadow. It is
 * never admitted through the customer Knowledge queue and owns its own
 * processing/lifetime signals; nothing it does can reach a reply or delivery. */
export async function runDetachedKnowledgeShadow<T>(work: () => Promise<T>): Promise<T | undefined> {
  const timing = new NativeKnowledgeTiming();
  return context.run(timing, async () => {
    try { return await abortKnowledgeWork(timing.observe(Promise.resolve().then(work)), timing.signal); }
    catch { return undefined; }
    finally { timing.close(); }
  });
}

export async function abortKnowledgeWork<T>(promise: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void Promise.resolve(promise).catch(() => {}); signal.throwIfAborted(); }
  let abort!: () => void;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}
const boundedSetting = (value: string | undefined, fallback: number, max: number) =>
  value && /^\d+$/u.test(value) ? Math.min(max, Math.max(0, Number(value))) : fallback;
let admission: { key: string; queue: AiRequestQueue } | undefined;
export function knowledgeAdmission() {
  // This queue is used only by the opted-in native policy.
  // Keep one active Knowledge turn by default until production load is validated.
  // Provider concurrency remains independently bounded; deadlines never reset.
  const active = Math.max(1, boundedSetting(process.env.KNOWLEDGE_MAX_ACTIVE_REQUESTS, 1, 3));
  const waiting = boundedSetting(process.env.KNOWLEDGE_MAX_WAITING_REQUESTS, 3, 12);
  const key = `${active}:${waiting}`;
  // Reconfiguration never discards ownership of live/uncooperative work.
  if (!admission || admission.key !== key && admission.queue.snapshot().active === 0 && admission.queue.snapshot().waiting === 0)
    admission = { key, queue: new AiRequestQueue(active, waiting) };
  return admission.queue;
}

export async function runAccuracyFirstNative<T>(work: () => Promise<T>, safeFailure: () => Promise<void>,
  diagnostic?: (event: { policyVersion: string; policyTurnId: string; elapsedMs: number; turnMs: number; knowledgeMs: number; turnExtensionMs: number;
    turnExtensionInvalid?: true; events: NativeKnowledgeTiming['events']; admission: ReturnType<AiRequestQueue['snapshot']> }) => void,
  businessId?: number): Promise<T | undefined> {
  // Only this managed foreground path reads the extension; the detached shadow keeps 45s.
  const extension = knowledgeTurnExtension(businessId);
  const timing = new NativeKnowledgeTiming(extension.extensionMs), queue = knowledgeAdmission();
  return context.run(timing, async () => {
    const stopped = new AbortController();
    // Once an authorized send has started, its own five-second deadline applies.
    // The Knowledge compute timer must not confiscate the delivery allowance.
    const processingStopped = () => { if (!timing.deliveryAttempted) stopped.abort(timing.signal.reason); };
    const lifetimeStopped = () => stopped.abort(timing.deliverySignal.reason);
    timing.signal.addEventListener('abort', processingStopped, { once: true });
    timing.deliverySignal.addEventListener('abort', lifetimeStopped, { once: true });
    // The queue slot belongs to the real work, not its timeout race.
    const running = queue.run(async () => {
      try { return await work(); }
      finally { await timing.drain(); }
    }, () => timing.record('admitted'), timing.signal);
    try { return await abortKnowledgeWork(running, stopped.signal); }
    catch (error) {
      timing.fail(error instanceof Error && error.message === 'knowledge_admission_overload' ? 'overload' : 'deadline');
      if (!timing.deliveryAttempted && timing.remaining() > timing.policy.cleanupMs)
        await abortKnowledgeWork(timing.observe(Promise.resolve().then(safeFailure)), timing.deliverySignal).catch(() => {});
      return undefined;
    } finally {
      timing.signal.removeEventListener('abort', processingStopped);
      timing.deliverySignal.removeEventListener('abort', lifetimeStopped);
      timing.close();
      try { diagnostic?.({ policyVersion: timing.policy.version, policyTurnId: timing.turnId, elapsedMs: Date.now() - timing.startedAt,
        turnMs: timing.turnMs, knowledgeMs: timing.knowledgeMs, turnExtensionMs: timing.turnExtensionMs,
        ...(extension.invalid ? { turnExtensionInvalid: true as const } : {}), events: timing.events, admission: queue.snapshot() }); } catch { /* optional telemetry */ }
    }
  });
}
