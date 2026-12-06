-- Read-only inspection for an authorized release reviewer. Capture raw output securely.
-- This query emits function definitions and grants only. It reads no tenant rows.
begin read only;
set local search_path=pg_catalog,public;
select version() as postgres_version;
with expected(signature) as (values
  ('public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)'),
  ('public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)'),
  ('public.odin_configured_result_current_v1(bigint,uuid,uuid,text,text,text,boolean)'),
  ('public.odin_guard_knowledge_identity_v1()'),
  ('public.odin_discover_knowledge_v2(text,integer)')
)
select signature, pg_get_userbyid(p.proowner) as owner, p.proacl::text as acl,
  p.prosecdef as security_definer, p.proconfig as settings,
  has_function_privilege('service_role',p.oid,'execute') as service_role_execute,
  has_function_privilege('anon',p.oid,'execute') as anon_execute,
  has_function_privilege('authenticated',p.oid,'execute') as authenticated_execute,
  encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex') as definition_sha256,
  encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') as body_sha256,
  pg_get_functiondef(p.oid) as definition
from expected left join pg_proc p on p.oid=to_regprocedure(signature)
order by signature;
rollback;
