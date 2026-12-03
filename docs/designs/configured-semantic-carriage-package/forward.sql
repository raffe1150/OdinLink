-- Configured-service semantic carriage v1: durable Knowledge input allowlist extension. NOT APPLIED. Requires separate authorization.
--
-- Exact-target migration. It rewrites ONLY these two functions, and only when each matches the independently verified production
-- fingerprints, occurrence counts and security metadata:
--   public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)
--   public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)
-- In each, the single durable input allowlist expression gains only the optional `semantic` key and its structural bound. Nothing else in
-- either body changes (identity, fences, 40,000-byte payload bound, history bounds, model-attempt ceilings, owner, ACL, security invoker,
-- search_path). The legacy public.odin_accept_knowledge_turn_v1 is verified unchanged before and after.
--
-- Fingerprints. "def" = md5(pg_get_functiondef(oid)); "body" = md5(prosrc). Both are checked before and after. The body digest does not
-- depend on pg_get_functiondef formatting, so it is an independent check of the stored source. Signatures are resolved with
-- to_regprocedure on fully qualified built-in types (no dependence on the caller's search_path). The transaction pins
-- search_path = pg_catalog, public, so pg_get_functiondef renders deterministically.
--
-- Fails closed, and the whole transaction rolls back, on any of these:
--   - a missing target;
--   - an inventory mismatch: any other function in a non-system schema containing the original or the extended expression;
--   - an already-installed extended expression;
--   - a fingerprint mismatch;
--   - an occurrence count other than 1;
--   - owner, SECURITY DEFINER, search_path, ACL or EXECUTE-privilege drift;
--   - an unexpected predicted definition;
--   - a post-install mismatch;
--   - a legacy v1 change.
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
  t record; oid_ regprocedure; def text; after text; targets oid[] := '{}';
begin
  if to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)') is null
     or to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)') is null
  then raise exception 'semantic_carriage_target_missing'; end if;
  -- Exact inventory: nothing anywhere already carries the extended expression; the original occurs only in the two targets.
  if exists (select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
             where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, new_a) > 0)
  then raise exception 'semantic_carriage_already_installed'; end if;
  if (select coalesce(array_agg(p.oid order by p.oid), '{}') from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
      where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, old_a) > 0)
     is distinct from (select array_agg(o order by o) from unnest(array[
       to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)')::oid,
       to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)')::oid]) o)
  then raise exception 'semantic_carriage_inventory_mismatch'; end if;

  -- Legacy v1: present, exact fingerprints and metadata, zero occurrences. It is never rewritten.
  oid_ := to_regprocedure(legacy);
  if oid_ is null then raise exception 'semantic_carriage_legacy_missing'; end if;
  if (select md5(pg_get_functiondef(oid_)) <> legacy_def or md5(p.prosrc) <> legacy_body or strpos(p.prosrc, old_a) > 0
        or pg_get_userbyid(p.proowner) <> 'postgres' or p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, public']
        or coalesce(p.proacl::text,'') <> acl from pg_proc p where p.oid = oid_)
  then raise exception 'semantic_carriage_legacy_fingerprint'; end if;

  -- Pre-checks for BOTH targets before any rewrite.
  for t in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
     '52ff2660e2fb09a1e39e097472150ff7', '7feed52592bd96403321cb9e4917a08c', 'a99357ded4194a2475ecb5adea783084', 'f8b5d9f4bf88dd008ff2601d2b723a4e'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
     '0679a18d9e5d2f7d9c44789e3b5715d1', 'a11237305a351eb4218910b2258f0656', '055e7052e718004696687aac49b7bbb7', 'fe6a1b28c0c8c73882d986fc7a8a29c9')
  ) as pins(sig, def_before, body_before, def_after, body_after) loop
    oid_ := to_regprocedure(t.sig);
    if oid_ is null then raise exception 'semantic_carriage_target_missing %', t.sig; end if;
    if (select pg_get_userbyid(p.proowner) <> 'postgres' or p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, public']
          or coalesce(p.proacl::text,'') <> acl or has_function_privilege('anon', oid_, 'execute')
          or has_function_privilege('authenticated', oid_, 'execute') or not has_function_privilege('service_role', oid_, 'execute')
        from pg_proc p where p.oid = oid_)
    then raise exception 'semantic_carriage_security_metadata %', t.sig; end if;
    def := pg_get_functiondef(oid_);
    if md5(def) <> t.def_before or (select md5(prosrc) from pg_proc where oid = oid_) <> t.body_before
    then raise exception 'semantic_carriage_fingerprint % def % body %', t.sig, md5(def), (select md5(prosrc) from pg_proc where oid = oid_); end if;
    if (length(def) - length(replace(def, old_a, ''))) / length(old_a) <> 1
       or (select (length(prosrc) - length(replace(prosrc, old_a, ''))) / length(old_a) from pg_proc where oid = oid_) <> 1
    then raise exception 'semantic_carriage_unexpected_occurrences %', t.sig; end if;
    if md5(replace(def, old_a, new_a)) <> t.def_after then raise exception 'semantic_carriage_expected_definition %', t.sig; end if;
    targets := targets || oid_::oid;
  end loop;

  -- Rewrite, then verify each installed definition, body and metadata.
  for t in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
     'a99357ded4194a2475ecb5adea783084', 'f8b5d9f4bf88dd008ff2601d2b723a4e'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
     '055e7052e718004696687aac49b7bbb7', 'fe6a1b28c0c8c73882d986fc7a8a29c9')
  ) as pins(sig, def_after, body_after) loop
    oid_ := to_regprocedure(t.sig);
    after := replace(pg_get_functiondef(oid_), old_a, new_a);
    execute after;
    if md5(pg_get_functiondef(oid_)) <> t.def_after or (select md5(prosrc) from pg_proc where oid = oid_) <> t.body_after
       or (select pg_get_userbyid(p.proowner) <> 'postgres' or p.prosecdef or p.proconfig is distinct from array['search_path=pg_catalog, public']
             or coalesce(p.proacl::text,'') <> acl or has_function_privilege('anon', oid_, 'execute')
             or has_function_privilege('authenticated', oid_, 'execute') or not has_function_privilege('service_role', oid_, 'execute')
           from pg_proc p where p.oid = oid_)
    then raise exception 'semantic_carriage_post_install_mismatch %', t.sig; end if;
    raise notice 'semantic_carriage installed % def_md5 % body_md5 %', t.sig, t.def_after, t.body_after;
  end loop;

  -- Final inventory and legacy re-check inside the same transaction.
  if (select coalesce(array_agg(p.oid order by p.oid), '{}') from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
      where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, new_a) > 0)
     is distinct from (select array_agg(o order by o) from unnest(targets) o)
     or exists (select 1 from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
                where ns.nspname not in ('pg_catalog','information_schema') and strpos(p.prosrc, old_a) > 0)
  then raise exception 'semantic_carriage_post_install_inventory'; end if;
  if (select md5(pg_get_functiondef(p.oid)) <> legacy_def or md5(p.prosrc) <> legacy_body from pg_proc p where p.oid = to_regprocedure(legacy))
     is not false
  then raise exception 'semantic_carriage_legacy_changed'; end if;
end $$;
commit;
