/** AI Brain V2 multi-tenant activation lifecycle (offline: synthetic tenants, scripted classifier, no provider, no database).
 * Tenants: 3 = legacy owner pilot; 101 and 202 = independently authorized; 303 = never authorized. */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { SemanticRoutingRuntime, readSemanticRoutingConfig, BRAIN_V2_TENANT_AUTHORITY, RoutingBudgetRefused } from './understanding/routing/runtime';
import { brainV2ProductionWiring } from './brain-v2-production-wiring';
import { canonicalInboundSpendKey, canonicalMessageSpendActive, canonicalMessageSpendPossible, canonicalSpendCutoverMs, configureCanonicalMessageSpend,
  configureKnowledgeBudgetOwner, configureRoutingTurnAllowance, inboundMessageSpendKey, knowledgeMessageRequestKey, knowledgeReferenceMoneyAuthority,
  knowledgeRoutingMoneyAuthority, KNOWLEDGE_SOL_RATES } from './knowledge-model-policy';
import { referenceEngineConfig, referenceEngineSelected, referenceMoneyKeys } from '../p2/reference-knowledge-executor';
import { createAccountedRoutingClassifier, ROUTING_MONEY } from './understanding/routing/money';
import { NativeKnowledgeRuntime, nativeAsyncControls, nativeExecutionMsFor, nativeMaxExecutionMs } from '../p2/native-knowledge-runtime';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const CUTOVER_ISO = '2026-11-01T00:00:00Z', CUTOVER = Date.parse(CUTOVER_ISO);
const ATTEST = { OPENAI_API_KEY: 'sk-test', ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE: 'sol-routing-v1' };
const ACTIVE = { ODINLINK_SEMANTIC_ROUTING_MODE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: BRAIN_V2_TENANT_AUTHORITY };
const REF_ACTIVE = { ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: BRAIN_V2_TENANT_AUTHORITY };
const deps = { createClient: () => { throw new Error('no client in tests'); }, trialEnforced: () => false, routingAuthority: () => undefined, referenceOwner: () => undefined } as any;
const proposal = (m: string) => ({ primaryIntent: 'business_information', secondaryIntents: [], confidence: 0.95, requestsMutation: false, asksInformation: true,
  confirmation: 'none', continuesActiveBooking: false, language: 'en', resolvedQuestion: m, referencesResolved: false, languageSwitch: false,
  evidence: [{ quote: m, intent: 'business_information' }], mixedParts: { informationSpan: '', bookingSpan: '', informationQuestion: '' },
  bookingRequest: { serviceMention: '', affirmative: false } });
const turn = (businessId: number, spendKey?: string, conversationId = 'c-1', eventId = 'e-1') => ({ businessId, channel: 'telegram', conversationId,
  turnKey: 'native:' + eventId, ...(spendKey ? { spendKey } : {}), message: 'When do you open?', context: { activeBooking: null },
  legacy: { knowledgeAdmitted: false, explicitAction: false } }) as any;
function scripted() {
  const calls: any[] = [];
  return { calls, classifier: { classify: async (input: any, identity: any) => { calls.push(identity); return { output: proposal(input.message) }; } } };
}
const owner = (businessIds: number[]) => ({ id: 'synthetic-owner', approvalReference: 'SYNTHETIC', accounting: 'atomic-durable' as const,
  ratesVersion: KNOWLEDGE_SOL_RATES.version, providerProjectId: 'proj_synthetic', businessIds, maximumRequestNanoUsd: 300000000, maximumTurnNanoUsd: 900000000,
  reserve: async () => null, settle: async () => {}, retainUnknown: async () => {}, naturalTransition: async () => null });
const task = (businessId: number, acceptedAt: number, o: Partial<{ id: string; eventId: string; channel: string; account: string; publicationV2: boolean }> = {}) => ({
  id: o.id ?? 'task-' + businessId, turnId: 't', eventId: o.eventId ?? 'e-1', acceptedAt, expiresAt: acceptedAt + 75000, publicationV2: o.publicationV2 ?? true,
  scope: { businessId, channel: o.channel ?? 'telegram', providerAccount: o.account ?? 'bot', conversationId: '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5' },
  input: { question: 'q', language: 'en', history: [] } }) as any;
afterEach(() => { configureCanonicalMessageSpend(null); configureKnowledgeBudgetOwner(); configureRoutingTurnAllowance(0); });

