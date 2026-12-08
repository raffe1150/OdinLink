// AI Brain V2 multi-tenant activation: durable money authority on a LOCAL DISPOSABLE PostgreSQL only (initdb cluster owned by the
// helper, TCP disabled, no URL or credential accepted). Applies the real migration chain up to the audited production body
// (sol-routing-stage-v1, md5 0a3fdc69…) and drives the real DurableKnowledgeBudgetOwner / refresh lifecycle against it.
// Synthetic tenants only: 101 and 202 authorized, 303 never entitled, 404 revoked, 505 expired. No provider, no network.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DisposableSourceIndexDatabase, indexSqlLiteral as literal } from '../../tests/helpers/disposable-source-index-db';
import { configureCanonicalMessageSpend, configureRoutingTurnAllowance, inboundMessageSpendKey, installedKnowledgeBudgetOwner,
  knowledgeMessageRequestKey, knowledgeReferenceMoneyAuthority, knowledgeRoutingMoneyAuthority, KNOWLEDGE_SOL_RATES } from './knowledge-model-policy';
import { installConfiguredKnowledgeBudgetOwner, refreshConfiguredKnowledgeBudgetOwner, type AiMoneyDatabase } from './durable-knowledge-budget-owner';
import type { KnowledgeTask } from '../p2/knowledge-lifecycle';
import { withMetaOwnerCanarySpend } from './owner-canary-spend';
import { generateWithOpenAi } from './providers/openai';
import { moneyBoundProvider, referenceMoneyKeys } from '../p2/reference-knowledge-executor';
import { createAccountedRoutingClassifier, ROUTING_MONEY, routingReservationKey } from './understanding/routing/money';

const ACCOUNT = 'SHARED_OWNED_TEST_ACCOUNT', APPROVAL = 'SYNTHETIC_NOT_PRODUCTION_APPROVAL', PROJECT = 'proj_owned_test';
const ENV = { ODINLINK_AI_MONEY_ACCOUNT: ACCOUNT, ODINLINK_AI_MONEY_APPROVAL: APPROVAL } as NodeJS.ProcessEnv;
const CORE = `'ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure`;
const PRODUCTION_BODY_MD5 = '0a3fdc69c18452b1795ac68b80393141';
const CUTOVER = Date.parse('2026-11-01T00:00:00Z');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let db: DisposableSourceIndexDatabase;

function freshDatabase() {
  const d = new DisposableSourceIndexDatabase(['20261024161901_persistent_knowledge_search_snapshot.sql', '20261029070636_durable_ai_monetary_owner.sql']);
  d.sql(`insert into public.businesses values(101),(202),(303),(404),(505);
    alter table public.businesses add column telegram_bot_token text;
    create table public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,reconnect_required boolean,token_expires_at timestamptz);`);
  for (const f of ['supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql', 'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql',
    'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql', 'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql'])
    d.sql(readFileSync(f, 'utf8'));
  return d;
}
function seed(o: { turnNanoUsd?: number; tenantNanoUsd?: number } = {}) {
  const ent = (b: number, status: string, from: string, until: string) =>
    `('${ACCOUNT}',${b},'period-one','synthetic-sub-${b}','r1','OFFLINE_ONLY','${status}',${from},${until},null,null,${o.tenantNanoUsd ?? 15000000000})`;
  db.sql(`truncate ai_money.events,ai_money.counters,ai_money.reservations,ai_money.trial_cases,ai_money.trial_identities,ai_money.trials,ai_money.entitlements,ai_money.plans,ai_money.periods,ai_money.operators;
   insert into ai_money.operators(account_id,owner_id,approval_ref,provider_account_ref,rates_version,billing_profile,input_bound_approved,enabled,valid_until,
     monthly_nano_usd,emergency_nano_usd,request_nano_usd,turn_nano_usd,warning_bps)
   values('${ACCOUNT}','owned-durable-test','${APPROVAL}','${PROJECT}','${KNOWLEDGE_SOL_RATES.version}','openai-standard-nonregional-30m-v1',true,true,
     now()+interval '20 days',100000000000,200000000000,300000000,${o.turnNanoUsd ?? 900000000},8000);
   insert into ai_money.periods values('${ACCOUNT}','period-one',now()-interval '2 days',now()+interval '2 days');
   insert into ai_money.entitlements values ${[ent(101, 'active', "now()-interval '5 days'", "now()+interval '10 days'"),
     ent(202, 'active', "now()-interval '5 days'", "now()+interval '10 days'"), ent(404, 'revoked', "now()-interval '5 days'", "now()+interval '10 days'"),
     ent(505, 'active', "now()-interval '5 days'", "now()-interval '1 second'")].join(',')};`);
}
/** AiMoneyDatabase over the disposable cluster: the SAME public RPC the backend calls, as service_role. */
const moneyDb: AiMoneyDatabase = { rpc: (name, args: any) => {
  assert.equal(name, 'odin_ai_money_v1');
  const run = db.backendSql(`select public.odin_ai_money_v1(${literal(args.p_account)},${literal(args.p_approval)},${literal(args.p_command)},${literal(args.p_payload)});`)
    .then(data => ({ data, error: null }), error => ({ data: null, error }));
  return Object.assign(run, { abortSignal: () => run });
} };
const rpc = (command: string, payload: unknown): Promise<any> =>
  db.backendSql(`select public.odin_ai_money_v1(${literal(ACCOUNT)},${literal(APPROVAL)},${literal(command)},${literal(payload)});`);
