import test from 'node:test';
import assert from 'node:assert/strict';
import { APIConnectionError, BadRequestError, RateLimitError } from 'openai';
import { routingRequestBody, routingSchemaVariantOf } from './money';
import { SERVICE_INVENTORY_LIMITS } from '../../service-selection';
import { SemanticRoutingRuntime, providerErrorObservation, readSemanticRoutingConfig, type RoutingClassifierInput, type RoutingTurn } from './runtime';

/**
 * Provider request contract for every routing schema variant (OpenAI Responses, text.format json_schema, strict).
 * Offline guard: scripted transports never reach provider-side request validation, so a body the provider rejects before inference
 * (deploy 66afdc6: a 66-character text.format.name) passes every behavioural test. This file checks the documented limits instead.
 */
const NAME = /^[A-Za-z0-9_-]{1,64}$/u;
const MAX_DEPTH = 10, MAX_PROPERTIES = 5000, MAX_ENUM_VALUES = 1000;
// Keywords the routing schemas may use under strict Structured Outputs. Anything else fails here first.
const SUPPORTED = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'anyOf', 'const', 'description',
  'maxLength', 'minLength', 'maxItems', 'minItems', 'minimum', 'maximum']);

function lint(schema: unknown) {
  const issues: string[] = []; let depth = 0, properties = 0, enumValues = 0;
  const walk = (s: any, path: string, d: number) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) { issues.push(`${path}: not a schema object`); return; }
    depth = Math.max(depth, d);
    for (const k of Object.keys(s)) if (!SUPPORTED.has(k)) issues.push(`${path}: unsupported keyword ${k}`);
    if (Array.isArray(s.enum)) enumValues += s.enum.length;
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (types.includes('object')) {
      const keys = Object.keys(s.properties ?? {}); properties += keys.length;
      if (s.additionalProperties !== false) issues.push(`${path}: additionalProperties must be false`);
      const req = Array.isArray(s.required) ? s.required : [];
      for (const k of keys) if (!req.includes(k)) issues.push(`${path}.${k}: not required`);
      for (const k of req) if (!keys.includes(k)) issues.push(`${path}: required names unknown ${k}`);
      for (const k of keys) walk(s.properties[k], `${path}.${k}`, d + 1);
    }
    if (types.includes('array')) { if (!s.items) issues.push(`${path}: array without items`); else walk(s.items, `${path}[]`, d + 1); }
    for (const [i, alt] of (s.anyOf ?? []).entries()) walk(alt, `${path}|${i}`, d);
  };
  walk(schema, '$', 1);
  if ((schema as any)?.type !== 'object' || (schema as any)?.anyOf) issues.push('$: root must be a plain object');
  return { issues, depth, properties, enumValues };
}

const base: RoutingClassifierInput = { message: 'placeholder', history: [], booking: null, conversationLanguage: null, pendingClarification: null };
const inventory = { complete: true, services: Array.from({ length: 6 }, (_, i) => ({ ref: `S${i + 1}`, labels: [`Service ${i + 1}`] })) };
const VARIANTS: ReadonlyArray<readonly [string, RoutingClassifierInput, Parameters<typeof routingRequestBody>[1]]> = [
  ['routing-v2', base, 'routing-v2' as any], ['routing-v3', base, 'routing-v3' as any], ['routing-v4', base, 'routing-v4'],
  ['routing-v4-mixed', { ...base, mixedRequirements: true }, 'routing-v4'],
  ['routing-v4-mixed-indexed-v1', { ...base, mixedRequirements: 'indexed-v1' }, 'routing-v4'],
  ['routing-v4-service-selection-v1', { ...base, serviceInventory: inventory } as any, 'routing-v4'],
  ['routing-v4-mixed-service-selection-v1', { ...base, mixedRequirements: true, serviceInventory: inventory } as any, 'routing-v4'],
  ['routing-v4-mixed-indexed-v1-service-selection-v1', { ...base, mixedRequirements: 'indexed-v1', serviceInventory: inventory } as any, 'routing-v4'],
];

test('provider contract: every routing schema variant has a valid, mapped text.format.name and a strict-compatible schema', () => {
  const names = new Set<string>();
  for (const [variant, input, version] of VARIANTS) {
    const format = (routingRequestBody(input, version).text as { format: { type: string; name: string; strict: boolean; schema: unknown } }).format;
    assert.equal(format.type, 'json_schema', variant);
    assert.equal(format.strict, true, variant);
    assert.match(format.name, NAME, `${variant}: name ${format.name} (${format.name.length} chars) violates ^[A-Za-z0-9_-]{1,64}$`);
    assert.equal(routingSchemaVariantOf(format.name), variant, `${variant}: diagnostic mapping`);
    names.add(format.name);
    const r = lint(format.schema);
    assert.deepEqual(r.issues, [], variant);
    assert.ok(r.depth <= MAX_DEPTH && r.properties <= MAX_PROPERTIES && r.enumValues <= MAX_ENUM_VALUES, `${variant}: ${JSON.stringify(r)}`);
  }
  assert.equal(names.size, VARIANTS.length, 'every variant has its own name');
});

