-- READ-ONLY preflight for publication-v2-tenant-general-v1. Writes nothing (run in a read-only transaction).
-- Expected before applying: state = 'ready_for_forward' (ready=true). After applying: state = 'tenant_general_installed'.
begin transaction read only;
with fn as (
  select p.oid::regprocedure::text sig, md5(p.prosrc) md5, encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') sha256, octet_length(p.prosrc) bytes,
    p.prosecdef secdef, p.proconfig::text config, pg_get_userbyid(p.proowner) owner, p.proacl::text acl,
    has_function_privilege('anon',p.oid,'EXECUTE') anon_x, has_function_privilege('authenticated',p.oid,'EXECUTE') auth_x,
    has_function_privilege('service_role',p.oid,'EXECUTE') service_x
  from pg_proc p where p.oid in (
    to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)'),
    to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)'),
    to_regprocedure('public.odin_native_intake_v1(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer)'),
    to_regprocedure('public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)'),
    to_regprocedure('public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)'),
    to_regprocedure('public.odin_discover_knowledge_v2(text,integer)'),
    to_regprocedure('public.odin_guard_knowledge_identity_v1()'),
    to_regprocedure('ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'))
), con as (
  select conrelid::regclass::text rel, conname, pg_get_constraintdef(oid) def from pg_constraint
  where conrelid in ('public.odin_inbox'::regclass,'public.odin_tasks'::regclass) and contype='c' and pg_get_constraintdef(oid) like '%knowledge_publication_v2%'
), facts as (
  select
    (select md5 from fn where sig like 'odin_native_intake_v2(%' or sig like 'public.odin_native_intake_v2(%') intake_md5,
    (select md5 from fn where sig like 'odin_accept_knowledge_turn_v2(%' or sig like 'public.odin_accept_knowledge_turn_v2(%') accept_md5,
    (select md5 from fn where sig like 'ai_money.transition_core_v2(%') money_core_md5,
    (select count(*) from con where def like '%(business_id = 3)%') pilot_constraints,
    (select count(*) from con where def='CHECK (((NOT knowledge_publication_v2) OR ((knowledge_turn_id IS NOT NULL) AND (knowledge_max_models = ANY (ARRAY[4, 5])))))') general_constraints,
    (select count(*) from con) publication_constraints,
    (select count(*) from public.odin_inbox where business_id<>3 and (knowledge_publication_v2 or knowledge_max_models>4)) non_pilot_inbox_v2,
    (select count(*) from public.odin_tasks where business_id<>3 and (knowledge_publication_v2 or knowledge_max_models>4)) non_pilot_task_v2,
    (select count(*) from public.odin_tasks where knowledge_publication_v2 and knowledge_state in ('ACCEPTED','RUNNING','VERIFIED')) open_publication_tasks,
    (select bool_and(not secdef and not anon_x and not auth_x and service_x and config='{"search_path=pg_catalog, public"}')
       from fn where sig ~ '(odin_native_intake_v2|odin_accept_knowledge_turn_v2)\(') acl_ok
)
select jsonb_build_object(
  'package', 'publication-v2-tenant-general-v1',
  'state', case
    when intake_md5='41194f86753afce529e01b468f77acaa' and accept_md5='c3e324692116dd0016569028f8cdda56' and pilot_constraints=2 and publication_constraints=2 and acl_ok then 'ready_for_forward'
    when intake_md5='7feed52592bd96403321cb9e4917a08c' and accept_md5='a11237305a351eb4218910b2258f0656' and general_constraints=2 and publication_constraints=2 and acl_ok then 'tenant_general_installed'
    else 'unexpected_do_not_apply' end,
  'ready', intake_md5='41194f86753afce529e01b468f77acaa' and accept_md5='c3e324692116dd0016569028f8cdda56' and pilot_constraints=2 and publication_constraints=2 and acl_ok,
  'moneyCoreMd5', money_core_md5, 'moneyCoreIsSolRoutingV1', money_core_md5='0a3fdc69c18452b1795ac68b80393141',
  'sqlRollbackSafe', non_pilot_inbox_v2=0 and non_pilot_task_v2=0, 'nonPilotPublicationRows', non_pilot_inbox_v2+non_pilot_task_v2,
  'openPublicationTasks', open_publication_tasks,
  'functions', (select jsonb_agg(to_jsonb(fn) order by sig) from fn), 'constraints', (select jsonb_agg(to_jsonb(con) order by rel) from con))
from facts;
rollback;
