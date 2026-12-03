// Configured semantic carriage migration rehearsal on a LOCAL DISPOSABLE PostgreSQL only (helper-owned initdb cluster, TCP disabled).
// Production shape: the deployed knowledge chain + durable-publication-v2 + the ai_money chain up to sol-routing-stage-v1 +
// publication-v2-tenant-general-v1. In that shape the three pinned functions reproduce the independently verified PRODUCTION definition
// and body fingerprints exactly; the first test asserts this, so a fixture drift can never pass as a production-matched rehearsal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DisposableNativeKnowledgeDatabase } from '../../tests/helpers/disposable-native-knowledge-db';
import { SupabaseOrderedKnowledgeRepository } from './supabase-ordered-knowledge-repository';
import type { KnowledgeInput, KnowledgeScope } from './knowledge-lifecycle';

const dir = 'docs/designs/configured-semantic-carriage-package';
const FORWARD = readFileSync(dir + '/forward.sql', 'utf8');
const ROLLBACK = readFileSync(dir + '/rollback.sql', 'utf8');
const EXPORT = readFileSync(dir + '/export-readonly.sql', 'utf8');
const OLD_A = `(p_input-array['question','language','history'])<>'{}'::jsonb`;
const NEW_A = `(p_input-array['question','language','history','semantic'])<>'{}'::jsonb or (p_input ? 'semantic' and (jsonb_typeof(p_input->'semantic') is distinct from 'object' or octet_length((p_input->'semantic')::text)>2048 or (p_input->'semantic'->>'v') is distinct from '1'))`;
const INTAKE = `public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)`;
const ACCEPT = `public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)`;
const LEGACY = `public.odin_accept_knowledge_turn_v1(bigint,uuid,text,text,text,jsonb,integer,integer,integer)`;
/** Independently verified production fingerprints (definition = md5(pg_get_functiondef), body = md5(prosrc)). */
const PROD = {
  [INTAKE]: { defBefore: '52ff2660e2fb09a1e39e097472150ff7', bodyBefore: '7feed52592bd96403321cb9e4917a08c',
    defAfter: 'a99357ded4194a2475ecb5adea783084', bodyAfter: 'f8b5d9f4bf88dd008ff2601d2b723a4e' },
  [ACCEPT]: { defBefore: '0679a18d9e5d2f7d9c44789e3b5715d1', bodyBefore: 'a11237305a351eb4218910b2258f0656',
    defAfter: '055e7052e718004696687aac49b7bbb7', bodyAfter: 'fe6a1b28c0c8c73882d986fc7a8a29c9' },
  [LEGACY]: { defBefore: '6267fc4f56bb9e1c949235087b0d60bd', bodyBefore: '83a3d778608f8ca5a8547160e3af6ecf',
    defAfter: '6267fc4f56bb9e1c949235087b0d60bd', bodyAfter: '83a3d778608f8ca5a8547160e3af6ecf' },
} as const;
const semantic = { v: 1 as const, serviceId: '5a879086-2628-4294-85a3-d91a9d978da3', anchor: 'Reklam', anchorSource: 'question' as const,
  attributes: ['price' as const], otherNeeds: false, catalogRevision: 'a'.repeat(64), seal: 'b'.repeat(64) };