test('provider contract: the service-selection reference enum stays within limits at the inventory ceiling', () => {
  const big = { complete: false, services: Array.from({ length: SERVICE_INVENTORY_LIMITS.services }, (_, i) => ({ ref: `S${i + 1}`, labels: ['x'] })) };
  const format = (routingRequestBody({ ...base, mixedRequirements: 'indexed-v1', serviceInventory: big } as any, 'routing-v4').text as any).format;
  assert.match(format.name, NAME);
  const r = lint(format.schema);
  assert.deepEqual(r.issues, []); assert.ok(r.enumValues <= MAX_ENUM_VALUES, JSON.stringify(r));
});

const SECRET = 'customer said: my card 4111 and email someone@example.com';
test('provider error observation: allow-listed fields only, never the message, body or headers', () => {
  const e = new BadRequestError(400, { message: SECRET, type: 'invalid_request_error', code: 'string_above_max_length', param: 'text.format.name' },
    undefined, new Headers({ 'x-request-id': 'req_0123abcDEF', 'set-cookie': 'session=SECRET' }));
  const o = providerErrorObservation(e);
  assert.deepEqual(o, { errorClass: 'BadRequestError', status: 400, type: 'invalid_request_error', code: 'string_above_max_length',
    param: 'text.format.name', requestId: 'req_0123abcDEF' });
  const rl = providerErrorObservation(new RateLimitError(429, { message: SECRET, type: 'rate_limit_exceeded' }, undefined, new Headers()));
  assert.deepEqual(rl, { errorClass: 'RateLimitError', status: 429, type: 'rate_limit_exceeded' });
  assert.deepEqual(providerErrorObservation(new APIConnectionError({ message: SECRET })), { errorClass: 'APIConnectionError' });
  assert.deepEqual(providerErrorObservation(new Error(SECRET)), { errorClass: 'Error' });
  // Anything outside the allow-lists is dropped, never echoed.
  class Sneaky extends Error {}
  const hostile = Object.assign(new Sneaky(SECRET), { status: 4000, type: SECRET, code: 'Has Spaces', param: SECRET, requestID: SECRET });
  assert.deepEqual(providerErrorObservation(hostile), { errorClass: 'other' });
  for (const v of [null, undefined, 'x', 42]) assert.deepEqual(providerErrorObservation(v), { errorClass: 'other' });
  const all = JSON.stringify([o, rl, providerErrorObservation(hostile)]);
  for (const leak of ['4111', 'example.com', 'customer', 'session']) assert.ok(!all.includes(leak), leak);
});

const turn = (o: Partial<RoutingTurn> = {}): RoutingTurn => ({ businessId: 3, channel: 'telegram', conversationId: 'c1', turnKey: 't1', spendKey: 'a'.repeat(64),
  message: 'placeholder', context: { activeBooking: null }, legacy: { knowledgeAdmitted: false, explicitAction: false }, ...o });
const config = readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
  ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '3:telegram:c1' });

test('runtime: a provider failure stays provider_error/legacy and the observation carries only the sanitized fields', async () => {
  const seen: any[] = [];
  const failing = { classify: async () => { throw new BadRequestError(400, { message: SECRET, type: 'invalid_request_error',
    code: 'string_above_max_length', param: 'text.format.name' }, undefined, new Headers({ 'x-request-id': 'req_abc' })); } };
  const r = await new SemanticRoutingRuntime({ config, classifier: failing as any, observe: o => seen.push(o) }).route(turn());
  assert.equal(r.outcome, 'unavailable'); assert.equal(r.failure, 'provider_error'); assert.equal(r.applied, null);
  assert.equal(seen.length, 1); assert.equal(seen[0].outcome, 'provider_error'); assert.equal(seen[0].lane, 'legacy');
  assert.deepEqual(seen[0].providerError, { errorClass: 'BadRequestError', status: 400, type: 'invalid_request_error',
    code: 'string_above_max_length', param: 'text.format.name', requestId: 'req_abc' });
  assert.ok(!JSON.stringify(seen).includes('4111') && !JSON.stringify(seen).includes('placeholder'), 'observation is content-free');
});

test('runtime: non-provider outcomes never carry providerError', async () => {
  const seen: any[] = [];
  const { RoutingBudgetRefused } = await import('./runtime');
  const refused = { classify: async () => { throw new RoutingBudgetRefused(); } };
  const r = await new SemanticRoutingRuntime({ config, classifier: refused as any, observe: o => seen.push(o) }).route(turn({ turnKey: 't2' }));
  assert.equal(r.failure, 'budget_refused'); assert.equal(seen[0].providerError, undefined);
  const none = await new SemanticRoutingRuntime({ config, classifier: null, observe: o => seen.push(o) }).route(turn({ turnKey: 't3' }));
  assert.equal(none.failure, 'not_accounted'); assert.equal(seen[1].providerError, undefined);
});
