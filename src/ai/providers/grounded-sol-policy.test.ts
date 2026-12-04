/** Brain V2 Phase 2: the Sol spend policy binds the Phase 2 schema variants to the request's own wire data.
 * MOCKED SDK and SCRIPTED budget owner only: no real model call, no real accounting. */
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateWithOpenAi } from './openai';
import { knowledgeSchemaOptionsFromWire, knowledgeStructuredOutput, EVIDENCE_INTEGRITY_CONTRACT } from '../knowledge-answer-protocol';
import { captureKnowledgeModelProfile, configureKnowledgeBudgetOwner, knowledgeStageOptions } from '../knowledge-model-policy';
import type { UnifiedAiGenerationRequest } from './provider';
import { ScriptedKnowledgeBudgetOwner } from '../../../tests/helpers/knowledge-budget-owner';

const binding = { businessId: 77, turnId: 'grounded-turn', requestKey: 'b'.repeat(64) };
const env = {} as NodeJS.ProcessEnv;
let owner: ScriptedKnowledgeBudgetOwner, savedEnv: NodeJS.ProcessEnv;
beforeEach(() => { savedEnv = { ...process.env }; process.env.OPENAI_API_KEY = 'synthetic-offline-only'; delete process.env.OPENAI_BASE_URL;
  owner = new ScriptedKnowledgeBudgetOwner(); configureKnowledgeBudgetOwner(owner); });
afterEach(() => { configureKnowledgeBudgetOwner(); for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]; Object.assign(process.env, savedEnv); });

const grounded = { version: 'grounded-reasoning-v1', facts: [], premises: [], conclusions: [{ id: 'c1' }] };
function request(stage: 'extraction' | 'verification', data: Record<string, unknown>, schemaFrom: Record<string, unknown> = data): UnifiedAiGenerationRequest {
  const protocol = stage === 'verification' ? 'source-exhaustive-v2' as const : 'v2' as const;
  // The managed production profile is the Sol selection that serves source-exhaustive verification (durable publication v2).
  const profile = captureKnowledgeModelProfile({ ...binding, provider: 'openai', nativeForeground: false, natural: false, durable: true,
    durablePublicationV2: true, extractionProtocol: 'v2', verificationProtocol: 'source-exhaustive-v2', documentary: true, operational: false,
    current: async () => true }, env);
  assert.equal(profile.id, 'sol-knowledge-v2');
  const evidence = [{ id: 'e1', businessId: 77, text: 'Original full source text.' }];
  const body = { question: 'Original question', requestedLanguage: 'sv', evidence, ...data };
  return { ...knowledgeStageOptions(profile, stage, binding, Date.now() + 19000), signal: new AbortController().signal,
    systemInstruction: stage === 'extraction' ? 'OdinLink UNIT EXTRACTION' : 'OdinLink BATCH ENTAILMENT',
    messages: [{ role: 'user', content: JSON.stringify(body) }],
    structuredOutput: knowledgeStructuredOutput(stage, false, stage === 'extraction' ? ['f1'] : undefined, 6, protocol, undefined, undefined,
      stage === 'verification' ? ['e1'] : undefined, knowledgeSchemaOptionsFromWire(stage, { ...schemaFrom })) };
}
const raw = () => ({ object: 'response', model: 'gpt-6.1-sol', status: 'completed', service_tier: 'default', reasoning: { effort: 'low' },
  prompt_cache_options: { mode: 'implicit', ttl: '30m' }, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{}' }] }],
  usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 50 }, output_tokens_details: { reasoning_tokens: 5 } } });

test('a schema derived from the same wire data is admitted and reserved before the single dispatch', async t => {
  for (const [stage, data] of [['extraction', { groundedReasoning: grounded }], ['verification', { groundedReasoning: grounded, evidenceContract: EVIDENCE_INTEGRITY_CONTRACT }],
    ['verification', { evidenceContract: EVIDENCE_INTEGRITY_CONTRACT }]] as const) {
    owner = new ScriptedKnowledgeBudgetOwner(); configureKnowledgeBudgetOwner(owner);
    let calls = 0;
    const mock = t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(JSON.stringify(raw()), { headers: { 'Content-Type': 'application/json' } }); });
    await generateWithOpenAi(request(stage, data));
    assert.equal(calls, 1, `${stage}/${Object.keys(data)}`); assert.deepEqual(owner.events, ['reserve', 'settle']);
    mock.mock.restore();
  }
});

test('a schema that does not match the wire data (added, removed or widened) is refused before any reservation or network call', async t => {
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; throw Error('FORBIDDEN'); });
  const cases: [string, 'extraction' | 'verification', Record<string, unknown>, Record<string, unknown>][] = [
    ['grounded schema, plain wire', 'extraction', {}, { groundedReasoning: grounded }],
    ['plain schema, grounded wire', 'extraction', { groundedReasoning: grounded }, {}],
    ['integrity schema, plain wire', 'verification', {}, { evidenceContract: EVIDENCE_INTEGRITY_CONTRACT }],
    ['plain schema, integrity wire', 'verification', { evidenceContract: EVIDENCE_INTEGRITY_CONTRACT }, {}],
    ['widened conclusion set', 'verification', { groundedReasoning: grounded }, { groundedReasoning: { conclusions: [{ id: 'c2' }] } }],
  ];
  for (const [name, stage, data, schemaFrom] of cases) await assert.rejects(generateWithOpenAi(request(stage, data, schemaFrom)), /strict_schema/u, name);
  assert.equal(calls, 0); assert.deepEqual(owner.events, []);
});
