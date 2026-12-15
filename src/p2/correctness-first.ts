/** Phase 7B. The native intake owns this unique publication-v2 duration.
 * Only admission reads flags. Recovery uses the database's original timestamps. */
const routingMs = 18_000, answerMs = 30_000, handoffMs = 3_000, verifierMs = 30_000, groundingMs = 6_000;
const computeMs = routingMs + answerMs + handoffMs + verifierMs + groundingMs;
const finalizationMs = 18_000, deliveryMs = 15_000;
export const CORRECTNESS_FIRST = Object.freeze({
  routingMs, answerMs, handoffMs, verifierMs, groundingMs, computeMs, finalizationMs, deliveryMs,
  windowMs: computeMs + finalizationMs + deliveryMs, dispatchFloorMs: 25_000, settlementMarginMs: 500,
});

export function correctnessOwner(env: NodeJS.ProcessEnv): string | undefined {
  const owner = env.ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_OWNER_CONVERSATION;
  return env.ODINLINK_KNOWLEDGE_CORRECTNESS_FIRST_EXECUTION_MS === '120000' && owner &&
    /^[1-9]\d{0,9}:(telegram|whatsapp|instagram|messenger):[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(owner)
    ? owner : undefined;
}

export function correctnessTask(t: { acceptedAt: number; expiresAt: number; publicationV2?: boolean }): boolean {
  return t.publicationV2 === true && t.expiresAt - t.acceptedAt === CORRECTNESS_FIRST.windowMs;
}

/** All work from stage preparation through settlement shares a single absolute deadline.
 * A late answer may shrink, but never borrow the independent verifier's full allocation. */
export function correctnessAllowance(role: 'answer' | 'verifier', remainingMs: number): number | null {
  const b = CORRECTNESS_FIRST;
  const available = remainingMs - b.groundingMs - (role === 'answer' ? b.handoffMs + b.verifierMs : 0);
  const ms = Math.floor(Math.min(role === 'answer' ? b.answerMs : b.verifierMs, available));
  return Number.isFinite(remainingMs) && ms >= b.dispatchFloorMs + b.settlementMarginMs ? ms : null;
}