let n = 0;
function solQuote(businessId: number, requestKey: string, stage: 'extraction' | 'verification', proxy = 22363) {
  const i = ++n;
  return { businessId, turnId: 'turn-' + i, requestKey, stage, model: 'gpt-6.1-sol', requestSha256: sha('wire' + i),
    reservationKey: sha(JSON.stringify([businessId, requestKey, stage])), inputTokenProxy: proxy, outputTokenLimit: 8192,
    maximumNanoUsd: proxy * 2500 + 8192 * 10000, ratesVersion: KNOWLEDGE_SOL_RATES.version, ownerId: 'owned-durable-test', approvalReference: APPROVAL,
    providerProjectId: PROJECT, maximumRequestNanoUsd: 300000000, maximumTurnNanoUsd: 900000000 };
}
const held = (b: number) => Number(db.sql(`select coalesce(sum(maximum_nano_usd),0) from ai_money.reservations where business_id=${b} and state<>'settled';`));
const rows = (b: number) => Number(db.sql(`select count(*) from ai_money.reservations where business_id=${b};`));

before(() => { db = freshDatabase(); });
after(() => { configureCanonicalMessageSpend(null); configureRoutingTurnAllowance(0); db?.close(); });
beforeEach(async () => {
  seed(); configureRoutingTurnAllowance(ROUTING_MONEY.routingAllowanceNanoUsd);
  configureCanonicalMessageSpend({ legacyTenant: null, allTenantsFromMs: CUTOVER });
  assert.equal(await installConfiguredKnowledgeBudgetOwner(moneyDb, ENV), true);
});

test('the disposable database carries exactly the audited production function body', () => {
  assert.equal(db.sql(`select md5(prosrc) from pg_proc where oid=${CORE};`), PRODUCTION_BODY_MD5);
});

