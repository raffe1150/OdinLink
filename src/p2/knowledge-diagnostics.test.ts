/** Brain V2 Phase 1, Work Package A: diagnostic precision. Offline and deterministic: no provider, network, database or messaging. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeEngineSelection, referenceResultSummary, semanticAuthorityWiring } from './knowledge-diagnostics';
import { durableTiming, emitDurableExecutionSummary, emitDurableTiming, inDurableTrace, timeDurableWork } from './durable-knowledge-trace';
import type { ReferenceResult } from '../experimental/knowledge-reference/types';

const SECRET = 'hmac-secret-value-should-never-appear-0123456789';

function captured(t: any) {
  const lines: any[] = [];
  const mock = t.mock.method(console, 'info', (label: string, payload: string) => {
    if (label === '[DurableKnowledgeTiming]') lines.push(JSON.parse(payload));
  });
  return { lines, restore: () => mock.mock.restore() };
}

test('startup wiring reports effective switches only, never raw secrets', () => {
  const env = { ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true', ODINLINK_EVIDENCE_FIRST_KNOWLEDGE: 'true',
    P2_CONVERSATION_KEY_SECRET: SECRET, ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: 'owner-conversation-ref', OPENAI_API_KEY: 'sk-live-xyz' };
  const w = semanticAuthorityWiring(env, 'routing-v3', true);
  assert.deepEqual(w, { routingContract: 'routing-v3', semanticCarriage: true, evidenceFirstKnowledge: true, groundedNaturalResponses: false,
    mixedReferenceOwnerScoped: true, conversationKeyConfigured: true, groundedReasoning: false, evidenceIntegrity: false });
  const phase2 = semanticAuthorityWiring({ ODINLINK_KNOWLEDGE_GROUNDED_REASONING: 'true', ODINLINK_KNOWLEDGE_EVIDENCE_INTEGRITY: 'true' }, 'routing-v4', false);
  assert.equal(phase2.groundedReasoning, true); assert.equal(phase2.evidenceIntegrity, true);
  const json = JSON.stringify(w);
  for (const value of [SECRET, 'sk-live-xyz', 'owner-conversation-ref']) assert.ok(!json.includes(value));
  assert.equal(semanticAuthorityWiring({}, 'routing-v2', false).routingContract, 'routing-v2');
  assert.equal(semanticAuthorityWiring({}, 'routing v3; drop table', false).routingContract, 'other');
});

test('engine selection names the engine that actually executed and the exact refusal', () => {
  assert.deepEqual(knowledgeEngineSelection({ referenceBound: true, referenceSelected: true, admitted: true, semanticCarried: false }),
    { engine: 'reference', referenceRefusal: 'NONE', semanticCarried: false });
  assert.deepEqual(knowledgeEngineSelection({ referenceBound: true, referenceSelected: true, admitted: false, refusal: 'CONFIGURED_POLICY_AUTHORITY', semanticCarried: true }),
    { engine: 'evidence_first_v2', referenceRefusal: 'CONFIGURED_POLICY_AUTHORITY', semanticCarried: true });
  assert.equal(knowledgeEngineSelection({ referenceBound: true, referenceSelected: false, semanticCarried: false }).referenceRefusal, 'NOT_SELECTED');
  assert.equal(knowledgeEngineSelection({ referenceBound: false, referenceSelected: false, semanticCarried: false }).referenceRefusal, 'NOT_BOUND');
  assert.equal(knowledgeEngineSelection({ referenceBound: true, referenceSelected: true, admitted: false, refusal: 'free text!', semanticCarried: false }).referenceRefusal, 'other');
});

/** German-shaped outcome: a limitation dropped because the information is available, reply segments omitted, units published. */
function germanShaped(): ReferenceResult {
  return Object.freeze({
    publication: 'complete_units', text: 'Kinder ab 8 Jahren dürfen im Wartebereich warten.', publishedUnitIds: ['seg-a', 'seg-b'], limitationObligationIds: [],
    citedSources: [{ id: 'doc-uuid-1', revision: 'rev-1' }],
    reasons: [
      { code: 'LIMITATION_NOT_VERIFIED_ABSENT', stage: 'coverage', fatal: false, unitId: 'seg-c', obligationId: 'ob-companion' },
      { code: 'REPLY_SEGMENTS_OMITTED', stage: 'publication', fatal: false },
    ],
    metrics: { totalMs: 25049, stages: [
      { role: 'answer', latencyMs: 8050, requestBytes: 12680, outcome: 'ok' },
      { role: 'verifier', latencyMs: 9117, requestBytes: 13610, outcome: 'ok' }] },
    trace: { answererObligations: 2,
      verifierObligations: [
        { id: 'ob-child', kind: 'permission', availableInSources: true, status: 'complete', approvedUnits: 1 },
        { id: 'ob-companion', kind: 'permission', availableInSources: true, status: 'complete', approvedUnits: 1 }],
      units: [
        { id: 'seg-a', modality: 'permitted', deterministic: 'pass', verifier: 'entailed', approved: true },
        { id: 'seg-b', modality: 'descriptive', deterministic: 'pass', verifier: 'entailed', approved: true },
        { id: 'seg-c', modality: 'descriptive', deterministic: 'pass', verifier: 'entailed', approved: false }] },
  } as unknown as ReferenceResult);
}

