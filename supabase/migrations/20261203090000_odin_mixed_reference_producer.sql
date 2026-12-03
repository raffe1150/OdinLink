begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
set local search_path=pg_catalog,public;

-- A committed monotonic generation brackets tenant catalog/corpus reads.
-- This narrow service-only read also proves the producer migration exists.
create function public.odin_mixed_authority_generation_v1(p_business bigint) returns bigint
language sql stable security definer set search_path=pg_catalog as $$
  select authority_epoch from odin_authority.tenant_revision
    where business_id=p_business and active
      and current_setting('session_replication_role')='origin'
      and not has_table_privilege('service_role','public.knowledge_sources','TRUNCATE')
      and not has_table_privilege('service_role','public.businesses','TRUNCATE')
      and (select count(*)=4 from pg_trigger where tgenabled in ('O','A') and
        (tgrelid='public.businesses'::regclass and tgname in
          ('odin_service_catalog_write_guard','z_odin_catalog_version','z_odin_catalog_revision')
          or tgrelid='public.knowledge_sources'::regclass and tgname='z_odin_document_revision'))
$$;
revoke all on function public.odin_mixed_authority_generation_v1(bigint) from public,anon,authenticated;
grant execute on function public.odin_mixed_authority_generation_v1(bigint) to service_role;

create function odin_authority.mixed_input_revision(input jsonb) returns text
language sql immutable set search_path=pg_catalog as $$
  select encode(sha256(convert_to(string_agg(octet_length(field)::text||':'||field,'' order by position),'UTF8')),'hex')
    from (
      select * from (values (1::bigint,input->>'question'),(2,input->>'language'),
        (3,coalesce(input->>'interpretation',''))) initial(position,field)
      union all
      select h.ord*2+2,h.row->>'role' from jsonb_array_elements(input->'history') with ordinality h(row,ord)
      union all
      select h.ord*2+3,h.row->>'content' from jsonb_array_elements(input->'history') with ordinality h(row,ord)
    ) fields
$$;

create function odin_authority.mixed_catalog_current(p_business bigint, pins jsonb) returns boolean
language sql stable security invoker set search_path=pg_catalog as $$
  select jsonb_typeof(pins)='array' and jsonb_array_length(pins)<=2 and
    (select count(distinct pin->>'attribute')=count(*) and count(distinct pin->>'serviceId')<=1
      from jsonb_array_elements(pins) pin) and
    not exists (select from jsonb_array_elements(pins) pin where
      pin->'businessId' is distinct from to_jsonb(p_business)
      or pin->>'scope' is distinct from 'current_tenant_catalog'
      or coalesce(pin->>'attribute','') not in ('price','duration')
      or coalesce(pin->>'serviceId','') !~ '^[A-Za-z0-9:_-]{1,160}$'
      or not exists (select from public.businesses b where b.id=p_business and
        (select count(*)=1 from jsonb_array_elements(b.services) item where item->>'id'=pin->>'serviceId')
        and exists(select from jsonb_array_elements(b.services) item where item->>'id'=pin->>'serviceId' and item->'active'='true'
          and (item->>'businessId' is null or item->>'businessId'=p_business::text)
          and (item->>'business_id' is null or item->>'business_id'=p_business::text)
          and case pin->>'attribute'
            when 'price' then coalesce(item->'price'=pin->'value' and item->'currency'=pin->'currency',false)
            when 'duration' then coalesce(pin->>'unit'='minutes' and
              coalesce(nullif(item->'durationMinutes','null'),nullif(item->'duration_minutes','null'),nullif(item->'duration','null'))
                =pin->'value',false)
            else false end)))
$$;
revoke all on function odin_authority.mixed_input_revision(jsonb),odin_authority.mixed_catalog_current(bigint,jsonb)
  from public,anon,authenticated;
grant execute on function odin_authority.mixed_input_revision(jsonb),odin_authority.mixed_catalog_current(bigint,jsonb) to service_role;

do $patch$
declare pin record; proc pg_proc%rowtype; definition text; updated text; original text;
  parent_lock text := $lock$
  if p_command='verified' and p_args#>>'{result,protocol}'='configured-evidence-v1' then
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return null; end if;
  end if;
