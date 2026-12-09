// Managed general-conversation money stage (docs/designs/conversation-ai-money-migration-package): forward, repeat, rollback and the
// stage contract, on a LOCAL DISPOSABLE PostgreSQL only (initdb cluster owned by the helper; no URL or credential accepted). The
// real migration chain up to the audited production body (sol-routing-stage-v1, md5 0a3fdc69…) is applied first. No provider, no network.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { DisposableSourceIndexDatabase, indexSqlLiteral as literal } from '../../tests/helpers/disposable-source-index-db';
import { CONVERSATION_MONEY, conversationMaximumNanoUsd } from './understanding/conversation/money';

const PKG = 'docs/designs/conversation-ai-money-migration-package';
const manifest = JSON.parse(readFileSync(`${PKG}/manifest.json`, 'utf8'));
const FORWARD = readFileSync(`${PKG}/${manifest.payload}`, 'utf8');
const ROLLBACK = readFileSync(`${PKG}/${manifest.rollback}`, 'utf8');
const PREFLIGHT = readFileSync(`${PKG}/${manifest.preflight}`, 'utf8');
const ACCOUNT = 'SHARED_OWNED_TEST_ACCOUNT', APPROVAL = 'SYNTHETIC_NOT_PRODUCTION_APPROVAL', PROJECT = 'proj_owned_test', RATES = 'openai-sol-standard-30m-2026-10-28';
const CORE = `'ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let db: DisposableSourceIndexDatabase;

function freshDatabase() {
  const d = new DisposableSourceIndexDatabase(['20261024161901_persistent_knowledge_search_snapshot.sql', '20261029070636_durable_ai_monetary_owner.sql']);
  d.sql(`insert into public.businesses values(101),(202);`);
  for (const f of ['supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql', 'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql',
    'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql', 'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql'])
    d.sql(readFileSync(f, 'utf8'));
  return d;
}
function seed(o: { turnNanoUsd?: number; requestNanoUsd?: number } = {}) {
  db.sql(`truncate ai_money.events,ai_money.counters,ai_money.reservations,ai_money.trial_cases,ai_money.trial_identities,ai_money.trials,ai_money.entitlements,ai_money.plans,ai_money.periods,ai_money.operators;
   insert into ai_money.operators(account_id,owner_id,approval_ref,provider_account_ref,rates_version,billing_profile,input_bound_approved,enabled,valid_until,
     monthly_nano_usd,emergency_nano_usd,request_nano_usd,turn_nano_usd,warning_bps)
   values('${ACCOUNT}','owned-durable-test','${APPROVAL}','${PROJECT}','${RATES}','openai-standard-nonregional-30m-v1',true,true,
     now()+interval '20 days',100000000000,200000000000,${o.requestNanoUsd ?? 300000000},${o.turnNanoUsd ?? 900000000},8000);
   insert into ai_money.periods values('${ACCOUNT}','period-one',now()-interval '2 days',now()+interval '2 days');
   insert into ai_money.entitlements values('${ACCOUNT}',101,'period-one','synthetic-sub-101','r1','OFFLINE_ONLY','active',now()-interval '5 days',now()+interval '10 days',null,null,15000000000),
     ('${ACCOUNT}',202,'period-one','synthetic-sub-202','r1','OFFLINE_ONLY','active',now()-interval '5 days',now()+interval '10 days',null,null,15000000000);`);
}
const rpc = (command: string, payload: unknown): Promise<any> =>
  db.backendSql(`select public.odin_ai_money_v1(${literal(ACCOUNT)},${literal(APPROVAL)},${literal(command)},${literal(payload)});`);
let n = 0;
const limits: Record<string, number> = { routing: 2048, conversation: CONVERSATION_MONEY.outputTokenLimit, extraction: 8192, verification: 8192,
  re_extraction: 8192, knowledge_natural_composition: 2000 };
function quote(businessId: number, requestKey: string, stage: string, proxy = 6000) {
  const i = ++n;
  return { businessId, turnId: `turn-${i}`, requestKey, stage, model: 'gpt-6.1-sol', requestSha256: sha('wire' + i),
    reservationKey: sha(JSON.stringify([businessId, requestKey, stage])), inputTokenProxy: proxy, outputTokenLimit: limits[stage],
    maximumNanoUsd: proxy * 2500 + limits[stage] * 10000, ratesVersion: RATES, ownerId: 'owned-durable-test', approvalReference: APPROVAL,
    providerProjectId: PROJECT, maximumRequestNanoUsd: 300000000, maximumTurnNanoUsd: 900000000 };
}
const usage = (q: ReturnType<typeof quote>, input = 1500, output = 120) => ({ model: q.model, ownerId: q.ownerId, ratesVersion: q.ratesVersion,
  requestSha256: q.requestSha256, inputTokens: input, outputTokens: output, reasoningTokens: 40, cachedTokens: 0, cacheWriteTokens: 0,
  estimatedNanoUsd: input * 2000 + output * 10000, providerResponseId: `resp_${q.turnId.replace('-', '_')}`, providerProjectId: PROJECT });
async function settled(q: ReturnType<typeof quote>) {
  const hold = await rpc('reserve', { quote: q });
  assert.ok(hold?.id, `${q.stage} reserved`);
  assert.deepEqual(await rpc('settle', { id: hold.id, quote: q, usage: usage(q) }), { settled: true });
  return hold;
}
const md5 = () => db.sql(`select md5(prosrc) from pg_proc where oid=${CORE};`);
const acl = () => db.sql(`select concat_ws('|',proacl::text,proowner::text,prosecdef::text,proconfig::text) from pg_proc where oid=${CORE};`);
const snapshot = () => db.sql(`select concat(
  (select coalesce(md5(string_agg(to_jsonb(r)::text,',' order by r.id::text)),'') from ai_money.reservations r),'|',
  (select coalesce(md5(string_agg(to_jsonb(e)::text,',' order by e.sequence)),'') from ai_money.events e),'|',
  (select coalesce(md5(string_agg(to_jsonb(c)::text,',' order by c.bucket::text)),'') from ai_money.counters c));`);
const fails = (sql: string, code: string) => assert.throws(() => db.sql(sql), (e: any) => String(e.message).includes(code), code);
const applyForward = () => db.sql(FORWARD);
const key = (s: string) => sha(`message-${s}`);
const code = (e: any) => String(e?.message ?? e).match(/ai_money_(?!v1)[a-z_]+/u)?.[0] ?? 'other';
const sumTurn = (b: number, k: string) => Number(db.sql(`select coalesce(sum(coalesce(actual_nano_usd,maximum_nano_usd)),0) from ai_money.reservations where business_id=${b} and request_key='${k}';`));
const turnBucket = (b: number, k: string) => Number(db.sql(`select coalesce((select known_nano_usd+held_nano_usd from ai_money.counters where bucket='["turn",${b},"${k}"]'::jsonb),0);`));
const report = (name: string, v: unknown) => console.log('[MIG]', JSON.stringify({ name, ...v as object }));
const BIG = 9007199254740991;
const inflate = (q: ReturnType<typeof quote>) => ({ ...q, maximumRequestNanoUsd: BIG, maximumTurnNanoUsd: BIG });
/** A second superuser session that runs concurrently with RPC calls (the helper's own runner is synchronous). */
const asyncSql = (q: string) => new Promise<string>((resolve, reject) => {
  const p = spawn('/opt/homebrew/opt/postgresql@17/bin/psql', (db as any).args(), { env: (db as any).env });
  let out = '', err = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
  p.on('close', c => c === 0 ? resolve(out.trim()) : reject(new Error(err)));
  p.stdin.end(q);
});
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
/** The preflight exactly as the owner runs it: psql variables for the account and business. */
const preflight = (account = ACCOUNT, business = 101) => {
  const r = spawnSync('/opt/homebrew/opt/postgresql@17/bin/psql', [...(db as any).args(), '-v', `account=${account}`, '-v', `business=${business}`],
    { env: (db as any).env, input: PREFLIGHT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { raw: r.stdout.trim(), report: JSON.parse(r.stdout.trim()) };
};

before(() => { db = freshDatabase(); });
after(() => { db?.close(); });
beforeEach(() => {
  // Each test starts from the audited production body.
  if (md5() === manifest.newBodyMd5) { seed(); db.sql(ROLLBACK); }
  seed();
  assert.equal(md5(), manifest.expectedCurrentBodyMd5);
});

test('package integrity: manifest checksums match the files and the application constants match the SQL row', () => {
  assert.equal(sha(FORWARD), manifest.payloadSha256);
  assert.equal(sha(ROLLBACK), manifest.rollbackSha256);
  assert.equal(sha(PREFLIGHT), manifest.preflightSha256);
  assert.equal(manifest.stage, CONVERSATION_MONEY.stage);
  assert.equal(manifest.outputTokenLimit, CONVERSATION_MONEY.outputTokenLimit);
  assert.equal(manifest.requestCapNanoUsd, CONVERSATION_MONEY.requestCapNanoUsd);
  assert.equal(manifest.ratesVersion, CONVERSATION_MONEY.ratesVersion);
  assert.equal(manifest.generalTurnCeilingNanoUsd, CONVERSATION_MONEY.generalTurnBoundNanoUsd);
  assert.ok(FORWARD.includes(manifest.activeMarker) && !readFileSync('docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql', 'utf8').includes(manifest.activeMarker));
  assert.equal(manifest.applied, false);
});

test('preflight is read-only and reports the effective financial authority for one account and business', async () => {
  await settled(quote(101, key('pf1'), 'routing'));
  const open = quote(101, key('pf2'), 'extraction');
  await rpc('unknown', { id: (await rpc('reserve', { quote: open })).id, quote: open });
  await rpc('reserve', { quote: quote(202, key('pf3'), 'routing') });
  const before = snapshot();
  const { raw, report: r } = preflight();
  assert.equal(snapshot(), before, 'no row, event or counter changed');
  assert.equal(r.function.bodyState, 'base-sol-routing-stage-v1');
  assert.equal(r.function.md5, manifest.expectedCurrentBodyMd5);
  assert.equal(r.function.sha256, manifest.expectedCurrentBodySha256);
  assert.equal(r.function.securityDefiner, true);
  assert.equal(typeof r.wrapper.acl, 'string');
  assert.equal(r.stageUniqueness, true);
  assert.deepEqual(r.scope, { ...r.scope, businessId: 101, accountFound: true });
  assert.deepEqual([r.operator.enabled, r.operator.validNow, r.operator.requestNanoUsd, r.operator.turnNanoUsd], [true, true, 300000000, 900000000]);
  assert.deepEqual([r.period.currentCount, r.period.periodId], [1, 'period-one']);
  assert.deepEqual([r.entitlement.status, r.entitlement.validNow, r.entitlement.tenantNanoUsd], ['active', true, 15000000000]);
  assert.equal(r.plan, null);
  assert.deepEqual(r.effective, { requestCapNanoUsd: 300000000, turnCapNanoUsd: 900000000, tenantCapNanoUsd: 15000000000 });
  assert.equal(r.admission.reservationAdmissible, true);
  // Headroom matches the body's own counters: unknown/held exposure counts at its full maximum.
  const exposure101 = Number(db.sql(`select sum(coalesce(actual_nano_usd,maximum_nano_usd)) from ai_money.reservations where business_id=101;`));
  assert.equal(r.headroom.tenantPeriodNanoUsd, 15000000000 - exposure101);
  assert.deepEqual(r.exposure.accountUnknown, { count: 1, nanoUsd: open.maximumNanoUsd });
  assert.equal(r.exposure.accountHeld.count, 1);
  assert.deepEqual(r.exposure.businessHeld, { count: 0, nanoUsd: 0 });
  assert.equal(r.exposure.businessUnknown.count, 1);
  assert.deepEqual(r.exposure.conversationByState, {});
  assert.deepEqual([r.general.generalTurnCeilingNanoUsd, r.general.effectiveGeneralTurnNanoUsd, r.general.worstCaseGeneralTurnFits,
    r.general.conversationRequestFits], [150000000, 150000000, true, true]);
  for (const secret of [APPROVAL, PROJECT, 'owned-durable-test']) assert.ok(!raw.includes(secret), 'no approval, project or owner secret in the output');
  // A tighter plan is reflected in the effective caps; an unknown account is reported, not guessed.
  seed({ turnNanoUsd: 120_000_000, requestNanoUsd: 40_000_000 });
  const tight = preflight().report;
  assert.deepEqual([tight.general.worstCaseGeneralTurnFits, tight.general.conversationRequestFits], [false, false]);
  assert.equal(preflight('NO_SUCH_ACCOUNT').report.scope.accountFound, false);
  assert.equal(preflight('NO_SUCH_ACCOUNT').report.admission.reservationAdmissible, false);
});

test('forward: one transaction, exact new body, privileges unchanged, historical records intact; repeat application refused with no change', async () => {
  // Historical rows under the current body: a settled routing row, a settled extraction row, an unknown extraction row.
  await settled(quote(101, key('h1'), 'routing'));
  await settled(quote(101, key('h2'), 'extraction'));
  const open = quote(202, key('h3'), 'extraction');
  const hold = await rpc('reserve', { quote: open });
  await rpc('unknown', { id: hold.id, quote: open });
  const before = snapshot(), privileges = acl();
  applyForward();
  assert.equal(md5(), manifest.newBodyMd5);
  assert.equal(acl(), privileges);
  assert.equal(snapshot(), before, 'every historical reservation, event and counter is byte-identical');
  fails(FORWARD, 'ai_money_conversation_already_applied');
  assert.equal(md5(), manifest.newBodyMd5);
  assert.equal(snapshot(), before);
  assert.equal(preflight().report.function.bodyState, 'conversation-stage-v2');
});

test('forward refuses an unexpected body and leaves it untouched', () => {
  db.sql(readFileSync('docs/designs/sol-understanding-ai-money-migration-package/rollback-sol-routing-stage-v1.sql', 'utf8'));
  const tierB = md5();
  fails(FORWARD, 'ai_money_conversation_unexpected_function_body');
  assert.equal(md5(), tierB);
  db.sql(readFileSync('docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql', 'utf8'));
});

test('before the migration every conversation command is refused as an unapproved stage (deploying the application first is inert)', async () => {
  await settled(quote(101, key('pre'), 'routing'));
  await assert.rejects(rpc('reserve', { quote: quote(101, key('pre'), 'conversation') }), /ai_money_unapproved_model_stage/);
});

test('conversation stage contract: ordering, exclusivity, exact envelope, request cap, stage uniqueness, settle and unknown', async () => {
  applyForward();
  // Without this message's settled routing: refused before any hold.
  assert.equal(await rpc('reserve', { quote: quote(101, key('a'), 'conversation') }), null);
  const routingHeld = quote(101, key('b'), 'routing');
  const held = await rpc('reserve', { quote: routingHeld });
  assert.equal(await rpc('reserve', { quote: quote(101, key('b'), 'conversation') }), null, 'routing held, not settled');
  await rpc('settle', { id: held.id, quote: routingHeld, usage: usage(routingHeld) });
  // Exact conservative envelope: maximum = inputTokenProxy * cache-write rate + output limit * output rate.
  const bad = { ...quote(101, key('b'), 'conversation'), maximumNanoUsd: 1 };
  await assert.rejects(rpc('reserve', { quote: bad }), /ai_money_quote_envelope/);
  await assert.rejects(rpc('reserve', { quote: { ...quote(101, key('b'), 'conversation'), outputTokenLimit: 2048, maximumNanoUsd: 6000 * 2500 + 2048 * 10000 } }),
    /ai_money_quote_envelope/);
  // Request cap: the largest admissible proxy is exactly at USD 0.05.
  const capProxy = (CONVERSATION_MONEY.requestCapNanoUsd - 1024 * 10000) / 2500;
  assert.deepEqual(await rpc('reserve', { quote: quote(101, key('b'), 'conversation', capProxy + 1) }), { denied: 'budget_exhausted' });
  const c = quote(101, key('b'), 'conversation', 14048);
  assert.equal(c.maximumNanoUsd, conversationMaximumNanoUsd(12000));
  assert.equal(c.maximumNanoUsd, 45_360_000);
  const hold = await rpc('reserve', { quote: c });
  assert.ok(hold?.id);
  // Stage uniqueness: no second conversation hold for the same message, even with another reservation key.
  assert.equal(await rpc('reserve', { quote: { ...quote(101, key('b'), 'conversation'), reservationKey: sha('other') } }), null);
  assert.deepEqual(await rpc('settle', { id: hold.id, quote: c, usage: usage(c) }), { settled: true });
  assert.equal(await rpc('reserve', { quote: quote(101, key('b'), 'conversation') }), null, 'never re-issued after settlement');
  // Exclusivity: a message that already has a Knowledge stage never gets a conversation hold.
  await settled(quote(101, key('k'), 'routing'));
  await settled(quote(101, key('k'), 'extraction'));
  assert.equal(await rpc('reserve', { quote: quote(101, key('k'), 'conversation') }), null);
  // Unknown exposure keeps the full maximum counted.
  await settled(quote(202, key('u'), 'routing'));
  const u = quote(202, key('u'), 'conversation');
  const uh = await rpc('reserve', { quote: u });
  await rpc('unknown', { id: uh.id, quote: u });
  assert.equal(db.sql(`select state||':'||maximum_nano_usd from ai_money.reservations where id='${uh.id}';`), `unknown:${u.maximumNanoUsd}`);
  assert.equal(Number(db.sql(`select held_nano_usd from ai_money.counters where bucket='["turn",202,"${key('u')}"]'::jsonb;`)), u.maximumNanoUsd);
});

test('shared turn bucket: routing actual + conversation maximum is checked against the existing turn cap, which is never raised', async () => {
  seed({ turnNanoUsd: 60_000_000, requestNanoUsd: 50_000_000 });
  applyForward();
  const r = quote(101, key('t'), 'routing', 2000);
  await settled(r);
  const routingActual = usage(r).estimatedNanoUsd;
  // 60M turn cap: routing actual (4.2M) + 45.36M fits; a larger conversation does not.
  assert.deepEqual(await rpc('reserve', { quote: quote(101, key('t'), 'conversation', 20000) }), { denied: 'budget_exhausted' });
  assert.ok((await rpc('reserve', { quote: quote(101, key('t'), 'conversation', 14048) }))?.id);
  assert.equal(Number(db.sql(`select known_nano_usd+held_nano_usd from ai_money.counters where bucket='["turn",101,"${key('t')}"]'::jsonb;`)),
    routingActual + 45_360_000);
  assert.equal(db.sql(`select turn_nano_usd from ai_money.operators;`), '60000000', 'operator cap unchanged');
});

test('existing stages are unchanged under the new body (routing, extraction, verification, Tier B ordering)', async () => {
  applyForward();
  await settled(quote(101, key('x'), 'routing'));
  await settled(quote(101, key('x'), 'extraction'));
  await settled(quote(101, key('x'), 'verification'));
  assert.deepEqual(await rpc('reserve', { quote: quote(101, key('y'), 'routing', 40000) }), { denied: 'budget_exhausted' }, 'routing cap unchanged');
  assert.equal(await rpc('reserve', { quote: quote(101, key('x'), 'routing') }), null, 'routing stage uniqueness unchanged');
});

test('rollback: refused while a conversation row is held or unknown; restores the exact body and keeps settled history', async () => {
  fails(ROLLBACK, 'ai_money_conversation_rollback_unexpected_body');
  applyForward();
  await settled(quote(101, key('r1'), 'routing'));
  const c = quote(101, key('r1'), 'conversation');
  const hold = await rpc('reserve', { quote: c });
  fails(ROLLBACK, 'ai_money_conversation_rollback_held_rows');
  await rpc('unknown', { id: hold.id, quote: c });
  fails(ROLLBACK, 'ai_money_conversation_rollback_unsettled_rows');
  assert.equal(md5(), manifest.newBodyMd5);
  // A late receipt reconciles the unknown row under the forward body; rollback then succeeds.
  assert.deepEqual(await rpc('settle', { id: hold.id, quote: c, usage: usage(c) }), { settled: true });
  const before = snapshot(), privileges = acl();
  db.sql(ROLLBACK);
  assert.equal(md5(), manifest.expectedCurrentBodyMd5);
  assert.equal(acl(), privileges);
  assert.equal(snapshot(), before, 'settled conversation history preserved');
  await settled(quote(202, key('r2'), 'routing'));
  await assert.rejects(rpc('reserve', { quote: quote(202, key('r2'), 'conversation') }), /ai_money_unapproved_model_stage/);
  const rolledBack = snapshot();
  // v2 lifecycle: forward re-activates over the valid settled history without changing it (see the lifecycle test).
  applyForward();
  assert.equal(md5(), manifest.newBodyMd5);
  assert.equal(snapshot(), rolledBack);
});

// ------------------------------------------------------------------------------------------------ v2 safety gate
test('bidirectional exclusivity: no other paid stage after a conversation reservation (held, unknown or settled); settle and unknown stay available', async () => {
  applyForward();
  for (const [label, finish] of [['held', 'none'], ['unknown', 'unknown'], ['settled', 'settle']] as const) {
    const k = key(`bx-${label}`);
    await settled(quote(101, k, 'routing'));
    const c = quote(101, k, 'conversation');
    const hold = await rpc('reserve', { quote: c });
    if (finish === 'unknown') await rpc('unknown', { id: hold.id, quote: c });
    if (finish === 'settle') await rpc('settle', { id: hold.id, quote: c, usage: usage(c) });
    const after = {} as Record<string, unknown>;
    for (const stage of ['extraction', 're_extraction', 'verification', 'knowledge_natural_composition', 'routing'])
      after[stage] = await rpc('reserve', { quote: { ...quote(101, k, stage), reservationKey: sha(`${k}:${stage}:late`) } });
    report(`reverse-exclusivity-${label}`, after);
    assert.ok(Object.values(after).every(v => v === null), `${label}: every later paid stage refused`);
    if (finish !== 'settle') {
      // The existing reconciliation path stays available for the conversation row itself.
      assert.deepEqual(await rpc('settle', { id: hold.id, quote: c, usage: usage(c) }), { settled: true });
    }
  }
  // Knowledge first: conversation refused (unchanged rule); routing -> Knowledge unchanged.
  const k = key('bx-knowledge');
  await settled(quote(101, k, 'routing'));
  await settled(quote(101, k, 'extraction'));
  await settled(quote(101, k, 'verification'));
  assert.equal(await rpc('reserve', { quote: quote(101, k, 'conversation') }), null);
  // Another business with the same request key is a different message bucket.
  await settled(quote(202, k, 'routing'));
  assert.ok((await rpc('reserve', { quote: quote(202, k, 'conversation') }))?.id);
});

test('concurrent conversation and Knowledge reservations for one message: exactly one wins, never both', async () => {
  applyForward();
  const outcomes: string[] = [];
  for (let i = 0; i < 12; i++) {
    const k = key(`race-${i}`);
    await settled(quote(101, k, 'routing'));
    const order = i % 2 ? ['extraction', 'conversation'] : ['conversation', 'extraction'];
    const results = await Promise.all(order.map(stage => rpc('reserve', { quote: quote(101, k, stage) })));
    const winners = order.filter((_, j) => results[j]?.id);
    outcomes.push(winners.join('+'));
    assert.equal(winners.length, 1, `message ${i}: ${winners.join('+')}`);
    assert.equal(Number(db.sql(`select count(*) from ai_money.reservations where request_key='${k}' and stage<>'routing';`)), 1);
  }
  report('concurrent-exclusivity', { outcomes });
});

test('database general-turn ceiling: USD 0.15 holds under deliberately inflated application quote limits', async () => {
  seed({ turnNanoUsd: 900_000_000, requestNanoUsd: 300_000_000 });
  applyForward();
  const k = key('ceil');
  await settled(inflate(quote(101, k, 'routing')));
  // Inflated request limit: the conversation request cap (USD 0.05) is still enforced by the database.
  const capProxy = (CONVERSATION_MONEY.requestCapNanoUsd - 1024 * 10000) / 2500;
  assert.deepEqual(await rpc('reserve', { quote: inflate(quote(101, k, 'conversation', capProxy + 1)) }), { denied: 'budget_exhausted' });
  assert.ok((await rpc('reserve', { quote: inflate(quote(101, k, 'conversation', 14048)) }))?.id);
  // Nothing can follow, so the whole message stays within USD 0.15 even with inflated quotes.
  assert.equal(await rpc('reserve', { quote: inflate(quote(101, k, 'extraction', 40000)) }), null);
  assert.ok(sumTurn(101, k) <= 150_000_000 && turnBucket(101, k) <= 150_000_000);
  // Independent of every other cap: a turn bucket already above USD 0.10 (legacy or inconsistent state, simulated) leaves no room.
  const k2 = key('ceil-2');
  await settled(quote(101, k2, 'routing'));
  db.sql(`update ai_money.counters set known_nano_usd=known_nano_usd+120000000 where bucket='["turn",101,"${k2}"]'::jsonb;`);
  const bucket = turnBucket(101, k2);
  assert.ok(bucket + 45_360_000 > 150_000_000 && bucket + 45_360_000 < 900_000_000, 'operator turn cap and the inflated quote would both admit it');
  assert.deepEqual(await rpc('reserve', { quote: inflate(quote(101, k2, 'conversation', 14048)) }), { denied: 'budget_exhausted' });
  // Exactly at the ceiling is admitted; one nano-USD above is denied.
  const k3 = key('ceil-3');
  await settled(quote(101, k3, 'routing'));
  db.sql(`update ai_money.counters set known_nano_usd=${150_000_000 - 45_360_000} where bucket='["turn",101,"${k3}"]'::jsonb;`);
  assert.ok((await rpc('reserve', { quote: inflate(quote(101, k3, 'conversation', 14048)) }))?.id, 'exactly USD 0.15');
  const k4 = key('ceil-4');
  await settled(quote(101, k4, 'routing'));
  db.sql(`update ai_money.counters set known_nano_usd=${150_000_000 - 45_360_000 + 1} where bucket='["turn",101,"${k4}"]'::jsonb;`);
  assert.deepEqual(await rpc('reserve', { quote: inflate(quote(101, k4, 'conversation', 14048)) }), { denied: 'budget_exhausted' });
  // Existing caps unchanged: routing still capped at USD 0.10 under an inflated quote; stricter operator caps still win.
  assert.deepEqual(await rpc('reserve', { quote: inflate(quote(101, key('ceil-r'), 'routing', 40000)) }), { denied: 'budget_exhausted' });
  assert.equal(db.sql(`select request_nano_usd||'/'||turn_nano_usd from ai_money.operators;`), '300000000/900000000');
  seed({ turnNanoUsd: 60_000_000, requestNanoUsd: 50_000_000 });
  await settled(quote(101, key('ceil-s'), 'routing', 2000));
  assert.deepEqual(await rpc('reserve', { quote: inflate(quote(101, key('ceil-s'), 'conversation', 20000)) }), { denied: 'budget_exhausted' }, 'operator turn cap 60M');
});

test('lifecycle: forward -> duplicate -> rollback (empty) -> forward -> history -> rollback -> re-activation, history byte-identical', async () => {
  const steps: string[] = [];
  applyForward(); steps.push('forward');
  const s0 = snapshot();
  fails(FORWARD, 'ai_money_conversation_already_applied'); steps.push('duplicate-refused');
  assert.equal(snapshot(), s0, 'duplicate application changes nothing');
  db.sql(ROLLBACK); steps.push('rollback-empty');
  assert.equal(md5(), manifest.expectedCurrentBodyMd5);
  applyForward(); steps.push('forward-again');
  for (const i of [1, 2]) {
    await settled(quote(101, key(`life-${i}`), 'routing'));
    await settled(quote(101, key(`life-${i}`), 'conversation'));
  }
  await settled(quote(202, key('life-k'), 'routing'));
  await settled(quote(202, key('life-k'), 'extraction'));
  const history = snapshot();
  db.sql(ROLLBACK); steps.push('rollback-settled-history');
  assert.equal(snapshot(), history);
  // While rolled back, conversation commands are refused and the history cannot change.
  await assert.rejects(rpc('reserve', { quote: quote(101, key('life-3'), 'conversation') }), /ai_money_unapproved_model_stage/);
  await settled(quote(101, key('life-4'), 'routing'));
  const rolledBack = snapshot();
  applyForward(); steps.push('re-activation');
  assert.equal(md5(), manifest.newBodyMd5);
  assert.equal(snapshot(), rolledBack, 're-activation rewrites nothing');
  // Old messages stay closed; new messages work.
  assert.equal(await rpc('reserve', { quote: { ...quote(101, key('life-1'), 'conversation'), reservationKey: sha('again') } }), null);
  assert.ok((await rpc('reserve', { quote: quote(101, key('life-4'), 'conversation') }))?.id);
  report('lifecycle', { steps });
});

test('re-activation refuses unsettled, invalid or incompatible history and changes nothing', async () => {
  const cases: Record<string, string> = {};
  const prepare = async (label: string, corrupt: (id: string, k: string) => Promise<void> | void) => {
    seed();
    applyForward();
    const k = key(`hist-${label}`);
    await settled(quote(101, k, 'routing'));
    const hold = await settled(quote(101, k, 'conversation'));
    db.sql(ROLLBACK);
    await corrupt(hold.id, k);
    const before = snapshot();
    try { applyForward(); cases[label] = 'applied'; } catch (e) { cases[label] = code(e); }
    assert.equal(md5(), manifest.expectedCurrentBodyMd5, `${label}: base body kept`);
    assert.equal(snapshot(), before, `${label}: nothing changed`);
  };
  // Simulated corruption of the disposable database (states the base body itself cannot produce).
  await prepare('unsettled', id => { db.sql(`update ai_money.reservations set state='unknown',actual_nano_usd=null,usage=null,provider_response_id=null where id='${id}';`); });
  await prepare('invalid-quote', id => { db.sql(`update ai_money.reservations set quote=jsonb_set(quote,'{outputTokenLimit}','2048') where id='${id}';`); });
  await prepare('missing-events', id => { db.sql(`alter table ai_money.events disable trigger user; delete from ai_money.events where reservation_id='${id}' and kind='settled'; alter table ai_money.events enable trigger user;`); });
  // A realistic incompatible state: under the restored base body a Knowledge stage reserved for a message that had a conversation.
  await prepare('incompatible', async (_id, k) => { await settled(quote(101, k, 'extraction')); });
  report('invalid-history', cases);
  assert.deepEqual(cases, { unsettled: 'ai_money_conversation_unsettled_history', 'invalid-quote': 'ai_money_conversation_invalid_history',
    'missing-events': 'ai_money_conversation_invalid_history', incompatible: 'ai_money_conversation_incompatible_history' });
});

test('rollback race: an old instance reserving after the rollback guard is serialized and refused; nothing is stranded', async () => {
  applyForward();
  const k = key('race-rb');
  await settled(quote(101, k, 'routing'));
  const delayed = ROLLBACK.replace(/commit;\n$/u, 'select pg_sleep(1.0);\ncommit;\n');
  assert.notEqual(delayed, ROLLBACK);
  const started = Date.now();
  const rollback = asyncSql(delayed);
  await wait(300); // guard passed and the base body is installed, uncommitted; operator rows are locked
  const c = quote(101, k, 'conversation');
  const hold = await rpc('reserve', { quote: c }); // starts under the still-committed forward body and waits for the operator lock
  const waited = Date.now() - started;
  await rollback;
  const rows = db.sql(`select count(*) from ai_money.reservations where stage='conversation' and request_key='${k}';`);
  report('rollback-race', { reserve: hold, waitedMs: waited, conversationRows: rows, body: md5() === manifest.expectedCurrentBodyMd5 ? 'base' : 'other' });
  assert.equal(hold, null, 'activity check: refused after the rollback committed');
  assert.equal(rows, '0', 'no stranded reservation');
  assert.ok(waited >= 900, 'the reserve waited for the rollback transaction');
  assert.equal(md5(), manifest.expectedCurrentBodyMd5);
});

test('rollback race (other order): a reservation in flight when rollback starts makes the rollback refuse', async () => {
  applyForward();
  const k = key('race-rb2');
  await settled(quote(101, k, 'routing'));
  const c = quote(101, k, 'conversation');
  // The reserve transaction holds the account's operator row lock (as every transition does) for one second before committing.
  const reserve = asyncSql(`begin; set local role service_role; select public.odin_ai_money_v1(${literal(ACCOUNT)},${literal(APPROVAL)},'reserve',${literal({ quote: c })}); select pg_sleep(1.0); commit;`);
  await wait(300);
  let refused = '';
  try { await asyncSql(ROLLBACK); refused = 'applied'; } catch (e) { refused = code(e); }
  await reserve;
  report('rollback-race-2', { rollback: refused });
  assert.equal(refused, 'ai_money_conversation_rollback_held_rows');
  assert.equal(md5(), manifest.newBodyMd5, 'forward body kept, so the held row can still be settled or marked unknown');
  const id = db.sql(`select id from ai_money.reservations where stage='conversation' and request_key='${k}';`);
  assert.deepEqual(await rpc('settle', { id, quote: c, usage: usage(c) }), { settled: true });
});

test('existing financial stage behaviour is identical to the unchanged base body', async () => {
  const run = async () => {
    seed();
    n = 0;
    const out: unknown[] = [];
    const strip = (v: any) => v && typeof v === 'object' && 'id' in v ? { ...v, id: 'id' } : v;
    const step = async (cmd: string, payload: any) => { try { out.push(strip(await rpc(cmd, payload))); } catch (e) { out.push(code(e)); } };
    const r = quote(101, key('eq'), 'routing');
    await step('reserve', { quote: r });
    const rid = db.sql(`select id from ai_money.reservations where reservation_key='${r.reservationKey}';`);
    await step('settle', { id: rid, quote: r, usage: usage(r) });
    for (const stage of ['extraction', 'verification', 'knowledge_natural_composition', 're_extraction']) {
      const q = quote(101, key('eq'), stage);
      await step('reserve', { quote: q });
      const id = db.sql(`select id from ai_money.reservations where reservation_key='${q.reservationKey}';`);
      if (id) await step('settle', { id, quote: q, usage: usage(q) });
    }
    await step('reserve', { quote: quote(101, key('eq2'), 'knowledge_natural_composition') });
    await step('reserve', { quote: quote(101, key('eq3'), 'routing', 40000) });
    await step('reserve', { quote: inflate(quote(101, key('eq4'), 'extraction', 120000)) });
    const u = quote(202, key('eq5'), 'extraction');
    await step('reserve', { quote: u });
    await step('unknown', { id: db.sql(`select id from ai_money.reservations where reservation_key='${u.reservationKey}';`), quote: u });
    await step('reserve', { quote: quote(101, key('eq'), 'extraction') });
    const rows = db.sql(`select string_agg(concat_ws(':',business_id,stage,state,maximum_nano_usd,actual_nano_usd),',' order by business_id,stage,request_key) from ai_money.reservations;`);
    const counters = db.sql(`select string_agg(concat_ws(':',bucket::text,known_nano_usd,held_nano_usd),',' order by bucket::text) from ai_money.counters;`);
    const events = db.sql(`select string_agg(kind,',' order by sequence) from ai_money.events;`);
    return { out, rows, counters, events };
  };
  const base = await run();
  applyForward();
  const v2 = await run();
  report('baseline-equivalence', { steps: base.out.length, identical: JSON.stringify(base) === JSON.stringify(v2) });
  assert.deepEqual(v2, base);
});