const question = 'Could you tell me the price of your Reklam service?';
const plain: KnowledgeInput = { question, language: 'en', history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello!' }] };

function productionShape() {
  const pg = new DisposableNativeKnowledgeDatabase();
  try {
    pg.sql('insert into public.businesses values (3),(101),(202),(303) on conflict do nothing;');
    pg.sql(readFileSync('docs/designs/durable-knowledge-publication-migration-package/durable-publication-v2.sql', 'utf8'));
    pg.sql(`alter table public.businesses add column if not exists telegram_bot_token text;
      create table if not exists public.channel_connections(business_id bigint,provider text,provider_account_id text,status text,reconnect_required boolean,token_expires_at timestamptz);`);
    for (const f of ['supabase/migrations/20261029070636_durable_ai_monetary_owner.sql', 'supabase/migrations/20261029082649_controlled_knowledge_trial_safeguards.sql',
      'supabase/migrations/20261112123601_knowledge_re_extraction_stage.sql', 'docs/designs/tierb-natural-ai-money-migration-package/tierb-natural-stages-v1.sql',
      'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql',
      'docs/designs/publication-v2-tenant-general-migration-package/publication-v2-tenant-general-v1.sql']) pg.sql(readFileSync(f, 'utf8'));
    return pg;
  } catch (e) { pg.close(); throw e; }
}
type Fn = { role: string; signature: string; present: boolean; defMd5: string; bodyMd5: string; originalOccurrences: number;
  extendedOccurrences: number; metadataOk: boolean; matchesBefore: boolean; matchesAfter: boolean };
const exportState = (pg: DisposableNativeKnowledgeDatabase) =>
  JSON.parse(pg.sql(EXPORT)) as { verdict: string; serverVersion: string; functions: Fn[]; extraMatchingFunctions: string[] };
const fingerprints = (pg: DisposableNativeKnowledgeDatabase) => pg.sql(`set search_path = pg_catalog, public;
  select string_agg(md5(pg_get_functiondef(p.oid))||'/'||md5(p.prosrc)||'/'||pg_get_userbyid(p.proowner)||'/'||coalesce(p.proacl::text,'')||'/'||coalesce(p.proconfig::text,''),';' order by p.oid)
  from pg_proc p where p.oid in ('${INTAKE}'::regprocedure, '${ACCEPT}'::regprocedure, '${LEGACY}'::regprocedure);`);
const rows = (pg: DisposableNativeKnowledgeDatabase) => pg.sql(`select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_inbox t;`) +
  pg.sql(`select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_tasks t;`);
/** Apply a mutation to one live function by exact fragment replacement (to simulate drift), keeping CREATE OR REPLACE semantics. */
const mutate = (pg: DisposableNativeKnowledgeDatabase, sig: string, from: string, to: string) => pg.sql(`set search_path = pg_catalog, public;
  do $m$ declare d text := pg_get_functiondef('${sig}'::regprocedure); begin
  if strpos(d, $f$${from}$f$) = 0 then raise exception 'mutation_fragment_missing'; end if;
  execute replace(d, $f$${from}$f$, $f$${to}$f$); end $m$;`);
const throwsWith = (fn: () => unknown, code: string) => assert.throws(fn, new RegExp(code, 'u'));

function repository(pg: DisposableNativeKnowledgeDatabase) {
  const key = (s: KnowledgeScope) => 'canonical-' + s.conversationId;
  const repo = new SupabaseOrderedKnowledgeRepository(pg.db, async s => key(s), async () => true);
  let serial = 0;
  const conversation = (): KnowledgeScope => {
    const scope = { businessId: 3, channel: 'telegram' as const, providerAccount: '123456', conversationId: randomUUID() };
    pg.sql(`insert into public.odin_conversations(id,business_id,conversation_key) values('${scope.conversationId}',3,'${key(scope)}');`);
    return scope;
  };
  async function intake(input: KnowledgeInput) {
    const scope = conversation(), event = randomUUID(), owner = randomUUID();
    const order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: ++serial };
    const begin = await repo.intake(scope, event, order, 'begin', owner, input.question, undefined, 75_000, 4);
    assert.equal(begin.state, 'ROUTING');
    await repo.intake(scope, event, order, 'prepare', owner, '', input);
    return { scope, finish: await repo.intake(scope, event, order, 'reconcile', owner) };
  }
  const rawPrepare = async (candidate: unknown) => {
    const scope = conversation(), event = randomUUID(), owner = randomUUID();
    const order = { atMs: Math.floor((Date.now() - 3000) / 1000) * 1000, sequence: ++serial };
    await repo.intake(scope, event, order, 'begin', owner, question, undefined, 75_000, 4);
    return pg.db.rpc('odin_native_intake_v1', { p_business: 3, p_conversation: scope.conversationId, p_channel: 'telegram', p_account: '123456',
      p_event: event, p_key: key(scope), p_order: order, p_command: 'prepare', p_owner: owner, p_context: '',
      p_input: { ...plain, semantic: candidate }, p_execution_ms: 75_000 });
  };
  return { repo, intake, rawPrepare };
}

