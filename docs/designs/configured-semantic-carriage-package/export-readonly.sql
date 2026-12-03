-- Read-only pre-check for configured-service semantic carriage v1. Run with a read-only role. Returns one JSON object and changes nothing.
-- verdict:
--   READY_FOR_FORWARD: exact production pre-migration state; forward.sql would apply.
--   INSTALLED: exact post-migration state; rollback.sql would restore it.
--   MISMATCH: neither. Stop and investigate.
begin transaction read only;
set local search_path = pg_catalog, public;
with c(old_a, new_a) as (select
    $q$(p_input-array['question','language','history'])<>'{}'::jsonb$q$::text,
    $q$(p_input-array['question','language','history','semantic'])<>'{}'::jsonb or (p_input ? 'semantic' and (jsonb_typeof(p_input->'semantic') is distinct from 'object' or octet_length((p_input->'semantic')::text)>2048 or (p_input->'semantic'->>'v') is distinct from '1'))$q$::text),
pins(role, sig, def_before, body_before, def_after, body_after) as (values
  ('target', 'public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
   '52ff2660e2fb09a1e39e097472150ff7', '7feed52592bd96403321cb9e4917a08c', 'a99357ded4194a2475ecb5adea783084', 'f8b5d9f4bf88dd008ff2601d2b723a4e'),
  ('target', 'public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
   '0679a18d9e5d2f7d9c44789e3b5715d1', 'a11237305a351eb4218910b2258f0656', '055e7052e718004696687aac49b7bbb7', 'fe6a1b28c0c8c73882d986fc7a8a29c9'),
  ('legacy', 'public.odin_accept_knowledge_turn_v1(bigint,uuid,text,text,text,jsonb,integer,integer,integer)',
   '6267fc4f56bb9e1c949235087b0d60bd', '83a3d778608f8ca5a8547160e3af6ecf', '6267fc4f56bb9e1c949235087b0d60bd', '83a3d778608f8ca5a8547160e3af6ecf')),
fx as (
  select pins.*, p.oid is not null as present,
    md5(pg_get_functiondef(p.oid)) as def_md5, md5(p.prosrc) as body_md5,
    (length(p.prosrc) - length(replace(p.prosrc, c.old_a, ''))) / length(c.old_a) as original_occurrences,
    (length(p.prosrc) - length(replace(p.prosrc, c.new_a, ''))) / length(c.new_a) as extended_occurrences,
    (pg_get_userbyid(p.proowner) = 'postgres' and not p.prosecdef and p.proconfig = array['search_path=pg_catalog, public']
      and p.proacl::text = '{postgres=X/postgres,service_role=X/postgres}' and not has_function_privilege('anon', p.oid, 'execute')
      and not has_function_privilege('authenticated', p.oid, 'execute') and has_function_privilege('service_role', p.oid, 'execute')) as metadata_ok
  from pins cross join c left join pg_proc p on p.oid = to_regprocedure(pins.sig)),
extra as (
  select p.oid::regprocedure::text as signature from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace, c
  where ns.nspname not in ('pg_catalog','information_schema') and (strpos(p.prosrc, c.old_a) > 0 or strpos(p.prosrc, c.new_a) > 0)
    and p.oid not in (select to_regprocedure(sig)::oid from pins where role = 'target' and to_regprocedure(sig) is not null)),
state as (select
  bool_and(present and metadata_ok and def_md5 = def_before and body_md5 = body_before and original_occurrences = (role = 'target')::int and extended_occurrences = 0) as before_ok,
  bool_and(present and metadata_ok and def_md5 = def_after and body_md5 = body_after and original_occurrences = 0 and extended_occurrences = (role = 'target')::int) as after_ok
  from fx)
select jsonb_build_object(
  'verdict', case when (select count(*) from extra) > 0 then 'MISMATCH' when before_ok then 'READY_FOR_FORWARD' when after_ok then 'INSTALLED' else 'MISMATCH' end,
  'serverVersion', current_setting('server_version'),
  'functions', (select jsonb_agg(jsonb_build_object('role', role, 'signature', sig, 'present', present, 'defMd5', def_md5, 'bodyMd5', body_md5,
     'originalOccurrences', original_occurrences, 'extendedOccurrences', extended_occurrences, 'metadataOk', coalesce(metadata_ok, false),
     'matchesBefore', coalesce(def_md5 = def_before and body_md5 = body_before, false),
     'matchesAfter', coalesce(def_md5 = def_after and body_md5 = body_after, false)) order by sig) from fx),
  'extraMatchingFunctions', coalesce((select jsonb_agg(signature order by signature) from extra), '[]'::jsonb))
from state;
rollback;
