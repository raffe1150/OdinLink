begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';
set local search_path = pg_catalog, public;

-- Requires the deployed guarded publication RPCs. Validate their stored bodies
-- and ACLs before taking application table locks.
do $preflight$
declare pin record; proc pg_proc%rowtype;
begin
  for pin in select * from (values
    ('public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)', '0d345c8884265faca45564a443a8c078', 'd9009a01df78acf3365185e930488687af6c12eb5bf69940ffb7c815c7cf8945'),
    ('public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)', '2d8e6504f1d6d63e99362063c1c80688', '9c13247a0c46260360926267b020c21bfe2d5c842d7fa3f5895426428e611ade'),
    ('public.odin_guard_knowledge_identity_v1()', 'ce9494eaa049d738b0dcdaef122ec423', '4c0a93d1f770a361caadb9623652f25daa31e7c07085430f1e48604e1a273fef'),
    ('public.odin_discover_knowledge_v2(text,integer)', 'd5a69dcc31913573504b0d703cdd0302', '479de8a21f7fcbaecdfac48400611d563dc0d21d90e56f4acbc62caa8d7a4d07')
  ) as expected(signature,body_hash,sha256_hash) loop
    select * into proc from pg_proc where oid=to_regprocedure(pin.signature);
    if not found or md5(proc.prosrc)<>pin.body_hash or proc.prosecdef
      or not coalesce(proc.proconfig @> array['search_path=pg_catalog, public'],false)
      or (pin.signature like '%knowledge_v2%' and not coalesce(proc.proconfig @> array['lock_timeout=50ms'],false))
      or encode(sha256(convert_to(proc.prosrc,'UTF8')),'hex')<>pin.sha256_hash
      or has_function_privilege('anon',proc.oid,'execute')
      or has_function_privilege('authenticated',proc.oid,'execute')
      or exists(select from aclexplode(coalesce(proc.proacl,acldefault('f',proc.proowner))) acl
        where acl.grantee=0 and acl.privilege_type='EXECUTE')
      or (pin.signature not like '%guard_knowledge_identity%' and not has_function_privilege('service_role',proc.oid,'execute'))
      then raise exception 'odin_authority_preflight: %', pin.signature; end if;
  end loop;
end $preflight$;

create schema odin_authority;
revoke all on schema odin_authority from public, anon, authenticated;
grant usage on schema odin_authority to service_role;
create table odin_authority.tenant_revision (
  business_id bigint primary key,
  catalog_generation bigint not null default 1,
  document_generation bigint not null default 1,
  authority_epoch bigint not null default 1,
  active boolean not null default true
);
revoke all on odin_authority.tenant_revision from public, anon, authenticated, service_role;
alter table public.businesses add column authority_catalog_generation bigint not null default 1;
alter table public.odin_outbox add column knowledge_configured_dispatch_fence bigint;
insert into odin_authority.tenant_revision(business_id) select id from public.businesses;

-- Install closed in the same transaction that takes the existing ALTER TABLE
-- lock. When reopened only the versioned RPC may change an application catalog.
create table odin_authority.service_catalog_gate (
  singleton boolean primary key default true check(singleton),
  writes_open boolean not null default false
);
insert into odin_authority.service_catalog_gate default values;
revoke all on odin_authority.service_catalog_gate from public, anon, authenticated, service_role;

create function odin_authority.service_catalog_open() returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare open boolean;
begin
  select writes_open into open from odin_authority.service_catalog_gate where singleton for share;
  return coalesce(open,false);
end $$;

