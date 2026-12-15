import { CORRECTNESS_STAGE_TIMING, type DurableStageTiming } from '../knowledge-timing-policy';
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
function captureProfile(durableTiming?: DurableStageTiming) {
  // The managed production profile is the Sol selection that serves source-exhaustive verification (durable publication v2).
  const profile = captureKnowledgeModelProfile({ ...binding, provider: 'openai', nativeForeground: false, natural: false, durable: true,
    durablePublicationV2: true, durableTiming, extractionProtocol: 'v2', verificationProtocol: 'source-exhaustive-v2', documentary: true, operational: false,
    current: async () => true }, env);
  assert.equal(profile.id, 'sol-knowledge-v2');
  return profile;
}

function request(stage: 'extraction' | 're_extraction' | 'verification', data: Record<string, unknown>,
  schemaFrom: Record<string, unknown> = data, profile = captureProfile()): UnifiedAiGenerationRequest {
  // The production host reuses the extraction schema with a separate re-extraction permit.
  const schemaStage = stage === 're_extraction' ? 'extraction' : stage;
  const protocol = schemaStage === 'verification' ? 'source-exhaustive-v2' : 'v2';
  const evidence = [{ id: 'e1', businessId: 77, text: 'Original full source text.' }];
  const body = { question: 'Original question', requestedLanguage: 'sv', evidence, ...data };
  return { ...knowledgeStageOptions(profile, stage, binding, Date.now() + 19000), signal: new AbortController().signal,
    systemInstruction: schemaStage === 'extraction' ? 'OdinLink UNIT EXTRACTION' : 'OdinLink BATCH ENTAILMENT',
    messages: [{ role: 'user', content: JSON.stringify(body) }],
    structuredOutput: knowledgeStructuredOutput(schemaStage, false, schemaStage === 'extraction' ? ['f1'] : undefined, 6, protocol, undefined, undefined,
      schemaStage === 'verification' ? ['e1'] : undefined, knowledgeSchemaOptionsFromWire(schemaStage, schemaFrom)) };
}
const raw = () => ({ object: 'response', model: 'gpt-6.1-sol', status: 'completed', service_tier: 'default', reasoning: { effort: 'low' },
  prompt_cache_options: { mode: 'implicit', ttl: '30m' }, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{}' }] }],
  usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 50 }, output_tokens_details: { reasoning_tokens: 5 } } });

// Check the strict structured-output subset these requests use, recursively.
function assertStrictSchema(schema: unknown, path = 'text.format.schema'): void {
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), path);
  const node = schema as Record<string, unknown>;
  if ('required' in node || 'properties' in node) assert.equal(node.type, 'object', path);
  if (node.type === 'object') {
    const { properties, required } = node;
    assert.ok(properties && typeof properties === 'object' && !Array.isArray(properties), path);
    assert.ok(Array.isArray(required) && required.every(key => typeof key === 'string'), path);
    assert.equal(new Set(required).size, required.length, `${path}: duplicate required entries`);
    assert.deepEqual([...required].sort(), Object.keys(properties).sort(), `${path}: every declared property is required`);
    assert.equal(node.additionalProperties, false, path);
    for (const [key, child] of Object.entries(properties)) assertStrictSchema(child, `${path}.properties.${key}`);
  } else if (node.type === 'array') {
    assertStrictSchema(node.items, `${path}.items`);
  } else if ('anyOf' in node) {
    assert.ok(Array.isArray(node.anyOf) && node.anyOf.length > 0, path);
    node.anyOf.forEach((child, index) => assertStrictSchema(child, `${path}.anyOf[${index}]`));
  } else {
    assert.ok(['string', 'number', 'integer', 'boolean', 'null'].includes(String(node.type)), path);
  }
  if ('enum' in node) {
    assert.ok(Array.isArray(node.enum) && node.enum.length > 0, path);
    assert.equal(new Set(node.enum).size, node.enum.length, path);
    if (node.type === 'string') assert.ok(node.enum.every(value => typeof value === 'string'), path);
  }
  for (const [minimumKey, maximumKey] of [['minItems', 'maxItems'], ['minLength', 'maxLength']]) {
    const minimum = node[minimumKey] ?? 0;
    const maximum = node[maximumKey] ?? Number.MAX_SAFE_INTEGER;
    assert.ok(typeof minimum === 'number' && typeof maximum === 'number' &&
      Number.isSafeInteger(minimum) && Number.isSafeInteger(maximum) && minimum >= 0 && maximum >= minimum, path);
  }
}

