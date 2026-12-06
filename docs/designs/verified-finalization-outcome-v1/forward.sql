-- Reviewed package only. Baseline reconstructed in disposable PostgreSQL 17.
-- Verify complete installed production definitions and ACLs before release.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';
set local statement_timeout='30s';

do $finalization_guard$
declare pin record; proc pg_proc%rowtype;
begin
  for pin in select * from (values
    ('public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)','3442520e00593942f4ed7c611708bb7d60f87b81b10edeb47394028aba4ad3f3'),
    ('public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)','939efa2f026837cc857f5609eba8352dc35520f910f764f99f534f08ee20cb8b')
  ) expected(signature,sha) loop
    select * into proc from pg_proc where oid=to_regprocedure(pin.signature);
    if not found or encode(sha256(convert_to(pg_get_functiondef(proc.oid),'UTF8')),'hex')<>pin.sha
      or pg_get_userbyid(proc.proowner)<>'postgres'
      or proc.proacl is null or exists (
        select from aclexplode(proc.proacl) acl
        where acl.grantor<>proc.proowner or acl.is_grantable
          or acl.privilege_type<>'EXECUTE'
          or acl.grantee not in (proc.proowner,'service_role'::regrole)
      )
      or not has_function_privilege('service_role',proc.oid,'execute')
      or has_function_privilege('anon',proc.oid,'execute')
      or has_function_privilege('authenticated',proc.oid,'execute')
    then raise exception 'odin_finalization_outcome_fingerprint: %',pin.signature;
    end if;
  end loop;
end $finalization_guard$;

do $update_definition$
declare oid_ regprocedure:='public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)'::regprocedure;
  definition text:=pg_get_functiondef(oid_); original text; body text;
