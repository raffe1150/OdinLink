"""Builds the managed general-conversation money stage (forward + rollback + preflight + manifest). Deterministic; run from anywhere.
Base: the production body installed by docs/designs/sol-understanding-ai-money-migration-package (sol-routing-stage-v1, md5
0a3fdc69c18452b1795ac68b80393141), the body the disposable multi-tenant money suite verifies as the audited production body.
Adds exactly ONE stage: gpt-6.1-sol / conversation / openai-sol-standard-30m-2026-10-28. Never repurposes knowledge_natural_composition.
v2 (safety gate): bidirectional per-message exclusivity, a database-enforced USD 0.15 general-turn ceiling independent of the quote, a
rollback that cannot strand a reservation made concurrently by an old instance, a forward that re-activates over valid settled history
(and refuses invalid history), and a precise read-only preflight for one account + business. v1 was never applied anywhere."""
import hashlib, json, os
HERE = os.path.dirname(os.path.abspath(__file__))
R = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
BASE = os.path.join(R, 'docs/designs/sol-understanding-ai-money-migration-package/sol-routing-stage-v1.sql')
SIG = ("create or replace function ai_money.transition_core_v2(p_account text,p_approval text,p_command text,p_payload jsonb,p_scope jsonb default null)\n"
       "returns jsonb language plpgsql security definer set search_path=pg_catalog as $$")
FN = "ai_money.transition_core_v2(text,text,text,jsonb,jsonb)"
OUTPUT_LIMIT = 1024           # must equal CONVERSATION_MONEY.outputTokenLimit (src/ai/understanding/conversation/money.ts)
REQUEST_CAP = 50000000        # nano-USD (USD 0.05); must equal CONVERSATION_MONEY.requestCapNanoUsd
GENERAL_TURN_CEILING = 150000000  # nano-USD (USD 0.15); must equal CONVERSATION_MONEY.generalTurnBoundNanoUsd
ROUTING_REQUEST_CAP = 100000000   # existing routing cap (sol-routing-stage-v1), unchanged
ACTIVE_MARKER = 'conversation-stage-v2:active'  # present only in the forward body; see the rollback race note below
RATES = 'openai-sol-standard-30m-2026-10-28'
md5 = lambda t: hashlib.md5(t.encode()).hexdigest(); sha = lambda t: hashlib.sha256(t.encode()).hexdigest()
def body_of(path):
    s = open(path).read(); a = s.index(SIG) + len(SIG); return s[a:s.index('$$;', a)]
old = body_of(BASE)
OLD_MD5 = '0a3fdc69c18452b1795ac68b80393141'
assert md5(old) == OLD_MD5, md5(old)
ANCHOR_RATE = " elsif q->>'model'='gpt-5.6-luna' and q->>'stage'='knowledge_natural_validation' and q->>'ratesVersion'='openai-luna-standard-2026-07-30' then\n"
ROW = (" elsif q->>'model'='gpt-6.1-sol' and q->>'stage'='conversation' and q->>'ratesVersion'='openai-sol-standard-30m-2026-10-28' then\n"
       f"  -- Managed general conversation: the deployed Sol card; output bounded by the request's max_output_tokens ({OUTPUT_LIMIT}).\n"
       f"  price_input:=2000;price_read:=100;price_write:=2500;price_output:=10000;output_limit:={OUTPUT_LIMIT};\n")
ANCHOR_CAP = "  if q->>'stage'='routing' and maximum>100000000 then return jsonb_build_object('denied','budget_exhausted'); end if;\n"
CAP = ("  -- Managed general conversation is capped per request; the shared turn bucket, operator, plan, tenant and period caps still apply.\n"
       f"  if q->>'stage'='conversation' and maximum>{REQUEST_CAP} then return jsonb_build_object('denied','budget_exhausted'); end if;\n")
ANCHOR_ORDER = ("  if q->>'stage'='knowledge_natural_validation' and not exists(select 1 from ai_money.reservations where account_id=p_account and business_id=b\n"
                "    and request_key=q->>'requestKey' and stage='knowledge_natural_composition' and state='settled') then return null; end if;\n")