test('Reference summary: positional reasons, obligation shapes and provider stages, no model IDs or text', () => {
  const r = germanShaped(), s = referenceResultSummary(r);
  assert.equal(s.publication, 'complete_units'); assert.equal(s.failingStage, 'none'); assert.equal(s.failingReason, 'NONE');
  assert.deepEqual(s.reasons, [
    { code: 'LIMITATION_NOT_VERIFIED_ABSENT', stage: 'coverage', fatal: false, obligation: 1, unit: 2 },
    { code: 'REPLY_SEGMENTS_OMITTED', stage: 'publication', fatal: false }]);
  assert.deepEqual(s.obligations.map(o => [o.kind, o.status, o.availableInSources]), [['permission', 'complete', true], ['permission', 'complete', true]]);
  assert.deepEqual(s.units.map(u => u.approved), [true, true, false]);
  assert.deepEqual(s.providerStages.map(p => [p.role, p.outcome]), [['answer', 'ok'], ['verifier', 'ok']]);
  const json = JSON.stringify(s);
  for (const text of ['seg-a', 'seg-c', 'ob-companion', 'doc-uuid-1', 'Kinder', 'rev-1']) assert.ok(!json.includes(text), text);
});

test('Reference summary: a deadline abort reports the failing stage and the timed-out provider stage', () => {
  const s = referenceResultSummary({ ...germanShaped(), publication: 'fallback', publishedUnitIds: [],
    reasons: [{ code: 'ANSWER_PROVIDER_TIMEOUT', stage: 'answer', fatal: true }],
    metrics: { totalMs: 25017, stages: [{ role: 'answer', latencyMs: 23033, requestBytes: 12325, outcome: 'timeout' }] },
    trace: { answererObligations: 0, verifierObligations: [], units: [] } } as unknown as ReferenceResult);
  assert.equal(s.failingStage, 'answer'); assert.equal(s.failingReason, 'ANSWER_PROVIDER_TIMEOUT');
  assert.deepEqual(s.providerStages, [{ role: 'answer', outcome: 'timeout', latencyMs: 23033, requestBytes: 12325 }]);
});

test('Reference summary: bounded under hostile sizes and unknown labels', () => {
  const r = germanShaped();
  const s = referenceResultSummary({ ...r, reasons: Array(80).fill({ code: 'not a code', stage: 'x y', fatal: 'yes', unitId: 'zz' }),
    trace: { ...r.trace, units: Array(40).fill(r.trace.units[0]), verifierObligations: Array(40).fill({ ...r.trace.verifierObligations[0], kind: 'Free text kind!' }) } } as unknown as ReferenceResult);
  assert.equal(s.reasons.length, 64); assert.equal(s.reasonsTruncated, true); assert.equal(s.units.length, 24); assert.equal(s.obligations.length, 12);
  assert.deepEqual(s.reasons[0], { code: 'other', stage: 'other', fatal: false, unit: -1 }); assert.equal(s.obligations[0].kind, 'other');
});

const turn = (id: string) => ({ turnId: id, acceptedAt: Date.now() - 1000, channel: 'telegram' as const });

