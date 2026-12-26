import { ownerConversationList } from '../ai/owner-conversation-list';
/** Phase 7B. The native intake owns this unique publication-v2 duration.
 * Only admission reads flags. Recovery uses the database's original timestamps. */
const routingMs = 18_000, answerMs = 30_000, handoffMs = 3_000, verifierMs = 30_000, groundingMs = 6_000;
const computeMs = routingMs + answerMs + handoffMs + verifierMs + groundingMs;
const finalizationMs = 18_000, deliveryMs = 15_000;
export const CORRECTNESS_FIRST = Object.freeze({
  routingMs, answerMs, handoffMs, verifierMs, groundingMs, computeMs, finalizationMs, deliveryMs,
  windowMs: computeMs + finalizationMs + deliveryMs, dispatchFloorMs: 25_000, settlementMarginMs: 500,
});

/** The exact owner conversations admitted with the 120 s window. Empty unless the window itself is configured. */
export function correctnessOwners(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  return env.ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_EXECUTION_MS === '120000'
    ? ownerConversationList(env.ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_OWNER_CONVERSATION) : new Set();
}

export function correctnessTask(t: { acceptedAt: number; expiresAt: number; publicationV2?: boolean }): boolean {
  return t.publicationV2 === true && t.expiresAt - t.acceptedAt === CORRECTNESS_FIRST.windowMs;
}

/** Phase 7D. The same 120 s window, re-divided: compute ends at 93 s (not 87 s), leaving a 12 s finalization slice (observed maximum
 * 5.8 s) and the unchanged 15 s delivery slice. Inside compute, the Answerer may use up to 40 s but never the Verifier's 30 s
 * guarantee; the Verifier receives everything left at its start (no 30 s cap). Grounding and handoff are unchanged. Routing may end at 24 s
 * instead of 18 s (2026-12-25: a compound question was cut off after 6.3 s of model time because slow intake had used the share): a turn
 * routed that late still leaves the Answerer 30 s, and the Verifier its full guarantee. The Answerer is dispatched with 15 s or more left
 * (2026-12-26: a turn slowed by its database reads had 24.8 s left and was refused at 25 s without asking the model; measured answers
 * take 3-8 s of model time). The Verifier keeps the 25 s floor. */
export const CORRECTNESS_POOL = Object.freeze({
  routingMs: 24_000, handoffMs, groundingMs, computeMs: 93_000, finalizationMs: 12_000, deliveryMs,
  answerCapMs: 40_000, answerFloorMs: 15_000, verifierGuaranteeMs: verifierMs,
});
if (CORRECTNESS_POOL.computeMs + CORRECTNESS_POOL.finalizationMs + CORRECTNESS_POOL.deliveryMs !== CORRECTNESS_FIRST.windowMs)
  throw new Error('correctness_pool_window');
export type CorrectnessPolicy = 'v1' | 'pool';
type PoolWindow = Readonly<{ fromMs: number; untilMs: number | null }>;
const instant = (v: string | undefined) => {
  if (v === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/u.test(v)) return NaN;
  const ms = Date.parse(v);
  // Exact round-trip only: no rolled-over calendar dates such as 02-30 or 24:00.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19) ? ms : NaN;
};
/** Acceptance-time window, not a switch: a task's policy is a pure function of its persisted acceptedAt, so a task never changes policy
 * while in flight. ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_FROM (required, UTC ISO with Z) and optional ..._UNTIL (exclusive, later than
 * FROM). Anything missing or malformed → no pool (every 120 s task keeps v1). Operators only ever ADD a future UNTIL to stop the
 * pool; they never move FROM or UNTIL across tasks that were already accepted (see the Phase 7D drain procedure). */
export function correctnessPoolWindow(env: Readonly<Record<string, string | undefined>> = process.env): PoolWindow | null {
  const raw = env.ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_FROM, rawUntil = env.ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_UNTIL;
  const fromMs = instant(raw?.trim());
  if (!Number.isFinite(fromMs)) return null;
  if (rawUntil === undefined || rawUntil.trim() === '') return Object.freeze({ fromMs, untilMs: null });
  const untilMs = instant(rawUntil.trim());
  return Number.isFinite(untilMs) && untilMs > fromMs ? Object.freeze({ fromMs, untilMs }) : null;
}
/** The policy of a 120 s task, from persisted fields and the acceptance window; undefined for any other task. */
export function correctnessPolicy(t: { acceptedAt: number; expiresAt: number; publicationV2?: boolean },
  env: Readonly<Record<string, string | undefined>> = process.env): CorrectnessPolicy | undefined {
  if (!correctnessTask(t)) return undefined;
  const w = correctnessPoolWindow(env);
  return w && t.acceptedAt >= w.fromMs && (w.untilMs === null || t.acceptedAt < w.untilMs) ? 'pool' : 'v1';
}
export const correctnessComputeMs = (policy: CorrectnessPolicy) => policy === 'pool' ? CORRECTNESS_POOL.computeMs : CORRECTNESS_FIRST.computeMs;
/** Consumers that only see a compute span (routing) recognize either 120 s policy, each with its own routing allotment. */
export function correctnessSpan(computeSpanMs: number): CorrectnessPolicy | undefined {
  return computeSpanMs === CORRECTNESS_FIRST.computeMs ? 'v1' : computeSpanMs === CORRECTNESS_POOL.computeMs ? 'pool' : undefined;
}

/** The least model time a stage may be dispatched with. Admission and the check right before dispatch use this same value. */
export const correctnessDispatchFloorMs = (role: 'answer' | 'verifier', policy: CorrectnessPolicy) =>
  policy === 'pool' && role === 'answer' ? CORRECTNESS_POOL.answerFloorMs : CORRECTNESS_FIRST.dispatchFloorMs;

/** All work from stage preparation through settlement shares a single absolute deadline.
 * A late answer may shrink, but never borrow the independent verifier's full allocation. */
export function correctnessAllowance(role: 'answer' | 'verifier', remainingMs: number, policy: CorrectnessPolicy = 'v1'): number | null {
  const b = CORRECTNESS_FIRST;
  if (policy === 'pool') {
    const p = CORRECTNESS_POOL;
    // The Answerer never reaches into the Verifier's guarantee; the Verifier is sized from what is actually left (no ceiling).
    const ms = Math.floor(role === 'answer' ? Math.min(p.answerCapMs, remainingMs - p.groundingMs - p.handoffMs - p.verifierGuaranteeMs)
      : remainingMs - p.groundingMs);
    return Number.isFinite(remainingMs) && ms >= correctnessDispatchFloorMs(role, policy) + b.settlementMarginMs ? ms : null;
  }
  const available = remainingMs - b.groundingMs - (role === 'answer' ? b.handoffMs + b.verifierMs : 0);
  const ms = Math.floor(Math.min(role === 'answer' ? b.answerMs : b.verifierMs, available));
  return Number.isFinite(remainingMs) && ms >= b.dispatchFloorMs + b.settlementMarginMs ? ms : null;
}