ORDER = ("  -- Managed general conversation. Every check below runs after this account's operator row lock (the first statement), so all\n"
         "  -- reservations of an account are serialized and each check reads the committed state of every earlier transition.\n"
         "  -- (1) Activity: a call that began under this body but acquired the lock only after a rollback committed must not reserve under\n"
         "  --     the restored body (it could never be settled there). The catalog is read with this statement's fresh snapshot.\n"
         f"  if q->>'stage'='conversation' and not exists(select 1 from pg_catalog.pg_proc where oid='{FN}'::regprocedure\n"
         f"    and position('{ACTIVE_MARKER}' in prosrc)>0) then return null; end if;\n"
         "  -- (2) Conversation only after THIS message's routing settled, and never after any other paid stage of the message.\n"
         "  if q->>'stage'='conversation' and (not exists(select 1 from ai_money.reservations where account_id=p_account and business_id=b\n"
         "    and request_key=q->>'requestKey' and stage='routing' and state='settled') or exists(select 1 from ai_money.reservations\n"
         "    where account_id=p_account and business_id=b and request_key=q->>'requestKey' and stage<>'routing')) then return null; end if;\n"
         "  -- (3) Reverse direction: once a message has a conversation reservation (held, unknown or settled), no other paid stage of that\n"
         "  --     message may reserve. Settle and unknown of existing rows are separate commands and stay available.\n"
         "  if q->>'stage'<>'conversation' and exists(select 1 from ai_money.reservations where account_id=p_account and business_id=b\n"
         "    and request_key=q->>'requestKey' and stage='conversation') then return null; end if;\n")
ANCHOR_TURN = ("  if total+maximum>o.emergency_nano_usd or monthly+maximum>o.monthly_nano_usd or tenant_total+maximum>tenant_cap\n"
               "   or turn_total+maximum>least(turn_cap,ai_money.amount((q->>'maximumTurnNanoUsd')::numeric)) then return jsonb_build_object('denied','budget_exhausted'); end if;\n")
CEILING = ("  -- Database-enforced general-turn ceiling, independent of the application's quote: the whole message (routing + conversation; no\n"
           f"  -- other stage can follow) never exceeds {GENERAL_TURN_CEILING} nano-USD. Stricter operator/plan/tenant/period caps above still apply.\n"
           f"  if q->>'stage'='conversation' and turn_total+maximum>{GENERAL_TURN_CEILING} then return jsonb_build_object('denied','budget_exhausted'); end if;\n")
assert old.count(ANCHOR_TURN) == 1
assert old.count(ANCHOR_RATE) == 1 and old.count(ANCHOR_CAP) == 1 and old.count(ANCHOR_ORDER) == 1 and "'conversation'" not in old
new = old.replace(ANCHOR_RATE, ROW + ANCHOR_RATE).replace(ANCHOR_CAP, ANCHOR_CAP + CAP).replace(ANCHOR_ORDER, ANCHOR_ORDER + ORDER).replace(ANCHOR_TURN, ANCHOR_TURN + CEILING)
assert ACTIVE_MARKER in new and ACTIVE_MARKER not in old
NEW_MD5 = md5(new)
LOCK = ("-- Serialize with every money transition: each transition first locks its account's operator row (for update), so holding all\n"
        "-- operator rows for this short transaction makes the guard checks and the body swap atomic with respect to reserve/settle/unknown.\n"
        "-- Scope: ai_money.operators rows only (no table lock, no customer table). Duration: this transaction (milliseconds; bounded by\n"
        "-- statement_timeout). Effect: AI money transitions of every account wait; a transition waiting longer than its own 1500ms lock_timeout\n"
        "-- fails closed (no reservation, no dispatch) and the application reports a reservation failure. Run in a quiet window.\n"
        "select count(*) as locked_operator_rows from (select 1 from ai_money.operators order by account_id for update) l;\n")
