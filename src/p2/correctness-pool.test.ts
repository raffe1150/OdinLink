// Phase 7D: the C = 93 s correctness pool. Selection by persisted acceptedAt, deploy/rollback safety, and one deadline seen by admission,
// routing, execution, recovery and finalization. Offline, no providers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CORRECTNESS_FIRST, CORRECTNESS_POOL, correctnessAllowance, correctnessComputeMs, correctnessPolicy, correctnessPoolWindow,
  correctnessSpan } from './correctness-first';
import { knowledgeCycleTimeoutMs, knowledgeExecutionDeadline } from './knowledge-operation';
import { mixedWindowMs } from '../ai/understanding/routing/runtime';
import { REFERENCE_ADMISSION } from './reference-knowledge-executor';

const FROM = 'ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_FROM', UNTIL = 'ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_UNTIL';
const T0 = Date.parse('2026-12-16T10:00:00Z');
const task = (acceptedAt: number, windowMs: number = CORRECTNESS_FIRST.windowMs) => ({ acceptedAt, expiresAt: acceptedAt + windowMs, publicationV2: true });
function withEnv<T>(env: Record<string, string | undefined>, work: () => T): T {
  const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  try { return work(); } finally { for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}

test('7D the pool re-divides the same 120 s window; host cycle, delivery and the absolute finalize deadline are unchanged', () => {
  assert.equal(CORRECTNESS_POOL.computeMs + CORRECTNESS_POOL.finalizationMs + CORRECTNESS_POOL.deliveryMs, CORRECTNESS_FIRST.windowMs);
  assert.deepEqual([CORRECTNESS_POOL.computeMs, CORRECTNESS_POOL.finalizationMs, CORRECTNESS_POOL.deliveryMs], [93_000, 12_000, 15_000]);
  assert.deepEqual([CORRECTNESS_POOL.handoffMs, CORRECTNESS_POOL.groundingMs, CORRECTNESS_POOL.verifierGuaranteeMs],
    [CORRECTNESS_FIRST.handoffMs, CORRECTNESS_FIRST.groundingMs, CORRECTNESS_FIRST.verifierMs]);
  assert.deepEqual([CORRECTNESS_FIRST.routingMs, CORRECTNESS_POOL.routingMs], [18_000, 24_000]);
  assert.equal(knowledgeCycleTimeoutMs(CORRECTNESS_FIRST.windowMs), 127_000);
});

test('7D window parsing is strict: anything missing or malformed means no pool', () => {
  for (const env of [{}, { [FROM]: '' }, { [FROM]: 'now' }, { [FROM]: '2026-12-16T10:00:00' }, { [FROM]: '2026-12-16T10:00:00+01:00' },
    { [FROM]: '1765879200000' }, { [FROM]: '2026-02-30T10:00:00Z' }, { [FROM]: '2026-12-16T24:00:00Z' }, { [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: '2026-12-16T10:00:00Z' },
    { [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: '2026-12-16T09:00:00Z' }, { [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: 'soon' }])
    assert.equal(correctnessPoolWindow(env), null, JSON.stringify(env));
  assert.deepEqual(correctnessPoolWindow({ [FROM]: ' 2026-12-16T10:00:00Z ' }), { fromMs: T0, untilMs: null });
  assert.deepEqual(correctnessPoolWindow({ [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: '2026-12-16T11:00:00.500Z' }), { fromMs: T0, untilMs: T0 + 3_600_500 });
});

test('7D selection is a pure function of persisted acceptedAt: FROM inclusive, UNTIL exclusive, other windows untouched', () => {
  const env = { [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: '2026-12-16T11:00:00Z' };
  assert.equal(correctnessPolicy(task(T0 - 1), env), 'v1');
  assert.equal(correctnessPolicy(task(T0), env), 'pool');
  assert.equal(correctnessPolicy(task(T0 + 3_599_999), env), 'pool');
  assert.equal(correctnessPolicy(task(T0 + 3_600_000), env), 'v1');
  assert.equal(correctnessPolicy(task(T0, 75_000), env), undefined, 'ordinary 75 s tasks never get a correctness policy');
  assert.equal(correctnessPolicy({ ...task(T0), publicationV2: false }, env), undefined);
  assert.equal(correctnessPolicy(task(T0), {}), 'v1', 'no configuration: every 120 s task stays v1');
});

test('7D deploy: a 120 s task accepted before FROM keeps v1 (87 s) on every instance, with or without the new configuration', () => {
  const before = task(T0 - 30_000), after = task(T0 + 1);
  const oldInstance = withEnv({ [FROM]: undefined, [UNTIL]: undefined }, () => [knowledgeExecutionDeadline(before), knowledgeExecutionDeadline(after)]);
  const newInstance = withEnv({ [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: undefined }, () => [knowledgeExecutionDeadline(before), knowledgeExecutionDeadline(after)]);
  assert.equal(oldInstance[0], before.acceptedAt + 87_000); assert.equal(newInstance[0], before.acceptedAt + 87_000, 'in-flight task unchanged');
  assert.equal(newInstance[1], after.acceptedAt + 93_000);
  // An old instance would run a pool task as v1 (87 s). That is safe (it is exactly the 7B policy) but not the intended one, so the
  // drain procedure sets FROM after the last old instance has stopped: then no pool task exists while an old instance runs.
  assert.equal(oldInstance[1], after.acceptedAt + 87_000);
});

test('7D rollback: UNTIL only affects tasks accepted after it; a pool task recovered after UNTIL keeps 93 s on every worker', () => {
  const pool = task(T0 + 60_000), later = task(T0 + 4_000_000);
  const env = { [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: '2026-12-16T11:00:00Z' };
  const first = withEnv(env, () => knowledgeExecutionDeadline(pool));
  // Recovery: another worker re-claims the same persisted row long after UNTIL has passed. Nothing on the row changed.
  const recovered = withEnv(env, () => knowledgeExecutionDeadline({ ...pool }));
  assert.equal(first, pool.acceptedAt + 93_000); assert.equal(recovered, first);
  assert.equal(withEnv(env, () => knowledgeExecutionDeadline(later)), later.acceptedAt + 87_000);
});

test('7D one deadline across admission, routing, execution, recovery and finalization, for both policies', () => {
  const env = { [FROM]: '2026-12-16T10:00:00Z', [UNTIL]: undefined };
  for (const [acceptedAt, policy] of [[T0 - 5_000, 'v1'], [T0 + 5_000, 'pool']] as const) {
    withEnv(env, () => {
      const t = task(acceptedAt);
      // admission and execution: the executor and the production wiring's remainingMs both read knowledgeExecutionDeadline
      const compute = knowledgeExecutionDeadline(t);
      assert.equal(correctnessPolicy(t), policy);
      assert.equal(compute - acceptedAt, correctnessComputeMs(policy));
      // routing: server.ts passes computeDeadlineAt = knowledgeExecutionDeadline; v1 keeps 18 s, the pool has 24 s
      assert.equal(correctnessSpan(compute - acceptedAt), policy);
      const timing = { acceptedAt, computeDeadlineAt: compute, current: async () => true, reference: REFERENCE_ADMISSION };
      for (const [elapsed, v1, pool] of [[0, 10_000, 14_000], [2_000, 9_000, 14_000], [3_081, 7_919, 13_919], [9_000, 0, 8_000], [9_001, 0, 0]] as const)
        assert.equal(mixedWindowMs(timing, acceptedAt + elapsed, elapsed === 3_081 ? 6_500 : 8_000), policy === 'pool' ? pool : v1, `${policy} routing @${elapsed}`);
      // The latest possible routing end still leaves the Answerer more than its floor and the Verifier its whole guarantee.
      const answer = correctnessAllowance('answer', compute - acceptedAt - (policy === 'pool' ? CORRECTNESS_POOL : CORRECTNESS_FIRST).routingMs, policy)!;
      assert.equal(answer, 30_000, `${policy} answer after the latest routing`);
      // finalization: absolute expiresAt − delivery for both; the pool leaves 12 s, v1 18 s; delivery keeps 15 s.
      const finalizeBy = t.expiresAt - CORRECTNESS_FIRST.deliveryMs;
      assert.equal(finalizeBy - acceptedAt, 105_000);
      assert.equal(finalizeBy - compute, policy === 'pool' ? 12_000 : 18_000);
      // recovery: nothing depends on the clock or the worker
      assert.equal(knowledgeExecutionDeadline({ ...t }), compute);
    });
  }
  // An unrecognized span (anything but 87 s or 93 s) never gets the correctness routing allotment.
  assert.equal(correctnessSpan(90_000), undefined);
});

test('7D allocation table: answer min(40 s, C − 6 − 3 − 30 − S); verifier = everything left minus grounding; answer floor 15 s, verifier floor 25 s', () => {
  const answerAt = (startS: number) => correctnessAllowance('answer', 93_000 - startS, 'pool');
  assert.equal(answerAt(16_800), 37_200); // 712980d7 / 8160e29b shape
  assert.equal(answerAt(15_000), 39_000);
  assert.equal(answerAt(18_000), 36_000);
  assert.equal(answerAt(12_000), 40_000); // capped: the extra 2 s stay with the verifier
  assert.equal(answerAt(28_402), 25_598); // 2026-12-26: this slow turn was admitted and then refused 0.3 s later
  assert.equal(answerAt(38_500), 15_500); // the answer floor (15 s dispatch + 0.5 s settlement)
  assert.equal(answerAt(38_501), null);   // refused before attempt, hold or dispatch
  // the verifier: no ceiling. 712980d7 (verifier prepared at 37.4 s after a slower answer) would receive 49.6 s.
  assert.equal(correctnessAllowance('verifier', 93_000 - 37_417, 'pool'), 49_583);
  assert.equal(correctnessAllowance('verifier', 93_000 - 54_000, 'pool'), 33_000, 'after a full 37.2 s answer + handoff');
  assert.equal(correctnessAllowance('verifier', 31_500, 'pool'), 25_500);
  assert.equal(correctnessAllowance('verifier', 31_499, 'pool'), null);
  // The guarantee: an answer stage that uses its whole allowance ends at or before C − 6 − 3 − 30 for every start.
  for (let s = 0; s <= 38_500; s += 500) {
    const a = answerAt(s);
    if (a !== null) assert.ok(93_000 - (s + a) - 6_000 - 3_000 >= 30_000, `start ${s}`);
  }
  // v1 is unchanged (7B values).
  assert.deepEqual([correctnessAllowance('answer', 69_000), correctnessAllowance('verifier', 36_000), correctnessAllowance('verifier', 60_000)],
    [30_000, 30_000, 30_000]);
});