begin
  select prosrc into strict original from pg_proc where oid=oid_;
  body:=original;
  body:=replace(body,$before$declare c public.odin_conversations%rowtype; t public.odin_tasks%rowtype;
  d public.odin_outbox%rowtype; n timestamptz; receipt jsonb:=p_args->'authority';
  owner_id text:=p_args->>'owner'; lease_ms integer; stage integer; previous_stage integer;
  body text; kind text; valid_authority boolean; result jsonb; key text; final_only boolean; safe_text text;
begin

  if p_command='verified' and p_args#>>'{result,protocol}'='configured-evidence-v1' then
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return null; end if;
  end if;

  if p_command in ('finalize','claim_delivery','withdraw_result','native_dispatch') and
     p_args->'resultReaderVersion' = '1'::jsonb and exists (
$before$,$after$declare c public.odin_conversations%rowtype; t public.odin_tasks%rowtype;
  d public.odin_outbox%rowtype; n timestamptz; receipt jsonb:=p_args->'authority';
  owner_id text:=p_args->>'owner'; lease_ms integer; stage integer; previous_stage integer;
  body text; kind text; valid_authority boolean; result jsonb; key text; final_only boolean; safe_text text;
  outcome_v1 boolean:=p_command='finalize_outcome_v1';
  checked_at timestamptz; refused text; commit_checked_at timestamptz; inserted_outbox bigint;
begin
  if outcome_v1 then p_command:='finalize'; end if;

  if p_command='verified' and p_args#>>'{result,protocol}'='configured-evidence-v1' then
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  end if;

  if p_command in ('finalize','claim_delivery','withdraw_result','native_dispatch') and
     p_args->'resultReaderVersion' = '1'::jsonb and exists (
$after$);
  body:=replace(body,$before$     ) then
    -- Compatible with ordinary business UPDATE; serializes business deletion
    -- before it can cascade into a conversation/task/outbox this transaction holds.
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return null; end if;
  end if;
  select * into c from public.odin_conversations where business_id=p_business and id=p_conversation for update;
  if not found then return null; end if;
  select * into t from public.odin_tasks where business_id=p_business and conversation_id=p_conversation and id=p_task
    and knowledge_channel=p_channel and knowledge_account=p_account and task_type='knowledge_async_v1'
    and knowledge_turn_id is not null for update;
  if not found then return null; end if;
  n:=clock_timestamp();
  if c.knowledge_channel is distinct from p_channel or c.knowledge_account is distinct from p_account then return null; end if;
  if t.knowledge_sequence<>c.knowledge_sequence then
    update public.odin_tasks set knowledge_state='SUPERSEDED',knowledge_owner=null,knowledge_lease_until=null where id=t.id and knowledge_state not in ('FAILED','EXPIRED','SUPERSEDED');
    update public.odin_outbox set knowledge_state='SUPERSEDED' where knowledge_task_id=t.id and knowledge_state in ('PENDING','FAILED');
    -- An in-flight send cannot be recalled. Preserve it for factual settlement;
    -- expired sending leases become uncertain below/on the next recovery scan.
    if p_command<>'settle_delivery' then
      update public.odin_outbox set knowledge_state='UNCERTAIN',knowledge_owner=null,knowledge_lease_until=null
        where knowledge_task_id=t.id and knowledge_state='SENDING' and knowledge_lease_until<=n;
      return null; end if;
  end if;
  update public.odin_outbox set knowledge_state='UNCERTAIN',knowledge_owner=null,knowledge_lease_until=null
    where knowledge_task_id=t.id and knowledge_state='SENDING' and knowledge_lease_until<=n;
  if t.knowledge_expires_at<=n then
    update public.odin_tasks set knowledge_state='EXPIRED',knowledge_owner=null,knowledge_lease_until=null
      where id=t.id and knowledge_state in ('ACCEPTED','RUNNING','VERIFIED');
    update public.odin_outbox set knowledge_state='EXPIRED' where knowledge_task_id=t.id and knowledge_state in ('PENDING','FAILED');
    return null;
  end if;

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

  if p_command in ('verified','withdraw_result') and t.knowledge_publication_v2 then
$before$,$after$     ) then
    -- Compatible with ordinary business UPDATE; serializes business deletion
    -- before it can cascade into a conversation/task/outbox this transaction holds.
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  end if;
  select * into c from public.odin_conversations where business_id=p_business and id=p_conversation for update;
  if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  select * into t from public.odin_tasks where business_id=p_business and conversation_id=p_conversation and id=p_task
    and knowledge_channel=p_channel and knowledge_account=p_account and task_type='knowledge_async_v1'
    and knowledge_turn_id is not null for update;
  if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  n:=clock_timestamp();
  if c.knowledge_channel is distinct from p_channel or c.knowledge_account is distinct from p_account
    or (outcome_v1 and receipt->>'conversationKey' is distinct from c.conversation_key) then
    return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end;
  end if;
  if t.knowledge_sequence<>c.knowledge_sequence then
    update public.odin_tasks set knowledge_state='SUPERSEDED',knowledge_owner=null,knowledge_lease_until=null where id=t.id and knowledge_state not in ('FAILED','EXPIRED','SUPERSEDED');
    update public.odin_outbox set knowledge_state='SUPERSEDED' where knowledge_task_id=t.id and knowledge_state in ('PENDING','FAILED');
    -- An in-flight send cannot be recalled. Preserve it for factual settlement;
    -- expired sending leases become uncertain below/on the next recovery scan.
    if p_command<>'settle_delivery' then
      update public.odin_outbox set knowledge_state='UNCERTAIN',knowledge_owner=null,knowledge_lease_until=null
        where knowledge_task_id=t.id and knowledge_state='SENDING' and knowledge_lease_until<=n;
      return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','CONVERSATION_SUPERSEDED') end; end if;
  end if;
  update public.odin_outbox set knowledge_state='UNCERTAIN',knowledge_owner=null,knowledge_lease_until=null
    where knowledge_task_id=t.id and knowledge_state='SENDING' and knowledge_lease_until<=n;
  if t.knowledge_expires_at<=n then
    update public.odin_tasks set knowledge_state='EXPIRED',knowledge_owner=null,knowledge_lease_until=null
      where id=t.id and knowledge_state in ('ACCEPTED','RUNNING','VERIFIED');
    update public.odin_outbox set knowledge_state='EXPIRED' where knowledge_task_id=t.id and knowledge_state in ('PENDING','FAILED');
    return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','HARD_DEADLINE_EXPIRED') end;
  end if;

  if t.knowledge_result->>'protocol'='configured-evidence-v1' then
    if p_command in ('verified','model_attempt','checkpoint','fail','settle_delivery') then return null; end if;
    if p_command in ('claim','finalize','claim_delivery','withdraw_result')
      and p_args->'resultReaderVersion' is distinct from '1'::jsonb then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','CONFIGURED_AUTHORITY_MISMATCH') end; end if;
    if p_command in ('finalize','claim_delivery') and (
      not odin_authority.epoch_current(p_business,case when t.knowledge_result#>>'{inventory,generation}' ~ '^[1-9][0-9]{0,15}$'
        then (t.knowledge_result#>>'{inventory,generation}')::bigint end,true)
      or not public.odin_configured_result_current_v1(p_business,p_conversation,p_task,p_channel,p_account,
        t.knowledge_result_digest,false)) then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','CONFIGURED_AUTHORITY_MISMATCH') end; end if;
  end if;
  if p_command='recover' then return to_jsonb(t); end if;

  if p_command in ('verified','withdraw_result') and t.knowledge_publication_v2 then
$after$);
  body:=replace(body,$before$      update public.odin_tasks set knowledge_state='FAILED',knowledge_owner=null,knowledge_lease_until=null where id=t.id; return null; end if;
    update public.odin_tasks set knowledge_state=case when knowledge_state='VERIFIED' then 'VERIFIED' else 'RUNNING' end,
      knowledge_fence=knowledge_fence+1,knowledge_owner=owner_id,knowledge_lease_until=least(n+lease_ms*interval '1 millisecond',knowledge_expires_at),
      knowledge_run_attempts=knowledge_run_attempts+case when final_only then 0 else 1 end,task_revision=task_revision+1 where id=t.id returning * into t;
    return to_jsonb(t);
  end if;
  if p_command in ('renew','model_attempt','checkpoint','verified','fail','finalize') then
    if t.knowledge_state not in ('RUNNING','VERIFIED') or t.knowledge_owner is distinct from owner_id or
       t.knowledge_fence is distinct from (p_args->>'fence')::bigint or t.knowledge_lease_until is null or t.knowledge_lease_until<=n then return null; end if;
$before$,$after$      update public.odin_tasks set knowledge_state='FAILED',knowledge_owner=null,knowledge_lease_until=null where id=t.id; return null; end if;
    update public.odin_tasks set knowledge_state=case when knowledge_state='VERIFIED' then 'VERIFIED' else 'RUNNING' end,
      knowledge_fence=knowledge_fence+1,knowledge_owner=owner_id,knowledge_lease_until=least(n+lease_ms*interval '1 millisecond',knowledge_expires_at),
      knowledge_run_attempts=knowledge_run_attempts+case when final_only then 0 else 1 end,task_revision=task_revision+1 where id=t.id returning * into t;
    return to_jsonb(t)||case when p_args->'finalizationOutcomeVersion'='1'::jsonb
      then '{"finalizationOutcomeVersion":1}'::jsonb else '{}'::jsonb end;
  end if;
  if outcome_v1 then
    if t.knowledge_state not in ('VERIFIED','FINALIZED') or t.knowledge_result is null
      or t.knowledge_result_digest is null or (receipt->>'resultDigest') is distinct from t.knowledge_result_digest then
      return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','RESULT_OR_DIGEST_MISMATCH');
    end if;
    if t.knowledge_state='VERIFIED' then
      if t.knowledge_owner is distinct from owner_id or t.knowledge_lease_until is null
        or t.knowledge_lease_until<=n then
        return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','INVALID_LEASE');
      end if;
      if not coalesce(pg_input_is_valid(p_args->>'fence','bigint'),false) then
        return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','STALE_FENCE');
      end if;
      if t.knowledge_fence is distinct from (p_args->>'fence')::bigint then
        return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','STALE_FENCE');
      end if;
    end if;
    if not coalesce(pg_input_is_valid(receipt->>'sequence','bigint'),false)
      or not coalesce(pg_input_is_valid(receipt->>'businessId','bigint'),false)
      or not coalesce(pg_input_is_valid(receipt->>'checkedAt','timestamp with time zone'),false) then
      return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED');
    end if;
    checked_at:=(receipt->>'checkedAt')::timestamptz;
    if not coalesce(receipt->'allowed'='true'::jsonb and receipt->>'taskId'=t.id::text
      and receipt->>'turnId'=t.knowledge_turn_id::text and (receipt->>'sequence')::bigint=c.knowledge_sequence
      and (receipt->>'businessId')::bigint=p_business and receipt->>'channel'=p_channel
      and receipt->>'account'=p_account and receipt->>'conversationId'=p_conversation::text
      and receipt->>'phase'='finalize',false) then
      return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED');
    end if;
    if checked_at<n-interval '1 second' then
      return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','AUTHORITY_RECEIPT_EXPIRED');
    elsif checked_at>n then
      return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','AUTHORITY_RECEIPT_FUTURE');
    end if;
    if t.knowledge_state='FINALIZED' then
      if exists (select from public.odin_outbox e where e.business_id=p_business and e.conversation_id=p_conversation
        and e.knowledge_task_id=p_task and e.channel=p_channel and e.knowledge_kind='final'
        and e.recipient_key=c.conversation_key and e.delivery_key='knowledge:v1:'||t.knowledge_turn_id::text||':final'
        and e.artifact=jsonb_build_object('text',t.knowledge_result->>'text','requiresLiveAuthorization',true)) then
        return jsonb_build_object('finalizationOutcomeVersion',1,'kind','ALREADY_COMMITTED');
      end if;
      return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','RESULT_OR_DIGEST_MISMATCH');
    end if;
  end if;
  if p_command in ('renew','model_attempt','checkpoint','verified','fail','finalize') then
    if t.knowledge_state not in ('RUNNING','VERIFIED') or t.knowledge_owner is distinct from owner_id or
       t.knowledge_fence is distinct from (p_args->>'fence')::bigint or t.knowledge_lease_until is null or t.knowledge_lease_until<=n then return null; end if;
$after$);
  body:=replace(body,$before$        task_revision=task_revision+1 where id=t.id returning * into t;
      return to_jsonb(t);
    end if;
    if p_command='finalize' then
      if t.knowledge_state<>'VERIFIED' or t.knowledge_result is null or not valid_authority then return null; end if;
      kind:='final'; body:=t.knowledge_result->>'text';
    elsif p_command='progress' then
      if t.knowledge_state not in ('ACCEPTED','RUNNING','VERIFIED') then return null; end if;
      kind:='progress'; body:=p_args->>'text';
$before$,$after$        task_revision=task_revision+1 where id=t.id returning * into t;
      return to_jsonb(t);
    end if;
    if p_command='finalize' then
      if t.knowledge_state<>'VERIFIED' or t.knowledge_result is null or not valid_authority then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
      kind:='final'; body:=t.knowledge_result->>'text';
    elsif p_command='progress' then
      if t.knowledge_state not in ('ACCEPTED','RUNNING','VERIFIED') then return null; end if;
      kind:='progress'; body:=p_args->>'text';
$after$);
  body:=replace(body,$before$      key:='knowledge:v1:'||t.knowledge_turn_id::text||':'||kind;
      -- Separate progress/final keys; caller cannot select another recipient.
      -- Recipient key is a scoped conversation reference, resolved by the future
      -- transport bridge. Never pass this directly as a provider recipient ID.
      insert into public.odin_outbox(business_id,conversation_id,schema_version,channel,recipient_key,delivery_key,artifact,status,attempt_count,
        knowledge_task_id,knowledge_kind,knowledge_state)
      values(p_business,p_conversation,1,p_channel,c.conversation_key,key,
        jsonb_build_object('text',body,'requiresLiveAuthorization',true),'pending',0,t.id,kind,'PENDING')
      on conflict (business_id,knowledge_task_id,knowledge_kind) where knowledge_task_id is not null do nothing;
      select * into d from public.odin_outbox where business_id=p_business and knowledge_task_id=t.id and knowledge_kind=kind;
      if p_command='finalize' then
        if clock_timestamp()>=t.knowledge_expires_at or clock_timestamp()>=t.knowledge_lease_until
          or (receipt->>'checkedAt')::timestamptz<clock_timestamp()-interval '1 second' then
          raise exception 'knowledge_authority_expired_during_commit'; end if;
        update public.odin_tasks set knowledge_state='FINALIZED',knowledge_owner=null,knowledge_lease_until=null,task_revision=task_revision+1 where id=t.id;
        update public.odin_outbox set knowledge_state='SUPERSEDED' where knowledge_task_id=t.id and knowledge_kind='progress' and knowledge_state in ('PENDING','FAILED');
      end if;
      return to_jsonb(d);
    end if;
    select * into d from public.odin_outbox where id=(p_args->>'deliveryId')::uuid and business_id=p_business and knowledge_task_id=t.id for update;
    if not found then return null; end if;
$before$,$after$      key:='knowledge:v1:'||t.knowledge_turn_id::text||':'||kind;
      -- Separate progress/final keys; caller cannot select another recipient.
      -- Recipient key is a scoped conversation reference, resolved by the future
      -- transport bridge. Never pass this directly as a provider recipient ID.
      begin
        insert into public.odin_outbox(business_id,conversation_id,schema_version,channel,recipient_key,delivery_key,artifact,status,attempt_count,
          knowledge_task_id,knowledge_kind,knowledge_state)
        values(p_business,p_conversation,1,p_channel,c.conversation_key,key,
          jsonb_build_object('text',body,'requiresLiveAuthorization',true),'pending',0,t.id,kind,'PENDING')
        on conflict (business_id,knowledge_task_id,knowledge_kind) where knowledge_task_id is not null do nothing;
        if outcome_v1 then get diagnostics inserted_outbox=row_count; end if;
        select * into d from public.odin_outbox where business_id=p_business and knowledge_task_id=t.id and knowledge_kind=kind;
        if p_command='finalize' then
          if outcome_v1 and (inserted_outbox<>1 or d.id is null or d.conversation_id is distinct from p_conversation or d.channel is distinct from p_channel
            or d.recipient_key is distinct from c.conversation_key or d.delivery_key is distinct from key
            or d.artifact is distinct from jsonb_build_object('text',body,'requiresLiveAuthorization',true)) then
            refused:='RESULT_OR_DIGEST_MISMATCH';
            raise sqlstate 'P0F01';
          end if;
          if not outcome_v1 and (clock_timestamp()>=t.knowledge_expires_at or clock_timestamp()>=t.knowledge_lease_until
            or (receipt->>'checkedAt')::timestamptz<clock_timestamp()-interval '1 second') then
            raise exception 'knowledge_authority_expired_during_commit'; end if;
          update public.odin_tasks set knowledge_state='FINALIZED',knowledge_owner=null,knowledge_lease_until=null,task_revision=task_revision+1 where id=t.id;
          update public.odin_outbox set knowledge_state='SUPERSEDED' where knowledge_task_id=t.id and knowledge_kind='progress' and knowledge_state in ('PENDING','FAILED');
          if outcome_v1 then
            -- Failure here rolls back the insert and all final/progress state changes.
            commit_checked_at:=clock_timestamp();
            refused:=case when commit_checked_at>=t.knowledge_expires_at then 'HARD_DEADLINE_EXPIRED'
              when commit_checked_at>=t.knowledge_lease_until then 'INVALID_LEASE'
              when checked_at<commit_checked_at-interval '1 second' then 'AUTHORITY_RECEIPT_EXPIRED'
              when checked_at>commit_checked_at then 'AUTHORITY_RECEIPT_FUTURE' end;
            if refused is not null then raise sqlstate 'P0F01'; end if;
            return jsonb_build_object('finalizationOutcomeVersion',1,'kind','COMMITTED','delivery',to_jsonb(d));
          end if;
        end if;
      exception when sqlstate 'P0F01' then
        if not outcome_v1 or refused is null then raise; end if;
        return jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason',refused);
      end;
      return to_jsonb(d);
    end if;
    select * into d from public.odin_outbox where id=(p_args->>'deliveryId')::uuid and business_id=p_business and knowledge_task_id=t.id for update;
    if not found then return null; end if;
$after$);
  execute replace(definition,'$function$'||original||'$function$','$function$'||body||'$function$');
end $update_definition$;

do $update_definition$
declare oid_ regprocedure:='public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)'::regprocedure;
  definition text:=pg_get_functiondef(oid_); original text; body text;
begin
  select prosrc into strict original from pg_proc where oid=oid_;
  body:=original;
  body:=replace(body,$before$
declare c public.odin_conversations%rowtype; t public.odin_tasks%rowtype; d public.odin_outbox%rowtype;
  r jsonb; n timestamptz; delay_ms integer; late boolean;
begin

  if p_command='verified' and p_args#>>'{result,protocol}'='configured-evidence-v1' then
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return null; end if;
  end if;

  if p_command in ('finalize','claim_delivery','withdraw_result','native_dispatch') and
     p_args->'resultReaderVersion' = '1'::jsonb and exists (
$before$,$after$
declare c public.odin_conversations%rowtype; t public.odin_tasks%rowtype; d public.odin_outbox%rowtype;
  r jsonb; n timestamptz; delay_ms integer; late boolean;
  outcome_v1 boolean:=p_command='finalize_outcome_v1';
begin

  if p_command='verified' and p_args#>>'{result,protocol}'='configured-evidence-v1' then
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  end if;

  if p_command in ('finalize','finalize_outcome_v1','claim_delivery','withdraw_result','native_dispatch') and
     p_args->'resultReaderVersion' = '1'::jsonb and exists (
$after$);
  body:=replace(body,$before$     ) then
    -- Compatible with ordinary business UPDATE; serializes business deletion
    -- before it can cascade into a conversation/task/outbox this transaction holds.
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return null; end if;
  end if;
  select * into c from public.odin_conversations where business_id=p_business and id=p_conversation for update;
  if not found then return null; end if;
  if p_command not in ('cleanup','settle_delivery','reject_delivery','defer_delivery') and
    (c.knowledge_channel is distinct from p_channel or c.knowledge_account is distinct from p_account) then return null; end if;
  select * into t from public.odin_tasks where business_id=p_business and conversation_id=p_conversation and id=p_task
    and task_type='knowledge_async_v1' and knowledge_channel=p_channel and knowledge_account=p_account
    and knowledge_turn_id is not null for update;
  if not found then return null; end if;
  n:=clock_timestamp();
  if p_command in ('settle_delivery','reject_delivery','defer_delivery','claim_delivery','native_dispatch') then
    select * into d from public.odin_outbox where business_id=p_business and conversation_id=p_conversation
      and knowledge_task_id=p_task and channel=p_channel and id=(p_args->>'deliveryId')::uuid for update;
$before$,$after$     ) then
    -- Compatible with ordinary business UPDATE; serializes business deletion
    -- before it can cascade into a conversation/task/outbox this transaction holds.
    perform 1 from public.businesses where id=p_business for key share;
    if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  end if;
  select * into c from public.odin_conversations where business_id=p_business and id=p_conversation for update;
  if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  if p_command not in ('cleanup','settle_delivery','reject_delivery','defer_delivery') and
    (c.knowledge_channel is distinct from p_channel or c.knowledge_account is distinct from p_account) then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  select * into t from public.odin_tasks where business_id=p_business and conversation_id=p_conversation and id=p_task
    and task_type='knowledge_async_v1' and knowledge_channel=p_channel and knowledge_account=p_account
    and knowledge_turn_id is not null for update;
  if not found then return case when outcome_v1 then jsonb_build_object('finalizationOutcomeVersion',1,'kind','REFUSED','reason','SCOPE_OR_BINDING_REFUSED') end; end if;
  n:=clock_timestamp();
  if p_command in ('settle_delivery','reject_delivery','defer_delivery','claim_delivery','native_dispatch') then
    select * into d from public.odin_outbox where business_id=p_business and conversation_id=p_conversation
      and knowledge_task_id=p_task and channel=p_channel and id=(p_args->>'deliveryId')::uuid for update;
$after$);
  execute replace(definition,'$function$'||original||'$function$','$function$'||body||'$function$');
end $update_definition$;

do $finalization_guard$
declare pin record; proc pg_proc%rowtype;
begin
  for pin in select * from (values
    ('public.odin_transition_knowledge_v1(bigint,uuid,uuid,text,text,text,jsonb)','07635abc09302dd65a33cf1ac3b1c18503d05e128e32f4d9cf78c63e977f30b6'),
    ('public.odin_transition_knowledge_v2(bigint,uuid,uuid,text,text,text,jsonb)','908e08cbab8892e78403c52649718c08b2cea5a95c79d039ef42a01be5d38d08')
  ) expected(signature,sha) loop
    select * into proc from pg_proc where oid=to_regprocedure(pin.signature);
    if not found or encode(sha256(convert_to(pg_get_functiondef(proc.oid),'UTF8')),'hex')<>pin.sha
      or pg_get_userbyid(proc.proowner)<>'postgres'
      or proc.proacl is null or exists (
        select from aclexplode(proc.proacl) acl
        where acl.grantor<>proc.proowner or acl.is_grantable
          or acl.privilege_type<>'EXECUTE'
          or acl.grantee not in (proc.proowner,'service_role'::regrole)
      )
      or not has_function_privilege('service_role',proc.oid,'execute')
      or has_function_privilege('anon',proc.oid,'execute')
      or has_function_privilege('authenticated',proc.oid,'execute')
    then raise exception 'odin_finalization_outcome_fingerprint: %',pin.signature;
    end if;
  end loop;
end $finalization_guard$;

commit;