HISTORY = ("  -- Re-activation over history (after a legitimate rollback): only settled, valid, compatible conversation rows are accepted;\n"
  "  -- nothing is deleted or rewritten. Under the restored base body these rows cannot change (every conversation command is refused).\n"
  " if exists(select 1 from ai_money.reservations where stage='conversation' and state<>'settled') then\n"
  "  raise exception 'ai_money_conversation_unsettled_history'; end if;\n"
  " if exists(select 1 from ai_money.reservations r where r.stage='conversation' and (r.model<>'gpt-6.1-sol'\n"
  f"   or r.quote->>'ratesVersion' is distinct from '{RATES}' or (r.quote->>'outputTokenLimit')::bigint is distinct from {OUTPUT_LIMIT}\n"
  f"   or r.maximum_nano_usd>{REQUEST_CAP} or r.actual_nano_usd is null or r.actual_nano_usd>r.maximum_nano_usd\n"
  "   or not exists(select 1 from ai_money.events e where e.account_id=r.account_id and e.reservation_id=r.id and e.kind='reserved')\n"
  "   or not exists(select 1 from ai_money.events e where e.account_id=r.account_id and e.reservation_id=r.id and e.kind='settled'))) then\n"
  "  raise exception 'ai_money_conversation_invalid_history'; end if;\n"
  " if exists(select 1 from ai_money.reservations r where r.stage='conversation' and (\n"
  "   not exists(select 1 from ai_money.reservations x where x.account_id=r.account_id and x.business_id=r.business_id\n"
  "    and x.request_key=r.request_key and x.stage='routing' and x.state='settled')\n"
  "   or exists(select 1 from ai_money.reservations x where x.account_id=r.account_id and x.business_id=r.business_id\n"
  "    and x.request_key=r.request_key and x.stage not in ('routing','conversation'))\n"
  f"   or (select sum(coalesce(x.actual_nano_usd,x.maximum_nano_usd)) from ai_money.reservations x where x.account_id=r.account_id\n"
  f"    and x.business_id=r.business_id and x.request_key=r.request_key)>{GENERAL_TURN_CEILING})) then\n"
  "  raise exception 'ai_money_conversation_incompatible_history'; end if;\n")
head = ("-- Managed general-conversation money stage (forward, v2). PREPARED 2026-12-09. NOT APPLIED. Outside automatic migration discovery.\n"
        "-- Apply only with separate explicit owner authorization, after the read-only preflight (preflight-readonly.sql) confirms the guards.\n"
        f"-- Replaces ONE function body, {FN}, only if the database runs prosrc md5 {OLD_MD5} (sol-routing-stage-v1).\n"
        f"-- Adds exactly: gpt-6.1-sol / conversation / {RATES} (deployed Sol prices, output limit {OUTPUT_LIMIT});\n"
        f"-- a conversation request ceiling of {REQUEST_CAP} nano-USD; a database general-turn ceiling of {GENERAL_TURN_CEILING} nano-USD for a\n"
        "-- message with a conversation reservation (independent of the application's quote); bidirectional per-message exclusivity\n"
        "-- (conversation only after this message's settled routing and no other paid stage; no other paid stage after a conversation\n"
        "-- reservation); an activity check that refuses a conversation reservation unless this body is the installed body.\n"
        "-- Unchanged: tables, columns, grants (verified), owner, security definer, search_path, every other model/stage/rate, operator/period/\n"
        "-- tenant/plan/turn caps and counters, the routing cap, unique(account_id,reservation_key), unique(account_id,business_id,request_key,\n"
        "-- stage), quote envelope, receipt identity, settle/unknown, append-only events, every existing row. No limit is raised.\n"
        "-- Lifecycle: first activation (no conversation rows) and re-activation after a legitimate rollback (only settled, valid, compatible\n"
        "-- conversation rows) are both accepted; unsettled, invalid or incompatible history is refused. Re-running after success is refused\n"
        "-- (ai_money_conversation_already_applied) with no change. One transaction; any guard failure rolls back everything.\n")
