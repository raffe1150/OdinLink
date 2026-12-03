-- Rollback of configured-service semantic carriage v1. NOT APPLIED. Requires separate authorization.
--
-- Refusals:
--   - Refuses while any non-terminal durable input still carries `semantic`, because the restored allowlist would reject its recovery.
--   - Exact-target: restores ONLY the two functions the forward migration installed, and only from their exact installed fingerprints and
--     security metadata.
-- Verifies:
--   - both original definition and body fingerprints are restored exactly;
--   - the legacy public.odin_accept_knowledge_turn_v1 is untouched.
-- Fingerprint conventions are as in forward.sql. The whole transaction rolls back on any mismatch.
begin;
set local lock_timeout = '5s';
set local search_path = pg_catalog, public;
do $$
declare
  old_a constant text := $q$(p_input-array['question','language','history'])<>'{}'::jsonb$q$;
  new_a constant text := $q$(p_input-array['question','language','history','semantic'])<>'{}'::jsonb or (p_input ? 'semantic' and (jsonb_typeof(p_input->'semantic') is distinct from 'object' or octet_length((p_input->'semantic')::text)>2048 or (p_input->'semantic'->>'v') is distinct from '1'))$q$;
  acl constant text := '{postgres=X/postgres,service_role=X/postgres}';
  legacy constant text := 'public.odin_accept_knowledge_turn_v1(bigint,uuid,text,text,text,jsonb,integer,integer,integer)';
  legacy_def constant text := '6267fc4f56bb9e1c949235087b0d60bd';
  legacy_body constant text := '83a3d778608f8ca5a8547160e3af6ecf';
  t record; oid_ regprocedure; def text; targets oid[] := '{}';
begin
  -- Active-input refusal (unchanged): drain first (carriage switch off, wait for the task window to expire).
  if exists (select 1 from public.odin_tasks where payload ? 'semantic' and knowledge_state in ('ACCEPTED','RUNNING','VERIFIED'))
     or exists (select 1 from public.odin_inbox where knowledge_intake_input ? 'semantic' and knowledge_intake_state in ('ROUTING','PREPARED'))
  then raise exception 'semantic_carriage_rollback_active_inputs'; end if;

  if to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)') is null
     or to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)') is null
  then raise exception 'semantic_carriage_rollback_target_missing'; end if;
  -- Exact inventory: the extended expression occurs only in the two targets; the original occurs nowhere.
  if (select coalesce(array_agg(p.oid order by p.oid), '{}') from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
      where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, new_a) > 0)
     is distinct from (select array_agg(o order by o) from unnest(array[
       to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)')::oid,
       to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)')::oid]) o)
  then raise exception 'semantic_carriage_rollback_inventory_mismatch'; end if;
  if exists (select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
             where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, old_a) > 0)
  then raise exception 'semantic_carriage_rollback_inventory_mismatch'; end if;

  if (select md5(pg_get_functiondef(p.oid)) <> legacy_def or md5(p.prosrc) <> legacy_body from pg_proc p where p.oid = to_regprocedure(legacy))
     is not false
  then raise exception 'semantic_carriage_legacy_fingerprint'; end if;

  -- Pre-checks for BOTH targets: exact installed fingerprints, one occurrence, metadata, predicted restored definition.
  for t in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
     '52ff2660e2fb09a1e39e097472150ff7', '7feed52592bd96403321cb9e4917a08c', 'a99357ded4194a2475ecb5adea783084', 'f8b5d9f4bf88dd008ff2601d2b723a4e'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
     '0679a18d9e5d2f7d9c44789e3b5715d1', 'a11237305a351eb4218910b2258f0656', '055e7052e718004696687aac49b7bbb7', 'fe6a1b28c0c8c73882d986fc7a8a29c9')
  ) as pins(sig, def_before, body_before, def_after, body_after) loop
    oid_ := to_regprocedure(t.sig);
    if oid_ is null then raise exception 'semantic_carriage_rollback_target_missing %', t.sig; end if;
    if (select pg_get_userbyid(p.proowner) <> 'postgres' or p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, public']
          or coalesce(p.proacl::text,'') <> acl or has_function_privilege('anon', oid_, 'execute')
          or has_function_privilege('authenticated', oid_, 'execute') or not has_function_privilege('service_role', oid_, 'execute')
        from pg_proc p where p.oid = oid_)
    then raise exception 'semantic_carriage_rollback_security_metadata %', t.sig; end if;
    def := pg_get_functiondef(oid_);
    if md5(def) <> t.def_after or (select md5(prosrc) from pg_proc where oid = oid_) <> t.body_after
    then raise exception 'semantic_carriage_rollback_fingerprint % def % body %', t.sig, md5(def), (select md5(prosrc) from pg_proc where oid = oid_); end if;
    if (length(def) - length(replace(def, new_a, ''))) / length(new_a) <> 1
    then raise exception 'semantic_carriage_rollback_unexpected_occurrences %', t.sig; end if;
    if md5(replace(def, new_a, old_a)) <> t.def_before then raise exception 'semantic_carriage_rollback_expected_definition %', t.sig; end if;
    targets := targets || oid_::oid;
  end loop;

  -- Restore, then verify the exact original fingerprints and metadata.
  for t in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
     '52ff2660e2fb09a1e39e097472150ff7', '7feed52592bd96403321cb9e4917a08c'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
     '0679a18d9e5d2f7d9c44789e3b5715d1', 'a11237305a351eb4218910b2258f0656')
  ) as pins(sig, def_before, body_before) loop
    oid_ := to_regprocedure(t.sig);
    execute replace(pg_get_functiondef(oid_), new_a, old_a);
    if md5(pg_get_functiondef(oid_)) <> t.def_before or (select md5(prosrc) from pg_proc where oid = oid_) <> t.body_before
       or (select pg_get_userbyid(p.proowner) <> 'postgres' or p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, public']
             or coalesce(p.proacl::text,'') <> acl or has_function_privilege('anon', oid_, 'execute')
             or has_function_privilege('authenticated', oid_, 'execute') or not has_function_privilege('service_role', oid_, 'execute')
           from pg_proc p where p.oid = oid_)
    then raise exception 'semantic_carriage_rollback_restore_mismatch %', t.sig; end if;
    raise notice 'semantic_carriage_rollback restored % def_md5 % body_md5 %', t.sig, t.def_before, t.body_before;
  end loop;

  if exists (select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
             where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, new_a) > 0)
     or (select coalesce(array_agg(p.oid order by p.oid), '{}') from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
         where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, old_a) > 0)
        is distinct from (select array_agg(o order by o) from unnest(targets) o)
  then raise exception 'semantic_carriage_rollback_post_inventory'; end if;
  if (select md5(pg_get_functiondef(p.oid)) <> legacy_def or md5(p.prosrc) <> legacy_body from pg_proc p where p.oid = to_regprocedure(legacy))
     is not false
  then raise exception 'semantic_carriage_legacy_changed'; end if;
end $$;
commit;
