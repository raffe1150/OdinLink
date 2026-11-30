import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { incidentChannels, incidentConfig, incidentFlags, type IncidentChannel } from '../../tests/helpers/p0-incident-knowledge';
import { encryptCredential } from '../channels/connections/credential-crypto';
import { NativeKnowledgeRuntime, nativeAsyncControls } from '../p2/native-knowledge-runtime';
import { DurableKnowledgeBudget } from '../p2/durable-knowledge-budget';
import { configureDurablePublicationScope } from '../p2/durable-publication-scope';
import { configureCanonicalMessageSpend, knowledgeMessageRequestKey } from './knowledge-model-policy';

incidentFlags();
process.env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
const { priority1hUnifiedEngineTestBoundary: boundary } = await import('../../server');
const businessId = 77;
const cutoff = Date.parse('2026-11-30T00:00:00Z');
const accounts: Record<IncidentChannel, string> = {
  telegram: '123456', whatsapp: '10001', instagram: '30001', messenger: '40001',
};
const eventId = '51001';
const now = Date.now();

function inbound(channel: IncidentChannel, account: string, id = eventId, tenant = businessId) {
  const recipient = '46700000001';
  const text = 'Where can I park? I would also like to cancel an appointment.';
  const config = { ...incidentConfig, id: tenant, businessId: tenant, telegramToken: account + ':synthetic-offline' };
  if (channel === 'telegram') return boundary.telegramInbound({
    update_id: id, message: { chat: { id: recipient, type: 'private' }, text, date: Math.floor(now / 1000) },
  }, config);
  // Real Meta webhooks can pass another tenant's default config before resolving the registered account.
  const defaultConfig = { ...config, id: 999, businessId: 999 };
  if (channel === 'whatsapp') return boundary.whatsappInbound({
    id, from: recipient, type: 'text', timestamp: String(Math.floor(now / 1000)), text: { body: text },
  }, { phone_number_id: account }, defaultConfig);
  const event = { sender: { id: recipient }, recipient: { id: account }, timestamp: now, message: { mid: id, text } };
  return channel === 'instagram' ? boundary.instagramInbound(event, defaultConfig) : boundary.messengerInbound(event, defaultConfig);
}

