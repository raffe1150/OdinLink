-- READ-ONLY preflight for conversation-stage-v2. One read-only, repeatable-read transaction; no writes; no customer content; no
-- credential, approval reference or provider project id is output (the project is reported only as a short SHA-256 fingerprint).
-- Run as a read-only role with psql, for the intended production account and business:
--   psql -X -qAt -v ON_ERROR_STOP=1 -v account='<operator account id>' -v business=3 -f preflight-readonly.sql
-- Before applying: function.bodyState = base-sol-routing-stage-v1 (md5 0a3fdc69c18452b1795ac68b80393141), stageUniqueness = true, conversation exposure
-- held/unknown = 0, admission.reservationAdmissible = true, and general.worstCaseGeneralTurnFits = true (effective turn cap >= routing
-- maximum 100000000 + conversation maximum 45360000). A smaller cap is safe (the conversation hold is denied and the customer gets the
-- unpaid recovery reply) but must never be raised as part of this package. After applying: bodyState = conversation-stage-v2 with an
-- identical acl / owner / securityDefiner / config, and unchanged exposure.
begin transaction isolation level repeatable read read only;
with p as (select :'account'::text as account, (:'business')::bigint as business, clock_timestamp() as now_at),
 o as (select x.* from ai_money.operators x, p where x.account_id=p.account),
 per as (select x.* from ai_money.periods x, p where x.account_id=p.account and x.starts_at<=p.now_at and x.ends_at>p.now_at),
 e as (select x.* from ai_money.entitlements x, p where x.account_id=p.account and x.business_id=p.business
  and x.period_id=(select period_id from per order by period_id limit 1)),
 pl as (select x.* from ai_money.plans x, e where x.account_id=e.account_id and x.plan_key=e.plan_key and x.revision=e.plan_revision),
 eff as (select
  case when (select plan_key from e) is null then (select request_nano_usd from o) else least((select request_nano_usd from o),(select request_nano_usd from pl)) end as request_cap,
  case when (select plan_key from e) is null then (select turn_nano_usd from o) else least((select turn_nano_usd from o),(select turn_nano_usd from pl)) end as turn_cap,
  case when (select plan_key from e) is null then (select tenant_nano_usd from e) when (select enabled from pl)
   then least(coalesce((select tenant_nano_usd from e),(select allowance_nano_usd from pl)),(select allowance_nano_usd from pl)) end as tenant_cap),
 c as (select
  ai_money.counter_value(p.account,jsonb_build_array('account'),'total') as account_total,
  ai_money.counter_value(p.account,jsonb_build_array('account'),'held') as account_held,
  ai_money.counter_value(p.account,jsonb_build_array('period',(select period_id from per order by period_id limit 1)),'known') as period_known,
  ai_money.counter_value(p.account,jsonb_build_array('tenant-period',p.business,(select period_id from per order by period_id limit 1)),'known') as tenant_period_known,
  ai_money.counter_value(p.account,jsonb_build_array('tenant',p.business),'held') as tenant_held from p)