$lock$;
  accept_block text := $accept$
    if result->>'protocol'='configured-evidence-v1' then
      if p_args->'resultReaderVersion' is distinct from '1'::jsonb or not t.knowledge_publication_v2
        or t.knowledge_model_attempts<2 or t.knowledge_fence>t.knowledge_run_attempts
        or t.knowledge_result is not null or result->'independentlyVerified' is distinct from 'true'::jsonb
        or jsonb_typeof(result->'completeRequiredFacts') is distinct from 'boolean'
        or jsonb_typeof(result->'configured') is distinct from 'array'
        or jsonb_typeof(result->'coverage') is distinct from 'array'
        or jsonb_array_length(result->'coverage') not between 2 and 12
        or jsonb_array_length(result->'sources') not between 1 and 9
        or (result-array['protocol','text','independentlyVerified','completeRequiredFacts','binding','configured','sources','inventory','coverage'])<>'{}'::jsonb
        or result#>'{binding,scope,businessId}' is distinct from to_jsonb(p_business)
        or result#>>'{binding,scope,conversationId}' is distinct from p_conversation::text
        or result#>>'{binding,scope,channel}' is distinct from p_channel
        or result#>>'{binding,scope,providerAccount}' is distinct from p_account
        or result#>>'{binding,turnId}' is distinct from t.knowledge_turn_id::text
        or result#>'{binding,sequence}' is distinct from to_jsonb(t.knowledge_sequence)
        or result#>>'{binding,inputRevision}' is distinct from odin_authority.mixed_input_revision(t.payload)
        or not exists (select from public.odin_inbox i where i.id=t.knowledge_inbox_id and i.business_id=p_business
          and i.conversation_id=p_conversation and i.channel=p_channel and i.provider_scope=p_account
          and i.provider_event_id=result#>>'{binding,eventId}')
        or jsonb_typeof(p_args->'configuredResultBytes') is distinct from 'string'
        or octet_length(p_args->>'configuredResultBytes')>40000
        or (p_args->>'configuredResultBytes')::jsonb is distinct from result
        then return null; end if;
      -- Same anchor lock used by finalization and native dispatch. Concurrent
      -- writers cannot commit between this comparison and result acceptance.
      if odin_authority.epoch_current(p_business,case when result#>>'{inventory,generation}' ~ '^[1-9][0-9]{0,15}$'
          then (result#>>'{inventory,generation}')::bigint end,true) is not true
        or public.odin_mixed_authority_generation_v1(p_business) is null
        or not odin_authority.mixed_catalog_current(p_business,result->'configured')
        or exists (select from public.knowledge_sources s where s.business_id=p_business and s.status<>'deleted'
          and (s.status<>'ready' or not exists (select from jsonb_array_elements(result->'sources') as pin(row) where pin.row->>'id'=s.id::text)))
        or jsonb_array_length(result->'sources')<>(select count(*) from public.knowledge_sources s
          where s.business_id=p_business and s.status='ready')
        or (select count(distinct pin.row->>'id')<>count(*) from jsonb_array_elements(result->'sources') as pin(row))
        or exists (select from jsonb_array_elements(result->'sources') as pin(row)
          where coalesce(pin.row->>'revision','') !~ '^[a-f0-9]{64}$') then return null; end if;
      if least(t.knowledge_lease_until,t.knowledge_expires_at)<=clock_timestamp() then return null; end if;
      update public.odin_tasks set knowledge_result=result,
        knowledge_result_digest=encode(sha256(convert_to(p_args->>'configuredResultBytes','UTF8')),'hex'),
        knowledge_state='VERIFIED',task_revision=task_revision+1 where id=t.id returning * into t;
      return to_jsonb(t);
    end if;
$accept$;
begin
  for pin in select * from (values
    ('public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)','6ab38a5b9bc06c7defee74cb153890b72431af2d74d2d46927e456a4fed53fc8','v1'),
    ('public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)','1fb5558a481f86643c6132975c75b5b60b843a1bd103fd467dccddb93d289f30','v2'),
    ('public.odin_configured_result_current_v1(bigint,uuid,uuid,text,text,text,boolean)','108ae7ca69eb4523f59b72a85b096968f89d093cb5626689990e6fef828324fa','current')
  ) expected(signature,sha,kind) loop
    select * into proc from pg_proc where oid=to_regprocedure(pin.signature);
    if not found or proc.prosecdef or encode(sha256(convert_to(proc.prosrc,'UTF8')),'hex')<>pin.sha
      or not has_function_privilege('service_role',proc.oid,'execute') or has_function_privilege('anon',proc.oid,'execute')
      or has_function_privilege('authenticated',proc.oid,'execute') then raise exception 'odin_mixed_producer_preflight: %',pin.signature;
    end if;
    original:=proc.prosrc;
    definition:=pg_get_functiondef(proc.oid);
    if pin.kind='current' then
      updated:=replace(original,$old$  s:=e->'configured';$old$,$mixed$
  s:=e->'configured';
  if jsonb_typeof(s)='array' then return odin_authority.mixed_catalog_current(p_business,s); end if;
$mixed$);
    else
      updated:=replace(original,E'\nbegin\n',E'\nbegin\n'||parent_lock);
      if pin.kind='v1' then
        updated:=replace(updated,$legacy$    if (result-array['protocol','independentlyVerified','completeRequiredFacts','text','sources'])$legacy$,
          accept_block||$legacy$    if (result-array['protocol','independentlyVerified','completeRequiredFacts','text','sources'])$legacy$);
      end if;
    end if;
    if updated=original or (pin.kind='v1' and strpos(updated,'mixed_input_revision(t.payload)')=0)
      or (pin.kind<>'current' and strpos(updated,'p_args#>>''{result,protocol}''')=0)
      then raise exception 'odin_mixed_producer_patch_layout: %',pin.signature; end if;
    execute replace(definition,'$function$'||original||'$function$','$function$'||updated||'$function$');
  end loop;
end $patch$;
commit;
