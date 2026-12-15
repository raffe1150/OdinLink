// Phase 7D: finalization of a 120 s correctness-pool task inside its reduced 12 s slice (93 s compute end → 105 s finalize deadline),
// on a LOCAL DISPOSABLE PostgreSQL 17 with injected per-statement latency and spikes. Real repository, real runner, real SQL.
// Each task row is shifted back in time on the disposable cluster so that the run starts at the pool's compute end; the window
// (expiresAt − acceptedAt = 120 s) is preserved, so policy selection and deadlines are exactly those of a live pool task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { KnowledgeRunner, deliverKnowledge, type GuardedKnowledgeTransport } from './knowledge-runner';
import { knowledgeExecutionDeadline } from './knowledge-operation';
import { CORRECTNESS_FIRST, correctnessPolicy } from './correctness-first';
import type { KnowledgeScope, VerifiedKnowledge } from './knowledge-lifecycle';

const complete: VerifiedKnowledge = { protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true,
  text: 'Parking is in the courtyard.', sources: [{ id: 'doc', revision: 'r1' }] };
const FROM = 'ODINLINK_KNOWLEDGE_CORRECTNESS_POOL_FROM';

test('7D finalization inside the 12 s pool slice under database latency spikes (disposable PostgreSQL 17)', async t => {
  const previous = process.env[FROM];
  process.env[FROM] = '2026-01-01T00:00:00Z';
  const pg = new DisposableNativeKnowledgeDatabase();
  t.after(() => { pg.close(); if (previous === undefined) delete process.env[FROM]; else process.env[FROM] = previous; });
  pg.sql('insert into public.businesses values (3);');
  pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
  const key = (s: KnowledgeScope) => 'canonical-' + s.conversationId;
  // Per-statement latency on every table read/write and RPC, switched on only for the finalization slice.
  let delay: () => number = () => 0;
  let statements = 0;
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const wrap = (q: any): any => { const p: any = new Proxy(q, { get(target, k) {
    if (k === 'then') return (res: any, rej: any) => { statements++; return sleep(delay()).then(() => target.then(res, rej)); };
    const v = target[k]; return typeof v === 'function' ? (...a: any[]) => { const r = v.apply(target, a); return r === target ? p : r; } : v; } }); return p; };
  const db: any = { from: (table: string) => wrap((pg.db as any).from(table)),
    rpc: async (name: string, args: any) => { statements++; await sleep(delay()); return (pg.db as any).rpc(name, args); } };
  const repo = new SupabaseOrderedKnowledgeRepository(db, async s => key(s), async () => true);
  let serial = 0;
  async function taskAtComputeEnd(leadMs: number, policy: 'v1' | 'pool') {
    if (policy === 'pool') process.env[FROM] = '2026-01-01T00:00:00Z'; else delete process.env[FROM];
    const scope: KnowledgeScope = { businessId: 3, channel: 'telegram', providerAccount: '123456', conversationId: randomUUID() };
    pg.sql(`insert into public.odin_conversations(id,business_id,conversation_key) values('${scope.conversationId}',3,'${key(scope)}');`);
    const order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: ++serial }, event = randomUUID(), owner = randomUUID();
    await repo.intake(scope, event, order, 'begin', owner, 'Where is parking?', undefined, CORRECTNESS_FIRST.windowMs, 4);
    await repo.intake(scope, event, order, 'prepare', owner, '', { question: 'Where is parking?', language: 'en', history: [] });
    const task = (await repo.intake(scope, event, order, 'reconcile', owner)).result.acceptance!.task!;
    // Shift both instants back so that the pool compute deadline (acceptedAt + 93 s) is `leadMs` from now. Window stays 120 s.
    const computeMs = policy === 'pool' ? 93_000 : 87_000;
    const shiftMs = computeMs - leadMs - (Date.now() - task.acceptedAt);
    // Fixture only (disposable cluster, superuser): the identity guard trigger rightly forbids moving acceptance; skip it for this one
    // statement. Every later repository and runner statement runs with all guards active.
    pg.sql(`set session_replication_role = replica; update public.odin_tasks set knowledge_accepted_at = knowledge_accepted_at - interval '${shiftMs} milliseconds',
      knowledge_expires_at = knowledge_expires_at - interval '${shiftMs} milliseconds' where id = '${task.id}';`);
    const shifted = (await repo.get(scope, task.id))!;
    assert.equal(shifted.expiresAt - shifted.acceptedAt, CORRECTNESS_FIRST.windowMs);
    assert.equal(correctnessPolicy(shifted), policy);
    return { scope, task: shifted };
  }
  const sent: string[] = [];
  const transport: GuardedKnowledgeTransport = {
    authorize: async () => true,
    resolve: async task => ({ recipient: 'synthetic', channel: task.scope.channel, providerAccount: task.scope.providerAccount }),
    eligible: async () => true,
    send: async (_target, text) => { sent.push(text); return { kind: 'API_ACCEPTED', providerMessageId: 'synthetic-id' }; },
  };

  // Profiles: per-statement latency applied to every statement after the answer is verified (persist, renewals, authority reads,
  // receipt, finalize RPC, fail/interrupt). `commit` states the expected outcome for BOTH policies when it is the same; `undefined` means
  // the outcome is recorded and compared, not asserted. Pre-existing invariant: the finalize RPC only accepts an authority receipt
  // checked ≤ 1 s earlier (durable-publication-v2.sql), so any single statement ≥ 1 s there refuses finalization for either policy.
  const profiles = [
    ['production-shaped 130-250 ms per statement', (n: number) => 130 + (n * 37) % 121, true],
    ['degraded: 500 ms per statement', () => 500, undefined],
    ['degraded: 800 ms per statement', () => 800, undefined],
    ['degraded: 950 ms per statement', () => 950, undefined],
    ['spike: 250 ms per statement with one 2.9 s spike', (n: number) => n === 4 ? 2_900 : 250, true],
    ['severe: 1 s per statement, 2.9 s spike on every third', (n: number) => n % 3 === 2 ? 2_900 : 1_000, false],
    ['beyond the 3 s per-operation bound: 3.5 s per statement', () => 3_500, false],
  ] as const;
  const cases = profiles.flatMap(([name, profile, commit]) => (['v1', 'pool'] as const).map(policy => [policy, name, profile, commit] as const));
  const results: Record<string, unknown>[] = [];
  for (const [policy, name, profile, expectCommit] of cases) await t.test(policy + ': ' + name, async () => {
    const { scope, task } = await taskAtComputeEnd(400, policy);
    const computeEnd = knowledgeExecutionDeadline(task), finalizeBy = task.expiresAt - CORRECTNESS_FIRST.deliveryMs;
    assert.equal(finalizeBy - computeEnd, policy === 'pool' ? 12_000 : 18_000);
    let n = 0, finalizationStarted = 0;
    const runner = new KnowledgeRunner(repo, async () => {
      // The answer is verified right at the compute deadline; everything after this point is the finalization slice.
      await sleep(Math.max(0, computeEnd - Date.now() - 50));
      finalizationStarted = Date.now(); statements = 0; delay = () => profile(n++);
      return complete;
    }, 'worker-7d');
    const started = Date.now();
    let delivery: Awaited<ReturnType<KnowledgeRunner['run']>> = null, failure: unknown;
    try { delivery = await runner.run(scope, task.id); } catch (error) { failure = error; }
    const finishedAt = Date.now(); delay = () => 0;
    const row = (await repo.get(scope, task.id))!;
    const sentBefore = sent.length;
    // Database truth, not the runner's return value: an RPC can commit after the client's 3 s operation bound stopped waiting
    // (ambiguous response). The committed outbox row is then delivered by discovery, exactly as for a returned delivery.
    const committed = row.state === 'FINALIZED';
    const outbox = pg.sql(`select id from public.odin_outbox where knowledge_task_id='${task.id}' and knowledge_kind='final';`);
    results.push({ policy, name, committed, ambiguous: committed && delivery === null, statements, finalizationMs: finishedAt - finalizationStarted, beforeDeadlineMs: finalizeBy - finishedAt, state: row.state });
    t.diagnostic(JSON.stringify({ policy, name, statements, finalizationMs: finishedAt - finalizationStarted, beforeDeadlineMs: finalizeBy - finishedAt,
      runMs: finishedAt - started, state: row.state, failure: failure instanceof Error ? failure.message : failure ?? null }));
    // Invariants for every profile and policy: the runner is done before task expiry; a returned delivery came inside the finalize
    // deadline; a committed task has exactly one final outbox row and is sent exactly once; an uncommitted one has none and sends nothing.
    assert.ok(finishedAt <= task.expiresAt, 'runner finished before task expiry');
    if (delivery) assert.ok(finishedAt <= finalizeBy, 'a returned commit is always inside the finalize deadline');
    if (committed) {
      assert.match(outbox, /^[0-9a-f-]{36}$/u, 'exactly one final outbox row');
      if (delivery) assert.equal(delivery.id, outbox);
      // Delivery keeps its own unchanged 15 s slice.
      const out = await deliverKnowledge(repo, transport, scope, task.id, outbox, 'sender-7d');
      assert.equal(out?.outcome.kind, 'API_ACCEPTED'); assert.equal(sent.at(-1), complete.text);
      assert.equal(await deliverKnowledge(repo, transport, scope, task.id, outbox, 'sender-7d'), null, 'never sent twice');
      assert.equal(sent.length, sentBefore + 1);
    } else {
      assert.equal(sent.length, sentBefore, 'nothing sent');
      assert.equal(outbox, '', 'no final outbox row');
    }
    if (expectCommit === undefined) return;
    if (expectCommit) {
      assert.ok(committed, 'finalized: ' + String(failure));
    } else {
      // A database slower than the per-operation bound must never publish late, never send, and leave a recoverable or terminal row.
      assert.equal(delivery, null);
      assert.ok(!committed);
    }
  });
  t.diagnostic('7D finalization summary ' + JSON.stringify(results));
  // Parity: in every profile the reduced 12 s slice yields the same customer outcome as v1's 18 s slice. (Observed binding limit is the
  // pre-existing ≤ 1 s receipt freshness at the finalize RPC, not the slice length.)
  for (const [name] of profiles) {
    const v1 = results.find(r => r.name === name && r.policy === 'v1'), pool = results.find(r => r.name === name && r.policy === 'pool');
    assert.ok(v1 && pool, name); assert.equal(pool!.committed, v1!.committed, name);
  }
});
