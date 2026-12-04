import { AsyncLocalStorage } from 'node:async_hooks';
import type { KnowledgeTask } from './knowledge-lifecycle';

type Turn = Pick<KnowledgeTask, 'turnId' | 'acceptedAt'> & {
  channel: KnowledgeTask['scope']['channel'];
  fence?: number;
  runAttempt?: number;
};
type Timing = Readonly<Record<string, string | number | boolean | undefined>>;
type Trace = { turn: Turn; providerWork: Set<Promise<unknown>> };
const traces = new AsyncLocalStorage<Trace>();

/** Per-turn work counters (diagnostics only). Keyed by the trace's own turn object, so a turn's counters die with its trace. */
type Counter = { count: number; totalMs: number; maxMs: number };
const counters = new WeakMap<Turn, Map<string, Counter>>();
const COUNTED_PHASES = 24;
/** Finalization instant per turn, so delivery events in this process can report finalize-to-delivery latency. Bounded and expiring. */
const finalized = new Map<string, number>();
const FINALIZED_LIMIT = 512, FINALIZED_TTL_MS = 10 * 60_000;
const DELIVERY_PHASE = /^(delivery_|channel_)/u;

function count(turn: Turn, phase: string, durationMs: unknown) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return;
  let phases = counters.get(turn);
  if (!phases) { phases = new Map(); counters.set(turn, phases); }
  let c = phases.get(phase);
  if (!c) { if (phases.size >= COUNTED_PHASES) return; c = { count: 0, totalMs: 0, maxMs: 0 }; phases.set(phase, c); }
  c.count++; c.totalMs += durationMs; c.maxMs = Math.max(c.maxMs, durationMs);
}

function markFinalized(turnId: string, atMs: number) {
  finalized.delete(turnId);
  finalized.set(turnId, atMs);
  for (const [id, at] of finalized) {
    if (finalized.size <= FINALIZED_LIMIT && atMs - at <= FINALIZED_TTL_MS) break;
    finalized.delete(id);
  }
}

function sinceFinalize(turnId: string, atMs: number): number | undefined {
  const at = finalized.get(turnId);
  if (at === undefined) return undefined;
  if (atMs - at > FINALIZED_TTL_MS) { finalized.delete(turnId); return undefined; }
  return atMs - at;
}

export function emitDurableTiming(turn: Turn, phase: string, timing: Timing = {}) {
  // Only call with fixed labels, timing/count data and validated opaque IDs.
  try {
    const atMs = Date.now();
    count(turn, phase, timing.durationMs);
    if (phase === 'finalize' && timing.returned === true) markFinalized(turn.turnId, atMs);
    const elapsed = DELIVERY_PHASE.test(phase) ? sinceFinalize(turn.turnId, atMs) : undefined;
    console.info('[DurableKnowledgeTiming]', JSON.stringify({
      version: 1, ...turn, phase, atMs, turnAgeMs: atMs - turn.acceptedAt, ...timing,
      ...(elapsed !== undefined ? { sinceFinalizeMs: elapsed } : {}),
    }));
  } catch { /* Diagnostics cannot change the outcome. */ }
}

/** One content-free summary of the turn's counted work (database operations, checkpoints, renewals, reservations, provider stages). */
export function emitDurableExecutionSummary(trace: Trace, timing: Timing = {}) {
  try {
    const phases = counters.get(trace.turn);
    const flat: Record<string, number> = {};
    for (const [phase, c] of phases ?? []) {
      flat[`${phase}_count`] = c.count; flat[`${phase}_ms`] = c.totalMs; flat[`${phase}_max_ms`] = c.maxMs;
    }
    emitDurableTiming(trace.turn, 'execution_summary', { ...flat, ...timing });
  } catch { /* Diagnostics cannot change the outcome. */ }
}

export function durableTraceFor(task: KnowledgeTask, providerWork = new Set<Promise<unknown>>()): Trace {
  return { turn: { turnId: task.turnId, acceptedAt: task.acceptedAt, channel: task.scope.channel,
    fence: task.fence, runAttempt: task.runAttempts }, providerWork };
}

export function inDurableTrace<T>(trace: Trace, work: () => T): T {
  return traces.run(trace, work);
}

export function durableTiming(phase: string, timing?: Timing) {
  const trace = traces.getStore();
  if (trace) emitDurableTiming(trace.turn, phase, timing);
}

export function timeDurableWork<T>(phase: string, work: () => PromiseLike<T>, timing: Timing = {}): Promise<T> {
  if (!traces.getStore()) return Promise.resolve(work());
  return timed();
  async function timed() {
    const started = Date.now();
    let returned = false;
    try {
      const value = await work();
      returned = true;
      return value;
    } finally {
      durableTiming(phase, { ...timing, durationMs: Date.now() - started, returned });
    }
  }
}

export function trackDurableProviderWork<T>(pending: Promise<T>): Promise<T> {
  const work = traces.getStore()?.providerWork;
  if (work) {
    work.add(pending);
    const finished = () => { work.delete(pending); };
    void pending.then(finished, finished);
  }
  return pending;
}

export function hasDurableTrace(): boolean { return traces.getStore() !== undefined; }
