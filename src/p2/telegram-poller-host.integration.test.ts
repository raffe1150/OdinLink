import test from 'node:test';
import assert from 'node:assert/strict';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { TelegramPollerLease } from './telegram-poller-lease';
import { randomUUID } from 'node:crypto';
process.env.NODE_ENV = 'test'; process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.ODINLINK_ASYNC_KNOWLEDGE_ADMISSION = 'false'; process.env.ODINLINK_ASYNC_KNOWLEDGE_PROCESSING = 'false';
process.env.ODINLINK_ASYNC_KNOWLEDGE_DELIVERY = 'false'; process.env.ODINLINK_SMART_WAITING = 'false';
const { priority1hUnifiedEngineTestBoundary: b } = await import('../../server');

test('real server poll loop replaces a timed-out owner and retries the persisted offset with async Knowledge OFF', async t => {
  const pg = new DisposableNativeKnowledgeDatabase(); t.after(() => pg.close());
  const seed = new TelegramPollerLease(pg.db, 77, '123456', randomUUID());
  await seed.acquire(); await seed.commit(100); await seed.stop();
  pg.sql('CREATE TABLE public.synthetic_handled_updates(id bigint PRIMARY KEY);');
  const rpc = pg.db.rpc; let renews = 0, handled = 0;
  pg.db.rpc = async (name, args) => {
    if (args.p_command === 'renew' && ++renews === 3) return new Promise(() => {});
    return rpc(name, args);
  };
  const offsets: number[] = []; let completed!: () => void;
  const done = new Promise<void>(resolve => { completed = resolve; });
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input); assert.ok(url.startsWith('https://api.telegram.org/bot123456:synthetic-offline/'));
    const response = (result: any) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (url.endsWith('/getMe')) return response({ id: 123456, is_bot: true, username: 'synthetic_bot' });
    if (url.endsWith('/deleteWebhook')) return response(true);
    if (url.endsWith('/getWebhookInfo')) return response({ url: '', pending_update_count: 1 });
    assert.ok(url.endsWith('/getUpdates'), 'no outbound customer messages');
    offsets.push(JSON.parse(String(options?.body)).offset);
    if (offsets.length <= 2) return response([{ update_id: 101, message: { text: 'synthetic test' } }]);
    completed();
    return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('test_poll_cancelled')), { once: true }));
  });
  b.configure({ supabaseClient: pg.db, telegramPollerUpdate: async update => {
    const inserted = pg.sql(`INSERT INTO public.synthetic_handled_updates VALUES(${Number(update.update_id)}) ON CONFLICT DO NOTHING RETURNING id;`);
    if (inserted) handled++; return true;
  } });
  t.after(async () => { await b.stopTelegramPollers(); b.reset(); });
  const config = { id: 77, businessId: 77, telegramBusinessResolved: true, telegramToken: '123456:synthetic-offline' };
  await b.startTelegramPoller(config);
  const owner = b.telegramPollerSnapshot(config.telegramToken)!.instanceId;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('automatic recovery did not occur')), 12_000); })]); }
  finally { if (timer) clearTimeout(timer); }
  assert.deepEqual(offsets, [101, 101, 102]); assert.equal(handled, 1);
  const successor = b.telegramPollerSnapshot(config.telegramToken)!;
  assert.notEqual(successor.instanceId, owner); assert.equal(successor.lastUpdateId, 101);
  assert.equal(pg.sql("SELECT last_update_id FROM public.odin_telegram_pollers WHERE bot_id='123456';"), '101');
});

test('server poller does not supervise invalid credentials back into a restart loop', async t => {
  const pg = new DisposableNativeKnowledgeDatabase(); t.after(() => pg.close());
  let starts = 0;
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  t.mock.method(globalThis, 'fetch', async () => { starts++; return new Response(JSON.stringify({ ok: false }), { status: 401 }); });
  b.configure({ supabaseClient: pg.db });
  t.after(async () => { await b.stopTelegramPollers(); b.reset(); });
  await b.startTelegramPoller({ id: 77, businessId: 77, telegramBusinessResolved: true, telegramToken: '222222:synthetic-offline' });
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(starts, 1); assert.equal(b.telegramPollerSnapshot('222222:synthetic-offline')?.isPolling, false);
});