test('trace: per-turn counters summarise database operations, checkpoints and renewals', async t => {
  const out = captured(t);
  try {
    const trace = { turn: turn('11111111-1111-4111-8111-111111111111'), providerWork: new Set<Promise<unknown>>() };
    await inDurableTrace(trace, async () => {
      for (let i = 0; i < 3; i++) await timeDurableWork('database_operation', async () => i);
      await timeDurableWork('checkpoint', async () => true, { stage: 'planning' });
      durableTiming('engine_selected', { engine: 'reference' });
    });
    emitDurableTiming(trace.turn, 'worker_renewal', { renewed: true, durationMs: 40 });
    emitDurableExecutionSummary(trace, { failed: false });
    const summary = out.lines.find(l => l.phase === 'execution_summary');
    assert.equal(summary.database_operation_count, 3); assert.equal(summary.checkpoint_count, 1);
    assert.equal(summary.worker_renewal_count, 1); assert.equal(summary.worker_renewal_ms, 40); assert.equal(summary.failed, false);
    assert.equal(summary.engine_selected_count, undefined, 'events without a duration are not counted');
    assert.ok(Number.isInteger(summary.database_operation_ms) && summary.database_operation_max_ms <= summary.database_operation_ms);
  } finally { out.restore(); }
});

test('trace: delivery events report finalize-to-delivery latency in the finalizing process', async t => {
  const out = captured(t);
  try {
    const id = '22222222-2222-4222-8222-222222222222';
    emitDurableTiming(turn(id), 'channel_dispatch');
    assert.equal(out.lines.at(-1).sinceFinalizeMs, undefined, 'no finalize mark yet');
    emitDurableTiming(turn(id), 'finalize', { durationMs: 2500, returned: false });
    emitDurableTiming(turn(id), 'delivery_started', { durationMs: 1 });
    assert.equal(out.lines.at(-1).sinceFinalizeMs, undefined, 'an unreturned finalize grants no mark');
    emitDurableTiming(turn(id), 'finalize', { durationMs: 2500, returned: true });
    emitDurableTiming(turn(id), 'delivery_settled', { durationMs: 1 });
    const settled = out.lines.at(-1);
    assert.ok(Number.isInteger(settled.sinceFinalizeMs) && settled.sinceFinalizeMs >= 0);
    emitDurableTiming(turn(id), 'persist_result', { durationMs: 1 });
    assert.equal(out.lines.at(-1).sinceFinalizeMs, undefined, 'only delivery phases carry the field');
  } finally { out.restore(); }
});

test('trace: the finalize index is bounded', async t => {
  const out = captured(t);
  try {
    for (let i = 0; i < 600; i++) emitDurableTiming(turn(`turn-${i}`), 'finalize', { durationMs: 1, returned: true });
    emitDurableTiming(turn('turn-0'), 'delivery_settled', { durationMs: 1 });
    assert.equal(out.lines.at(-1).sinceFinalizeMs, undefined, 'the oldest marks are evicted');
    emitDurableTiming(turn('turn-599'), 'delivery_settled', { durationMs: 1 });
    assert.ok(out.lines.at(-1).sinceFinalizeMs >= 0);
  } finally { out.restore(); }
});

test('trace: diagnostics never throw into the caller', t => {
  const mock = t.mock.method(console, 'info', () => { throw new Error('sink'); });
  try {
    assert.doesNotThrow(() => emitDurableTiming(turn('x'), 'finalize', { durationMs: 1, returned: true }));
    assert.doesNotThrow(() => emitDurableExecutionSummary({ turn: turn('x'), providerWork: new Set() }));
  } finally { mock.mock.restore(); }
});

test('Reference summary: reason diagnostics are fixed-vocabulary enums only; unknown keys and values are dropped', () => {
  const base = { publication: 'fallback', text: 'x', publishedUnitIds: [], limitationObligationIds: [], citedSources: [], metrics: { totalMs: 1, stages: [] },
    trace: { answererObligations: 0, extractionObligations: [], wholeReply: 'pass', candidate: 'unconfirmed', candidateVerdict: 'safe', verifierObligations: [], units: [] } } as any;
  const s = referenceResultSummary({ ...base, reasons: [
    { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, detail: 'number:25', diagnostic: { numberForm: 'word', numberLocation: 'not_in_corpus', secret: 'PRIVATE' } },
    { code: 'VERIFIER_CANDIDATE_UNCONFIRMED', stage: 'publication', fatal: true, diagnostic: { candidateMismatch: 'PRIVATE TEXT' } },
    { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, diagnostic: { numberForm: 'digit' } },
  ] });
  assert.deepEqual(s.reasons, [
    { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, diagnostic: { numberForm: 'word', numberLocation: 'not_in_corpus' } },
    { code: 'VERIFIER_CANDIDATE_UNCONFIRMED', stage: 'publication', fatal: true },
    { code: 'NUMBER_NOT_IN_CITATION', stage: 'deterministic', fatal: false, diagnostic: { numberForm: 'digit' } },
  ]);
  assert.ok(!JSON.stringify(s).includes('PRIVATE') && !JSON.stringify(s).includes('25'));
});
