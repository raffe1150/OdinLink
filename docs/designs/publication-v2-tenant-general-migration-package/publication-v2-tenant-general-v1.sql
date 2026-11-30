-- publication-v2-tenant-general-v1 (FORWARD). Reviewed package; NOT applied to production by this change.
-- Removes the permanent business-3 restriction from durable publication v2 and nothing else:
--   1. odin_inbox_check / odin_tasks_check: drop `business_id = 3` (turn id + 4..5 model attempts stay required for publication rows);
--   2. odin_native_intake_v2: drop `p_business is distinct from 3` from the publication-scope guard (command 'begin' + 4..5 stay);
--   3. odin_accept_knowledge_turn_v2: the model-attempt ceiling becomes 5 for every tenant (was 5 for business 3, 4 otherwise).
-- Tenant authorization stays where every other durable operation keeps it: the functions are service_role-only, and the application
-- admits publication v2 only for tenants the installed durable money owner covers (src/p2/durable-publication-scope.ts).
-- Unchanged: every other function, every row, grants, owner, security invoker, search_path, ai_money (sol-routing-stage-v1 body).
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;
create temp table pub_v2_tg_before on commit drop as
  select (select count(*) from public.odin_inbox) inbox_rows, (select count(*) from public.odin_tasks) task_rows,
    (select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_inbox t) inbox_digest,
    (select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_tasks t) task_digest,
    (select md5(p.prosrc) from pg_proc p where p.oid=to_regprocedure('ai_money.transition_core_v2(text,text,text,jsonb,jsonb)')) money_core_md5,
    (select string_agg(p.oid::regprocedure::text||'='||md5(p.prosrc)||'/'||p.prosecdef||'/'||coalesce(p.proconfig::text,'')||'/'||pg_get_userbyid(p.proowner)||'/'||coalesce(p.proacl::text,''),';' order by p.oid::regprocedure::text)
       from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'odin\_%') public_functions;
do $guard$
declare expected record; p pg_catalog.pg_proc%rowtype; c record;
begin
  for expected in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)', 5973, '41194f86753afce529e01b468f77acaa', '712115014b13ec79b78063a5632edfbbc24085205a5332a03dcfafc88625cc26'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)', 8899, 'c3e324692116dd0016569028f8cdda56', '6d5f24dcf146ece0c4cb54f1f4aeb11d13ebcccdea20a2e765adb51c721b7ebb')
  ) as pins(signature, body_bytes, body_md5, body_sha256) loop
    select * into p from pg_catalog.pg_proc where oid=to_regprocedure(expected.signature);
    if not found or p.prosecdef or octet_length(p.prosrc)<>expected.body_bytes or md5(p.prosrc)<>expected.body_md5
      or encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')<>expected.body_sha256
      or p.proconfig is distinct from array['search_path=pg_catalog, public']
      or has_function_privilege('anon',p.oid,'EXECUTE') or has_function_privilege('authenticated',p.oid,'EXECUTE')
      or not has_function_privilege('service_role',p.oid,'EXECUTE')
      or exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE')
    then raise exception 'publication_v2_tenant_general_fingerprint_or_acl: %', expected.signature; end if;
  end loop;
  for c in select * from (values ('public.odin_inbox'), ('public.odin_tasks')) v(rel) loop
    if (select count(*) from pg_constraint where conrelid=c.rel::regclass and contype='c' and pg_get_constraintdef(oid) like '%knowledge_publication_v2%') <> 1
      or not exists(select 1 from pg_constraint where conrelid=c.rel::regclass and conname=split_part(c.rel,'.',2)||'_check'
        and pg_get_constraintdef(oid)='CHECK (((NOT knowledge_publication_v2) OR ((business_id = 3) AND (knowledge_turn_id IS NOT NULL) AND (knowledge_max_models = ANY (ARRAY[4, 5])))))')
    then raise exception 'publication_v2_tenant_general_unexpected_constraint: %', c.rel; end if;
  end loop;
end $guard$;
alter table public.odin_inbox drop constraint odin_inbox_check,
  add constraint odin_inbox_check check (not knowledge_publication_v2 or (knowledge_turn_id is not null and knowledge_max_models in (4,5)));