test('temporary getMe failures back off, honour Retry-After and resume from the persisted offset', async t => {
  const token = '333333:synthetic-offline';
  const pg = new DisposableNativeKnowledgeDatabase(); t.after(() => pg.close());
  const seed = new TelegramPollerLease(pg.db, 77, '333333', randomUUID());
  await seed.acquire(); await seed.commit(500); await seed.stop();
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  const identityAt: number[] = [], offsets: number[] = [], handled: number[] = [];
  let completed!: () => void; const done = new Promise<void>(resolve => { completed = resolve; });
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input); assert.ok(url.startsWith(`https://api.telegram.org/bot${token}/`));
    const response = (result: any) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (url.endsWith('/getMe')) {
      identityAt.push(Date.now());
      if (identityAt.length === 1) throw new TypeError('fetch failed');
      // The second backoff step alone would be 2s.
      if (identityAt.length === 2) return new Response(JSON.stringify({ ok: false, parameters: { retry_after: 4 } }), { status: 429 });
      return response({ id: 333333, is_bot: true, username: 'synthetic_bot' });
    }
    if (url.endsWith('/deleteWebhook')) return response(true);
    if (url.endsWith('/getWebhookInfo')) return response({ url: '' });
    assert.ok(url.endsWith('/getUpdates'), 'no outbound customer messages');
    offsets.push(JSON.parse(String(options?.body)).offset);
    if (offsets.length === 1) return response([{ update_id: 501, message: { text: 'synthetic test' } }]);
    completed();
    return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('test_poll_cancelled')), { once: true }));
  });
  b.configure({ supabaseClient: pg.db, telegramPollerUpdate: async update => { handled.push(update.update_id); return true; } });
  t.after(async () => { await b.stopTelegramPollers(); b.reset(); });
  await b.startTelegramPoller({ id: 77, businessId: 77, telegramBusinessResolved: true, telegramToken: token });
  assert.equal(b.telegramPollerSnapshot(token)?.isPolling, false);
  // The failed attempt gives the lease up, so another instance could take over.
  const other = new TelegramPollerLease(pg.db, 77, '333333', randomUUID());
  assert.equal(await other.acquire(), true); await other.stop();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('poller did not recover')), 15_000); })]); }
  finally { if (timer) clearTimeout(timer); }
  assert.equal(identityAt.length, 3);
  assert.ok(identityAt[1] - identityAt[0] >= 990); assert.ok(identityAt[2] - identityAt[1] >= 3990);
  assert.deepEqual(offsets, [501, 502]); assert.deepEqual(handled, [501]);
});

for (const [label, bot, status, body] of [
  ['another bot identity', '444441', 200, { ok: true, result: { id: 999999, is_bot: true, username: 'other_bot' } }],
  ['a forbidden token', '444442', 403, { ok: false }],
  ['an unknown token', '444443', 404, { ok: false }],
] as const) test(`getMe answering with ${label} stays terminal`, async t => {
  const pg = new DisposableNativeKnowledgeDatabase(); t.after(() => pg.close());
  const calls: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  t.mock.method(globalThis, 'fetch', async input => { calls.push(String(input).split('/').at(-1)!); return new Response(JSON.stringify(body), { status }); });
  b.configure({ supabaseClient: pg.db });
  t.after(async () => { await b.stopTelegramPollers(); b.reset(); });
  await b.startTelegramPoller({ id: 77, businessId: 77, telegramBusinessResolved: true, telegramToken: `${bot}:synthetic-offline` });
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.deepEqual(calls, ['getMe']);
});

test('stopping a poller during getMe backoff cancels the retry', async t => {
  const pg = new DisposableNativeKnowledgeDatabase(); t.after(() => pg.close());
  let calls = 0;
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('bad gateway', { status: 502 }); });
  b.configure({ supabaseClient: pg.db }); t.after(() => b.reset());
  await b.startTelegramPoller({ id: 77, businessId: 77, telegramBusinessResolved: true, telegramToken: '555555:synthetic-offline' });
  await b.stopTelegramPollers();
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(calls, 1);
});
