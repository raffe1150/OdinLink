// publication-v2-tenant-general-v1 rehearsal on a LOCAL DISPOSABLE PostgreSQL only (helper-owned initdb cluster, TCP disabled, no URL or
// credential accepted). Production shape = the knowledge chain + durable-publication-v2 (the deployed business-3 contract) + the ai_money
// chain up to sol-routing-stage-v1 (md5 0a3fdc69…). Synthetic tenants: 3 (pilot), 101 and 202 (entitled), 303 (not entitled).
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import { KnowledgeRunner, deliverKnowledge, type GuardedKnowledgeTransport } from './knowledge-runner';
import { safeUnavailableKnowledge, type KnowledgeScope, type VerifiedKnowledge } from './knowledge-lifecycle';
import { configureDurablePublicationScope, durablePublicationAdmissible, PRE_MIGRATION_PUBLICATION_V2_TENANT } from './durable-publication-scope';
import { DurableKnowledgeBudget } from './durable-knowledge-budget';

const PKG = 'docs/designs/publication-v2-tenant-general-migration-package/';
const FORWARD = readFileSync(PKG + 'publication-v2-tenant-general-v1.sql', 'utf8');
const ROLLBACK = readFileSync(PKG + 'rollback-publication-v2-tenant-general-v1.sql', 'utf8');
const PREFLIGHT = readFileSync(PKG + 'preflight-readonly.sql', 'utf8');
const MANIFEST = JSON.parse(readFileSync(PKG + 'manifest.json', 'utf8'));
const MONEY_MD5 = '0a3fdc69c18452b1795ac68b80393141';
const INTAKE = `'public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)'::regprocedure`;
const ACCEPT = `'public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)'::regprocedure`;
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const complete: VerifiedKnowledge = { protocol: 'evidence-first-v2', independentlyVerified: true, completeRequiredFacts: true,
  text: 'Parking is in the courtyard.', sources: [{ id: 'doc', revision: 'r1' }] };
const partial: VerifiedKnowledge = { ...complete, protocol: 'evidence-first-partial-v1', completeRequiredFacts: false,
  text: complete.text + ' I can’t confirm whether parking is free.' };

function productionShape() {
  const pg = new DisposableNativeKnowledgeDatabase();
  try {
    pg.sql('insert into public.businesses values (3),(101),(202),(303) on conflict do nothing;');
    pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
    pg.sql(`alter table public.businesses add column if not exists telegram_bot_token text;
      create table if not exists public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,reconnect_required boolean,token_expires_at timestamptz);`);
    for (const f of ['supabase/migrations/20261029070636_durable_ai_monetary_owner.sql', 'supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql',
      'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql', 'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql',
      'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql']) pg.sql(readFileSync(f, 'utf8'));
    return pg;
  } catch (e) { pg.close(); throw e; }
}
const state = (pg: DisposableNativeKnowledgeDatabase) => JSON.parse(pg.sql(PREFLIGHT));
const fingerprint = (pg: DisposableNativeKnowledgeDatabase) => pg.sql(`select string_agg(md5(prosrc)||'/'||prosecdef||'/'||coalesce(proconfig::text,'')||'/'||pg_get_userbyid(proowner)||'/'||coalesce(proacl::text,''),';' order by oid) from pg_proc where oid in (${INTAKE},${ACCEPT});`);
const rows = (pg: DisposableNativeKnowledgeDatabase) => pg.sql(`select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_inbox t;`) + pg.sql(`select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_tasks t;`);