test('fixture reproduces the verified production fingerprints and security metadata exactly (production-matched rehearsal)', t => {
  const pg = productionShape(); t.after(() => pg.close());
  const s = exportState(pg);
  assert.equal(s.verdict, 'READY_FOR_FORWARD', JSON.stringify(s));
  assert.deepEqual(s.extraMatchingFunctions, []);
  for (const f of s.functions) {
    const p = PROD[f.signature as keyof typeof PROD];
    assert.ok(p, f.signature);
    assert.deepEqual([f.defMd5, f.bodyMd5, f.metadataOk, f.originalOccurrences, f.extendedOccurrences],
      [p.defBefore, p.bodyBefore, true, f.role === 'target' ? 1 : 0, 0], f.signature);
  }
  // The exact replacement, applied to this fixture, predicts the verified production post-install fingerprints.
  for (const sql of [FORWARD, ROLLBACK, EXPORT]) { assert.ok(sql.includes(OLD_A)); assert.ok(sql.includes(NEW_A)); }
  for (const sig of [INTAKE, ACCEPT]) {
    const [def, body] = JSON.parse(pg.sql(`set search_path = pg_catalog, public; select jsonb_build_array(
      md5(replace(pg_get_functiondef('${sig}'::regprocedure), $a$${OLD_A}$a$, $a$${NEW_A}$a$)),
      md5(replace((select prosrc from pg_proc where oid = '${sig}'::regprocedure), $a$${OLD_A}$a$, $a$${NEW_A}$a$)));`));
    assert.deepEqual([def, body], [PROD[sig].defAfter, PROD[sig].bodyAfter], sig);
  }
  assert.match(exportState(pg).serverVersion, /^17\./u);
});

test('exact forward, compatibility, payload bounds, active-input rollback refusal and exact restoration', async t => {
  const pg = productionShape(); t.after(() => pg.close());
  const { repo, intake, rawPrepare } = repository(pg);
  const before = fingerprints(pg);
  // Before: the deployed allowlist rejects the field; legacy payloads attach.
  await assert.rejects(intake({ ...plain, semantic }), /knowledge_repository_operation_failed|intake_input/u);
  assert.equal((await intake(plain)).finish.state, 'ATTACHED');

  const rowsBefore = rows(pg);
  pg.sql(FORWARD);
  assert.equal(rows(pg), rowsBefore, 'forward changes no stored row');
  const after = exportState(pg);
  assert.equal(after.verdict, 'INSTALLED', JSON.stringify(after));
  for (const f of after.functions) {
    const p = PROD[f.signature as keyof typeof PROD];
    assert.deepEqual([f.defMd5, f.bodyMd5, f.metadataOk], [p.defAfter, p.bodyAfter, true], f.signature);
  }
  throwsWith(() => pg.sql(FORWARD), 'semantic_carriage_already_installed');
  assert.equal(exportState(pg).verdict, 'INSTALLED');

  // After: legacy unchanged; a valid contract is stored verbatim; the database bounds refuse invalid ones.
  assert.equal((await intake(plain)).finish.state, 'ATTACHED');
  const carried = await intake({ ...plain, semantic });
  assert.equal(carried.finish.state, 'ATTACHED');
  const taskId = carried.finish.result.acceptance!.task!.id;
  assert.deepEqual(JSON.parse(pg.sql(`select payload from public.odin_tasks where id='${taskId}'`)).semantic, semantic);
  assert.deepEqual((await repo.get(carried.scope, taskId))?.input.semantic, semantic);
  assert.equal((await rawPrepare(semantic)).error, null);
  for (const bad of [{ ...semantic, v: 2 }, { ...semantic, seal: 'b'.repeat(64) + 'c'.repeat(2048) }, 'not-an-object', [semantic], null]) {
    const { error } = await rawPrepare(bad);
    assert.match(String((error as any)?.message ?? error), /intake_input/u, JSON.stringify(bad)?.slice(0, 60));
  }

  // Rollback refuses while a non-terminal task or prepared intake carries the field.
  throwsWith(() => pg.sql(ROLLBACK), 'semantic_carriage_rollback_active_inputs');
  pg.sql(`update public.odin_tasks set knowledge_state='FAILED' where payload ? 'semantic'`);
  throwsWith(() => pg.sql(ROLLBACK), 'semantic_carriage_rollback_active_inputs');
  pg.sql(`update public.odin_inbox set knowledge_intake_state='TERMINAL' where knowledge_intake_input ? 'semantic'`);
  assert.equal(exportState(pg).verdict, 'INSTALLED', 'refused rollbacks changed nothing');

  const rowsInstalled = rows(pg);
  pg.sql(ROLLBACK);
  assert.equal(rows(pg), rowsInstalled, 'rollback changes no stored row');
  assert.equal(fingerprints(pg), before, 'exact original definitions, bodies, owner, ACL and search_path restored');
  assert.equal(exportState(pg).verdict, 'READY_FOR_FORWARD');
  throwsWith(() => pg.sql(ROLLBACK), 'semantic_carriage_rollback_inventory_mismatch');
  await assert.rejects(intake({ ...plain, semantic }), /knowledge_repository_operation_failed|intake_input/u);
  assert.equal((await intake(plain)).finish.state, 'ATTACHED');
  // A second complete cycle works from the restored state.
  pg.sql(FORWARD); assert.equal(exportState(pg).verdict, 'INSTALLED');
  pg.sql(ROLLBACK); assert.equal(fingerprints(pg), before);
});

