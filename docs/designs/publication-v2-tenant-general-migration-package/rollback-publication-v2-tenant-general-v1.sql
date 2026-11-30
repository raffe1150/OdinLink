-- publication-v2-tenant-general-v1 (ROLLBACK). Restores the exact pre-migration constraints and function bodies.
-- SAFE ONLY while no tenant other than business 3 has ever been admitted to publication v2 (or to 5 model attempts). It REFUSES
-- otherwise: restoring `business_id = 3` would require deleting or rewriting historical non-pilot rows, which this package never does.
-- After non-pilot use, roll back with the APPLICATION FLAG instead (unset ODINLINK_DURABLE_PUBLICATION_SCOPE and restart; see README):
-- new non-pilot publication-v2 admission stops at once, existing rows keep their durable contract, and the database stays forward-only.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;
lock table public.odin_inbox, public.odin_tasks in share row exclusive mode;   -- no admission can race the safety check
create temp table pub_v2_tg_before on commit drop as
  select (select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_inbox t) inbox_digest,
    (select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_tasks t) task_digest,
    (select md5(p.prosrc) from pg_proc p where p.oid=to_regprocedure('ai_money.transition_core_v2(text,text,text,jsonb,jsonb)')) money_core_md5;
do $guard$
declare expected record; p pg_catalog.pg_proc%rowtype;
begin
  for expected in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)', 5940, '7feed52592bd96403321cb9e4917a08c', 'f8833cd0060504a78ea3fbb9e87c8060791b7802b82cd6933feead394c00fb0f'),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)', 8858, 'a11237305a351eb4218910b2258f0656', 'bdda8121ba5c420f05549a325e675c87d2afb39e7d8abf37683c5bd98d9c7054')
  ) as pins(signature, body_bytes, body_md5, body_sha256) loop
    select * into p from pg_catalog.pg_proc where oid=to_regprocedure(expected.signature);
    if not found or p.prosecdef or octet_length(p.prosrc)<>expected.body_bytes or md5(p.prosrc)<>expected.body_md5
      or encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')<>expected.body_sha256
      or has_function_privilege('anon',p.oid,'EXECUTE') or has_function_privilege('authenticated',p.oid,'EXECUTE')
      or not has_function_privilege('service_role',p.oid,'EXECUTE')
    then raise exception 'publication_v2_tenant_general_rollback_fingerprint_or_acl: %', expected.signature; end if;
  end loop;
  if (select count(*) from pg_constraint where conrelid in ('public.odin_inbox'::regclass,'public.odin_tasks'::regclass) and conname in ('odin_inbox_check','odin_tasks_check')
      and pg_get_constraintdef(oid)='CHECK (((NOT knowledge_publication_v2) OR ((knowledge_turn_id IS NOT NULL) AND (knowledge_max_models = ANY (ARRAY[4, 5])))))') <> 2
  then raise exception 'publication_v2_tenant_general_rollback_unexpected_constraints'; end if;
  -- Unsafe states: any non-pilot publication-v2 row, or any non-pilot row admitted with 5 model attempts (old ceiling was 4).
  if exists(select 1 from public.odin_inbox where business_id<>3 and (knowledge_publication_v2 or knowledge_max_models>4))
    or exists(select 1 from public.odin_tasks where business_id<>3 and (knowledge_publication_v2 or knowledge_max_models>4))
  then raise exception 'publication_v2_tenant_general_rollback_unsafe_non_pilot_history: use the application flag rollback (README)'; end if;
end $guard$;
do $restore$
declare patch record; def text; hits integer;
begin
  for patch in select * from (values
    ('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)',
     $new$if p_max_models is not null and (p_command is distinct from 'begin' or p_max_models not in (4,5)) then$new$,
     $old$if p_max_models is not null and (p_business is distinct from 3 or p_command is distinct from 'begin' or p_max_models not in (4,5)) then$old$),
    ('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)',
     $new$or p_max_models is null or p_max_models not between 1 and 5 then raise exception 'invalid_ordered_acceptance'; end if;$new$,
     $old$or p_max_models is null or p_max_models not between 1 and (case when p_business=3 then 5 else 4 end) then raise exception 'invalid_ordered_acceptance'; end if;$old$)
  ) as v(signature, from_fragment, to_fragment) loop
    def := pg_get_functiondef(to_regprocedure(patch.signature));
    hits := (length(def) - length(replace(def, patch.from_fragment, ''))) / length(patch.from_fragment);
    if hits <> 1 then raise exception 'publication_v2_tenant_general_rollback_fragment: % (%)', patch.signature, hits; end if;
    execute replace(def, patch.from_fragment, patch.to_fragment);
  end loop;
end $restore$;
alter table public.odin_inbox drop constraint odin_inbox_check,
  add constraint odin_inbox_check check (not knowledge_publication_v2 or (business_id=3 and knowledge_turn_id is not null and knowledge_max_models in (4,5)));
alter table public.odin_tasks drop constraint odin_tasks_check,
  add constraint odin_tasks_check check (not knowledge_publication_v2 or (business_id=3 and knowledge_turn_id is not null and knowledge_max_models in (4,5)));
do $post$
declare b record;
begin
  if (select md5(prosrc) from pg_proc where oid=to_regprocedure('public.odin_native_intake_v2(bigint,uuid,text,text,text,text,jsonb,text,uuid,text,jsonb,integer,integer)'))<>'41194f86753afce529e01b468f77acaa'
    or (select md5(prosrc) from pg_proc where oid=to_regprocedure('public.odin_accept_knowledge_turn_v2(bigint,uuid,text,text,text,text,jsonb,jsonb,integer,integer,integer)'))<>'c3e324692116dd0016569028f8cdda56'
    or (select count(*) from pg_constraint where conrelid in ('public.odin_inbox'::regclass,'public.odin_tasks'::regclass) and conname in ('odin_inbox_check','odin_tasks_check')
      and pg_get_constraintdef(oid)='CHECK (((NOT knowledge_publication_v2) OR ((business_id = 3) AND (knowledge_turn_id IS NOT NULL) AND (knowledge_max_models = ANY (ARRAY[4, 5])))))') <> 2
  then raise exception 'publication_v2_tenant_general_rollback_post'; end if;
  select * into b from pub_v2_tg_before;
  if b.inbox_digest<>(select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_inbox t)
    or b.task_digest<>(select md5(coalesce(string_agg(t::text,'|' order by t::text),'')) from public.odin_tasks t)
    or b.money_core_md5 is distinct from (select md5(p.prosrc) from pg_proc p where p.oid=to_regprocedure('ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'))
  then raise exception 'publication_v2_tenant_general_rollback_preservation'; end if;
end $post$;
commit;
