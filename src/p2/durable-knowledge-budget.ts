import { CORRECTNESS_FIRST, correctnessTask } from './correctness-first';
import { InformationBudget } from '../ai/business-information-answer-plan';
import { boundedInteger, type KnowledgeTask } from './knowledge-lifecycle';
import { knowledgeExecutionDeadline } from './knowledge-operation';
import { CORRECTNESS_STAGE_TIMING, DURABLE_EXTENDED_STAGE_TIMING, type DurableStageTiming } from '../ai/knowledge-timing-policy';

/** Explicit inactive task budget. The foreground InformationBudget stays 20s.
 * No queue/retry/recovery can reset acceptedAt or the original absolute expiry.
 */
export class DurableKnowledgeBudget extends InformationBudget {
  override readonly startedAt: number;
  override readonly deadlineAt: number;
  readonly executionDeadlineAt:number;
  readonly publicationV2: boolean;
  readonly maxAttempts: number;
  /** Durable-only stage timing; absent (foreground 20 s / 19.999 s caps) unless this is a publication-v2 task
   * admitted with exactly the allowlisted extended window. Derived from persisted task fields only. */
  readonly stageTiming?: DurableStageTiming;
  constructor(task: KnowledgeTask, readonly signal: AbortSignal, readonly reserve: () => Promise<void>) {
    super();
    boundedInteger(task.acceptedAt, 1, Number.MAX_SAFE_INTEGER);
    boundedInteger(task.expiresAt - task.acceptedAt, 1000, 120000);
    this.startedAt = task.acceptedAt; this.deadlineAt = task.expiresAt;
    this.executionDeadlineAt=knowledgeExecutionDeadline(task);
    // The persisted database flag is authoritative (odin_tasks CHECK: turn id + 4..5 attempts; admission is decided once, at intake, by
    // durable-publication-scope.ts). Never re-judged per tenant here, so recovery keeps the contract the task was admitted with.
    this.publicationV2 = task.publicationV2 === true;
    this.maxAttempts = this.publicationV2 ? boundedInteger(task.maxModelAttempts, 4, 5) : Math.min(task.maxModelAttempts, 4);
    this.attempts = boundedInteger(task.modelAttempts, 0, 8);
    if (correctnessTask(task)) this.stageTiming = CORRECTNESS_STAGE_TIMING;
    else if (this.publicationV2 && task.expiresAt - task.acceptedAt === DURABLE_EXTENDED_STAGE_TIMING.windowMs) this.stageTiming = DURABLE_EXTENDED_STAGE_TIMING;
  }
  override get publicationReserveMs() {
    return this.stageTiming === CORRECTNESS_STAGE_TIMING ? CORRECTNESS_FIRST.groundingMs : super.publicationReserveMs;
  }
  override attempt() {
    if (!this.remaining() || this.attempts >= this.maxAttempts) throw new Error('information_budget_exhausted');
    this.attempts++;
  }
  override remaining() { return this.signal.aborted ? 0 : Math.max(0,this.executionDeadlineAt-Date.now()); }
}
