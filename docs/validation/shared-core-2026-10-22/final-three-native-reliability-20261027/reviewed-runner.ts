/** Offline request checks retained from the reviewed diagnostic. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diagnosticProviderStage } from '../../../../scripts/knowledge-native-diagnostic-guards';
import { knowledgeStructuredOutput } from '../../../../src/ai/knowledge-answer-protocol';

export const stageOf = diagnosticProviderStage;
type Rates = { input: number; cacheWrite30m: number; output: number };
const policy: { pricingPerMillion: Record<string, Rates>; perStageRequestCeilingsUsd: Record<string, number> } =
  JSON.parse(readFileSync(new URL('../native-four-language-revalidation-20261027/local-experiment-budget-policy.json', import.meta.url), 'utf8'));

export function bounded(body: Record<string, unknown>, path: string) {
  const stage = stageOf(body, path);
  assert.notEqual(stage, 'unsupported');
  const embedding = stage === 'embedding';
  const model = embedding ? 'text-embedding-3-small' : stage === 'verification' ? 'gpt-6.1-sol' : 'gpt-5.6-luna';
  assert.equal(body.model, model);
  const request = embedding ? body : { ...body, max_output_tokens: body.max_output_tokens ?? 8192,
    service_tier: 'default', prompt_cache_options: { mode: 'implicit', ttl: '30m' } };
  if (!embedding) assert.equal(request.max_output_tokens, 8192);
  if (stage === 'verification') {
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.ok(body.text && typeof body.text === 'object' && 'format' in body.text);
    assert.deepEqual(body.text.format, { type: 'json_schema', ...knowledgeStructuredOutput('verification', false, undefined, 6, 'v2') });
  }
  const inputProxy = Buffer.byteLength(JSON.stringify(request)) + 2048;
  const rates = policy.pricingPerMillion[model];
  const reserve = (inputProxy * (embedding ? rates.input : rates.cacheWrite30m) + (embedding ? 0 : 8192 * rates.output)) / 1e6;
  return { stage, model, request, inputProxy, reserve, rates, stageCeilingUsd: policy.perStageRequestCeilingsUsd[stage] };
}

export async function execute(_id: string): Promise<never> {
  throw Error('OFFLINE_ONLY: fresh three-case authorization and executor binding required');
}
