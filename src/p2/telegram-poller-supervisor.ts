/** Supervision owns only restart scheduling, never a cursor or processing lease.
 * Call recover AFTER the failed owner and its in-flight handler have drained. */
export class TelegramPollerSupervisor {
  private failures = 0;
  private generation = 0;
  private cancelled = false;
  constructor(private readonly schedule = (work: () => void, ms: number) => {
    const timer = setTimeout(work, ms); timer.unref(); return () => clearTimeout(timer);
  }, private readonly diagnostic: (delayMs: number) => void = () => {}) {}
  private cancelTimer: (() => void) | undefined;
  activate(): void { this.cancelTimer?.(); this.cancelTimer = undefined; this.generation++; this.cancelled = false; }
  cancel(): void { this.cancelled = true; this.generation++; this.cancelTimer?.(); this.cancelTimer = undefined; }
  recover(restart: () => Promise<void>, healthyMs: number, minimumDelayMs = 0): void {
    if (this.cancelled || this.cancelTimer) return;
    if (healthyMs >= 60_000) this.failures = 0;
    // Six rapid failures open a five-minute cooldown. Continued outages remain
    // recoverable without busy looping; credential failures never get here.
    const backoff = this.failures >= 6 ? 300_000 : Math.min(30_000, 1000 * 2 ** this.failures);
    // A provider Retry-After may exceed the cap. setTimeout overflows past 2^31-1.
    const delay = Math.min(2_147_483_647, Math.max(backoff, minimumDelayMs));
    this.failures = this.failures >= 6 ? 0 : this.failures + 1;
    const generation = this.generation;
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = undefined;
      if (this.cancelled || generation !== this.generation) return;
      // The attempt schedules its own recovery after retiring its fresh owner.
      void restart().catch(() => {});
    }, delay);
    this.diagnostic(delay);
  }
}

export function recoverableTelegramLeaseFailure(reason: unknown): boolean {
  return reason instanceof Error && /^telegram_poller_(?:storage_(?:timeout|unavailable)|lease_lost|cursor_unconfirmed)$/u.test(reason.message);
}

/** getMe gave no usable answer, as opposed to rejecting the token or naming another bot. */
export function isTransientTelegramIdentityFailure(httpStatus: number | null, bodyParsed: boolean): boolean {
  if (httpStatus === null || httpStatus === 429 || httpStatus >= 500) return true;
  return httpStatus >= 200 && httpStatus < 300 && !bodyParsed;
}