function fixture(channel: IncidentChannel) {
  type Row = Record<string, unknown>;
  const account = accounts[channel];
  const connection = { id: 'synthetic-connection', business_id: businessId, provider: channel, provider_account_id: account,
    status: 'connected', reconnect_required: false, credential_ciphertext: encryptCredential({ accessToken: 'synthetic-offline' }) };
  const rows: Record<string, Row[]> = {
    channel_connections: [connection], businesses: [{ id: businessId }, { id: 88 }], odin_inbox: [], appointments_leads: [],
  };
  const seen = { foreground: 0, claims: 0, provider: 0, reservations: 0, bookings: 0 };
  const counts = () => Object.values(seen);
  const claimScopes: string[] = [];
  let inboxError = false;
  let beforeLegacyClaim: (() => void) | undefined;
  const db = {
    from(table: string) {
      assert.ok(Object.hasOwn(rows, table), table);
      const filters: Array<(row: Row) => boolean> = [];
      let changes: Row | undefined;
      const q = {
        update: (values: Row) => { assert.equal(table, 'appointments_leads'); changes = values; return q; },
        select: () => q,
        eq: (field: string, value: unknown) => { filters.push(row => row[field] === value); return q; },
        not: (field: string, operator: string, value: unknown) => {
          assert.deepEqual([operator, value], ['is', null]);
          filters.push(row => row[field] != null);
          return q;
        },
        maybeSingle: async () => {
          const matches = rows[table].filter(row => filters.every(filter => filter(row)));
          assert.ok(matches.length <= 1, table);
          if (changes && matches[0]) Object.assign(matches[0], changes);
          return { data: matches[0] ?? null, error: table === 'odin_inbox' && inboxError ? new Error('offline storage error') : null };
        },
      };
      return q;
    },
    rpc() { seen.reservations++; throw new Error('unexpected RPC'); },
  };
  let active = true;
  let endsAt = now + 60_000;
  let routingOn = true;
  const runtime = new NativeKnowledgeRuntime({
    db, secret: 'private-synthetic-native-knowledge-key',
    controls: () => nativeAsyncControls({ ODINLINK_ASYNC_KNOWLEDGE_ADMISSION: 'true', ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_TENANTS: '3' }),
    brainV2Tenant: id => id === businessId && routingOn && active && endsAt > now,
    execute: async () => { seen.provider++; throw new Error('unexpected provider'); },
  });
  const booking = async () => { seen.bookings++; throw new Error('unexpected booking'); };
  function install(useRuntime = true) {
    boundary.reset(); // Clear process-local claims and create a fresh adapter context.
    boundary.configure({
      supabaseClient: db, ...(useRuntime ? { nativeKnowledgeRuntime: runtime } : {}),
      claimOperation: async (params: { tenantScope: string }) => {
        seen.claims++;
        claimScopes.push(params.tenantScope);
        beforeLegacyClaim?.();
        const state = { type: 'inbound_message_claim', status: 'processing', attempts: 1, claimedAt: Date.now(), updatedAt: Date.now() };
        const storageId = 'idem_synthetic';
        const storagePlatform = 'idempotency:' + channel;
        // Observe the legacy claim boundary. Only the overlap case needs a writable claim.
        if (beforeLegacyClaim) rows.appointments_leads.push({ user_id: storageId, platform: storagePlatform, ai_summary: JSON.stringify(state) });
        return { claimed: !!beforeLegacyClaim, duplicateStatus: 'completed', keyHash: 'synthetic', storageId, storagePlatform, state };
      },
      settleOperation: async () => true,
      semanticLanguageResolver: async () => { seen.foreground++; throw new Error('unexpected foreground handler'); },
      aiGenerate: async () => { seen.provider++; throw new Error('unexpected provider'); },
      recordAppointment: booking, updateAppointmentRow: booking, cancelAppointmentRow: booking,
      calendarAdapter: { insertAppointment: booking, updateAppointment: booking, cancelAppointment: booking },
    } as any);
  }
  function admit(acceptedAt: number, id = eventId) {
    const row = { id: 'stored-inbox', business_id: businessId, channel, provider_scope: account, provider_event_id: id,
      knowledge_turn_id: 'stored-turn', knowledge_accepted_at: acceptedAt, knowledge_publication_v2: true };
    rows.odin_inbox.push(row);
    return row;
  }
  return { counts, claimScopes, rows, connection, install, admit,
    off: () => { routingOn = false; }, revoke: () => { active = false; }, expire: () => { endsAt = now; },
    failInbox: () => { inboxError = true; }, atLegacyClaim: (work: () => void) => { beforeLegacyClaim = work; },
  };
}