fwd = (head + "begin;\nset local lock_timeout='5s';\nset local statement_timeout='30s';\n" + LOCK +
  f"create temp table conversation_money_acl on commit drop as\n select proacl::text as acl, proowner, prosecdef, proconfig::text as config from pg_proc\n where oid='{FN}'::regprocedure;\n"
  f"do $guard$\ndeclare core text;\nbegin\n select md5(prosrc) into core from pg_proc where oid='{FN}'::regprocedure;\n"
  f" if core = '{NEW_MD5}' then raise exception 'ai_money_conversation_already_applied'; end if;\n"
  f" if core is distinct from '{OLD_MD5}' then raise exception 'ai_money_conversation_unexpected_function_body'; end if;\n"
  " if not exists(select 1 from pg_constraint where conrelid='ai_money.reservations'::regclass and contype='u'\n   and pg_get_constraintdef(oid)='UNIQUE (account_id, business_id, request_key, stage)') then\n  raise exception 'ai_money_conversation_missing_stage_uniqueness';\n end if;\n"
  + HISTORY + "end $guard$;\n"
  + SIG + new + "$$;\n"
  "do $post$\nbegin\n"
  f" if (select md5(prosrc) from pg_proc where oid='{FN}'::regprocedure) is distinct from '{NEW_MD5}' then\n  raise exception 'ai_money_conversation_post_install_mismatch';\n end if;\n"
  f" if exists(select 1 from pg_proc p, conversation_money_acl a where p.oid='{FN}'::regprocedure\n   and (p.proacl::text is distinct from a.acl or p.proowner<>a.proowner or p.prosecdef<>a.prosecdef or p.proconfig::text is distinct from a.config)) then\n  raise exception 'ai_money_conversation_privileges_changed';\n end if;\nend $post$;\ncommit;\n")
rb = (f"-- Rollback for conversation-stage-v2. NOT APPLIED. Restores the exact sol-routing-stage-v1 body (md5 {OLD_MD5}).\n"
  "-- The restored body has no 'conversation' rate row, so it raises ai_money_unapproved_model_stage for EVERY conversation command\n"
  "-- (reserve, settle, unknown). A conversation row left held or unknown would be stranded with its full maximum counted as exposure,\n"
  "-- so the guard refuses while ANY conversation row is not settled. Procedure: remove ODINLINK_CONVERSATION_MONEY_STAGE (the\n"
  "-- application then never reserves a conversation stage), wait for held rows to settle or turn unknown, reconcile each unknown row\n"
  "-- under THIS (forward) body if a late receipt exists, re-run the preflight, then roll back. If an unknown row cannot be reconciled,\n"
  "-- do not roll back: the forward body is additive and inert without the attestation.\n"
  "-- Concurrency: all operator rows are locked first (every transition locks its operator row first), so no reservation can be created\n"
  "-- between the guard and the commit. A reserve call that started under the forward body and waits for the lock re-reads the installed\n"
  "-- body after this commits and refuses (activity check), so no newly created conversation reservation can be stranded.\n"
  "-- Rows and events are never deleted or changed; settled conversation rows remain as historical evidence and allow re-activation.\n"
  "begin;\nset local lock_timeout='5s';\nset local statement_timeout='30s';\n" + LOCK +
  f"create temp table conversation_money_rollback_acl on commit drop as\n select proacl::text as acl, proowner, prosecdef, proconfig::text as config from pg_proc\n where oid='{FN}'::regprocedure;\n"
  "do $guard$\nbegin\n"
  f" if (select md5(prosrc) from pg_proc where oid='{FN}'::regprocedure) is distinct from '{NEW_MD5}' then\n  raise exception 'ai_money_conversation_rollback_unexpected_body';\n end if;\n"
  " if exists(select 1 from ai_money.reservations where stage='conversation' and state='held') then raise exception 'ai_money_conversation_rollback_held_rows'; end if;\n"
  " if exists(select 1 from ai_money.reservations where stage='conversation' and state<>'settled') then raise exception 'ai_money_conversation_rollback_unsettled_rows'; end if;\nend $guard$;\n"
  + SIG + old + "$$;\n"
  "do $post$\nbegin\n"
  f" if (select md5(prosrc) from pg_proc where oid='{FN}'::regprocedure) is distinct from '{OLD_MD5}' then\n  raise exception 'ai_money_conversation_rollback_post_mismatch';\n end if;\n"
  f" if exists(select 1 from pg_proc p, conversation_money_rollback_acl a where p.oid='{FN}'::regprocedure\n   and (p.proacl::text is distinct from a.acl or p.proowner<>a.proowner or p.prosecdef<>a.prosecdef or p.proconfig::text is distinct from a.config)) then\n  raise exception 'ai_money_conversation_rollback_privileges_changed';\n end if;\nend $post$;\ncommit;\n")