test('1. OFF keeps baseline: no mode, no eligibility, no canonical policy, Reference OFF', async () => {
  const c = readSemanticRoutingConfig({});
  assert.equal(c.mode, 'off');
  const s = scripted(), rt = new SemanticRoutingRuntime({ config: c, classifier: s.classifier, tenantAuthorized: () => true });
  for (const b of [3, 101, 202, 303]) assert.equal(rt.eligible(turn(b)), false);
  assert.deepEqual(await rt.route(turn(101, sha('k'))), { applied: null, decision: null, outcome: 'skipped' }); assert.equal(s.calls.length, 0);
  assert.equal(referenceEngineConfig({}).mode, 'off');
  const w = brainV2ProductionWiring({ OPENAI_API_KEY: 'sk-test' }, deps);
  assert.equal(w.canonicalSpend, null); assert.equal(w.status.canonicalSpendAllTenantsFrom, null); assert.equal(w.referenceDynamicTenants, false);
  // A cutover without the database attestation activates nothing (no shared bucket can exist without the routing money stage).
  assert.equal(brainV2ProductionWiring({ OPENAI_API_KEY: 'sk-test', ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM: CUTOVER_ISO }, deps).canonicalSpend, null);
});

test('2. OWNER and SHADOW keep their pilot semantics; the dynamic authority is ignored there', async () => {
  const pilot = { ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '3:telegram:owner-chat' };
  const sh = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({ ...pilot, ODINLINK_SEMANTIC_ROUTING_MODE: 'shadow' }), classifier: scripted().classifier,
    tenantAuthorized: () => true });
  assert.equal(sh.eligible(turn(3, undefined, 'anyone')), true); assert.equal(sh.eligible(turn(101)), false, 'authority never widens SHADOW');
  assert.equal((await sh.route(turn(3, sha('k'), 'anyone'))).applied, null, 'SHADOW observes only');
  const ow = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({ ...pilot, ODINLINK_SEMANTIC_ROUTING_MODE: 'owner' }), classifier: scripted().classifier,
    tenantAuthorized: () => true });
  assert.equal(ow.eligible(turn(3, undefined, 'owner-chat')), true); assert.equal(ow.eligible(turn(3, undefined, 'customer')), false);
  assert.equal(ow.eligible(turn(101, undefined, 'owner-chat')), false);
  assert.notEqual((await ow.route(turn(3, sha('k'), 'owner-chat'))).applied, null, 'OWNER applies for the allowlisted conversation');
  assert.equal(readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3,101' }).businessIds.size, 0, 'pilot list: exactly one');
});

test('3–6. ACTIVE: authorized tenants dispatch; unauthorized never; live authorization changes need no restart; configuration fails closed', async () => {
  const authorized = new Set([101, 202]);
  const s = scripted();
  const rt = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig(ACTIVE), classifier: s.classifier, tenantAuthorized: b => authorized.has(b) });
  const k = (b: number) => inboundMessageSpendKey({ businessId: b, channel: 'telegram', account: 'bot', eventId: 'e-' + b });
  for (const b of [101, 202]) {
    const r = await rt.route(turn(b, k(b), 'cust-' + b, 'e-' + b));
    assert.equal(r.outcome, 'ok'); assert.notEqual(r.applied, null, `tenant ${b} applies the decision`);
  }
  assert.deepEqual(s.calls.map(c => c.businessId), [101, 202]);
  assert.deepEqual(s.calls.map(c => c.requestKey), [k(101), k(202)], 'routing reserves under the canonical message key');
  assert.deepEqual(await rt.route(turn(303, k(303), 'cust-303', 'e-303')), { applied: null, decision: null, outcome: 'skipped' });
  assert.equal(s.calls.length, 2, 'unauthorized tenant: no classification, no hold, no dispatch');
  // Newly authorized / revoked: same runtime instance, no restart, no env edit.
  authorized.add(303); assert.equal(rt.eligible(turn(303)), true);
  authorized.delete(202); assert.equal(rt.eligible(turn(202)), false);
  // Authorized but no canonical key (pre-cutover or no durable acceptance): refused before any hold.
  const before = s.calls.length;
  assert.equal((await rt.route(turn(101, undefined, 'x', 'e-x'))).outcome, 'unavailable'); assert.equal(s.calls.length, before);
  // Throwing authority → not eligible.
  assert.equal(new SemanticRoutingRuntime({ config: readSemanticRoutingConfig(ACTIVE), classifier: s.classifier, tenantAuthorized: () => { throw new Error('x'); } })
    .eligible(turn(101)), false);
  assert.equal(new SemanticRoutingRuntime({ config: readSemanticRoutingConfig(ACTIVE), classifier: s.classifier }).eligible(turn(101)), false, 'no authority wired');
  // Configuration: never global, never from a missing list.
  assert.equal(readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'active' }).mode, 'off', 'ACTIVE without the authority');
  assert.equal(readSemanticRoutingConfig({ ...ACTIVE, ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'all' }).mode, 'off', 'unknown authority');
  assert.equal(readSemanticRoutingConfig({ ...ACTIVE, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '3:telegram:x' }).mode, 'off', 'ambiguous owner list');
  assert.equal(readSemanticRoutingConfig({ ODINLINK_SEMANTIC_ROUTING_MODE: 'ACTIVE ', ODINLINK_BRAIN_V2_TENANT_AUTHORITY: BRAIN_V2_TENANT_AUTHORITY }).mode, 'active', 'case/space-normalized like the other modes');
});