select jsonb_build_object(
 'scope',jsonb_build_object('businessId',(select business from p),'accountFound',exists(select 1 from o),'evaluatedAt',(select now_at from p)),
 'function',(select jsonb_build_object('md5',md5(f.prosrc),'sha256',encode(sha256(convert_to(f.prosrc,'UTF8')),'hex'),
   'bodyState',case md5(f.prosrc) when '0a3fdc69c18452b1795ac68b80393141' then 'base-sol-routing-stage-v1' when '332d2301485069b4f56e84b5df924292' then 'conversation-stage-v2' else 'unexpected' end,
   'owner',pg_get_userbyid(f.proowner),'securityDefiner',f.prosecdef,'config',f.proconfig::text,'acl',f.proacl::text)
   from pg_proc f where f.oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure),
 'wrapper',(select jsonb_build_object('owner',pg_get_userbyid(w.proowner),'securityDefiner',w.prosecdef,'config',w.proconfig::text,'acl',w.proacl::text)
   from pg_proc w where w.oid='public.odin_ai_money_v1(text,text,text,jsonb)'::regprocedure),
 'stageUniqueness',exists(select 1 from pg_constraint where conrelid='ai_money.reservations'::regclass and contype='u'
   and pg_get_constraintdef(oid)='UNIQUE (account_id, business_id, request_key, stage)'),
 'operator',(select jsonb_build_object('enabled',enabled,'inputBoundApproved',input_bound_approved,'validUntil',valid_until,
   'validNow',valid_until>(select now_at from p),'ratesVersion',rates_version,'providerProjectFingerprint',left(encode(sha256(convert_to(provider_account_ref,'UTF8')),'hex'),12),
   'requestNanoUsd',request_nano_usd,'turnNanoUsd',turn_nano_usd,'monthlyNanoUsd',monthly_nano_usd,'emergencyNanoUsd',emergency_nano_usd,'warningBps',warning_bps) from o),
 'period',jsonb_build_object('currentCount',(select count(*) from per),'periodId',(select period_id from per order by period_id limit 1),
   'startsAt',(select starts_at from per order by period_id limit 1),'endsAt',(select ends_at from per order by period_id limit 1)),
 'entitlement',(select jsonb_build_object('status',status,'validFrom',valid_from,'validUntil',valid_until,
   'validNow',status='active' and valid_from<=(select now_at from p) and valid_until>(select now_at from p),
   'planKey',plan_key,'planRevision',plan_revision,'tenantNanoUsd',tenant_nano_usd) from e),
 'plan',(select jsonb_build_object('enabled',enabled,'requestNanoUsd',request_nano_usd,'turnNanoUsd',turn_nano_usd,'allowanceNanoUsd',allowance_nano_usd) from pl),
 'effective',(select jsonb_build_object('requestCapNanoUsd',request_cap,'turnCapNanoUsd',turn_cap,'tenantCapNanoUsd',tenant_cap) from eff),
 'admission',jsonb_build_object('reservationAdmissible',coalesce((select enabled and input_bound_approved and valid_until>(select now_at from p) from o),false)
   and (select count(*) from per)=1
   and coalesce((select status='active' and valid_from<=(select now_at from p) and valid_until>(select now_at from p) from e),false)
   and ((select plan_key from e) is null or coalesce((select enabled from pl),false))
   and (select tenant_cap from eff) is not null),
 'headroom',(select jsonb_build_object(
   'operatorEmergencyNanoUsd',(select emergency_nano_usd from o)-c.account_total,
   'operatorMonthlyNanoUsd',(select monthly_nano_usd from o)-(c.period_known+c.account_held),
   'tenantPeriodNanoUsd',(select tenant_cap from eff)-(c.tenant_period_known+c.tenant_held)) from c),
 'general',jsonb_build_object(
   'routingRequestCapNanoUsd',100000000,'conversationRequestCapNanoUsd',50000000,'conversationMaximumNanoUsd',45360000,
   'generalTurnCeilingNanoUsd',150000000,
   'effectiveGeneralTurnNanoUsd',least((select turn_cap from eff),150000000),
   'conversationRequestFits',coalesce((select request_cap from eff)>=45360000,false),
   'worstCaseGeneralTurnFits',coalesce(least((select turn_cap from eff),150000000)>=145360000,false)),
 'exposure',(select jsonb_build_object(
   'accountHeld',jsonb_build_object('count',count(*) filter(where state='held'),'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='held'),0)),
   'accountUnknown',jsonb_build_object('count',count(*) filter(where state='unknown'),'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='unknown'),0)),
   'businessHeld',jsonb_build_object('count',count(*) filter(where state='held' and business_id=(select business from p)),
     'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='held' and business_id=(select business from p)),0)),
   'businessUnknown',jsonb_build_object('count',count(*) filter(where state='unknown' and business_id=(select business from p)),
     'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='unknown' and business_id=(select business from p)),0)),
   'conversationByState',coalesce((select jsonb_object_agg(state,n) from (select state,count(*) n from ai_money.reservations x
     where x.account_id=(select account from p) and x.stage='conversation' group by state) s),'{}'::jsonb))
   from ai_money.reservations r where r.account_id=(select account from p)),
 'conversationRowsAllAccounts',(select coalesce(jsonb_object_agg(state,n),'{}'::jsonb) from (select state,count(*) n from ai_money.reservations where stage='conversation' group by state) s),
 'reservationRowsByStage',(select coalesce(jsonb_object_agg(stage,n),'{}'::jsonb) from (select stage,count(*) n from ai_money.reservations x
   where x.account_id=(select account from p) group by stage) s),
 'eventCount',(select count(*) from ai_money.events x where x.account_id=(select account from p))
) as conversation_preflight from p;
rollback;