test('authorization comes from the existing durable entitlement authority: active+valid tenants only, refreshed without restart', async () => {
  assert.deepEqual([...installedKnowledgeBudgetOwner()!.businessIds].sort(), [101, 202]);
  for (const b of [101, 202]) { assert.ok(knowledgeRoutingMoneyAuthority(b), `routing ${b}`); assert.ok(knowledgeReferenceMoneyAuthority(b), `reference ${b}`); }
  for (const b of [303, 404, 505]) { assert.equal(knowledgeRoutingMoneyAuthority(b), undefined, `routing ${b}`); assert.equal(knowledgeReferenceMoneyAuthority(b), undefined); }
  // Newly authorized tenant: one database row, then the periodic refresh (same process, no restart, no env edit).
  db.sql(`insert into ai_money.entitlements values('${ACCOUNT}',303,'period-one','synthetic-sub-303','r1','OFFLINE_ONLY','active',now()-interval '1 minute',now()+interval '10 days',null,null,15000000000);`);
  assert.equal(knowledgeRoutingMoneyAuthority(303), undefined, 'not yet: selection snapshot is the last refresh');
  assert.equal(await refreshConfiguredKnowledgeBudgetOwner(moneyDb, ENV), true);
  assert.ok(knowledgeRoutingMoneyAuthority(303), 'newly authorized after refresh');
  // Revocation and suspension: removed at the next refresh.
  db.sql(`update ai_money.entitlements set status='revoked' where business_id=202; update ai_money.entitlements set status='suspended' where business_id=303;`);
  await refreshConfiguredKnowledgeBudgetOwner(moneyDb, ENV);
  assert.deepEqual([...installedKnowledgeBudgetOwner()!.businessIds], [101]);
  assert.equal(knowledgeRoutingMoneyAuthority(202), undefined); assert.equal(knowledgeReferenceMoneyAuthority(303), undefined);
  // A failed refresh removes ALL selection authority (fail closed), never keeps a stale set.
  const broken: AiMoneyDatabase = { rpc: () => Promise.resolve({ data: null, error: new Error('down') }) as any };
  await assert.rejects(refreshConfiguredKnowledgeBudgetOwner(broken, ENV));
  assert.equal(installedKnowledgeBudgetOwner(), undefined); assert.equal(knowledgeRoutingMoneyAuthority(101), undefined);
});

test('stale selection cannot spend: revoked, suspended, expired or never-entitled tenants are refused atomically at reserve', async () => {
  const key = (b: number) => inboundMessageSpendKey({ businessId: b, channel: 'telegram', account: 'bot', eventId: 'e-stale' });
  db.sql(`update ai_money.entitlements set status='revoked' where business_id=202;`); // owner snapshot still lists 202 (stale)
  assert.ok(knowledgeReferenceMoneyAuthority(202), 'stale in-process snapshot');
  const owner = knowledgeReferenceMoneyAuthority(202)!;
  assert.equal(await owner.reserve(solQuote(202, key(202), 'extraction') as any, new AbortController().signal), null, 'database refuses: no hold');
  for (const b of [303, 404, 505]) assert.equal(await rpc('reserve', { quote: solQuote(b, key(b), 'extraction') }), null, `tenant ${b}`);
  assert.equal(rows(202) + rows(303) + rows(404) + rows(505), 0, 'no reservation row, so nothing was dispatchable');
});

test('one canonical bucket per message: routing + Reference + legacy share the key, cap and stage uniqueness; isolation across tenants and channels', async () => {
  const acceptedAt = CUTOVER + 1000;
  const spend = { channel: 'telegram', account: 'bot', eventId: 'same-event-id', acceptedAt };
  const k101 = knowledgeMessageRequestKey({ businessId: 101, spend, baselineKey: sha('baseline') });
  const k202 = knowledgeMessageRequestKey({ businessId: 202, spend, baselineKey: sha('baseline') });
  const k101wa = knowledgeMessageRequestKey({ businessId: 101, spend: { ...spend, channel: 'whatsapp' }, baselineKey: sha('baseline') });
  assert.equal(k101, inboundMessageSpendKey({ businessId: 101, channel: 'telegram', account: 'bot', eventId: 'same-event-id' }));
  assert.equal(new Set([k101, k202, k101wa]).size, 3, 'identical provider event ids never collide across tenants or channels');
  const task = { id: 'task-1', eventId: 'same-event-id', acceptedAt, scope: { businessId: 101, channel: 'telegram' as const, providerAccount: 'bot', conversationId: 'c' } };
  assert.equal(referenceMoneyKeys(task as any, 'extraction').requestKey, k101, 'Reference uses the same bucket');
  // Routing reservation through the real accounted classifier money path (transport never reached: settle requires a receipt; we stop at reserve).
  const auth = knowledgeRoutingMoneyAuthority(101)!;
  const routingRow = await auth.transition('reserve', { quote: { ownerId: auth.id, approvalReference: auth.approvalReference, ratesVersion: KNOWLEDGE_SOL_RATES.version,
    model: 'gpt-6.1-sol', stage: 'routing', businessId: 101, requestKey: k101, requestSha256: sha('routing-wire'), reservationKey: routingReservationKey(101, k101),
    turnId: 'routing:' + k101.slice(0, 32), inputTokenProxy: 6000, outputTokenLimit: 2048, maximumNanoUsd: 6000 * 2500 + 2048 * 10000,
    maximumRequestNanoUsd: auth.maximumRequestNanoUsd, maximumTurnNanoUsd: auth.maximumTurnNanoUsd, providerProjectId: PROJECT } }) as any;
  assert.ok(routingRow?.id, 'routing reserved in the message bucket');
  const ext = await rpc('reserve', { quote: solQuote(101, k101, 'extraction') });
  assert.ok(ext?.id, 'Reference/legacy extraction in the same bucket');
  assert.equal(await rpc('reserve', { quote: solQuote(101, k101, 'extraction') }), null, 'second extraction for the same message refused (no duplicate paid stage)');
  // The shared per-message (turn) ceiling: routing + extraction + verification above the 900M turn cap is denied before any hold.
  const big = await rpc('reserve', { quote: solQuote(101, k101, 'verification', 120000) });
  assert.deepEqual(big, { denied: 'budget_exhausted' }, 'verification above the remaining per-message cap is denied');
  const bucket = JSON.parse(db.sql(`select jsonb_build_array(known_nano_usd,held_nano_usd) from ai_money.counters where bucket=jsonb_build_array('turn',101,'${k101}');`));
  assert.equal(bucket[1], (6000 * 2500 + 2048 * 10000) + (22363 * 2500 + 8192 * 10000), 'one turn bucket holds routing + extraction');
  // Tenant 202 with the same provider event id: an independent bucket, unaffected.
  assert.ok((await rpc('reserve', { quote: solQuote(202, k202, 'extraction') }))?.id);
  assert.equal(rows(202), 1);
});