function world(pg: DisposableNativeKnowledgeDatabase) {
  const key = (s: KnowledgeScope) => 'canonical-' + s.conversationId;
  const repo = new SupabaseOrderedKnowledgeRepository(pg.db, async s => key(s), async () => true);
  let serial = 0;
  const conversation = (businessId: number, channel: KnowledgeScope['channel'] = 'telegram'): KnowledgeScope => {
    const scope = { businessId, channel, providerAccount: '123456', conversationId: randomUUID() };
    pg.sql(`insert into public.odin_conversations(id,business_id,conversation_key) values('${scope.conversationId}',${businessId},'${key(scope)}');`);
    return scope;
  };
  const newOrder = (scope: KnowledgeScope) => ({ atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: scope.channel === 'telegram' ? ++serial : null });
  async function admit(scope: KnowledgeScope, max?: 4 | 5, language = 'en') {
    const order = newOrder(scope), event = randomUUID(), owner = randomUUID();
    const begin = await repo.intake(scope, event, order, 'begin', owner, 'Where is parking?', undefined, 75_000, max);
    assert.equal(begin.state, 'ROUTING');
    await repo.intake(scope, event, order, 'prepare', owner, '', { question: 'Where is parking?', language, history: [] });
    const finish = await repo.intake(scope, event, order, 'reconcile', owner);
    assert.equal(finish.state, 'ATTACHED');
    return { scope, order, event, owner, task: finish.result.acceptance!.task! };
  }
  let sends = 0;
  const transport: GuardedKnowledgeTransport = { authorize: async () => true, eligible: async () => true,
    resolve: async task => ({ recipient: 'synthetic', channel: task.scope.channel, providerAccount: task.scope.providerAccount }),
    send: async () => { sends++; return { kind: 'API_ACCEPTED', providerMessageId: 'synthetic-id' }; } };
  return { repo, conversation, admit, transport, sends: () => sends };
}
const ENTITLED = new Set([3, 101, 202]);
afterEach(() => configureDurablePublicationScope());

