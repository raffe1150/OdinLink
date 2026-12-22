// Owner-only booking-reply pilot money stage on a LOCAL DISPOSABLE PostgreSQL: the real migration chain, then this package. No provider,
// no network, no production database.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DisposableSourceIndexDatabase, indexSqlLiteral as literal } from '../../tests/helpers/disposable-source-index-db';
import { BOOKING_REPLY_MONEY, bookingReplyMaximumNanoUsd, LUNA_MONEY } from './understanding/conversation/managed-booking';

const PKG = 'docs/designs/booking-reply-ai-money-migration-package', read = (f: string) => readFileSync(f, 'utf8');
const manifest = JSON.parse(read(`${PKG}/manifest.json`)), FORWARD = read(`${PKG}/booking-reply-stage-v1.sql`), ROLLBACK = read(`${PKG}/rollback-booking-reply-stage-v1.sql`);
const sha = (s: string) => createHash('sha256').update(s).digest('hex'), key = (s: string) => sha(`message-${s}`);
const SOL_RATES = 'openai-sol-standard-30m-2026-10-28';
let db: DisposableSourceIndexDatabase, n = 0;
before(() => {
  db = new DisposableSourceIndexDatabase(['20261024161901_persistent_knowledge_search_snapshot.sql', '20261029070636_durable_ai_monetary_owner.sql']);
  db.sql('insert into public.businesses values(101),(202);');
  for (const f of ['supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql', 'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql',
    'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql', 'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql',
    'docs/designs/conversation-ai-money-migration-package/conversation-stage-v2.sql']) db.sql(read(f));
  for (const a of ['A', 'B']) db.sql(`insert into ai_money.operators(account_id,owner_id,approval_ref,provider_account_ref,rates_version,billing_profile,input_bound_approved,enabled,valid_until,
     monthly_nano_usd,emergency_nano_usd,request_nano_usd,turn_nano_usd,warning_bps) values('${a}','owner','approval','proj_${a}','${SOL_RATES}','openai-standard-nonregional-30m-v1',true,true,
     now()+interval '20 days',100000000000,200000000000,300000000,900000000,8000);
   insert into ai_money.periods values('${a}','p1',now()-interval '2 days',now()+interval '2 days');
   insert into ai_money.entitlements values('${a}',101,'p1','sub-${a}','r1','OFFLINE_ONLY','active',now()-interval '5 days',now()+interval '10 days',null,null,15000000000);`);
});
after(() => { db?.close(); });
const bind = (payload: any, account: string) => ({ ...payload, quote: { ...payload.quote, providerProjectId: `proj_${account}` }, ...(payload.usage ? { usage: { ...payload.usage, providerProjectId: `proj_${account}` } } : {}) });
const rpc = (command: string, payload: unknown, account = 'A'): Promise<any> => db.backendSql(`select public.odin_ai_money_v1('${account}','approval',${literal(command)},${literal(bind(payload, account))});`);
function quote(requestKey: string, stage: 'routing' | 'booking_reply' | 'conversation', bodyBytes = 3000) {
  const luna = stage === 'booking_reply', limit = luna ? BOOKING_REPLY_MONEY.outputTokenLimit : stage === 'routing' ? 2048 : 1024, i = ++n;
  return { businessId: 101, turnId: `turn-${i}`, requestKey, stage, model: luna ? LUNA_MONEY.model : 'gpt-6.1-sol', requestSha256: sha('w' + i), reservationKey: sha(JSON.stringify([101, requestKey, stage])),
    inputTokenProxy: bodyBytes + 2048, outputTokenLimit: limit, maximumNanoUsd: luna ? bookingReplyMaximumNanoUsd(bodyBytes) : (bodyBytes + 2048) * 2500 + limit * 10000,
    ratesVersion: luna ? LUNA_MONEY.ratesVersion : SOL_RATES, ownerId: 'owner', approvalReference: 'approval', maximumRequestNanoUsd: 300000000, maximumTurnNanoUsd: 900000000 };
}
const settle = async (q: ReturnType<typeof quote>, id: string, account = 'A') => {
  const p = q.stage === 'booking_reply' ? LUNA_MONEY.price : { input: 2000, output: 10000 };
  assert.deepEqual(await rpc('settle', { id, quote: q, usage: { model: q.model, ownerId: 'owner', ratesVersion: q.ratesVersion, requestSha256: q.requestSha256, inputTokens: 900, outputTokens: 80,
    reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, estimatedNanoUsd: 900 * p.input + 80 * p.output, providerResponseId: `resp_${n}` } }, account), { settled: true });
};
const routed = async (name: string, account = 'A') => { const q = quote(key(name), 'routing'); await settle(q, (await rpc('reserve', { quote: q }, account)).id, account); return key(name); };
const md5 = () => db.sql(`select md5(prosrc) from pg_proc where oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure;`);
const fails = (sql: string, code: string) => assert.throws(() => db.sql(sql), (e: any) => String(e.message).includes(code), code);

