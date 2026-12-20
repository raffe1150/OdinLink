import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { incidentConfig, incidentFlags, interceptedIncidentSend } from '../../tests/helpers/p0-incident-knowledge';
import { NativeKnowledgeRuntime } from './native-knowledge-runtime';
import { TelegramPollerLease } from './telegram-poller-lease';

incidentFlags();
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');

for (const publicationV2 of [false, true]) {
  test(`native Telegram recovers unclaimed intake and its cursor (publication v${publicationV2 ? 2 : 1})`, async t => {
    const pg = new DisposableNativeKnowledgeDatabase();
    t.after(() => pg.close());
    const businessId = publicationV2 ? 3 : 77;
    if (publicationV2) {
      pg.sql('INSERT INTO public.businesses VALUES (3);');
      pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
    }
    const account = '123456';
    const recipient = '46700000001';
    const config = {
      ...incidentConfig, id: businessId, businessId,
      language: 'en',
      googleCalendarId: 'native-recovery-calendar',
      workingHours: Object.fromEntries(
        ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
          .map(day => [day, [{ start: '14:00', end: '18:00' }]])
      ),
    };
    const noModel = async () => { assert.fail('Unexpected provider or model work'); };
    let executionMs = 40000;
    const createRuntime = () => new NativeKnowledgeRuntime({
      db: pg.db, secret: 'synthetic-intake-recovery-key-at-least-32-bytes',
      controls: () => ({ admission: true, processing: false, delivery: false, executionMs, publicationV2 }),
      connections: async () => ({
        id: 'synthetic-connection', businessId, provider: 'telegram', providerAccountId: account,
        providerConnectionId: null, tokenExpiresAt: null, grantedScopes: [], status: 'connected', connectedAt: null,
        lastVerifiedAt: null, reconnectRequired: false, displayName: null, source: 'self_service',
        credential: { accessToken: config.telegramToken }, metadata: {},
      }),
      execute: noModel,
    });
    let runtime = createRuntime();
    const old = new TelegramPollerLease(pg.db, businessId, account, randomUUID());
    const next = new TelegramPollerLease(pg.db, businessId, account, randomUUID());
    t.after(async () => { await old.stop(); await next.stop(); await runtime.stop(); boundary.reset(); });
    const posts: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input, options) => {
      posts.push(interceptedIncidentSend(input, options));
      return Response.json({ ok: true, result: { message_id: posts.length, chat: { id: Number(recipient) } } });
    });

    let rows = 0;
    let creates = 0;
    const events = new Map<string, any>();
    let blockClaimedTurn: (() => Promise<void>) | undefined;
    const configure = () => boundary.configure({
      nativeKnowledgeRuntime: runtime, semanticLanguageResolver: async () => null,
      aiGenerate: noModel, geminiGenerate: noModel, postProcess: async () => {},
      incrementUsage: async () => {
        await blockClaimedTurn?.();
        return { allowed: true, count: 1, limit: 100 };
      },
      calendarAdapter: {
        getCalendarId: () => config.googleCalendarId,
        getEvents: async () => [...events.values()],
        getEventById: async (id: string) => events.get(id) || null,
        checkSlots: noModel,
        cancelAppointment: noModel,
        updateAppointment: noModel,
        insertAppointment: async (name: string, phone: string, _service: string, start: string, duration: number) => {
          creates++;
          const id = 'verified-event';
          const event = { id, status: 'confirmed', summary: `${name} - ${phone}`,
            start: { dateTime: new Date(start).toISOString() },
            end: { dateTime: new Date(Date.parse(start) + duration * 60000).toISOString() },
            extendedProperties: { private: { businessId: String(businessId), platform: 'telegram', userId: recipient } },
          };
          events.set(id, event);
          return { success: true, event };
        },
      },
      notifyBooking: async () => true,
      recordAppointment: async params => {
        rows++;
        const event = events.get('verified-event');
        return { id: rows, business_id: businessId, platform: 'telegram', user_id: recipient, service: params.service,
          start_time: event.start.dateTime, end_time: event.end.dateTime, status: 'booked' };
      },
    });
    configure();
    const stamp = () => Math.floor(Date.now() / 1000) * 1000;
    const ingress = (id: number, at: number) => ({ businessId, channel: 'telegram' as const, account, recipient,
      eventId: String(id), order: { atMs: at, sequence: id } });
    const inbound = (id: number, at: number, text: string) => boundary.telegramInbound({
      update_id: id, message: { chat: { id: Number(recipient), type: 'private' }, text, date: at / 1000 },
    }, config);
    const process = (id: number, at: number, text: string) => next.dispose(id, () => inbound(id, at, text));
    const durable = (id: number) => JSON.parse(pg.sql(
      "SELECT jsonb_build_array(knowledge_turn_id,knowledge_sequence,knowledge_expires_at,knowledge_intake_state,knowledge_intake_reason) FROM public.odin_inbox WHERE provider_event_id='" + id + "';"
    ));
    const sessionId = `tg:${businessId}:${createHash('sha256').update(config.telegramToken).digest('hex').slice(0, 12)}:${recipient}`;
    const request = "I'd like to book a Video Consultation. What times are available tomorrow?";
    const at = stamp();

    assert.equal(await old.acquire(), true);
    await assert.rejects(old.dispose(101, async () => {
      assert.equal((await runtime.beginIntake(ingress(101, at), request))?.run, true);
      throw new Error('interrupted after intake admission');
    }), /interrupted after intake admission/);
    const admitted = durable(101);
    assert.equal(admitted[3], 'ROUTING');
    assert.equal(old.lastUpdateId, -1);

    await runtime.stop();
    runtime = createRuntime();
    configure();
    pg.sql("UPDATE public.odin_telegram_pollers SET lease_until=clock_timestamp()-interval '1 second';");
    assert.equal(await next.acquire(), true);
    await assert.rejects(process(101, at, 'Cancel my booking instead.'), /knowledge_intake_still_routing/);
    assert.equal(next.lastUpdateId, -1);
    assert.equal(posts.length, 0);
    await process(101, at, request);
    assert.equal(next.lastUpdateId, 101);
    assert.deepEqual(durable(101), [...admitted.slice(0, 3), 'TERMINAL', 'FOREGROUND_HANDLED']);
    assert.equal(posts.length, 1);
    assert.equal(boundary.pendingStateSnapshot(sessionId)?.status, 'awaiting_time_selection');
    await process(102, stamp(), '14:15 works for me.');
    await process(103, stamp(), 'Yes, please book it.');
    assert.equal(boundary.pendingStateSnapshot(sessionId)?.status, 'awaiting_contact');

    const contact = 'My name is Mira Holt and my phone number is 0700000031';
    const contactAt = stamp();
    const rpc = pg.db.rpc;
    pg.db.rpc = async (name, args) => {
      const result = await rpc(name, args);
      if (name === (publicationV2 ? 'odin_native_intake_v2' : 'odin_native_intake_v1') && args.p_event === '104' && args.p_command === 'begin') {
        return { data: null, error: new Error('lost admission acknowledgement') };
      }
      return result;
    };
    try { await assert.rejects(process(104, contactAt, contact), /repository_operation_failed/); }
    finally { pg.db.rpc = rpc; }
    assert.equal(next.lastUpdateId, 103);
    assert.equal(creates, 0);
    assert.equal(rows, 0);

    // The replacement is active at the foreground claim boundary. The original
    // update can be redelivered again before the result has been settled.
    let entered!: () => void;
    let release!: () => void;
    const processing = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    blockClaimedTurn = () => { entered(); return gate; };
    const active = process(104, contactAt, contact);
    try {
      await Promise.race([processing, active.then(() => assert.fail('Expected a foreground claim'))]);
      await assert.rejects(inbound(104, contactAt, contact), /knowledge_intake_still_routing/);
      assert.equal(next.lastUpdateId, 103);
      assert.equal(creates, 0);
    } finally { blockClaimedTurn = undefined; release(); await active; }
    assert.equal(next.lastUpdateId, 104);
    assert.equal(creates, 1);
    assert.equal(rows, 1);
    const sent = posts.length;
    await inbound(104, contactAt, contact);
    assert.equal(posts.length, sent);
    assert.equal(creates, 1);
    assert.equal(rows, 1);

    executionMs = 1000;
    const expiredAt = stamp();
    assert.equal((await runtime.beginIntake(ingress(105, expiredAt), request))?.run, true);
    await new Promise(resolve => setTimeout(resolve, 1100));
    executionMs = 40000;
    await process(105, expiredAt, request);
    assert.equal(next.lastUpdateId, 105);
    assert.deepEqual(durable(105).slice(3), ['TERMINAL', 'ROUTING_INTERRUPTED']);
    assert.equal(posts.length, sent);
    await process(106, stamp(), request);
    assert.equal(next.lastUpdateId, 106);
    assert.ok(posts.length > sent, 'a terminal expired turn cannot block the next update');
  });
}