test('package integrity: manifest hashes, no data statements, sol-routing untouched, exact function/constraint identities', () => {
  for (const [file, hash] of Object.entries(MANIFEST.files)) assert.equal(sha(readFileSync(PKG + file)), hash, file);
  for (const sql of [FORWARD, ROLLBACK]) {
    const code = sql.replace(/--.*$/gmu, '');
    assert.doesNotMatch(code, /\b(insert\s+into|update\s+public|delete\s+from|truncate|grant|revoke|drop\s+table|drop\s+function|alter\s+function|security\s+definer)\b/iu);
    assert.doesNotMatch(code, /ai_money\.(transition|operators|entitlements|reservations)[^(]*\s*(set|values)/iu, 'no money writes');
    assert.doesNotMatch(code, /create\s+(or\s+replace\s+)?function\s+ai_money/iu, 'sol-routing-stage-v1 body never replaced');
  }
  assert.doesNotMatch(PREFLIGHT.replace(/--.*$/gmu, ''), /\b(insert|update|delete|alter|create|drop|grant|revoke|truncate)\b/iu, 'preflight is read-only');
  assert.match(PREFLIGHT, /begin transaction read only;/u);
});

test('preconditions refuse a wrong ACL, a wrong body, a wrong constraint, and re-application; the database is left unchanged', () => {
  const pg = productionShape();
  try {
    assert.equal(state(pg).state, 'ready_for_forward');
    const before = fingerprint(pg), constraints = pg.sql(`select string_agg(conname||pg_get_constraintdef(oid),';' order by conname) from pg_constraint where conname in ('odin_inbox_check','odin_tasks_check');`);
    pg.sql(`grant execute on function ${INTAKE.replace(/'|::regprocedure/gu, '')} to authenticated;`);
    assert.throws(() => pg.sql(FORWARD), /publication_v2_tenant_general_fingerprint_or_acl/u);
    pg.sql(`revoke execute on function ${INTAKE.replace(/'|::regprocedure/gu, '')} from authenticated;`);
    pg.sql(`alter table public.odin_tasks drop constraint odin_tasks_check, add constraint odin_tasks_check check (not knowledge_publication_v2 or business_id=3);`);
    assert.throws(() => pg.sql(FORWARD), /publication_v2_tenant_general_unexpected_constraint/u);
    pg.sql(`alter table public.odin_tasks drop constraint odin_tasks_check, add constraint odin_tasks_check check (not knowledge_publication_v2 or (business_id=3 and knowledge_turn_id is not null and knowledge_max_models in (4,5)));`);
    assert.equal(fingerprint(pg), before);
    assert.equal(pg.sql(`select string_agg(conname||pg_get_constraintdef(oid),';' order by conname) from pg_constraint where conname in ('odin_inbox_check','odin_tasks_check');`), constraints);
    assert.throws(() => pg.sql(ROLLBACK), /rollback_fingerprint_or_acl/u, 'rollback refuses the pre-migration state');
    pg.sql(FORWARD);
    assert.throws(() => pg.sql(FORWARD), /fingerprint_or_acl/u, 'second application refused');
    assert.equal(state(pg).state, 'tenant_general_installed');
  } finally { pg.close(); }
});

test('forward preserves every row, owner, grants, invoker, search_path and the money body; pilot behaviour unchanged; non-pilot publication v2 works end to end', async () => {
  const pg = productionShape();
  try {
    const w = world(pg);
    // Pre-migration history: pilot publication v2 + a non-pilot legacy task, and the pre-migration application rule.
    assert.equal(durablePublicationAdmissible(PRE_MIGRATION_PUBLICATION_V2_TENANT), true); assert.equal(durablePublicationAdmissible(101), false);
    const pilot = await w.admit(w.conversation(3), 5);
    const legacy = await w.admit(w.conversation(101));
    assert.equal(pilot.task.publicationV2, true); assert.equal(legacy.task.publicationV2, undefined);
    await assert.rejects(w.repo.intake(w.conversation(101), randomUUID(), { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: 999 }, 'begin', randomUUID(), '', undefined, 75_000, 5), /publication_scope/u);
    const acl = fingerprint(pg).split(';').map((x: string) => x.split('/').slice(1).join('/'));
    const history = rows(pg);
    assert.equal(pg.sql(`select md5(prosrc) from pg_proc where oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure;`), MONEY_MD5);
    pg.sql(FORWARD);
    assert.equal(rows(pg), history, 'every row byte-identical');
    assert.deepEqual(fingerprint(pg).split(';').map((x: string) => x.split('/').slice(1).join('/')), acl, 'invoker, search_path, owner, ACL identical');
    assert.deepEqual(fingerprint(pg).split(';').map((x: string) => x.split('/')[0]).sort(), [MANIFEST.functions.accept.after.md5, MANIFEST.functions.intake.after.md5].sort());
    assert.equal(pg.sql(`select md5(prosrc) from pg_proc where oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure;`), MONEY_MD5, 'sol-routing-stage-v1 unchanged');
    // The database no longer decides WHO; the application scope does (pre-migration rule until attested).
    assert.equal(durablePublicationAdmissible(101), false, 'not attested yet: unchanged application rule');
    configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: b => ENTITLED.has(b) });
    assert.deepEqual([3, 101, 202, 303].map(durablePublicationAdmissible), [true, true, true, false]);
    await assert.rejects(w.repo.intake(w.conversation(303), randomUUID(), { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: 1000 }, 'begin', randomUUID(), '', undefined, 75_000, 5),
      /publication_scope/u, 'unauthorized tenant refused before the database');
    // Pilot: identical behaviour (safe-unavailable on denial; duplicate intake keeps the stored attempts).
    const p3 = await w.admit(w.conversation(3), 4, 'fa');
    const d3 = (await new KnowledgeRunner(w.repo, async () => { throw new Error('synthetic provider denial'); }, 'worker').run(p3.scope, p3.task.id))!;
    assert.equal(d3.text, safeUnavailableKnowledge('fa').text);
    // Non-pilot tenants 101 and 202 on all four channels: publication v2, 5 attempts, partial publication, safe-unavailable, delivery.
    for (const [i, b] of [101, 202, 101, 202].entries()) {
      const channel = (['telegram', 'whatsapp', 'instagram', 'messenger'] as const)[i];
      const f = await w.admit(w.conversation(b, channel), 5, ['sv', 'ar', 'de', 'es'][i]);
      assert.deepEqual([f.task.publicationV2, f.task.maxModelAttempts], [true, 5], `${b} ${channel}`);
      const budget = new DurableKnowledgeBudget(f.task, new AbortController().signal, async () => {});
      assert.deepEqual([budget.publicationV2, budget.maxAttempts, budget.stageTiming !== undefined], [true, 5, true], 'durable contract from the persisted row');
      const d = (await new KnowledgeRunner(w.repo, async (_t, context) => {
        for (let a = 0; a < 5; a++) await context.reserveModelAttempt();
        await assert.rejects(context.reserveModelAttempt(), /attempt_not_reserved/u, 'database model-attempt ceiling 5');
        return partial;
      }, 'worker').run(f.scope, f.task.id))!;
      assert.equal(d.text, partial.text, 'partial publication (publication-v2 only)');
      assert.deepEqual(await deliverKnowledge(w.repo, w.transport, f.scope, f.task.id, d.id, 'sender'), { outcome: { kind: 'API_ACCEPTED', providerMessageId: 'synthetic-id' }, settled: true });
      assert.equal(await deliverKnowledge(w.repo, w.transport, f.scope, f.task.id, d.id, 'sender'), null, 'no duplicate send');
      const dup = await w.repo.intake(f.scope, f.event, f.order, 'begin', randomUUID(), '', undefined, 75_000, 5);
      assert.equal(dup.result.acceptance!.inserted, false, 'duplicate event: no second task');
    }
    // Worker recovery for a non-pilot publication-v2 task: final-only (no second paid attempt), fixed safe-unavailable reply.
    const r = await w.admit(w.conversation(202), 4, 'sv');
    const c = (await w.repo.claim(r.scope, r.task.id, 'crashed', 15_000))!;
    assert.ok(await w.repo.reserveModelAttempt(r.scope, { taskId: c.id, owner: 'crashed', fence: c.fence }), 'a paid attempt was reserved, then the worker died');
    pg.sql(`update odin_tasks set knowledge_lease_until=clock_timestamp()-interval '1 second', knowledge_available_at=clock_timestamp() where id='${r.task.id}';`);
    let executed = 0;
    const rd = (await new KnowledgeRunner(w.repo, async () => { executed++; return complete; }, 'next').run(r.scope, r.task.id))!;
    assert.equal(executed, 0, 'final-only recovery: the executor is never re-entered');
    assert.equal(rd.text, safeUnavailableKnowledge('sv').text);
    assert.equal(w.sends(), 4);
    // Rollback now refuses (non-pilot publication history) and changes nothing; the flag rollback restores the admission rule.
    const snap = rows(pg) + fingerprint(pg);
    assert.equal(state(pg).sqlRollbackSafe, false);
    assert.throws(() => pg.sql(ROLLBACK), /rollback_unsafe_non_pilot_history/u);
    assert.equal(rows(pg) + fingerprint(pg), snap, 'refused rollback is a no-op');
    configureDurablePublicationScope({ attestation: undefined, entitled: b => ENTITLED.has(b) });
    assert.deepEqual([3, 101, 202].map(durablePublicationAdmissible), [true, false, false], 'flag rollback: new non-pilot admission stops');
    const existing = (await w.repo.get(r.scope, r.task.id))!;
    assert.equal(new DurableKnowledgeBudget(existing, new AbortController().signal, async () => {}).publicationV2, true, 'existing rows keep their contract');
  } finally { pg.close(); }
});