alter table public.odin_tasks drop constraint odin_tasks_check,
  add constraint odin_tasks_check check (not knowledge_publication_v2 or (knowledge_turn_id is not null and knowledge_max_models in (4,5)));
do $install$
declare patch record; def text; hits integer;
begin
  for patch in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
     $old$if p_max_models is not null and (p_business is distinct from 3 or p_command is distinct from 'begin' or p_max_models not in (4,5)) then$old$,
     $new$if p_max_models is not null and (p_command is distinct from 'begin' or p_max_models not in (4,5)) then$new$),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
     $old$or p_max_models is null or p_max_models not between 1 and (case when p_business=3 then 5 else 4 end) then raise exception 'invalid_ordered_acceptance'; end if;$old$,
     $new$or p_max_models is null or p_max_models not between 1 and 5 then raise exception 'invalid_ordered_acceptance'; end if;$new$)
  ) as v(signature, old_fragment, new_fragment) loop
    def := pg_get_functiondef(to_regprocedure(patch.signature));
    hits := (length(def) - length(replace(def, patch.old_fragment, ''))) / length(patch.old_fragment);
    if hits <> 1 then raise exception 'publication_v2_tenant_general_fragment: % (%)', patch.signature, hits; end if;
    execute replace(def, patch.old_fragment, patch.new_fragment);   -- CREATE OR REPLACE: owner, ACL, invoker, search_path retained
  end loop;
end $install$;
do $post$
declare expected record; f pg_catalog.pg_proc%rowtype; b record; now_functions text;
begin
  for expected in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)', '7feed52592bd96403321cb9e4917a08c'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)', 'a11237305a351eb4218910b2258f0656')
  ) as pins(signature, body_md5) loop
    select * into f from pg_catalog.pg_proc where oid=to_regprocedure(expected.signature);
    if not found or md5(f.prosrc)<>expected.body_md5 or f.prosecdef or f.proconfig is distinct from array['search_path=pg_catalog, public']
      or has_function_privilege('anon',f.oid,'EXECUTE') or has_function_privilege('authenticated',f.oid,'EXECUTE')
      or not has_function_privilege('service_role',f.oid,'EXECUTE')
    then raise exception 'publication_v2_tenant_general_post_install: %', expected.signature; end if;
  end loop;
  if (select count(*) from pg_constraint where conrelid in ('public.odin_inbox'::regclass,'public.odin_tasks'::regclass) and conname in ('odin_inbox_check','odin_tasks_check')
      and pg_get_constraintdef(oid)='CHECK (((NOT knowledge_publication_v2) OR ((knowledge_turn_id IS NOT NULL) AND (knowledge_max_models = ANY (ARRAY[4, 5])))))') <> 2
  then raise exception 'publication_v2_tenant_general_post_install_constraints'; end if;
  select * into b from pub_v2_tg_before;
  select string_agg(p.oid::regprocedure::text||'='||md5(p.prosrc)||'/'||p.prosecdef||'/'||coalesce(p.proconfig::text,'')||'/'||pg_get_userbyid(p.proowner)||'/'||coalesce(p.proacl::text,''),';' order by p.oid::regprocedure::text)
    into now_functions from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname like 'odin\_%'
      and p.oid not in (to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)'),
                        to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)'));
  if b.inbox_rows<>(select count(*) from public.odin_inbox) or b.task_rows<>(select count(*) from public.odin_tasks)
    or b.inbox_digest<>(select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_inbox t)
    or b.task_digest<>(select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_tasks t)
    or b.money_core_md5 is distinct from (select md5(p.prosrc) from pg_proc p where p.oid=to_regprocedure('ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'))
    or now_functions is distinct from (select string_agg(x,';' order by x) from unnest(string_to_array(b.public_functions,';')) x
      where x not like 'odin_native_intake_v2(%' and x not like 'odin_accept_knowledge_turn_v2(%')
  then raise exception 'publication_v2_tenant_general_post_install_preservation'; end if;
end $post$;
commit;
