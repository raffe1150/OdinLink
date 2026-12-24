// WhatsApp Test 13 reproduction: one shared delivery attempt for a sourced publication-v2 result under production-shaped
// cumulative latency (≈130 ms per database operation, ≈420 ms per Graph read). This uses a disposable PostgreSQL and
// offline providers only, and every fetch is answered here. Latency is virtual: the shared Date.now clock advances per
// operation, so the bounded-operation deadline checks see the production cumulative cost without the test sleeping.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { knowledgeSourceRevision, type KnowledgeSource } from '../../knowledge';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { incidentFlags } from '../../tests/helpers/p0-incident-knowledge';
import { messengerPageToken } from '../../tests/fixtures/messenger-page-token';
import { NativeKnowledgeRuntime, type NativeAsyncControls } from '../p2/native-knowledge-runtime';
import { deliverKnowledge, type GuardedKnowledgeTransport } from '../p2/knowledge-runner';
import { KNOWLEDGE_OPERATION_LIMITS } from '../p2/knowledge-operation';
import { safeUnavailableKnowledge, type KnowledgeLifecycleRepository } from '../p2/knowledge-lifecycle';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

type Native = 'whatsapp' | 'messenger' | 'telegram' | 'instagram';
const CHANNELS = ['telegram', 'whatsapp', 'messenger', 'instagram'] as const;
const ACCOUNT = { whatsapp: '10001', messenger: '40001', telegram: '123456', instagram: '30001' } as const;
const WABA = '20001', APP = '999';
const DB_MS = 130, GRAPH_MS = 420, POST_MS = 600;
const ENV_KEYS = ['META_APP_ID', 'META_APP_SECRET', 'META_WHATSAPP_APP_ID', 'CHANNEL_CREDENTIAL_ENCRYPTION_KEY'];
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
const realNow = Date.now;
let offset = 0;
// Latency applies to delivery attempts only; intake and execution are not under test and run at local speed.
let latent = false;
const ops = { db: 0, graph: 0 };
const cost = (ms: number) => { if (latent) { offset += ms; if (ms === DB_MS) ops.db++; else if (ms === GRAPH_MS) ops.graph++; } };
let clock = Math.floor(realNow() / 1000) * 1000 - 3_600_000;
const nextAt = () => (clock += 1000);
let customers = 0;
const customer = (channel: Native) => channel === 'telegram' ? String(700_000 + ++customers) : String(46_720_000_000 + ++customers);