CONV_MAX = (12000 + 2048) * 2500 + OUTPUT_LIMIT * 10000
WRAP = "public.odin_ai_money_v1(text,text,text,jsonb)"
pre = ("-- READ-ONLY preflight for conversation-stage-v2. One read-only, repeatable-read transaction; no writes; no customer content; no\n"
  "-- credential, approval reference or provider project id is output (the project is reported only as a short SHA-256 fingerprint).\n"
  "-- Run as a read-only role with psql, for the intended production account and business:\n"
  "--   psql -X -qAt -v ON_ERROR_STOP=1 -v account='<operator account id>' -v business=3 -f preflight-readonly.sql\n"
  f"-- Before applying: function.bodyState = base-sol-routing-stage-v1 (md5 {OLD_MD5}), stageUniqueness = true, conversation exposure\n"
  "-- held/unknown = 0, admission.reservationAdmissible = true, and general.worstCaseGeneralTurnFits = true (effective turn cap >= routing\n"
  f"-- maximum {ROUTING_REQUEST_CAP} + conversation maximum {CONV_MAX}). A smaller cap is safe (the conversation hold is denied and the customer gets the\n"
  "-- unpaid recovery reply) but must never be raised as part of this package. After applying: bodyState = conversation-stage-v2 with an\n"
  "-- identical acl / owner / securityDefiner / config, and unchanged exposure.\n"
  "begin transaction isolation level repeatable read read only;\n"
  "with p as (select :'account'::text as account, (:'business')::bigint as business, clock_timestamp() as now_at),\n"
  " o as (select x.* from ai_money.operators x, p where x.account_id=p.account),\n"
  " per as (select x.* from ai_money.periods x, p where x.account_id=p.account and x.starts_at<=p.now_at and x.ends_at>p.now_at),\n"
  " e as (select x.* from ai_money.entitlements x, p where x.account_id=p.account and x.business_id=p.business\n"
  "  and x.period_id=(select period_id from per order by period_id limit 1)),\n"
  " pl as (select x.* from ai_money.plans x, e where x.account_id=e.account_id and x.plan_key=e.plan_key and x.revision=e.plan_revision),\n"
  " eff as (select\n"
  "  case when (select plan_key from e) is null then (select request_nano_usd from o) else least((select request_nano_usd from o),(select request_nano_usd from pl)) end as request_cap,\n"
  "  case when (select plan_key from e) is null then (select turn_nano_usd from o) else least((select turn_nano_usd from o),(select turn_nano_usd from pl)) end as turn_cap,\n"
  "  case when (select plan_key from e) is null then (select tenant_nano_usd from e) when (select enabled from pl)\n"
  "   then least(coalesce((select tenant_nano_usd from e),(select allowance_nano_usd from pl)),(select allowance_nano_usd from pl)) end as tenant_cap),\n"
  " c as (select\n"
  "  ai_money.counter_value(p.account,jsonb_build_array('account'),'total') as account_total,\n"
  "  ai_money.counter_value(p.account,jsonb_build_array('account'),'held') as account_held,\n"
  "  ai_money.counter_value(p.account,jsonb_build_array('period',(select period_id from per order by period_id limit 1)),'known') as period_known,\n"
  "  ai_money.counter_value(p.account,jsonb_build_array('tenant-period',p.business,(select period_id from per order by period_id limit 1)),'known') as tenant_period_known,\n"
  "  ai_money.counter_value(p.account,jsonb_build_array('tenant',p.business),'held') as tenant_held from p)\n"
  "select jsonb_build_object(\n"
  " 'scope',jsonb_build_object('businessId',(select business from p),'accountFound',exists(select 1 from o),'evaluatedAt',(select now_at from p)),\n"
  " 'function',(select jsonb_build_object('md5',md5(f.prosrc),'sha256',encode(sha256(convert_to(f.prosrc,'UTF8')),'hex'),\n"
  f"   'bodyState',case md5(f.prosrc) when '{OLD_MD5}' then 'base-sol-routing-stage-v1' when '{NEW_MD5}' then 'conversation-stage-v2' else 'unexpected' end,\n"
  "   'owner',pg_get_userbyid(f.proowner),'securityDefiner',f.prosecdef,'config',f.proconfig::text,'acl',f.proacl::text)\n"
  f"   from pg_proc f where f.oid='{FN}'::regprocedure),\n"
  " 'wrapper',(select jsonb_build_object('owner',pg_get_userbyid(w.proowner),'securityDefiner',w.prosecdef,'config',w.proconfig::text,'acl',w.proacl::text)\n"
  f"   from pg_proc w where w.oid='{WRAP}'::regprocedure),\n"
  " 'stageUniqueness',exists(select 1 from pg_constraint where conrelid='ai_money.reservations'::regclass and contype='u'\n   and pg_get_constraintdef(oid)='UNIQUE (account_id, business_id, request_key, stage)'),\n"
  " 'operator',(select jsonb_build_object('enabled',enabled,'inputBoundApproved',input_bound_approved,'validUntil',valid_until,\n"
  "   'validNow',valid_until>(select now_at from p),'ratesVersion',rates_version,'providerProjectFingerprint',left(encode(sha256(convert_to(provider_account_ref,'UTF8')),'hex'),12),\n"
  "   'requestNanoUsd',request_nano_usd,'turnNanoUsd',turn_nano_usd,'monthlyNanoUsd',monthly_nano_usd,'emergencyNanoUsd',emergency_nano_usd,'warningBps',warning_bps) from o),\n"
  " 'period',jsonb_build_object('currentCount',(select count(*) from per),'periodId',(select period_id from per order by period_id limit 1),\n"
  "   'startsAt',(select starts_at from per order by period_id limit 1),'endsAt',(select ends_at from per order by period_id limit 1)),\n"
  " 'entitlement',(select jsonb_build_object('status',status,'validFrom',valid_from,'validUntil',valid_until,\n"
  "   'validNow',status='active' and valid_from<=(select now_at from p) and valid_until>(select now_at from p),\n"
  "   'planKey',plan_key,'planRevision',plan_revision,'tenantNanoUsd',tenant_nano_usd) from e),\n"
  " 'plan',(select jsonb_build_object('enabled',enabled,'requestNanoUsd',request_nano_usd,'turnNanoUsd',turn_nano_usd,'allowanceNanoUsd',allowance_nano_usd) from pl),\n"
  " 'effective',(select jsonb_build_object('requestCapNanoUsd',request_cap,'turnCapNanoUsd',turn_cap,'tenantCapNanoUsd',tenant_cap) from eff),\n"
  " 'admission',jsonb_build_object('reservationAdmissible',coalesce((select enabled and input_bound_approved and valid_until>(select now_at from p) from o),false)\n"
  "   and (select count(*) from per)=1\n"
  "   and coalesce((select status='active' and valid_from<=(select now_at from p) and valid_until>(select now_at from p) from e),false)\n"
  "   and ((select plan_key from e) is null or coalesce((select enabled from pl),false))\n"
  "   and (select tenant_cap from eff) is not null),\n"
  " 'headroom',(select jsonb_build_object(\n"
  "   'operatorEmergencyNanoUsd',(select emergency_nano_usd from o)-c.account_total,\n"
  "   'operatorMonthlyNanoUsd',(select monthly_nano_usd from o)-(c.period_known+c.account_held),\n"
  "   'tenantPeriodNanoUsd',(select tenant_cap from eff)-(c.tenant_period_known+c.tenant_held)) from c),\n"
  " 'general',jsonb_build_object(\n"
  f"   'routingRequestCapNanoUsd',{ROUTING_REQUEST_CAP},'conversationRequestCapNanoUsd',{REQUEST_CAP},'conversationMaximumNanoUsd',{CONV_MAX},\n"
  f"   'generalTurnCeilingNanoUsd',{GENERAL_TURN_CEILING},\n"
  f"   'effectiveGeneralTurnNanoUsd',least((select turn_cap from eff),{GENERAL_TURN_CEILING}),\n"
  f"   'conversationRequestFits',coalesce((select request_cap from eff)>={CONV_MAX},false),\n"
  f"   'worstCaseGeneralTurnFits',coalesce(least((select turn_cap from eff),{GENERAL_TURN_CEILING})>={ROUTING_REQUEST_CAP + CONV_MAX},false)),\n"
  " 'exposure',(select jsonb_build_object(\n"
  "   'accountHeld',jsonb_build_object('count',count(*) filter(where state='held'),'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='held'),0)),\n"
  "   'accountUnknown',jsonb_build_object('count',count(*) filter(where state='unknown'),'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='unknown'),0)),\n"
  "   'businessHeld',jsonb_build_object('count',count(*) filter(where state='held' and business_id=(select business from p)),\n"
  "     'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='held' and business_id=(select business from p)),0)),\n"
  "   'businessUnknown',jsonb_build_object('count',count(*) filter(where state='unknown' and business_id=(select business from p)),\n"
  "     'nanoUsd',coalesce(sum(maximum_nano_usd) filter(where state='unknown' and business_id=(select business from p)),0)),\n"
  "   'conversationByState',coalesce((select jsonb_object_agg(state,n) from (select state,count(*) n from ai_money.reservations x\n"
  "     where x.account_id=(select account from p) and x.stage='conversation' group by state) s),'{}'::jsonb))\n"
  "   from ai_money.reservations r where r.account_id=(select account from p)),\n"
  " 'conversationRowsAllAccounts',(select coalesce(jsonb_object_agg(state,n),'{}'::jsonb) from (select state,count(*) n from ai_money.reservations where stage='conversation' group by state) s),\n"
  " 'reservationRowsByStage',(select coalesce(jsonb_object_agg(stage,n),'{}'::jsonb) from (select stage,count(*) n from ai_money.reservations x\n"
  "   where x.account_id=(select account from p) group by stage) s),\n"
  " 'eventCount',(select count(*) from ai_money.events x where x.account_id=(select account from p))\n"
  ") as conversation_preflight from p;\n"
  "rollback;\n")
