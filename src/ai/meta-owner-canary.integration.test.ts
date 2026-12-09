import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { incidentConfig, incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
import { NativeKnowledgeRuntime } from '../p2/native-knowledge-runtime';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';
import { configureCanonicalMessageSpend } from './knowledge-model-policy';
import { metaOwnerCanarySpendActive, requireManagedOwnerCanarySpend } from './owner-canary-spend';
import { readMetaOwnerCanaries, runMetaOwnerDurable, validateMetaRolloutConfiguration } from './meta-owner-canary';
import { createAccountedRoutingClassifier } from './understanding/routing/money';
import { readSemanticRoutingConfig, SemanticRoutingRuntime } from './understanding/routing/runtime';

incidentFlags();
process.env.ODINLINK_SEMANTIC_ROUTING_CONTRACT = 'routing-v4';
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

const channels = ['whatsapp', 'instagram', 'messenger'] as const;
type MetaChannel = typeof channels[number];
const accounts = { whatsapp: '10001', instagram: '30001', messenger: '40001' };
const sender = '46700000001';
const business = { ...incidentConfig, id: 3, businessId: 3 };
const scopeEnv = 'ODINLINK_META_OWNER_CANARY_CONVERSATIONS';

test('Meta managed-only scope is opt-in and invalid or conflicting declarations fail closed', () => {
  assert.deepEqual(readMetaOwnerCanaries(''), []);
  const tuple = '3:whatsapp:10001:46700000001:dbc761bc-45a1-4f4f-9923-433dec37283d';
  assert.equal(readMetaOwnerCanaries(tuple).length, 1);
  for (const bad of [tuple + ',', tuple + ',' + tuple, tuple.replace('whatsapp', 'telegram'),
    tuple.replace('46700000001', 'bad'), tuple.replace(/:[^:]+$/, ':invalid')]) {
    assert.throws(() => readMetaOwnerCanaries(bad), /meta_canary_configuration_invalid/);
  }
});

test('real Meta foreground entries and persisted durable bindings share the managed-only boundary', async t => {
  const pg = new DisposableNativeKnowledgeDatabase();
  t.after(() => pg.close());
  pg.sql('INSERT INTO public.businesses VALUES (3)');
  pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
  const originalScope = process.env[scopeEnv];
  t.after(() => {
    if (originalScope === undefined) delete process.env[scopeEnv]; else process.env[scopeEnv] = originalScope;
    configureCanonicalMessageSpend(null);
    boundary.reset();
  });

  let enabled = true;
  const connections = new Map<MetaChannel, ResolvedChannelConnection>(channels.map(channel => [channel, {
    id: 'offline-' + channel, businessId: 3, provider: channel, providerAccountId: accounts[channel],
    providerConnectionId: null, tokenExpiresAt: null, grantedScopes: [], status: 'connected',
    connectedAt: null, lastVerifiedAt: null, reconnectRequired: false, displayName: null,
    source: 'self_service', credential: { accessToken: 'offline-token' }, metadata: {},
  }]));
  const runtime = new NativeKnowledgeRuntime({
    db: pg.db, secret: 'offline-meta-signed-binding-0123456789',
    controls: () => ({ admission: enabled, processing: false, delivery: false, publicationV2: true, executionMs: 20000 }),
    connections: async (id, channel) => id === 3 && channel !== 'telegram' ? connections.get(channel) ?? null : null,
    execute: async () => assert.fail('No background polling'),
    fetcher: async () => assert.fail('No live provider read'),
  });
  t.after(() => runtime.stop());
  let serial = 0;
  let requestAt = Math.floor(Date.now() / 1000) * 1000 - 120000;
  const ingress = (channel: MetaChannel, eventId: string, from = sender, configuration = business, account = accounts[channel], at = requestAt) => {
    const text = 'Hej';
    return channel === 'whatsapp'
      ? boundary.whatsappInbound({ id: eventId, from, type: 'text', text: { body: text }, timestamp: String(at / 1000) },
          { phone_number_id: account }, configuration)
      : boundary[channel === 'instagram' ? 'instagramInbound' : 'messengerInbound']({
          sender: { id: from }, recipient: { id: account }, message: { mid: eventId, text }, timestamp: at,
        }, configuration);
  };
  const handles: Array<{ scope: Awaited<ReturnType<typeof runtime.bindings.ensure>>; declaration: string }> = [];
  for (const channel of channels) {
    const scope = await runtime.bindings.ensure(3, channel, accounts[channel], sender);
    handles.push({ scope, declaration: [3, channel, accounts[channel], sender, scope.conversationId].join(':') });
  }
  const declaration = handles.map(handle => handle.declaration).join(',');
  const readRouting = readSemanticRoutingConfig({
    ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
    ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: channels.map(channel => '3:' + channel + ':' + sender).join(','),
  });
  let paid: string[] = [];
  let outgoing: string[] = [];
  let unmanaged = 0;
  let allowMoney = true;
  let budgetDenied = false;
  const routing = new SemanticRoutingRuntime({
    config: readRouting,
    classifier: createAccountedRoutingClassifier({
      authority: () => allowMoney ? {
        id: 'test-owner', approvalReference: 'test', providerProjectId: 'proj_test',
        maximumRequestNanoUsd: 100000000, maximumTurnNanoUsd: 900000000,
        transition: async (command, payload) => {
          assert.equal(metaOwnerCanarySpendActive(), true);
          if (command === 'reserve') {
            assert.match((payload.quote as { requestKey: string }).requestKey, /^[0-9a-f]{64}$/);
            return budgetDenied ? { denied: 'budget_exhausted' } : { id: 'test-hold' };
          }
          return { settled: true };
        },
      } : undefined,
      transport: async () => {
        paid.push('routing');
        return { status: 200, json: { id: 'resp_test_route', status: 'completed', usage: {input_tokens: 10, output_tokens: 10},
          output: [{ content: [{ type: 'output_text', text: JSON.stringify({
            primaryIntent: 'general_conversation', secondaryIntents: [], confidence: 0.99, requestsMutation: false,
            asksInformation: false, confirmation: 'none', continuesActiveBooking: false, language: 'sv', resolvedQuestion: 'Hej',
            referencesResolved: false, languageSwitch: false, informationRequest: null, mixedParts: null,
            bookingRequest: { serviceMention: '', affirmative: false }, evidence: [],
          }) }] }],
        } };
      },
    }),
  });
  const offRouting = new SemanticRoutingRuntime({ config: readSemanticRoutingConfig({}), classifier: { classify: async () => assert.fail('Routing is off') } });
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    assert.ok(/^https:\/\/graph\.(facebook|instagram)\.com\//u.test(input));
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    const reply = typeof body.text?.body === 'string' ? body.text.body : body.message?.text;
    assert.equal(typeof reply, 'string');
    outgoing.push(reply);
    return Response.json({ recipient_id: sender, message_id: 'mock-message', messages: [{ id: 'wamid.mock-message' }] });
  });
  const configure = (activeRouting = true) => {
    boundary.reset();
    boundary.configure({
      nativeKnowledgeRuntime: runtime, semanticRoutingRuntime: activeRouting ? routing : offRouting,
      incrementUsage: async () => ({ allowed: true, count: 1, limit: 100 }),
      aiGenerate: async () => { unmanaged++; return { text: 'Offline ordinary response', functionCalls: [] }; },
      postProcess: async () => {}, semanticLanguageResolver: async () => ({ language: 'sv', confidence: 1 }),
    });
  };
  for (const [index, channel] of channels.entries()) {
    await t.test(channel, async () => {
      process.env[scopeEnv] = declaration;
      configureCanonicalMessageSpend(3);
      configure();
      const next = () => { requestAt += 1000; return 'evt-' + ++serial; };
      const eventId = next();
      paid = []; outgoing = []; unmanaged = 0;
      await ingress(channel, eventId);
      if (channel === 'instagram') {
        // The initial rollout expressly excludes Instagram. An accidental
        // protected tuple must fail closed, and removing it restores the
        // ordinary foreground path. Instagram ledger tests still exercise
        // managed permits independently of this rollout.
        assert.deepEqual([paid.length, outgoing.length, unmanaged], [0,0,0]);
        delete process.env[scopeEnv];
        configure(false);
        await ingress(channel, next(), '46700000002');
        assert.ok(unmanaged > 0);
        assert.equal(paid.length, 0);
        return;
      }
      assert.deepEqual(paid, ['routing']);
      assert.equal(unmanaged, 0);
      assert.ok(outgoing.every(text => text !== 'Offline ordinary response'));
      await ingress(channel, eventId);
      assert.deepEqual(paid, ['routing'], 'duplicate inbound cannot dispatch again');

      const sendsBeforeRefusal = outgoing.length;
      allowMoney = false;
      await ingress(channel, next());
      allowMoney = true;
      budgetDenied = true;
      await ingress(channel, next());
      budgetDenied = false;
      configureCanonicalMessageSpend(null);
      await ingress(channel, next());
      configureCanonicalMessageSpend(3);
      await ingress(channel, next(), sender, business, accounts[channel], NaN);
      // A financial refusal of the routing stage is a routing failure: one unpaid, fact-free recovery reply each (never silence),
      // still no paid dispatch. Intake refusals before routing (no canonical spend, no provider order) still send nothing.
      const recovery = 'Ursäkta, jag stötte på ett tekniskt problem. Försök gärna igen om några minuter.';
      assert.deepEqual(outgoing.slice(sendsBeforeRefusal), [recovery, recovery]);
      assert.deepEqual(paid, ['routing']);
      assert.equal(unmanaged, 0);

      enabled = false;
      await ingress(channel, next());
      enabled = true;
      assert.equal(unmanaged, 0, 'disabled intake cannot escape into the legacy branch');
      process.env[scopeEnv] = declaration.replace(handles[index].scope.conversationId, '24296501-f496-4e1b-b633-668640620bee');
      await ingress(channel, next());
      assert.equal(unmanaged, 0, 'wrong durable conversation cannot escape protection');

      configure(false);
      process.env[scopeEnv] = declaration;
      await ingress(channel, next(), '46700000002');
      assert.ok(unmanaged > 0, 'unlisted sender keeps ordinary behavior');
      unmanaged = 0;
      delete process.env[scopeEnv];
      await ingress(channel, next());
      assert.ok(unmanaged > 0, 'unset opt-in keeps ordinary behavior');

      process.env[scopeEnv] = declaration;
      const nativeEventId = next();
      const {scope} = handles[index];
      const input = { question: 'Where can I park?', history: [], language: 'en' };
      const started = await runtime.beginIntake({ businessId: 3, channel, account: accounts[channel], recipient: sender,
        eventId: nativeEventId, order: { atMs: requestAt, sequence: null } }, input.question);
      assert.ok(started?.run);
      const attached = await runtime.attach(started.admission, input);
      const task = attached?.acceptance?.task;
      assert.ok(task?.publicationV2);
      assert.deepEqual(task.scope, scope);
      await runMetaOwnerDurable(task, runtime.bindings, async () => {
        assert.equal(metaOwnerCanarySpendActive(), true);
        assert.throws(() => requireManagedOwnerCanarySpend(), /unmanaged_ai/);
      });
      const mustNotRun = async () => assert.fail('invalid durable scope entered execution');
      assert.equal(await runMetaOwnerDurable({ ...task, eventId: 'unknown-event' }, runtime.bindings, mustNotRun), null);
      assert.equal(await runMetaOwnerDurable({ ...task, scope: { ...scope, businessId: 77 } }, runtime.bindings, mustNotRun), null);
      assert.equal(await runMetaOwnerDurable({ ...task, scope: { ...scope, providerAccount: '99999' } }, runtime.bindings, mustNotRun), null);

      // Invalid rollout: the named owner's durable task is refused; another tenant's task keeps ordinary execution.
      const invalid = validateMetaRolloutConfiguration({ [scopeEnv]: declaration + ',' });
      assert.equal(invalid.valid, false);
      assert.equal(await runMetaOwnerDurable(task, runtime.bindings, mustNotRun, invalid), null);
      // A different customer's conversation of the same account is genuinely unrelated and keeps ordinary execution.
      const unrelatedScope = await runtime.bindings.ensure(3, channel, accounts[channel], '46700000009');
      let unrelatedRan = false;
      await runMetaOwnerDurable({ ...task, scope: unrelatedScope }, runtime.bindings, async () => { unrelatedRan = true; }, invalid);
      assert.equal(unrelatedRan, true);
      // The owner's durable conversation under another tenant is never treated as unrelated.
      assert.equal(await runMetaOwnerDurable({ ...task, scope: { ...scope, businessId: 77 } }, runtime.bindings, mustNotRun, invalid), null);

      // Malformed configuration never throws on Meta traffic: the named owner is refused before any paid or
      // legacy work, while an unrelated customer of the same account keeps ordinary behavior.
      configure();
      configureCanonicalMessageSpend(3);
      process.env[scopeEnv] = declaration + ',';
      paid = []; outgoing = []; unmanaged = 0;
      await ingress(channel, next());
      assert.deepEqual([paid.length, outgoing.length, unmanaged], [0, 0, 0], 'invalid rollout fails closed for the owner');
      await ingress(channel, next(), '46700000002');
      assert.ok(unmanaged > 0, 'invalid rollout leaves unrelated customers ordinary');
      assert.equal(paid.length, 0);

      // Partial activation: owner routing and Reference declared without managed-only protection never dispatch paid
      // routing or legacy generation.
      const activation = {
        ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
        ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: '3:' + channel + ':' + sender,
        ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: '3',
        ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: '3:' + channel + ':' + scope.conversationId,
      };
      const previous = Object.fromEntries(Object.keys(activation).map(key => [key, process.env[key]]));
      Object.assign(process.env, activation);
      try {
        delete process.env[scopeEnv];
        paid = []; outgoing = []; unmanaged = 0;
        await ingress(channel, next());
        assert.deepEqual([paid.length, outgoing.length, unmanaged], [0, 0, 0], 'no unmanaged fallback for routed owner');
        // The protected owner writing to another account of the same tenant cannot escape into ordinary paid traffic.
        process.env[scopeEnv] = declaration;
        const other = { ...connections.get(channel)!, providerAccountId: '88888' };
        const original = connections.get(channel)!;
        connections.set(channel, other);
        try {
          await ingress(channel, next(), sender, business, '88888');
          assert.deepEqual([paid.length, outgoing.length, unmanaged], [0, 0, 0], 'owner on another account fails closed');
        } finally { connections.set(channel, original); }
      } finally {
        for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }

      // Rollback/restore: the valid declaration re-establishes the managed path.
      process.env[scopeEnv] = declaration;
      await ingress(channel, next());
      assert.deepEqual(paid, ['routing']);
      assert.equal(unmanaged, 0);
    });
  }
});