test('production predicate: authorization = live durable money owner coverage + canonical cutover; missing financial authority prevents dispatch', async () => {
  configureRoutingTurnAllowance(ROUTING_MONEY.routingAllowanceNanoUsd);
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: CUTOVER });
  const predicate = (b: number) => knowledgeRoutingMoneyAuthority(b) !== undefined && canonicalMessageSpendPossible(b);
  assert.equal(predicate(101), false, 'no owner installed: nobody');
  configureKnowledgeBudgetOwner(owner([101, 202]) as any);
  assert.deepEqual([101, 202, 303].map(predicate), [true, true, false]);
  configureKnowledgeBudgetOwner(owner([101, 202, 303]) as any);      // what the periodic refresh does
  assert.equal(predicate(303), true);
  configureKnowledgeBudgetOwner(owner([101]) as any); assert.deepEqual([101, 202, 303].map(predicate), [true, false, false]);
  configureRoutingTurnAllowance(0); assert.equal(predicate(101), false, 'routing not accounted');
  configureRoutingTurnAllowance(ROUTING_MONEY.routingAllowanceNanoUsd);
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: Date.now() + 3_600_000 });
  assert.equal(predicate(101), false, 'cutover not reached yet');
  // The accounted classifier itself refuses without an authority: nothing reserved, transport never reached.
  let sent = 0;
  const classifier = createAccountedRoutingClassifier({ authority: () => undefined, transport: async () => { sent++; return { status: 200, json: {} }; } });
  await assert.rejects(classifier.classify({ message: 'm', history: [], booking: null, conversationLanguage: null, pendingClarification: null },
    { businessId: 101, requestKey: sha('k'), turnId: 'routing:x' }, new AbortController().signal), (e: unknown) => e instanceof RoutingBudgetRefused);
  assert.equal(sent, 0);
});