test('concurrent reservations for one message and one tenant cannot exceed the database caps', async () => {
  seed({ turnNanoUsd: 300000000, tenantNanoUsd: 500000000 });
  await installConfiguredKnowledgeBudgetOwner(moneyDb, ENV);
  const k = inboundMessageSpendKey({ businessId: 101, channel: 'instagram', account: 'page', eventId: 'race' });
  // 12 concurrent attempts of the same stage for the same message: exactly one hold.
  const same = await Promise.all(Array.from({ length: 12 }, () => rpc('reserve', { quote: solQuote(101, k, 'extraction') }).catch(e => ({ error: String(e) }))));
  assert.equal(same.filter(r => r && typeof r.id === 'string').length, 1, JSON.stringify(same));
  // 12 concurrent messages: tenant cap 500M admits at most floor(500M / 137.4M) = 3 holds.
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => rpc('reserve', { quote: solQuote(101,
    inboundMessageSpendKey({ businessId: 101, channel: 'instagram', account: 'page', eventId: 'race-' + i }), 'extraction') }).catch(e => ({ error: String(e) }))));
  const okCount = many.filter(r => r && typeof r.id === 'string').length;
  assert.ok(held(101) <= 500000000, `tenant held ${held(101)} ≤ cap`);
  assert.equal(okCount, 2, 'one hold already counted from the same-message race + 2 more ≤ 500M (3 × 137.4M = 412M; a 4th would exceed)');
});

test('unknown outcome exposure is retained after tenant deactivation; no release, no second bucket', async () => {
  const k = inboundMessageSpendKey({ businessId: 101, channel: 'messenger', account: 'page', eventId: 'unknown-1' });
  const q = solQuote(101, k, 'extraction'), r = await rpc('reserve', { quote: q });
  await rpc('unknown', { id: r.id, quote: q });
  db.sql(`update ai_money.entitlements set status='revoked' where business_id=101;`);
  await refreshConfiguredKnowledgeBudgetOwner(moneyDb, ENV);
  assert.equal(knowledgeReferenceMoneyAuthority(101), undefined, 'deactivated: no new selection');
  assert.equal(await rpc('reserve', { quote: solQuote(101, k, 'verification') }), null, 'in-flight message cannot start new paid work');
  assert.equal(held(101), q.maximumNanoUsd, 'unknown exposure stays held');
  assert.equal(db.sql(`select state from ai_money.reservations where id='${r.id}';`), 'unknown');
});