for gone in ['conversation-stage-v1.sql', 'rollback-conversation-stage-v1.sql']:
    if os.path.exists(os.path.join(HERE, gone)): os.remove(os.path.join(HERE, gone))
for name, text in [('conversation-stage-v2.sql', fwd), ('rollback-conversation-stage-v2.sql', rb), ('preflight-readonly.sql', pre)]:
    open(os.path.join(HERE, name), 'w').write(text)
manifest = {'packageVersion': 'conversation-stage-v2', 'supersedes': 'conversation-stage-v1 (never applied)',
  'function': FN, 'stage': 'conversation', 'model': 'gpt-6.1-sol', 'ratesVersion': RATES,
  'outputTokenLimit': OUTPUT_LIMIT, 'requestCapNanoUsd': REQUEST_CAP, 'generalTurnCeilingNanoUsd': GENERAL_TURN_CEILING,
  'routingRequestCapNanoUsd': ROUTING_REQUEST_CAP, 'activeMarker': ACTIVE_MARKER, 'applied': False, 'automaticMigrationDiscovery': False,
  'applicationAttestation': 'ODINLINK_CONVERSATION_MONEY_STAGE=sol-conversation-v1',
  'baseSource': os.path.relpath(BASE, R), 'expectedCurrentBodyMd5': OLD_MD5, 'expectedCurrentBodySha256': sha(old),
  'newBodyMd5': NEW_MD5, 'newBodySha256': sha(new),
  'payload': 'conversation-stage-v2.sql', 'payloadSha256': sha(fwd), 'rollback': 'rollback-conversation-stage-v2.sql', 'rollbackSha256': sha(rb),
  'preflight': 'preflight-readonly.sql', 'preflightSha256': sha(pre),
  'preflightInvocation': "psql -X -qAt -v ON_ERROR_STOP=1 -v account='<operator account id>' -v business=3 -f preflight-readonly.sql"}
open(os.path.join(HERE, 'manifest.json'), 'w').write(json.dumps(manifest, indent=2) + '\n')
print(json.dumps(manifest, indent=1))
