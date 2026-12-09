/**
 * Conversation identity continuity: only provider-acknowledged (SENT) durable replies in exactly the admitted
 * tenant/channel/conversation scope count as delivered conversation history. Disposable local PostgreSQL only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { NativeKnowledgeRuntime } from './native-knowledge-runtime';
import { NativeKnowledgeBindings } from './native-knowledge-binding';

test('latestAcknowledgedReplyAt reads only SENT replies of the exact admitted scope', async t => {
  const pg = new DisposableNativeKnowledgeDatabase();
  t.after(() => pg.close());
  const secret = 'synthetic-local-identity-secret-2026-0123456789';
  const connections = async (businessId: number, channel: string) => ({ id: `connection-${businessId}-${channel}`, businessId, provider: channel,
    providerAccountId: '40001', providerConnectionId: null, tokenExpiresAt: null, grantedScopes: [], status: 'connected', connectedAt: null,
    lastVerifiedAt: null, reconnectRequired: false, displayName: null, source: 'self_service', credential: { accessToken: 'synthetic' }, metadata: {} });
  const bindings = new NativeKnowledgeBindings(pg.db as any, secret, connections as any);
  const runtime = new NativeKnowledgeRuntime({ db: pg.db as any, secret, connections: connections as any,
    controls: () => ({ admission: false, processing: false, delivery: false, executionMs: 20000 }) as any,
    execute: async () => assert.fail('no model execution'), fetcher: async () => assert.fail('no native request') } as any);
  let recipient = 9000;
  const conversation = async (business: number) => (await bindings.ensure(business, 'messenger', '40001', String(++recipient))).conversationId;
  const keyOf = (conv: string) => JSON.parse(pg.sql(`SELECT to_jsonb(conversation_key) FROM public.odin_conversations WHERE id='${conv}';`));
  const reply = (business: number, conv: string, channel: string, state: string, at: string) => {
    const task = randomUUID();
    pg.sql(`INSERT INTO public.odin_tasks(id,business_id,conversation_id,task_type) VALUES('${task}',${business},'${conv}','knowledge');
      INSERT INTO public.odin_outbox(business_id,conversation_id,channel,recipient_key,delivery_key,knowledge_task_id,knowledge_kind,knowledge_state,updated_at)
      VALUES(${business},'${conv}','${channel}','${keyOf(conv)}','d-${task}','${task}','final','${state}','${at}');`);
  };
  const admission = (businessId: number, channel: string, conversationId: string) =>
    ({ scope: { businessId, channel, providerAccount: '40001', conversationId }, eventId: 'e', order: null, result: {} }) as any;

  const a = await conversation(77), b = await conversation(77), other = await conversation(88);
  assert.equal(await runtime.latestAcknowledgedReplyAt(admission(77, 'messenger', a)), null, 'no durable history');

  // Unsent, failed, uncertain, superseded and expired replies never count as delivered history.
  for (const state of ['PENDING', 'SENDING', 'FAILED', 'UNCERTAIN', 'SUPERSEDED', 'EXPIRED']) reply(77, a, 'messenger', state, '2026-12-08T22:59:00Z');
  assert.equal(await runtime.latestAcknowledgedReplyAt(admission(77, 'messenger', a)), null, 'only SENT is acknowledged');

  reply(77, a, 'messenger', 'SENT', '2026-12-08T22:31:28Z');
  reply(77, a, 'messenger', 'SENT', '2026-12-08T22:53:39Z');
  const latest = await runtime.latestAcknowledgedReplyAt(admission(77, 'messenger', a));
  assert.equal(new Date(latest!).toISOString(), '2026-12-08T22:53:39.000Z');

  // Tenant, conversation and channel isolation: newer SENT replies elsewhere are invisible.
  reply(77, b, 'messenger', 'SENT', '2026-12-08T23:30:00Z');
  reply(88, other, 'messenger', 'SENT', '2026-12-08T23:40:00Z');
  assert.equal(new Date((await runtime.latestAcknowledgedReplyAt(admission(77, 'messenger', a)))!).toISOString(), '2026-12-08T22:53:39.000Z');
  assert.equal(await runtime.latestAcknowledgedReplyAt(admission(88, 'messenger', a)), null, 'foreign tenant never reads this conversation');
  assert.equal(await runtime.latestAcknowledgedReplyAt(admission(77, 'telegram', a)), null, 'another channel never reads this conversation');
});

test('latestAcknowledgedReplyAt is isolated per provider account and recipient through the signed canonical conversation identity', async t => {
  const pg = new DisposableNativeKnowledgeDatabase();
  t.after(() => pg.close());
  const secret = 'synthetic-local-identity-secret-2026-0123456789';
  let account = '40001';
  const connections = async (businessId: number, channel: string) => businessId === 77 && channel === 'messenger' ? {
    id: `page-connection-${account}`, businessId, provider: 'messenger', providerAccountId: account, providerConnectionId: null, tokenExpiresAt: null,
    grantedScopes: ['pages_messaging'], status: 'connected', connectedAt: null, lastVerifiedAt: null, reconnectRequired: false, displayName: null,
    source: 'self_service', credential: { accessToken: 'synthetic' }, metadata: {} } : null;
  const bindings = new NativeKnowledgeBindings(pg.db as any, secret, connections as any);
  const runtime = new NativeKnowledgeRuntime({ db: pg.db as any, secret, connections: connections as any,
    controls: () => ({ admission: false, processing: false, delivery: false, executionMs: 20000 }) as any,
    execute: async () => assert.fail('no model execution'), fetcher: async () => assert.fail('no native request') } as any);
  const bind = async (acct: string, recipient: string) => { account = acct; return bindings.ensure(77, 'messenger', acct, recipient); };
  // Mirrors the durable finalization invariant: conversation_id is the bound row and recipient_key is that row's canonical key.
  const sent = (scope: { conversationId: string }, at: string, recipientKey?: string) => {
    const task = randomUUID();
    const key = recipientKey ?? JSON.parse(pg.sql(`SELECT to_jsonb(conversation_key) FROM public.odin_conversations WHERE id='${scope.conversationId}';`));
    pg.sql(`INSERT INTO public.odin_tasks(id,business_id,conversation_id,task_type) VALUES('${task}',77,'${scope.conversationId}','knowledge');
      INSERT INTO public.odin_outbox(business_id,conversation_id,channel,recipient_key,delivery_key,knowledge_task_id,knowledge_kind,knowledge_state,updated_at)
      VALUES(77,'${scope.conversationId}','messenger','${key}','d-${task}','${task}','final','SENT','${at}');`);
  };
  const admission = (scope: any) => ({ scope, eventId: 'e', order: null, result: {} }) as any;
  const iso = async (scope: any) => { const at = await runtime.latestAcknowledgedReplyAt(admission(scope)); return at && new Date(at).toISOString(); };

  const a1 = await bind('40001', '9001'), a2 = await bind('40001', '9002'), b1 = await bind('40002', '9001');
  assert.equal(new Set([a1.conversationId, a2.conversationId, b1.conversationId]).size, 3, 'account and recipient each select a distinct canonical conversation');
  assert.equal((await bind('40001', '9001')).conversationId, a1.conversationId, 'the identity is stable for the same account and recipient');

  sent(a1, '2026-12-08T22:00:00Z');
  sent(a2, '2026-12-08T23:00:00Z');
  sent(b1, '2026-12-08T23:30:00Z');
  assert.equal(await iso(a1), '2026-12-08T22:00:00.000Z');
  assert.equal(await iso(a2), '2026-12-08T23:00:00.000Z', 'another recipient of the same account is not visible');
  assert.equal(await iso(b1), '2026-12-08T23:30:00.000Z', 'the same recipient under another provider account is not visible');

  // An admission whose provider account does not own the conversation's signed binding reads nothing.
  assert.equal(await iso({ ...a1, providerAccount: b1.providerAccount }), null, 'foreign provider account cannot read this conversation');
  assert.equal(await iso({ ...a1, conversationId: randomUUID() }), null, 'unbound conversation id reads nothing');
  // A row filed under this conversation id but addressed to another canonical identity is not this conversation's history.
  sent(a1, '2026-12-08T23:59:00Z', 'foreign-canonical-key');
  assert.equal(await iso(a1), '2026-12-08T22:00:00.000Z', 'only replies addressed to this canonical identity count');
});