test('safe SQL rollback before any non-pilot use restores the exact pre-migration contract and preserves rows', async () => {
  const pg = productionShape();
  try {
    const w = world(pg);
    const pilot = await w.admit(w.conversation(3), 5);
    const beforeFp = fingerprint(pg), beforeRows = rows(pg);
    pg.sql(FORWARD);
    assert.equal(state(pg).sqlRollbackSafe, true);
    pg.sql(ROLLBACK);
    assert.equal(fingerprint(pg), beforeFp, 'bodies, ACL, owner, config restored exactly');
    assert.equal(rows(pg), beforeRows);
    assert.equal(state(pg).state, 'ready_for_forward');
    configureDurablePublicationScope({ attestation: 'tenant-general-v1', entitled: () => true });   // mis-set attestation after rollback
    await assert.rejects(w.repo.intake(w.conversation(101), randomUUID(), { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: 77 }, 'begin', randomUUID(), '', undefined, 75_000, 5),
      /publication_scope|invalid_ordered_acceptance|knowledge/u, 'the restored database refuses non-pilot publication v2 (fail closed)');
    assert.equal((await w.repo.get(pilot.scope, pilot.task.id))!.publicationV2, true);
    pg.sql(FORWARD); assert.equal(state(pg).state, 'tenant_general_installed', 'forward again after a rollback');
  } finally { pg.close(); }
});