test('the package matches the application constants and is inert until applied', async () => {
  assert.deepEqual([manifest.stage, manifest.model, manifest.ratesVersion, manifest.outputTokenLimit, manifest.requestCapNanoUsd, manifest.pilotTotalNanoUsd, manifest.applied],
    [BOOKING_REPLY_MONEY.stage, LUNA_MONEY.model, LUNA_MONEY.ratesVersion, BOOKING_REPLY_MONEY.outputTokenLimit, BOOKING_REPLY_MONEY.requestCapNanoUsd, BOOKING_REPLY_MONEY.pilotTotalNanoUsd, false]);
  for (const [f, h] of Object.entries(manifest.sha256)) assert.equal(sha(read(`${PKG}/${f}`)), h, f);
  assert.ok(bookingReplyMaximumNanoUsd(BOOKING_REPLY_MONEY.maxBodyBytes) <= BOOKING_REPLY_MONEY.requestCapNanoUsd, 'the largest request fits its cap');
  assert.equal(md5(), manifest.expectedCurrentBodyMd5);
  await assert.rejects(rpc('reserve', { quote: quote(await routed('before'), 'booking_reply') }), /ai_money_unapproved_model_stage/);
  db.sql(FORWARD); assert.equal(md5(), manifest.newBodyMd5); fails(FORWARD, 'ai_money_booking_reply_already_applied');
});

test('one booking reply per message, only after settled routing, never beside another paid reply', async () => {
  assert.equal(await rpc('reserve', { quote: quote(key('unrouted'), 'booking_reply') }), null);
  const k = await routed('once'), q = quote(k, 'booking_reply'), hold = await rpc('reserve', { quote: q });
  assert.ok(hold.id);
  assert.equal(await rpc('reserve', { quote: quote(k, 'booking_reply') }), null, 'second call for the same message');
  await settle(q, hold.id);
  assert.equal(await rpc('reserve', { quote: quote(k, 'booking_reply') }), null, 'also after settlement');
  assert.equal(await rpc('reserve', { quote: quote(k, 'conversation') }), null);
  const c = await routed('conversation'); assert.ok((await rpc('reserve', { quote: quote(c, 'conversation') })).id);
  assert.equal(await rpc('reserve', { quote: quote(c, 'booking_reply') }), null);
  assert.deepEqual(await rpc('reserve', { quote: quote(await routed('large'), 'booking_reply', 8000) }), { denied: 'budget_exhausted' });
  await assert.rejects(rpc('reserve', { quote: { ...q, requestKey: await routed('limit'), outputTokenLimit: 1024 } }), /ai_money_quote_envelope/);
});

test('USD 0.50 is a lifetime total over all accounts, counting unknown exposure in full', async () => {
  const spent = () => Number(db.sql(`select sum(coalesce(actual_nano_usd,maximum_nano_usd)) from ai_money.reservations where stage='booking_reply';`));
  const u = quote(await routed('unknown'), 'booking_reply'), before = spent(), hold = await rpc('reserve', { quote: u });
  await rpc('unknown', { id: hold.id, quote: u });
  assert.equal(spent(), before + u.maximumNanoUsd, 'an uncertain call keeps its full reservation');
  // Bring history to exactly one more request below the cap (superuser fixture on the disposable database).
  const next = quote(await routed('last-a'), 'booking_reply');
  db.sql(`update ai_money.reservations set maximum_nano_usd=maximum_nano_usd+${BOOKING_REPLY_MONEY.pilotTotalNanoUsd - spent() - next.maximumNanoUsd} where id='${hold.id}';`);
  assert.ok((await rpc('reserve', { quote: next })).id, 'exactly at the cap');
  assert.equal(spent(), BOOKING_REPLY_MONEY.pilotTotalNanoUsd);
  assert.deepEqual(await rpc('reserve', { quote: quote(await routed('over-a'), 'booking_reply') }), { denied: 'budget_exhausted' });
  assert.deepEqual(await rpc('reserve', { quote: quote(await routed('over-b', 'B'), 'booking_reply') }, 'B'), { denied: 'budget_exhausted' }, 'another account shares the total');
  assert.ok((await rpc('reserve', { quote: quote(await routed('general'), 'conversation') })).id, 'other stages are unaffected');
});

test('rollback refuses unsettled rows, then restores the exact previous body', () => {
  fails(ROLLBACK, 'ai_money_booking_reply_rollback_unsettled_rows');
  db.sql(`update ai_money.reservations set state='settled',actual_nano_usd=1,usage='{}'::jsonb,provider_response_id='resp_fixture_'||id,settled_at=now() where stage='booking_reply' and state<>'settled';`);
  db.sql(ROLLBACK); assert.equal(md5(), manifest.expectedCurrentBodyMd5);
});