let pg: DisposableNativeKnowledgeDatabase;
before(() => {
  pg = new DisposableNativeKnowledgeDatabase();
  pg.sql('INSERT INTO public.businesses VALUES (3)');
  pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
  pg.sql(`create table if not exists public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,
    reconnect_required boolean,token_expires_at timestamptz);`);
  Object.assign(process.env, { META_APP_ID: APP, META_APP_SECRET: 'synthetic-messenger-app', META_WHATSAPP_APP_ID: APP });
  process.env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  Date.now = () => realNow() + offset;
});
after(() => {
  Date.now = realNow;
  for (const [key, value] of Object.entries(savedEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  boundary.reset();
  pg?.close();
});

type Post = { channel: string; token: string; recipient: string; text: string };
function harness() {
  const controls: NativeAsyncControls = { admission: true, processing: true, delivery: true, executionMs: 60000, publicationV2: true };
  const connections = new Map<Native, ResolvedChannelConnection>(CHANNELS.map(channel => [channel, {
    id: 'conn-' + channel, businessId: 3, provider: channel, providerAccountId: ACCOUNT[channel],
    providerConnectionId: channel === 'whatsapp' ? WABA : null, tokenExpiresAt: null, status: 'connected', reconnectRequired: false,
    grantedScopes: channel === 'whatsapp' ? ['whatsapp_business_messaging', 'whatsapp_business_management'] : channel === 'messenger' ? ['pages_messaging'] :
      channel === 'instagram' ? ['instagram_business_manage_messages'] : [],
    connectedAt: null, lastVerifiedAt: null, displayName: null, source: 'self_service', credential: { accessToken: 'tok-1' }, metadata: {},
  } satisfies ResolvedChannelConnection]));
  const source: KnowledgeSource = { id: 'offline-parking', businessId: 3, type: 'text', title: 'Parking', status: 'ready',
    content: 'Parking is in the courtyard.', createdAt: 'offline', updatedAt: 'offline', metadata: {} };
  const posts: Post[] = [];
  let passes = 0, ambiguousPost = false, executions = 0;
  // Provider reads that still fail, and how; sends are never affected by it.
  let outage: { left: number; kind: 'network' | 'status' } | null = null;
  let duringExecution: (() => void) | null = null;
  // Hooks run right after the delivery lease is granted: after the claim's authorization, before the send's own.
  let afterClaim: (() => void | Promise<void>) | null = null;
  // One stalled operation that uses up the whole delivery budget: the nth database read after the delivery claim, or the POST itself.
  let stallAt = 0, duringPost = 0, claimed = false;
  const stall = () => { if (latent && claimed && stallAt && --stallAt === 0) offset += KNOWLEDGE_OPERATION_LIMITS.deliveryMs; };
  const db = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      cost(DB_MS);
      const result = await pg.db.rpc(name, args);
      if (args?.p_command === 'claim_delivery' && result.data) claimed = true;
      if (args?.p_command === 'claim_delivery' && result.data && afterClaim) { const run = afterClaim; afterClaim = null; await run(); }
      return result;
    },
    from: (table: string) => {
      const query: any = pg.db.from(table);
      const then = query.then;
      query.then = (resolve: any, reject: any) => { cost(DB_MS); stall(); return then(resolve, reject); };
      return query;
    },
  };
  const resolver = async (id: number, channel: string) => {
    cost(DB_MS); stall();
    const current = id === 3 ? connections.get(channel as Native) ?? null : null;
    return current ? structuredClone(current) : null;
  };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.ok(['graph.facebook.com', 'graph.instagram.com', 'api.telegram.org'].includes(url.hostname), 'no request leaves the offline providers');
    const path = url.pathname.replace('/v25.0', '');
    const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');
    if (init?.method === 'POST') {
      cost(POST_MS);
      const body = JSON.parse(String(init.body));
      const recipient = String(body.chat_id ?? body.to ?? body.recipient?.id);
      const channel = url.hostname === 'api.telegram.org' ? 'telegram' : path === `/${ACCOUNT.whatsapp}/messages` ? 'whatsapp' :
        url.hostname === 'graph.instagram.com' ? 'instagram' : 'messenger';
      const token = url.hostname === 'api.telegram.org' ? url.pathname.split('/')[1].slice(3) : auth.replace('Bearer ', '');
      posts.push({ channel, token, recipient, text: String(body.text?.body ?? body.text ?? body.message?.text) });
      if (duringPost) { offset += duringPost; duringPost = 0; throw new DOMException('synthetic timeout after the request was written', 'AbortError'); }
      if (ambiguousPost) throw new TypeError('synthetic connection reset after the request was written');
      if (channel === 'telegram') return json({ ok: true, result: { message_id: posts.length, chat: { id: Number(recipient) } } });
      return channel === 'whatsapp' ? json({ messages: [{ id: 'wamid.synthetic' + posts.length }], contacts: [{ wa_id: recipient }] })
        : json({ recipient_id: recipient, message_id: 'mid.synthetic' + posts.length });
    }
    cost(GRAPH_MS);
    if (outage && outage.left > 0) {
      outage.left--;
      if (outage.kind === 'network') throw new TypeError('fetch failed');
      return new Response('{}', { status: 503 });
    }
    if (url.hostname === 'api.telegram.org') {
      const token = url.pathname.split('/')[1].slice(3);
      if (token !== connections.get('telegram')!.credential.accessToken) return json({ ok: false });
      if (path.endsWith('/getMe')) return json({ ok: true, result: { id: 123456, is_bot: true } });
      if (path.endsWith('/getChat')) return json({ ok: true, result: { id: Number(url.searchParams.get('chat_id')), type: 'private' } });
      if (path.endsWith('/getChatMember')) { passes++; return json({ ok: true, result: { user: { id: 123456 }, status: 'member' } }); }
    }
    const user = url.searchParams.get('user_id');
    if (path === '/debug_token') {
      if (auth.includes('|')) return json({ data: messengerPageToken(ACCOUNT.messenger, APP) });
      const valid = url.searchParams.get('input_token') !== 'tok-revoked';
      return json({ data: { app_id: APP, is_valid: valid, user_id: '4567', scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'],
        expires_at: 0, data_access_expires_at: 0 } });
    }
    if (path === `/${WABA}`) return json({ id: WABA, owner_business_info: { id: '5678' } });
    if (path === `/${WABA}/assigned_users`) return json({ data: [{ id: '4567', tasks: ['MANAGE'] }] });
    if (path === `/${WABA}/phone_numbers`) return json({ data: [{ id: ACCOUNT.whatsapp }] });
    if (path === `/${ACCOUNT.whatsapp}`) { passes++; return json({ id: ACCOUNT.whatsapp, health_status: { can_send_message: 'AVAILABLE' } }); }
    if (path === '/me') return json({ user_id: ACCOUNT.instagram });
    if (path === `/${ACCOUNT.instagram}/conversations`) {
      passes++;
      return json({ data: [{ participants: { data: [{ id: ACCOUNT.instagram }, { id: user }] } }] });
    }
    if (path === `/${ACCOUNT.messenger}/conversations`) {
      passes++;
      return json({ data: [{ id: 'thread-1', can_reply: true, participants: { data: [{ id: ACCOUNT.messenger }, { id: user }] } }] });
    }
    return assert.fail('unexpected provider read ' + path);
  };
  const sourcedResult = () => ({ protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true,
    text: 'Parking is in the courtyard.', sources: [{ id: source.id, revision: knowledgeSourceRevision(source) }] });
  const runtime = new NativeKnowledgeRuntime({
    db: db as any, secret: 'synthetic-delivery-deadline-binding-secret-0123456789', controls: () => controls,
    connections: resolver, fetcher, waiting: () => ({ enabled: false }) as any,
    sources: { list: async () => { cost(DB_MS); return [structuredClone(source)]; } },
    execute: async () => { executions++; duringExecution?.(); duringExecution = null; return sourcedResult() as any; },
  });
  // The pre-correction runner composition: no claim-authority identity and no dispatch-authorization declaration, so the
  // runner repeats the full authorization before the claim and again before send (byte-identical legacy code paths).
  const legacy = {
    repository: new Proxy(runtime.repository, { get(target, key) {
      if (key === 'claimAuthority') return undefined;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as KnowledgeLifecycleRepository,
    transport: { ...runtime.transport, authorizesDispatch: undefined } as GuardedKnowledgeTransport,
  };
  let serial = 0;
  const admit = async (channel: Native, recipient = customer(channel)) => {
    const eventId = `evt-${channel}-${++serial}-${realNow()}`;
    const intake = await runtime.beginIntake({ businessId: 3, channel, account: ACCOUNT[channel], recipient, eventId,
      order: { atMs: nextAt(), sequence: channel === 'telegram' ? serial : null } }, 'Where can I park?');
    assert.ok(intake?.run, 'durable intake admitted');
    const attached = await runtime.attach(intake.admission, { question: 'Where can I park?', language: 'en', history: [] });
    await runtime.finishIntake(intake.admission, 'reconcile');
    return { task: attached!.acceptance!.task!, recipient };
  };
  const queue = async (channel: Native, to = customer(channel)) => {
    const { task, recipient } = await admit(channel, to);
    const delivery = await runtime.runner.run(task.scope, task.id);
    assert.ok(delivery, 'finalized with a delivery');
    const finalized = await runtime.repository.get(task.scope, task.id);
    assert.equal(finalized?.result?.protocol, 'evidence-first-v2', 'a sourced publication-v2 result, as in Test 13');
    assert.equal(finalized?.result?.sources.length, 1);
    return { task: finalized!, delivery, recipient };
  };
  const deliver = async (queued: Awaited<ReturnType<typeof queue>>, mode: 'corrected' | 'legacy' = 'corrected') => {
    passes = 0; claimed = false; latent = true; ops.db = 0; ops.graph = 0;
    const started = Date.now();
    const parts = mode === 'legacy' ? legacy : runtime;
    try {
      const out = await deliverKnowledge(parts.repository, parts.transport, queued.task.scope, queued.task.id, queued.delivery.id, 'sender');
      return { out, passes, elapsedMs: Date.now() - started, ops: { ...ops } };
    } catch (error) {
      assert.match(String((error as Error)?.message), /knowledge_operation_stopped|knowledge_provider_unavailable|synthetic connection reset/);
      return { out: null, passes, elapsedMs: Date.now() - started, ops: { ...ops }, error };
    } finally { latent = false; offset = 0; } // the database clock is real: virtual latency ends with the attempt
  };
  const outbox = (deliveryId: string) => JSON.parse(pg.sql(`SELECT to_jsonb(o) FROM (SELECT knowledge_state,attempt_count,provider_message_id
    FROM public.odin_outbox WHERE id='${deliveryId}') o;`) || 'null');
  // The database clock is real, so a retry backoff is elapsed explicitly instead of waited for.
  const backoffElapsed = (deliveryId: string) => pg.sql(`UPDATE public.odin_outbox SET available_at=clock_timestamp() WHERE id='${deliveryId}';`);
  const taskBackoffElapsed = (taskId: string) =>
    pg.sql(`UPDATE public.odin_tasks SET knowledge_available_at=clock_timestamp() WHERE id='${taskId}';`);
  return { runtime, connections, source, posts, admit, queue, deliver, taskBackoffElapsed, executions: () => executions,
    setOutage: (left: number, kind: 'network' | 'status' = 'network') => { outage = { left, kind }; },
    onExecute: (hook: () => void) => { duringExecution = hook; }, outbox, backoffElapsed,
    onClaim: (hook: () => void | Promise<void>) => { afterClaim = hook; },
    stallAtRead: (nth: number) => { stallAt = nth; }, delayDuringPost: (ms: number) => { duringPost = ms; },
    setAmbiguousPost: (value: boolean) => { ambiguousPost = value; } };
}

test('Test 13 reproduction: the legacy composition exhausts the 15 s delivery budget with zero provider POSTs; the corrected shared path delivers exactly once', async t => {
  const h = harness();
  t.after(() => h.runtime.stop());
  const legacy = await h.deliver(await h.queue('whatsapp'), 'legacy');
  assert.equal(legacy.passes, 4, 'legacy: four full WhatsApp provider authorizations per attempt');
  assert.ok(legacy.elapsedMs >= KNOWLEDGE_OPERATION_LIMITS.deliveryMs, `legacy consumed the whole delivery budget (${legacy.elapsedMs} ms)`);
  assert.deepEqual([legacy.out?.outcome.kind, (legacy.out?.outcome as any)?.retryable, legacy.out?.settled], ['DEFINITIVELY_UNSENT', true, true]);
  assert.equal(h.posts.length, 0, 'legacy: no POST was attempted');

  const queued = await h.queue('whatsapp');
  const corrected = await h.deliver(queued);
  assert.equal(corrected.passes, 2, 'corrected: claim authorization + fresh dispatch authorization');
  assert.equal(corrected.out?.outcome.kind, 'API_ACCEPTED');
  assert.equal(corrected.out?.settled, true);
  assert.ok(corrected.elapsedMs < KNOWLEDGE_OPERATION_LIMITS.deliveryMs, `corrected settled inside the delivery budget (${corrected.elapsedMs} ms)`);
  assert.deepEqual(h.posts, [{ channel: 'whatsapp', token: 'tok-1', recipient: queued.recipient, text: 'Parking is in the courtyard.' }]);
  assert.equal(h.outbox(queued.delivery.id).provider_message_id, 'wamid.synthetic1');
  // A replayed attempt on the settled row never sends again.
  assert.equal((await h.deliver(queued)).out, null);
  assert.equal(h.posts.length, 1, 'exactly once');
  t.diagnostic(`legacy ${legacy.passes} passes ${legacy.elapsedMs} ms ${JSON.stringify(legacy.ops)}; corrected ${corrected.passes} passes ${corrected.elapsedMs} ms ${JSON.stringify(corrected.ops)}`);
});

test('Messenger, Telegram and Instagram use the same shared contract: two authorizations and exactly one POST', async t => {
  const h = harness();
  t.after(() => h.runtime.stop());
  for (const channel of ['messenger', 'telegram', 'instagram'] as const) {
    h.posts.length = 0;
    const legacy = await h.deliver(await h.queue(channel), 'legacy');
    const queued = await h.queue(channel);
    const corrected = await h.deliver(queued);
    assert.equal(legacy.passes, 4, channel + ' legacy passes');
    assert.equal(corrected.passes, 2, channel + ' corrected passes');
    assert.equal(corrected.out?.outcome.kind, 'API_ACCEPTED', channel);
    assert.equal(h.posts.filter(post => post.recipient === queued.recipient).length, 1, channel + ' exactly one POST');
    assert.ok(corrected.elapsedMs < legacy.elapsedMs, channel + ' corrected is faster');
    t.diagnostic(`${channel}: legacy ${legacy.passes} passes ${legacy.elapsedMs} ms (${legacy.out?.outcome.kind}); corrected ${corrected.passes} passes ${corrected.elapsedMs} ms`);
  }
});

test('changes after the claim authorization are rejected by the fresh dispatch authorization: zero POSTs', async t => {
  const h = harness();
  t.after(() => { offset = 0; return h.runtime.stop(); });
  const original = h.connections.get('whatsapp')!;
  const unsent = async (label: string, change: (queued: Awaited<ReturnType<typeof h.queue>>) => void | Promise<void>) => {
    const queued = await h.queue('whatsapp');
    h.posts.length = 0;
    h.onClaim(() => change(queued));
    const result = await h.deliver(queued);
    assert.equal(h.posts.length, 0, label + ': no provider POST');
    assert.notEqual(result.out?.outcome.kind, 'API_ACCEPTED', label);
    assert.notEqual(result.out?.outcome.kind, 'AMBIGUOUS', label + ': definitively unsent, nothing dispatched');
    return { queued, result };
  };
  // Credential rotation to a revoked token.
  await unsent('credential rotation', () => { h.connections.set('whatsapp', { ...original, credential: { accessToken: 'tok-revoked' } }); });
  h.connections.set('whatsapp', original);
  // Supersession by a newer inbound turn in the same conversation.
  await unsent('supersession', async queued => {
    const newer = await h.runtime.beginIntake({ businessId: 3, channel: 'whatsapp', account: ACCOUNT.whatsapp, recipient: queued.recipient,
      eventId: `newer-${realNow()}`, order: { atMs: nextAt(), sequence: null } }, 'Another question');
    assert.equal(newer?.run, true);
  });
  // Live source revision change: the stale facts are never sent; the next attempt withdraws to the safe result.
  const content = h.source.content;
  const changed = await unsent('source change', () => { h.source.content = 'Parking moved to the garage.'; });
  assert.equal((changed.result.out?.outcome as any).retryable, true);
  // The next attempts withdraw to the safe result (the withdrawal is durable) and then deliver only that result, once.
  const attempts = [];
  for (let attempt = 0; attempt < 3 && h.posts.length === 0; attempt++) {
    h.backoffElapsed(changed.queued.delivery.id);
    attempts.push(await h.deliver(changed.queued));
  }
  t.diagnostic('source-change retries ' + JSON.stringify(attempts.map(a => [a.out?.outcome.kind ?? String(a.error), a.passes, a.elapsedMs])));
  assert.equal(attempts.at(-1)?.out?.outcome.kind, 'API_ACCEPTED');
  assert.ok(attempts.every(a => a.out?.outcome.kind !== 'AMBIGUOUS'));
  assert.deepEqual(h.posts.map(post => post.text), [safeUnavailableKnowledge('en').text], 'only the withdrawn safe result is sent');
  h.source.content = content;
  h.posts.length = 0;
  // Expired authority: the task expires between claim and dispatch.
  await unsent('expiry', queued => { offset += queued.task.expiresAt - Date.now() + 1; });
  // Rotation to a still-valid credential: the send uses only the current credential.
  const queued = await h.queue('whatsapp');
  h.onClaim(() => { h.connections.set('whatsapp', { ...original, credential: { accessToken: 'tok-2' } }); });
  assert.equal((await h.deliver(queued)).out?.outcome.kind, 'API_ACCEPTED');
  assert.deepEqual(h.posts.map(post => post.token), ['tok-2'], 'no POST with a superseded credential');
  h.connections.set('whatsapp', original);
});

test('an ambiguous provider outcome is quarantined and never re-sent', async t => {
  const h = harness();
  t.after(() => h.runtime.stop());
  const queued = await h.queue('whatsapp');
  h.setAmbiguousPost(true);
  const first = await h.deliver(queued);
  h.setAmbiguousPost(false);
  assert.equal(h.posts.length, 1);
  assert.equal(first.out?.outcome.kind ?? 'AMBIGUOUS', 'AMBIGUOUS');
  for (let attempt = 0; attempt < 3; attempt++) await h.deliver(queued);
  assert.equal(h.posts.length, 1, 'no duplicate after an ambiguous outcome');
});

// Live Telegram incident: a verified answer was never delivered because one unanswered provider check was read as a refusal.
const ANSWER = 'Parking is in the courtyard.';
for (const channel of CHANNELS) {
  test(`${channel}: one interrupted provider check costs neither the answer nor the attempt`, async t => {
    const h = harness();
    t.after(() => h.runtime.stop());
    for (const kind of ['network', 'status'] as const) {
      h.posts.length = 0;
      const queued = await h.queue(channel);
      h.setOutage(1, kind);
      h.onClaim(() => h.setOutage(1, kind));
      const result = await h.deliver(queued);
      assert.equal(result.out?.outcome.kind, 'API_ACCEPTED', kind);
      assert.deepEqual(h.posts.map(post => [post.channel, post.text]), [[channel, ANSWER]], kind);
    }
  });

  test(`${channel}: a provider outage while finalizing keeps the verified answer and never recomputes it`, async t => {
    const h = harness();
    t.after(() => h.runtime.stop());
    const { task } = await h.admit(channel);
    h.onExecute(() => h.setOutage(Infinity));
    await assert.rejects(h.runtime.runner.run(task.scope, task.id), /knowledge_provider_unavailable/);
    const held = await h.runtime.repository.get(task.scope, task.id);
    assert.deepEqual([held?.state, held?.result?.text], ['VERIFIED', ANSWER]);
    h.setOutage(0);
    h.taskBackoffElapsed(task.id);
    const delivery = await h.runtime.runner.run(task.scope, task.id);
    assert.equal(delivery?.text, ANSWER);
    assert.equal(h.executions(), 1);
    const result = await h.deliver({ task, delivery: delivery!, recipient: '' });
    assert.equal(result.out?.outcome.kind, 'API_ACCEPTED');
    assert.deepEqual(h.posts.map(post => post.text), [ANSWER]);
  });

  test(`${channel}: a provider outage before the claim or at the final check delays the same answer and sends it once`, async t => {
    const h = harness();
    t.after(() => h.runtime.stop());
    const queued = await h.queue(channel);
    h.setOutage(Infinity);
    assert.match(String((await h.deliver(queued)).error), /knowledge_provider_unavailable/);
    h.setOutage(0);
    h.backoffElapsed(queued.delivery.id);
    h.onClaim(() => h.setOutage(Infinity));
    const refused = await h.deliver(queued);
    assert.deepEqual([refused.out?.outcome.kind, (refused.out?.outcome as any)?.retryable, refused.out?.settled], ['DEFINITIVELY_UNSENT', true, true]);
    assert.equal(h.posts.length, 0, 'an unanswered permission check never sends');
    h.setOutage(0);
    h.backoffElapsed(queued.delivery.id);
    assert.equal((await h.deliver(queued)).out?.outcome.kind, 'API_ACCEPTED');
    assert.equal((await h.deliver(queued)).out, null);
    assert.deepEqual(h.posts.map(post => post.text), [ANSWER]);
  });
}

// Live Telegram incident 2026-12-24: slow final checks used up the delivery budget before any provider request. The complete answer was
// recorded as possibly delivered, so it was never sent although most of the turn's own time was left.
for (const channel of CHANNELS) {
  const retriedOnce = async (h: ReturnType<typeof harness>, queued: Awaited<ReturnType<ReturnType<typeof harness>['queue']>>, stage: string) => {
    assert.equal(h.posts.length, 0, stage + ': the budget ended before any provider request');
    assert.equal(h.outbox(queued.delivery.id).knowledge_state, 'FAILED', stage + ': definitively unsent, so still deliverable');
    h.backoffElapsed(queued.delivery.id);
    assert.equal((await h.deliver(queued)).out?.outcome.kind, 'API_ACCEPTED', stage);
    assert.equal((await h.deliver(queued)).out, null, stage);
    assert.deepEqual(h.posts.map(post => [post.channel, post.recipient, post.text]), [[channel, queued.recipient, ANSWER]], stage);
    h.posts.length = 0;
  };
  test(`${channel}: a budget that ends at any check between the claim and the provider request sends nothing and the same answer goes out once on retry`, async t => {
    const h = harness();
    t.after(() => h.runtime.stop());
    let nth = 1;
    for (; nth < 60; nth++) {
      const queued = await h.queue(channel);
      h.stallAtRead(nth);
      const result = await h.deliver(queued);
      // The first read that comes after the request: everything before it has been stalled once.
      if (h.posts.length) { h.stallAtRead(0); assert.equal(h.posts.length, 1); assert.equal(result.out?.outcome.kind, 'API_ACCEPTED'); break; }
      await retriedOnce(h, queued, `final check ${nth}`);
      assert.equal(h.executions(), nth, 'a retry never asks the model again');
    }
    assert.ok(nth > 5 && nth < 60, `every final check was stalled once (${nth - 1})`);
    t.diagnostic(`${channel}: ${nth - 1} final checks`);
  });

  test(`${channel}: a budget that ends while the provider request is in flight is never re-sent`, async t => {
    const h = harness();
    t.after(() => h.runtime.stop());
    const queued = await h.queue(channel);
    h.delayDuringPost(KNOWLEDGE_OPERATION_LIMITS.deliveryMs);
    await h.deliver(queued);
    assert.equal(h.posts.length, 1);
    assert.equal(h.outbox(queued.delivery.id).knowledge_state, 'UNCERTAIN');
    h.backoffElapsed(queued.delivery.id);
    for (let attempt = 0; attempt < 2; attempt++) await h.deliver(queued);
    assert.equal(h.posts.length, 1, 'no duplicate for the customer');
  });
}