test('global deactivation mid-flight + restart + recovery on the legacy engine: same bucket, the repeated stage is refused (no second paid dispatch)', async () => {
  const { brainV2ProductionWiring } = await import('./brain-v2-production-wiring');
  const deps = { createClient: () => { throw new Error('no client'); }, trialEnforced: () => false, routingAuthority: () => undefined, referenceOwner: () => undefined } as any;
  const base = { OPENAI_API_KEY: 'sk-test', ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE: 'sol-routing-v1', ODINLINK_CANONICAL_SPEND_ALL_TENANTS_FROM: '2026-11-01T00:00:00Z' };
  const t = { id: 'task-9', eventId: 'tg-9', acceptedAt: CUTOVER + 60_000, scope: { businessId: 202, channel: 'telegram' as const, providerAccount: 'bot', conversationId: 'c' } };
  // Boot A: ACTIVE. The Reference answer stage reserved (provider outcome then unknown: process dies).
  configureCanonicalMessageSpend(brainV2ProductionWiring({ ...base, ODINLINK_SEMANTIC_ROUTING_MODE: 'active', ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active',
    ODINLINK_BRAIN_V2_TENANT_AUTHORITY: 'ai-money-entitlements' }, deps).canonicalSpend);
  const refKey = referenceMoneyKeys(t as any, 'extraction').requestKey;
  const r = await rpc('reserve', { quote: solQuote(202, refKey, 'extraction') }); assert.ok(r?.id);
  // Boot B: global OFF (rollback of flags) + restart. Recovery runs the existing durable engine for the same task.
  configureCanonicalMessageSpend(brainV2ProductionWiring({ ...base, ODINLINK_SEMANTIC_ROUTING_MODE: 'off' }, deps).canonicalSpend);
  const legacyKey = knowledgeMessageRequestKey({ businessId: 202, spend: { channel: 'telegram', account: 'bot', eventId: 'tg-9', acceptedAt: t.acceptedAt },
    baselineKey: sha(JSON.stringify(['native-durable-knowledge', 202, 'turn']) ) });
  assert.equal(legacyKey, refKey, 'same canonical bucket after deactivation and restart');
  assert.equal(await rpc('reserve', { quote: solQuote(202, legacyKey, 'extraction') }), null, 'stage uniqueness: no second extraction for the message');
  assert.equal(rows(202), 1);
});