test('forward refuses an unexpected additional matching function (public or another schema) and changes nothing', t => {
  const pg = productionShape(); t.after(() => pg.close());
  const before = fingerprints(pg);
  pg.sql(`create function public.extra_allowlist(p_input jsonb) returns boolean language sql as $f$ select ${OLD_A} $f$;`);
  assert.deepEqual(exportState(pg).extraMatchingFunctions, ['extra_allowlist(jsonb)']);
  assert.equal(exportState(pg).verdict, 'MISMATCH');
  throwsWith(() => pg.sql(FORWARD), 'semantic_carriage_inventory_mismatch');
  pg.sql(`drop function public.extra_allowlist(jsonb); create schema shadow;
    create function shadow.extra_allowlist(p_input jsonb) returns boolean language sql as $f$ select ${OLD_A} $f$;`);
  throwsWith(() => pg.sql(FORWARD), 'semantic_carriage_inventory_mismatch');
  assert.equal(fingerprints(pg), before);
});

test('forward refuses a missing target, a wrong fingerprint and any owner, ACL, privilege or search_path drift; nothing changes', t => {
  const pg = productionShape(); t.after(() => pg.close());
  const before = fingerprints(pg);
  const refuses = (code: string) => { throwsWith(() => pg.sql(FORWARD), code); };
  // Wrong fingerprint (a body drift that keeps exactly one allowlist occurrence).
  mutate(pg, ACCEPT, OLD_A, OLD_A + ' and true');
  assert.equal(exportState(pg).verdict, 'MISMATCH');
  refuses('semantic_carriage_fingerprint');
  mutate(pg, ACCEPT, OLD_A + ' and true', OLD_A);
  assert.equal(fingerprints(pg), before, 'drift reverted');
  // ACL / privilege drift.
  pg.sql(`grant execute on function ${INTAKE} to authenticated;`); refuses('semantic_carriage_security_metadata');
  pg.sql(`revoke execute on function ${INTAKE} from authenticated;`);
  pg.sql(`revoke execute on function ${ACCEPT} from service_role;`); refuses('semantic_carriage_security_metadata');
  pg.sql(`grant execute on function ${ACCEPT} to service_role;`);
  // Owner drift.
  pg.sql(`create role drift_owner; alter function ${INTAKE} owner to drift_owner;`); refuses('semantic_carriage_security_metadata');
  pg.sql(`alter function ${INTAKE} owner to postgres;`);
  // search_path / SECURITY DEFINER drift.
  pg.sql(`alter function ${ACCEPT} set search_path = public;`); refuses('semantic_carriage_security_metadata');
  pg.sql(`alter function ${ACCEPT} set search_path = pg_catalog, public;`);
  pg.sql(`alter function ${INTAKE} security definer;`); refuses('semantic_carriage_security_metadata');
  pg.sql(`alter function ${INTAKE} security invoker;`);
  assert.equal(fingerprints(pg), before, 'every drift reverted exactly');
  assert.equal(exportState(pg).verdict, 'READY_FOR_FORWARD');
  // Missing target.
  pg.sql(`alter function ${ACCEPT} rename to odin_accept_knowledge_turn_v2_moved;`);
  refuses('semantic_carriage_target_missing');
  assert.equal(exportState(pg).verdict, 'MISMATCH');
  pg.sql(`alter function public.odin_accept_knowledge_turn_v2_moved(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer) rename to odin_accept_knowledge_turn_v2;`);
  assert.equal(fingerprints(pg), before);
  // Legacy v1 changed: forward refuses.
  mutate(pg, LEGACY, 'begin', 'begin\n  -- drift');
  refuses('semantic_carriage_legacy_fingerprint');
});