-- Existing request auth and field validation run before this server-only RPC.
-- Keep combined settings saves atomic and return only the compare-and-swap result.
create function public.odin_save_service_catalog_v1(p_business bigint,p_expected_generation bigint,p_settings jsonb) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare assignments text; changed bigint;
begin
  if p_business is null or p_business<=0 or p_expected_generation is null or p_expected_generation<1 or
    jsonb_typeof(p_settings) is distinct from 'object' or jsonb_typeof(p_settings->'services') is distinct from 'array' or
    exists(select 1 from jsonb_object_keys(p_settings) k where k not in (
      'business_name','industry','timezone','language','working_hours','services','custom_system_prompt','ai_tone_config',
      'allow_cancellation','cancellation_deadline_minutes','cancellation_fee_enabled','cancellation_fee_amount','cancellation_fee_currency',
      'google_calendar_id','admin_notification_channel','admin_whatsapp_number','admin_telegram_chat_id','telegram_bot_token',
      'instagram_page_id','instagram_account_id','instagram_access_token','instagram_verify_token','instagram_enabled',
      'messenger_page_id','messenger_page_access_token','messenger_app_secret','messenger_verify_token','messenger_enabled',
      'whatsapp_phone_number_id','whatsapp_business_account_id','whatsapp_access_token','whatsapp_verify_token','whatsapp_enabled'
    )) then raise exception using errcode='22023',message='odin_invalid_catalog_save'; end if;

  select string_agg(format('%1$I=cfg.%1$I',k),',' order by k) into assignments from jsonb_object_keys(p_settings) k;
  execute format('update public.businesses b set %s from jsonb_populate_record(null::public.businesses,$1) cfg
    where b.id=$2 and b.authority_catalog_generation=$3',assignments)
    using p_settings,p_business,p_expected_generation;
  get diagnostics changed=row_count;
  return changed=1;
end $$;
revoke all on function public.odin_save_service_catalog_v1(bigint,bigint,jsonb) from public,anon,authenticated;
grant execute on function public.odin_save_service_catalog_v1(bigint,bigint,jsonb) to service_role;

-- Invoker mode is deliberate: old PostgREST table writes execute as service_role;
-- a validated RPC UPDATE executes as the function owner. PostgreSQL admins
-- retain control of the gate and schema. An unchanged catalog needs no permit.
create function odin_authority.guard_service_catalog_write() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $$
begin
  if tg_op='UPDATE' then
    if new.services is not distinct from old.services then return new; end if;
  elsif new.services='[]'::jsonb then return new;
  end if;
  if not odin_authority.service_catalog_open() then
    raise sqlstate 'PT503' using message='Service catalog writes are temporarily paused. Retry after the settings upgrade.';
  end if;
  if current_user <> (select pg_get_userbyid(proowner) from pg_proc
      where oid='public.odin_save_service_catalog_v1(bigint,bigint,jsonb)'::regprocedure) then
    raise sqlstate 'PT409' using message='Service catalog writes require the current settings API. Reload before saving.';
  end if;
  return new;
end $$;
create trigger odin_service_catalog_write_guard before insert or update of services on public.businesses
for each row execute function odin_authority.guard_service_catalog_write();

-- TRUNCATE (including CASCADE) bypasses the deferred row-level source trigger.
-- Keep the existing SELECT/INSERT/UPDATE/DELETE and processor privileges.
revoke truncate on public.knowledge_sources from service_role;
do $truncate_acl$
begin
  if has_table_privilege('service_role','public.knowledge_sources','TRUNCATE') then
    raise exception 'odin_authority_source_truncate_still_granted';
  end if;
end $truncate_acl$;


create function odin_authority.catalog_projection(services jsonb) returns jsonb
language sql immutable set search_path=pg_catalog as $$
  select case when jsonb_typeof(services)='array' then coalesce((
    select jsonb_agg(projected order by projected collate "C") from (
      select case when jsonb_typeof(item)='object' then coalesce((
        select jsonb_object_agg(k,v) from jsonb_each(item) field(k,v)
        where k in ('id','serviceId','service_id','name','active','bookable','businessId','business_id',
          'price','currency','durationMinutes','duration_minutes','duration','aliases','serviceAliases','service_aliases')
      ),'{}') else item end::text as projected
      from jsonb_array_elements(services) item
    ) rows
  ),'[]') else coalesce(services,'[]') end
$$;

create function odin_authority.business_catalog_version() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='INSERT' then
    new.authority_catalog_generation:=coalesce((select catalog_generation+1
      from odin_authority.tenant_revision where business_id=new.id),1);
  else
    if new.id is distinct from old.id then raise exception 'odin_authority_business_id_immutable'; end if;
    new.authority_catalog_generation:=old.authority_catalog_generation+
      (odin_authority.catalog_projection(to_jsonb(new.services)) is distinct from odin_authority.catalog_projection(to_jsonb(old.services)))::int;
  end if;
  return new;
end $$;

create function odin_authority.business_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
  if tg_op='INSERT' then
    insert into odin_authority.tenant_revision(business_id,catalog_generation) values(new.id,new.authority_catalog_generation)
    on conflict(business_id) do update set catalog_generation=excluded.catalog_generation, document_generation=tenant_revision.document_generation+1,
      authority_epoch=tenant_revision.authority_epoch+1, active=true;
    return new;
  elsif tg_op='DELETE' then
    -- Keep the incarnation epoch across a deletion and later reuse of an ID.
    update odin_authority.tenant_revision set authority_epoch=authority_epoch+1,active=false where business_id=old.id;
    return old;
  end if;
  if new.authority_catalog_generation is distinct from old.authority_catalog_generation then
    update odin_authority.tenant_revision set catalog_generation=new.authority_catalog_generation,
      authority_epoch=authority_epoch+1 where business_id=new.id and active;
    if not found then raise exception 'odin_authority_missing_catalog_anchor'; end if;
  end if;
  return new;
end $$;

create function odin_authority.source_projection(source public.knowledge_sources) returns jsonb
language sql stable set search_path=pg_catalog as $$
  select case when source.status='deleted' or source.id is null then null
    when source.type='document' then jsonb_build_array(source.id,source.business_id,source.type,source.status,
      source.title,source.content,source.metadata->'segments')
    else jsonb_build_array(source.id,source.business_id,source.type,source.status,
      source.title,source.content,source.updated_at,source.metadata) end
$$;

create function odin_authority.document_revision() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare previous jsonb; current_source jsonb; tenant bigint;
begin
  if tg_op<>'INSERT' then previous:=odin_authority.source_projection(old); end if;
  if tg_op<>'DELETE' then current_source:=odin_authority.source_projection(new); end if;
  if previous is distinct from current_source then
    for tenant in select distinct k from (values ((previous->>1)::bigint),((current_source->>1)::bigint)) ids(k)
      where k is not null order by k loop
      -- Defer anchor writes until the transaction has finished its source,
      -- processor and chunk mutations. Lifecycle never row-locks those rows.
      update odin_authority.tenant_revision set document_generation=document_generation+1,
        authority_epoch=authority_epoch+1 where business_id=tenant;
      if not found then raise exception 'odin_authority_missing_document_anchor'; end if;
    end loop;
  end if;
  return null;
end $$;

create trigger z_odin_catalog_version before insert or update on public.businesses
for each row execute function odin_authority.business_catalog_version();
create trigger z_odin_catalog_revision after insert or update or delete on public.businesses
for each row execute function odin_authority.business_revision();
create constraint trigger z_odin_document_revision after insert or update or delete on public.knowledge_sources
deferrable initially deferred for each row execute function odin_authority.document_revision();

create function odin_authority.guard_dispatch_fence() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if new.knowledge_configured_dispatch_fence is distinct from old.knowledge_configured_dispatch_fence
    and (old.knowledge_configured_dispatch_fence is not null or old.knowledge_state<>'SENDING'
      or new.knowledge_configured_dispatch_fence is distinct from old.knowledge_fence)
  then raise exception 'odin_configured_dispatch_fence_immutable'; end if;
  return new;
end $$;
create trigger odin_configured_dispatch_fence_guard
before update of knowledge_configured_dispatch_fence on public.odin_outbox
for each row execute function odin_authority.guard_dispatch_fence();

-- Internal narrow read. Callers hold the business FK lock before lifecycle
-- locks. The locking read conflicts with the generation writer until commit.
create function odin_authority.epoch_current(tenant bigint, generation bigint, fence boolean) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare epoch bigint;
begin
  if fence then
    select authority_epoch into epoch from odin_authority.tenant_revision where business_id=tenant and active for share;
  else
    select authority_epoch into epoch from odin_authority.tenant_revision where business_id=tenant and active;
  end if;
  return epoch is not null and epoch=generation;
end $$;
revoke all on all functions in schema odin_authority from public, anon, authenticated, service_role;
grant execute on function odin_authority.epoch_current(bigint,bigint,boolean),
  odin_authority.service_catalog_open() to service_role;

-- Read-only preflight and history. The caller has already checked the envelope
-- digest with the shared wire codec. SQL binds the entire task and inbox scope.
create function public.odin_configured_result_current_v1(p_business bigint,p_conversation uuid,p_task uuid,
  p_channel text,p_account text,p_digest text,p_history boolean) returns boolean
language plpgsql security invoker set search_path=pg_catalog,public as $$
declare e jsonb; generation_text text; b uuid; seq bigint; event_id text; s jsonb;
begin
  if p_digest is null or p_digest !~ '^[a-f0-9]{64}$' or p_history is null then return false; end if;
  select t.knowledge_result,t.knowledge_turn_id,t.knowledge_sequence,i.provider_event_id
    into e,b,seq,event_id
    from public.odin_tasks t join public.odin_conversations c on c.id=t.conversation_id and c.business_id=t.business_id
    join public.odin_inbox i on i.id=t.knowledge_inbox_id and i.business_id=t.business_id and i.conversation_id=t.conversation_id
      and i.channel=t.knowledge_channel and i.provider_scope=t.knowledge_account
    where t.id=p_task and t.business_id=p_business and t.conversation_id=p_conversation and t.task_type='knowledge_async_v1'
      and t.knowledge_channel=p_channel and t.knowledge_account=p_account and t.knowledge_publication_v2
      and c.knowledge_channel=p_channel and c.knowledge_account=p_account and t.knowledge_result_digest=p_digest
      and (case when p_history then c.knowledge_sequence=t.knowledge_sequence+1 and t.knowledge_state='FINALIZED'
          and exists(select from public.odin_outbox d where d.business_id=p_business and d.conversation_id=p_conversation
            and d.knowledge_task_id=p_task and d.channel=p_channel and d.knowledge_kind='final'
            and d.knowledge_state='SENT' and d.artifact->>'text'=t.knowledge_result->>'text')
        else c.knowledge_sequence=t.knowledge_sequence and t.knowledge_state in ('VERIFIED','FINALIZED') end);
  if not found or e->>'protocol' is distinct from 'configured-evidence-v1' then return false; end if;
  if e#>'{binding,scope,businessId}' is distinct from to_jsonb(p_business)
    or e#>>'{binding,scope,conversationId}' is distinct from p_conversation::text
    or e#>>'{binding,scope,channel}' is distinct from p_channel
    or e#>>'{binding,scope,providerAccount}' is distinct from p_account
    or e#>>'{binding,turnId}' is distinct from b::text or e#>'{binding,sequence}' is distinct from to_jsonb(seq)
    or e#>>'{binding,eventId}' is distinct from event_id then return false; end if;
  generation_text:=e#>>'{inventory,generation}';
  if generation_text is null or generation_text !~ '^[1-9][0-9]{0,15}$'
    or not odin_authority.epoch_current(p_business,generation_text::bigint,false) then return false; end if;
  s:=e->'configured';
  if s='null' then return true; end if;
  if s->'businessId' is distinct from to_jsonb(p_business) or s->>'scope' is distinct from 'current_tenant_catalog'
    or s->>'attribute' is distinct from 'price' then return false; end if;
  return (select count(*)=1 from public.businesses tenant
    cross join lateral jsonb_array_elements(case when jsonb_typeof(to_jsonb(tenant.services))='array' then to_jsonb(tenant.services) else '[]' end) item
    where tenant.id=p_business and item->>'id'=s->>'serviceId' and item->'active'='true'
      and item->'price'=s->'value' and item->'currency'=s->'currency'
      and (item->>'businessId' is null or item->>'businessId'=p_business::text)
      and (item->>'business_id' is null or item->>'business_id'=p_business::text));
end $$;
revoke all on function public.odin_configured_result_current_v1(bigint,uuid,uuid,text,text,text,boolean) from public,anon,authenticated;
grant execute on function public.odin_configured_result_current_v1(bigint,uuid,uuid,text,text,text,boolean) to service_role;

-- Preserve the installed definitions, signatures and grants. Replace only
-- pinned blocks after validating the exact base bodies above.
do $patch$
declare v1 text; v2 text; identity_guard text; discovery text; original text; target regprocedure; def text;
  parent_lock text := $lock$
  if p_command in ('finalize','claim_delivery','withdraw_result','native_dispatch') and
     p_args->'resultReaderVersion' = '1'::jsonb and exists (
       select from public.odin_tasks q where q.id=p_task and q.business_id=p_business and q.conversation_id=p_conversation
         and q.knowledge_channel=p_channel and q.knowledge_account=p_account
         and q.knowledge_result->>'protocol'='configured-evidence-v1'
     ) then
    -- Compatible with ordinary business UPDATE; serializes business deletion
    -- before it can cascade into a conversation/task/outbox this transaction holds.
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return null; end if;
  end if;
$lock$;
begin
  target:='public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)'::regprocedure;
  select prosrc,pg_get_functiondef(oid) into strict original,def from pg_proc where oid=target;
  v1:=replace(original,E'begin\n  select * into c', E'begin\n'||parent_lock||'  select * into c');
  v1:=replace(v1,E'  if p_command=\'recover\' then return to_jsonb(t); end if;', $v1gate$
  if t.knowledge_result->>'protocol'='configured-evidence-v1' then
    if p_command in ('verified','model_attempt','checkpoint','fail','settle_delivery') then return null; end if;
    if p_command in ('claim','finalize','claim_delivery','withdraw_result')
      and p_args->'resultReaderVersion' is distinct from '1'::jsonb then return null; end if;
    if p_command in ('finalize','claim_delivery') and (
      not odin_authority.epoch_current(p_business,case when t.knowledge_result#>>'{inventory,generation}' ~ '^[1-9][0-9]{0,15}$'
        then (t.knowledge_result#>>'{inventory,generation}')::bigint end,true)
      or not public.odin_configured_result_current_v1(p_business,p_conversation,p_task,p_channel,p_account,
        t.knowledge_result_digest,false)) then return null; end if;
  end if;
  if p_command='recover' then return to_jsonb(t); end if;
$v1gate$);
  v1:=replace(v1, $a$not in ('evidence-first-v2','evidence-first-partial-v1')$a$,
    $b$not in ('evidence-first-v2','evidence-first-partial-v1','configured-evidence-v1')$b$);
  v1:=replace(v1,$a$if d.knowledge_state not in ('PENDING','FAILED') or d.attempt_count>=d.knowledge_max_attempts or not valid_authority$a$,
    $b$if d.knowledge_state not in ('PENDING','FAILED') or d.knowledge_configured_dispatch_fence is not null or d.attempt_count>=d.knowledge_max_attempts or not valid_authority$b$);
  if strpos(v1,'odin_configured_result_current_v1')=0 or strpos(v1,'knowledge_configured_dispatch_fence')=0
    or strpos(v1,'for key share')=0 then raise exception 'odin_authority_v1_patch_layout'; end if;
  execute replace(def,'$function$'||original||'$function$','$function$'||v1||'$function$');

  target:='public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)'::regprocedure;
  select prosrc,pg_get_functiondef(oid) into strict original,def from pg_proc where oid=target;
  v2:=replace(original,E'begin\n  select * into c', E'begin\n'||parent_lock||'  select * into c');
  v2:=replace(v2,$a$p_command in ('settle_delivery','reject_delivery','defer_delivery','claim_delivery')$a$,
    $b$p_command in ('settle_delivery','reject_delivery','defer_delivery','claim_delivery','native_dispatch')$b$);
  v2:=replace(v2,$a$  -- Factual settlement never grants send authority. Retain original sender and$a$, $v2gate$
  if p_command='native_dispatch' then
    if p_args->'resultReaderVersion' is distinct from '1'::jsonb or t.knowledge_state<>'FINALIZED'
      or t.knowledge_sequence<>c.knowledge_sequence or t.knowledge_expires_at<=clock_timestamp()
      or d.knowledge_kind<>'final' or d.knowledge_state<>'SENDING' or d.knowledge_lease_until is null
      or d.knowledge_lease_until<=clock_timestamp() or d.knowledge_terminal_reason is not null
      or d.knowledge_owner is distinct from p_args->>'owner' or d.knowledge_fence is distinct from (p_args->>'fence')::bigint
      or d.knowledge_configured_dispatch_fence is not null
      or t.knowledge_result_digest is distinct from p_args->>'resultDigest'
      or d.artifact->>'text' is distinct from t.knowledge_result->>'text'
      or t.knowledge_result->>'protocol' is distinct from 'configured-evidence-v1'
      or not odin_authority.epoch_current(p_business,case when t.knowledge_result#>>'{inventory,generation}' ~ '^[1-9][0-9]{0,15}$'
        then (t.knowledge_result#>>'{inventory,generation}')::bigint end,true)
      or not public.odin_configured_result_current_v1(p_business,p_conversation,p_task,p_channel,p_account,
        t.knowledge_result_digest,false)
      or least(d.knowledge_lease_until,t.knowledge_expires_at)<=clock_timestamp() then return null; end if;
    update public.odin_outbox set knowledge_configured_dispatch_fence=d.knowledge_fence where id=d.id;
    return 'true'::jsonb;
  end if;
  if p_command='settle_delivery' and t.knowledge_result->>'protocol'='configured-evidence-v1' then
    if p_args->>'outcome'='API_ACCEPTED' and d.knowledge_configured_dispatch_fence is distinct from (p_args->>'fence')::bigint
      then return null; end if;
    if p_args->>'outcome'='DEFINITIVELY_UNSENT' and d.knowledge_configured_dispatch_fence is not null
      then p_args:=jsonb_set(p_args,'{retryable}','false'); end if;
  end if;
  -- Factual settlement never grants send authority. Retain original sender and
$v2gate$);
  if strpos(v2,'set knowledge_configured_dispatch_fence=')=0 or strpos(v2,'for key share')=0
    or strpos(v2,$a$'claim_delivery','native_dispatch'$a$)=0 then raise exception 'odin_authority_v2_patch_layout'; end if;
  execute replace(def,'$function$'||original||'$function$','$function$'||v2||'$function$');

  target:='public.odin_guard_knowledge_identity_v1()'::regprocedure;
  select prosrc,pg_get_functiondef(oid) into strict original,def from pg_proc where oid=target;
  identity_guard:=replace(original,$a$old.knowledge_result->>'protocol' in ('evidence-first-v2','evidence-first-partial-v1')$a$,
    $b$old.knowledge_result->>'protocol' in ('evidence-first-v2','evidence-first-partial-v1','configured-evidence-v1')$b$);
  if identity_guard=original then raise exception 'odin_authority_identity_patch_layout'; end if;
  execute replace(def,'$function$'||original||'$function$','$function$'||identity_guard||'$function$');

  target:='public.odin_discover_knowledge_v2(text,integer)'::regprocedure;
  select prosrc,pg_get_functiondef(oid) into strict original,def from pg_proc where oid=target;
  discovery:=replace(original,$a$p_kind not in ('work','delivery')$a$,$b$p_kind not in ('work','delivery','authority_work','authority_delivery')$b$);
  discovery:=replace(discovery,$a$if p_kind='work' then$a$,$b$if p_kind in ('work','authority_work') then$b$);
  discovery:=replace(discovery,$a$and t.knowledge_expires_at>clock_timestamp()$a$,$b$and (
        t.knowledge_result is null or t.knowledge_result->>'protocol' in ('evidence-first-v2','evidence-first-partial-v1','safe-unavailable-v1')
        or (p_kind in ('authority_work','authority_delivery') and t.knowledge_result->>'protocol'='configured-evidence-v1'))
        and t.knowledge_expires_at>clock_timestamp()$b$);
  if strpos(discovery,$b$'authority_work','authority_delivery'$b$)=0 or strpos(discovery,'configured-evidence-v1')=0
    then raise exception 'odin_authority_discovery_patch_layout'; end if;
  execute replace(def,'$function$'||original||'$function$','$function$'||discovery||'$function$');
end $patch$;
commit;