for (const channel of ['whatsapp', 'instagram', 'messenger'] as const) {
  test(`Meta canary ${channel}: real durable money permits, shared key, refusal and unknown retention`, async () => {
    const account = '10001';
    const acceptedAt = Date.now() - 1000;
    const businessId = 101;
    const eventKey = (eventId: string, owner = businessId, providerAccount = account) =>
      inboundMessageSpendKey({ businessId: owner, channel, account: providerAccount, eventId });
    const run = <T>(requestKey: string, work: () => Promise<T>, current = async () => true) =>
      withMetaOwnerCanarySpend({ businessId, requestKey, current }, work);
    let sends = 0;
    let fault: 'timeout' | 'settlement' | undefined;
    let active = true;
    const authority = knowledgeRoutingMoneyAuthority(businessId)!;
    const classifier = createAccountedRoutingClassifier({
      authority: () => active ? {
        ...authority,
        transition: (command, payload, signal) => command === 'settle' && fault === 'settlement'
          ? Promise.reject(new Error('offline_settlement_failed')) : authority.transition(command, payload, signal),
      } : undefined,
      transport: async (_body, _signal, project) => {
        assert.equal(project, PROJECT);
        const row = db.sql("select count(*) from ai_money.reservations where state='held' and stage='routing'");
        assert.equal(row, '1', 'the real committed hold precedes dispatch');
        sends++;
        if (fault === 'timeout') throw new DOMException('offline provider timeout', 'TimeoutError');
        return { status: 200, json: { id: 'resp_route_' + sends, status: 'completed',
          usage: {input_tokens: 10, output_tokens: 10}, output: [{content:[{type:'output_text',text:'{}'}]}] } };
      },
    });
    const signal = new AbortController().signal;
    const route = (requestKey: string, ownerBusiness = businessId) => classifier.classify(
      { message: 'Hello' } as any, { businessId: ownerBusiness, requestKey, turnId: 'routing:offline' }, signal,
    );
    const ok = eventKey('ok');
    await run(ok, () => route(ok));
    assert.equal(sends, 1);
    await assert.rejects(run(ok, () => route(ok)), /routing_money_denied/);
    assert.equal(sends, 1, 'settled stage cannot dispatch twice');

    active = false;
    await assert.rejects(run(eventKey('no-owner'), () => route(eventKey('no-owner'))), /routing_money_owner_missing/);
    active = true;
    await assert.rejects(run(eventKey('scope'), () => route(eventKey('scope', 202), 202)), /meta_canary_spend_authority/);
    await assert.rejects(run(eventKey('scope'), () => route(eventKey('scope', 101, '44444'))), /meta_canary_spend_authority/);
    await assert.rejects(run(eventKey('scope'), () => route(sha('syntactically valid but unrelated'))), /meta_canary_spend_authority/);
    assert.equal(sends, 1);
    assert.equal(rows(businessId), 1);

    for (const bad of ['timeout', 'settlement'] as const) {
      fault = bad;
      const key = eventKey(bad);
      await run(key, async () => {
        await assert.rejects(route(key));
        await assert.rejects(route(key), /meta_canary_spend_authority/, 'no retry or second stage within the failed scope');
        await assert.rejects(generateWithOpenAi({ messages: [{ role: 'user', content: 'hello' }] }), /owner_canary_unmanaged_ai/);
      });
      assert.equal(db.sql(`select state from ai_money.reservations where request_key='${key}'`), 'unknown');
      await assert.rejects(run(key, () => route(key)), /routing_money_denied/, 'unknown keeps its durable stage key');
    }
    fault = undefined;
    const revoked = eventKey('changed-after-hold');
    await assert.rejects(run(revoked, () => route(revoked), async () => false), /meta_canary_binding_changed/);
    assert.equal(sends, 3);
    assert.equal(db.sql(`select state from ai_money.reservations where request_key='${revoked}'`), 'unknown');

    // Durable Reference uses the same canonical bucket as routing and the same
    // real reservation/settlement RPC. Neither retry nor a second engine can
    // reuse the extraction stage once it has been dispatched.
    const task = { id: 'offline-task', turnId: 'offline-turn', eventId: 'ok', acceptedAt,
      scope: { businessId, channel, providerAccount: account, conversationId: 'offline-conversation' } } as KnowledgeTask;
    const provider = moneyBoundProvider({
      task, owner: knowledgeReferenceMoneyAuthority(businessId)!, reserveModelAttempt: async () => {},
      transport: async (_body, _signal, project) => {
        assert.equal(project, PROJECT);
        assert.equal(db.sql(`select count(*) from ai_money.reservations where request_key='${ok}' and state='held'`), '1');
        sends++;
        return { status: 200, json: { id: 'resp_durable_' + sends, status: 'completed',
          usage: {input_tokens: 10, output_tokens: 10}, output: [{content:[{type:'output_text',text:'{}'}]}] } };
      },
    });
    const phase = async (role: 'answer' | 'verifier') => provider({
      role, instructions: 'Offline', input: '{}', schemaName: 'offline', schema: {type:'object'},
      maxOutputTokens: 10, signal, deadlineAt: Date.now() + 10000,
    });
    await run(ok, async () => { await phase('answer'); await phase('verifier'); });
    assert.equal(db.sql(`select string_agg(stage, ',' order by stage) from ai_money.reservations where request_key='${ok}' and state='settled'`),
      'extraction,routing,verification');
    await assert.rejects(run(ok, () => phase('answer')), /reference_money_denied/);
    assert.equal(sends, 5);

    db.sql("update ai_money.entitlements set tenant_nano_usd=1 where business_id=101");
    const denied = eventKey('budget');
    await assert.rejects(run(denied, () => route(denied)), /routing_money_denied/);
    assert.equal(sends, 5);
    assert.equal(db.sql(`select count(*) from ai_money.reservations where request_key='${denied}'`), '0');
  });
}