test('occurrence guard: a target with two allowlist occurrences is refused even when its pins match', t => {
  const pg = productionShape(); t.after(() => pg.close());
  mutate(pg, INTAKE, OLD_A, `${OLD_A} or ${OLD_A}`);
  const live = JSON.parse(pg.sql(`set search_path = pg_catalog, public; select jsonb_build_array(md5(pg_get_functiondef('${INTAKE}'::regprocedure)),
    (select md5(prosrc) from pg_proc where oid='${INTAKE}'::regprocedure));`));
  // Pins substituted with the drifted function's own fingerprints, so only the occurrence guard can refuse.
  const sql = FORWARD.replaceAll(PROD[INTAKE].defBefore, live[0]).replaceAll(PROD[INTAKE].bodyBefore, live[1]);
  throwsWith(() => pg.sql(sql), 'semantic_carriage_unexpected_occurrences');
});

test('transactional failure: a post-install mismatch on the second target rolls back the first rewrite (forward and rollback)', t => {
  const pg = productionShape(); t.after(() => pg.close());
  const before = fingerprints(pg);
  // Forward: intake v2 is rewritten first; accept v2 then fails its post-install body check → nothing remains rewritten.
  throwsWith(() => pg.sql(FORWARD.replaceAll(PROD[ACCEPT].bodyAfter, '0'.repeat(32))), 'semantic_carriage_post_install_mismatch');
  assert.equal(fingerprints(pg), before);
  assert.equal(exportState(pg).verdict, 'READY_FOR_FORWARD');
  // Rollback: intake v2 is restored first; accept v2 then fails its restore check → both stay installed.
  pg.sql(FORWARD);
  const installed = fingerprints(pg);
  throwsWith(() => pg.sql(ROLLBACK.replaceAll(PROD[ACCEPT].bodyBefore, '0'.repeat(32))), 'semantic_carriage_rollback_restore_mismatch');
  assert.equal(fingerprints(pg), installed);
  assert.equal(exportState(pg).verdict, 'INSTALLED');
  // Rollback exact-target guards: drifted installed body, extra function carrying the extended expression, missing target.
  mutate(pg, INTAKE, NEW_A, NEW_A + ' and true');
  throwsWith(() => pg.sql(ROLLBACK), 'semantic_carriage_rollback_fingerprint');
  mutate(pg, INTAKE, NEW_A + ' and true', NEW_A);
  assert.equal(fingerprints(pg), installed);
  pg.sql(`create function public.extra_extended(p_input jsonb) returns boolean language sql as $f$ select ${NEW_A} $f$;`);
  throwsWith(() => pg.sql(ROLLBACK), 'semantic_carriage_rollback_inventory_mismatch');
  pg.sql(`drop function public.extra_extended(jsonb);`);
  pg.sql(ROLLBACK);
  assert.equal(fingerprints(pg), before);
});