for (const channel of incidentChannels) {
  const account = accounts[channel];
  test(`${channel}: admitted duplicates survive OFF, revocation, expiration, and publication rollback`, async t => {
    let sends = 0;
    t.mock.method(globalThis, 'fetch', async () => { sends++; throw new Error('unexpected network or customer send'); });
    configureCanonicalMessageSpend({ legacyTenant: 3, allTenantsFromMs: cutoff });
    try {
      for (const transition of ['off', 'revoke', 'expire', 'restart'] as const) {
        const f = fixture(channel);
        configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: () => true });
        const before = f.admit(cutoff - 1);
        const after = f.admit(cutoff + 1, '51002');
        const originalRows = structuredClone(f.rows.odin_inbox);
        const binding = (row: typeof before) => knowledgeMessageRequestKey({ businessId, baselineKey: 'baseline',
          spend: { channel, account, eventId: row.provider_event_id, acceptedAt: row.knowledge_accepted_at } });
        const keys = [binding(before), binding(after)];
        assert.equal(keys[0], 'baseline');
        assert.notEqual(keys[1], keys[0]);
        if (transition === 'restart') {
          configureDurablePublicationScope(); // Publication-scope rollback with the app restarting fully OFF.
          f.connection.status = 'disconnected'; // The replay lookup needs ownership, never a usable credential.
          f.install(false);
        } else {
          f[transition]();
          f.install();
        }
        assert.deepEqual(await Promise.all([inbound(channel, account), inbound(channel, account, '51002'),
          inbound(channel, account, '51002')]), [true, true, true]);
        assert.deepEqual(f.counts(), [0, 0, 0, 0, 0]);
        assert.equal(sends, 0);
        assert.deepEqual(f.rows.odin_inbox, originalRows);
        assert.deepEqual([binding(before), binding(after)], keys);
        const task = { acceptedAt: after.knowledge_accepted_at, expiresAt: after.knowledge_accepted_at + 75000,
          publicationV2: after.knowledge_publication_v2, maxModelAttempts: 5, modelAttempts: 1 };
        const budget = new DurableKnowledgeBudget(task as any, new AbortController().signal, async () => {});
        assert.deepEqual([budget.publicationV2, budget.maxAttempts, !!budget.stageTiming], [true, 5, true]);
      }
    } finally {
      configureDurablePublicationScope();
      configureCanonicalMessageSpend(null);
      boundary.reset();
    }
  });

  test(`${channel}: historical account claim blocks replay without an inbox; exact identity permits new legacy work`, async () => {
    const f = fixture(channel);
    try {
      const scoped = JSON.stringify(['native-intake-v1', businessId, channel, account]);
      const hash = createHash('sha256').update(`inbound_message_claim|${scoped}|${channel}|${eventId}`).digest('hex');
      f.rows.appointments_leads.push({ user_id: 'idem_' + hash.slice(0, 48), platform: 'idempotency:' + channel });
      f.install(false);
      assert.equal(await inbound(channel, account), true);
      assert.equal(f.counts()[1], 0);
      // A different tenant or account can legitimately receive the same provider event ID.
      f.admit(cutoff + 1);
      const other = String(Number(account) + 1);
      if (channel !== 'telegram') f.rows.channel_connections.push({ ...f.connection, provider_account_id: other });
      assert.equal(await inbound(channel, other), true);
      f.connection.business_id = 88;
      assert.equal(await inbound(channel, account, eventId, 88), true);
      // A shadow-only inbox row never owned foreground processing.
      f.rows.odin_inbox.push({ ...f.rows.odin_inbox[0], business_id: 88, provider_event_id: '51003', knowledge_turn_id: null });
      assert.equal(await inbound(channel, account, '51003', 88), true);
      assert.deepEqual(f.claimScopes, channel === 'telegram' ? ['77', '88', '88'] : [other, account, account]);
      assert.equal(f.rows.odin_inbox.length, 2);
    } finally {
      boundary.reset();
    }
  });
}

test('fails closed on inbox read errors and rechecks after claiming across rollout overlap', async () => {
  const unavailable = fixture('telegram');
  try {
    unavailable.failInbox();
    unavailable.install(false);
    await assert.rejects(inbound('telegram', accounts.telegram), /knowledge_replay_inbox_unavailable/);
    assert.deepEqual(unavailable.counts(), [0, 0, 0, 0, 0]);
    const overlap = fixture('telegram');
    overlap.install(false);
    overlap.atLegacyClaim(() => overlap.admit(cutoff + 1));
    assert.equal(await inbound('telegram', accounts.telegram), true);
    assert.equal(await inbound('telegram', accounts.telegram), true);
    assert.deepEqual(overlap.counts(), [0, 1, 0, 0, 0]);
  } finally {
    boundary.reset();
  }
});