test('Reference ACTIVE: dynamic tenants need authority + canonical message + durable publication v2; lists stay pilot-only; ambiguity is OFF', () => {
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: CUTOVER });
  const dyn = referenceEngineConfig(REF_ACTIVE);
  assert.equal(dyn.mode, 'active'); assert.equal(dyn.dynamic, true); assert.equal(dyn.tenants.size, 0);
  const auth = (b: number) => b === 101 || b === 202;
  assert.equal(referenceEngineSelected(task(101, CUTOVER + 1), dyn, auth), true);
  assert.equal(referenceEngineSelected(task(202, CUTOVER + 1), dyn, auth), true);
  assert.equal(referenceEngineSelected(task(303, CUTOVER + 1), dyn, auth), false, 'unauthorized');
  assert.equal(referenceEngineSelected(task(101, CUTOVER - 1), dyn, auth), false, 'accepted before cutover: existing engine, baseline keys');
  assert.equal(referenceEngineSelected(task(101, CUTOVER + 1, { publicationV2: false }), dyn, auth), false, 'no publication-v2 safe-reply contract');
  assert.equal(referenceEngineSelected(task(101, CUTOVER + 1), dyn), false, 'no authority wired');
  assert.equal(referenceEngineSelected(task(101, CUTOVER + 1), dyn, () => { throw new Error('x'); }), false);
  assert.equal(referenceEngineConfig({ ...REF_ACTIVE, ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: '3' }).mode, 'off', 'list + authority is ambiguous');
  assert.equal(referenceEngineConfig({ ...REF_ACTIVE, ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'everyone' }).mode, 'off');
  assert.equal(referenceEngineConfig({ ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active' }).mode, 'off', 'missing list without authority is never global');
  const pilot = referenceEngineConfig({ ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: '3' });
  assert.deepEqual([pilot.mode, [...pilot.tenants], pilot.dynamic], ['active', [3], undefined], 'pilot active unchanged');
  assert.equal(referenceEngineSelected(task(3, 0), pilot), true); assert.equal(referenceEngineSelected(task(101, CUTOVER + 1), pilot, auth), false);
});

test('10. canonical identity is stable across flags, tenant activation, restart, recovery and rollback of flags; pre-cutover messages keep baseline', () => {
  const boots = [
    { ...ATTEST },                                                                                    // everything off
    { ...ATTEST, ...ACTIVE },                                                                         // routing active
    { ...ATTEST, ...ACTIVE, ...REF_ACTIVE },                                                          // + Reference active
    { ...ATTEST, ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3', ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '3:telegram:o' },
    { ...ATTEST, ODINLINK_SEMANTIC_ROUTING_MODE: 'off' },                                             // global OFF (rollback of flags)
  ].map(env => ({ ...env, ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3', ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM: CUTOVER_ISO }));
  const spend = { channel: 'whatsapp', account: 'waba-1', eventId: 'wamid.1', acceptedAt: CUTOVER + 10 };
  const keysPerBoot = boots.map(env => {
    configureCanonicalMessageSpend(brainV2ProductionWiring(env, deps).canonicalSpend);              // a process boot
    return [101, 202, 3].map(b => [knowledgeMessageRequestKey({ businessId: b, spend, baselineKey: sha('base' + b) }),
      referenceMoneyKeys(task(b, spend.acceptedAt, { eventId: 'wamid.1', channel: 'whatsapp', account: 'waba-1' }), 'verification').requestKey,
      knowledgeMessageRequestKey({ businessId: b, spend: { ...spend, acceptedAt: CUTOVER - 10 }, baselineKey: sha('base' + b) })]);
  });
  for (const boot of keysPerBoot) assert.deepEqual(boot, keysPerBoot[0], 'identical keys on every boot/flag combination');
  const [[k101, r101, pre101], [k202, , pre202], [k3, , pre3]] = keysPerBoot[0];
  assert.equal(k101, inboundMessageSpendKey({ businessId: 101, channel: 'whatsapp', account: 'waba-1', eventId: 'wamid.1' }));
  assert.equal(r101, k101, 'Reference shares the legacy/routing bucket');
  assert.notEqual(k101, k202, 'same provider event id, different tenants: different buckets');
  assert.equal(pre101, sha('base101'), 'accepted before the cutover: baseline key forever (no second bucket for in-flight tasks)');
  assert.equal(pre202, sha('base202'));
  assert.equal(pre3, inboundMessageSpendKey({ businessId: 3, channel: 'whatsapp', account: 'waba-1', eventId: 'wamid.1' }), 'legacy pilot: canonical regardless of time (unchanged)');
  assert.equal(k3, pre3);
  // Tenant activation/deactivation is not an input of the key function at all: only the immutable policy and the message.
  configureKnowledgeBudgetOwner(owner([101]) as any); const a = knowledgeMessageRequestKey({ businessId: 202, spend, baselineKey: 'x' });
  configureKnowledgeBudgetOwner(); assert.equal(knowledgeMessageRequestKey({ businessId: 202, spend, baselineKey: 'x' }), a);
  // Recovery: a new fence/worker derives the same key from the same persisted task.
  assert.equal(referenceMoneyKeys({ ...task(202, spend.acceptedAt, { eventId: 'wamid.1', channel: 'whatsapp', account: 'waba-1' }), fence: 9 } as any, 'extraction').requestKey, k202);
  // Pilot unchanged from the release formula when no cutover is configured.
  configureCanonicalMessageSpend(brainV2ProductionWiring({ ...ATTEST, ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3' }, deps).canonicalSpend);
  assert.equal(knowledgeMessageRequestKey({ businessId: 3, spend: { ...spend, acceptedAt: undefined }, baselineKey: 'b' }), k3);
  assert.equal(knowledgeMessageRequestKey({ businessId: 101, spend, baselineKey: 'b' }), 'b', 'without the cutover, non-pilot tenants keep baseline keys');
});

test('8. identical provider event ids across tenants and channels never share a bucket; malformed cutover values are refused', () => {
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: CUTOVER });
  const keys = new Set<string>();
  for (const businessId of [101, 202]) for (const channel of ['telegram', 'whatsapp', 'instagram', 'messenger'])
    keys.add(canonicalInboundSpendKey({ businessId, channel, account: 'acct', eventId: '42', acceptedAt: CUTOVER })!);
  assert.equal(keys.size, 8);
  assert.equal(canonicalInboundSpendKey({ businessId: 101, channel: 'sms', account: 'a', eventId: '1', acceptedAt: CUTOVER }), undefined, 'unknown channel');
  assert.equal(canonicalInboundSpendKey({ businessId: 101, channel: 'telegram', account: 'a', eventId: '1', acceptedAt: null }), undefined, 'no durable acceptance');
  assert.equal(canonicalMessageSpendActive(0, CUTOVER), false);
  for (const bad of ['2026-11-01', '2026-11-01T00:00:00.000Z', '2026-02-30T00:00:00Z', 'now', '', undefined]) assert.equal(canonicalSpendCutoverMs(bad as any), null, String(bad));
  assert.equal(canonicalSpendCutoverMs(CUTOVER_ISO), CUTOVER);
  assert.throws(() => configureCanonicalMessageSpend({ legacyTenant: -1, allTenantsFromMs: null }), /canonical_spend_tenant/u);
});

test('11. every paid stage of one message shares the effective per-message ceiling of the same durable owner', () => {
  configureRoutingTurnAllowance(ROUTING_MONEY.routingAllowanceNanoUsd);
  configureKnowledgeBudgetOwner(owner([101, 202]) as any);
  const r = knowledgeRoutingMoneyAuthority(101)!, k = knowledgeReferenceMoneyAuthority(101)!;
  assert.equal(r.id, k.id, 'one durable authority'); assert.equal(r.maximumTurnNanoUsd, k.maximumTurnNanoUsd, 'same per-message (turn) ceiling');
  assert.equal(r.maximumRequestNanoUsd, Math.min(300000000, ROUTING_MONEY.routingAllowanceNanoUsd), 'routing bounded per request by the routing allowance');
  assert.equal(knowledgeReferenceMoneyAuthority(303), undefined);
});

test('17. async settings: authorized Brain V2 tenants pass the admission list; the extended window needs no tenant list (publication-v2 intake only)', () => {
  const env = { ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'true', ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_TENANTS: '3', ODINLINK_ASYNC_KNOWLEDGE_EXECUTION_MS: '40000',
    ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_EXECUTION_MS: '75000', ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_TENANTS: '3' };
  const c = nativeAsyncControls(env);
  assert.deepEqual([nativeExecutionMsFor(c, 3), nativeExecutionMsFor(c, 101), nativeMaxExecutionMs(c), c.extendedExecutionMs], [75000, 40000, 75000, 75000]);
  const noList = nativeAsyncControls({ ...env, ODINLINK_ASYNC_KNOWLEDGE_EXTENDED_TENANTS: '' });
  assert.deepEqual([noList.extended, noList.extendedExecutionMs, nativeMaxExecutionMs(noList)], [undefined, 75000, 75000]);
  const authorized = new Set([101]);
  const mk = (brainV2Tenant?: (b: number) => boolean) => new NativeKnowledgeRuntime({ db: {} as any, secret: 'synthetic-binding-secret-0123456789abcdef', controls: () => c, execute: async () => null as any,
    connections: (async () => null) as any, ...(brainV2Tenant ? { brainV2Tenant } : {}) });
  const rt = mk(b => authorized.has(b));
  assert.deepEqual([3, 101, 202].map(b => rt.admissionEnabledFor(b)), [true, true, false]);
  authorized.add(202); assert.equal(rt.admissionEnabledFor(202), true, 'newly authorized: no restart');
  authorized.delete(101); assert.equal(rt.admissionEnabledFor(101), false, 'revoked: no new durable admission');
  assert.deepEqual([3, 101].map(b => mk().admissionEnabledFor(b)), [true, false], 'without the authority the env list alone decides (baseline)');
  assert.equal(mk(() => { throw new Error('x'); }).admissionEnabledFor(101), false);
  assert.equal(new NativeKnowledgeRuntime({ db: {} as any, secret: 'synthetic-binding-secret-0123456789abcdef', controls: () => nativeAsyncControls({ ...env, ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'false' }),
    execute: async () => null as any, connections: (async () => null) as any, brainV2Tenant: () => true }).admissionEnabledFor(101), false, 'global OFF wins');
});