const groundedWire = { groundedReasoning: grounded };
const integrityWire = { evidenceContract: EVIDENCE_INTEGRITY_CONTRACT };
const semanticWire = { groundedReasoning: { ...grounded, premises: [{ id: 'p1', interpretation: 'semantic' }] }, ...integrityWire };

for (const [name, stage, data] of [
  ['ordinary extraction', 'extraction', {}],
  ['grounded extraction', 'extraction', groundedWire],
  ['grounded re-extraction', 're_extraction', groundedWire],
  ['ordinary verification', 'verification', {}],
  ['integrity verification', 'verification', integrityWire],
  ['grounded verification', 'verification', { ...groundedWire, ...integrityWire }],
  ['semantic premise verification', 'verification', semanticWire],
] as const) {
  test(`${name}: serialized Sol schema is strict and reserved before dispatch`, async t => {
    const requests: { text: { format: { type: string; strict: boolean; schema: Record<string, unknown> } } }[] = [];
    t.mock.method(globalThis, 'fetch', async (_input: unknown, init: RequestInit) => {
      assert.equal(owner.events.at(-1), 'reserve');
      assert.equal(typeof init.body, 'string');
      requests.push(JSON.parse(init.body as string));
      return new Response(JSON.stringify(raw()), { headers: { 'Content-Type': 'application/json' } });
    });
    const profile = captureProfile();
    if (stage === 're_extraction') await generateWithOpenAi(request('extraction', data, data, profile));
    await generateWithOpenAi(request(stage, data, data, profile));
    const expectedCalls = stage === 're_extraction' ? 2 : 1;
    assert.equal(requests.length, expectedCalls);
    assert.deepEqual(owner.events, expectedCalls === 2 ? ['reserve', 'settle', 'reserve', 'settle'] : ['reserve', 'settle']);
    assert.equal([...owner.reservations.values()].at(-1)?.quote.stage, stage);
    for (const { text: { format } } of requests) {
      assert.equal(format.type, 'json_schema');
      assert.equal(format.strict, true);
      assert.equal(format.schema.type, 'object');
      assert.ok(!('anyOf' in format.schema), 'root schema must be an object');
      assertStrictSchema(format.schema);
    }
    if (expectedCalls === 2) assert.deepEqual(requests[0].text.format, requests[1].text.format);
  });
}

test('a schema that does not match the wire data (added, removed or widened) is refused before any reservation or network call', async t => {
  let calls = 0; t.mock.method(globalThis, 'fetch', async () => { calls++; throw Error('FORBIDDEN'); });
  const cases: [string, 'extraction' | 'verification', Record<string, unknown>, Record<string, unknown>][] = [
    ['grounded schema, plain wire', 'extraction', {}, { groundedReasoning: grounded }],
    ['plain schema, grounded wire', 'extraction', { groundedReasoning: grounded }, {}],
    ['integrity schema, plain wire', 'verification', {}, { evidenceContract: EVIDENCE_INTEGRITY_CONTRACT }],
    ['plain schema, integrity wire', 'verification', { evidenceContract: EVIDENCE_INTEGRITY_CONTRACT }, {}],
    ['missing semantic readback schema', 'verification', semanticWire, { ...groundedWire, ...integrityWire }],
    ['unexpected semantic readback schema', 'verification', { ...groundedWire, ...integrityWire }, semanticWire],
    ['widened conclusion set', 'verification', { groundedReasoning: grounded }, { groundedReasoning: { conclusions: [{ id: 'c2' }] } }],
  ];
  for (const [name, stage, data, schemaFrom] of cases) await assert.rejects(generateWithOpenAi(request(stage, data, schemaFrom)), /strict_schema/u, name);
  assert.equal(calls, 0); assert.deepEqual(owner.events, []);
});

test('7B only the captured durable profile can issue a 30s verifier permit', () => {
  const permit = (timing?: DurableStageTiming) =>
    knowledgeStageOptions(captureProfile(timing),'verification',binding,Date.now()+30_000,30_000);
  assert.throws(() => permit(), /stage_cap/);
  assert.throws(() => permit({...CORRECTNESS_STAGE_TIMING}), /stage_cap/);
  assert.ok(permit(CORRECTNESS_STAGE_TIMING).knowledgeExecution);
});
