"""Builds the owner-only booking-reply pilot money stage (forward + rollback + preflight + manifest). Deterministic; run from anywhere.
Base: the body installed by docs/designs/conversation-ai-money-migration-package (conversation-stage-v2, md5 332d2301485069b4f56e84b5df924292).
Adds exactly ONE stage: gpt-5.6-luna / booking_reply / openai-luna-standard-2026-07-30, with a database-enforced lifetime total."""
import hashlib, json, os
HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.join(HERE, '..', 'conversation-ai-money-migration-package', 'conversation-stage-v2.sql')
SIG = ("create or replace function ai_money.transition_core_v2(p_account text,p_approval text,p_command text,p_payload jsonb,p_scope jsonb default null)\n"
       "returns jsonb language plpgsql security definer set search_path=pg_catalog as $$")
FN = "ai_money.transition_core_v2(text,text,text,jsonb,jsonb)"
OUTPUT_LIMIT, REQUEST_CAP, PILOT_TOTAL = 150, 2500000, 500000000  # must equal BOOKING_REPLY_MONEY (conversation/managed-booking.ts)
RATES, MARKER = 'openai-luna-standard-2026-07-30', 'booking-reply-stage-v1:active'
OLD_MD5 = '332d2301485069b4f56e84b5df924292'
md5 = lambda t: hashlib.md5(t.encode()).hexdigest(); sha = lambda t: hashlib.sha256(t.encode()).hexdigest()
s = open(BASE).read(); a = s.index(SIG) + len(SIG); old = s[a:s.index('$$;', a)]
assert md5(old) == OLD_MD5, md5(old)
new = old
def after(anchor, text, before=False):
    global new
    assert new.count(anchor) == 1, anchor
    new = new.replace(anchor, text + anchor if before else anchor + text)
after(" elsif q->>'model'='gpt-5.6-luna' and q->>'stage'='knowledge_natural_validation' and q->>'ratesVersion'='openai-luna-standard-2026-07-30' then\n",
  f" elsif q->>'model'='gpt-5.6-luna' and q->>'stage'='booking_reply' and q->>'ratesVersion'='{RATES}' then\n"
  "  -- Owner-only booking-reply pilot: the same Luna card as the Tier B validator (cached input never discounted), short output.\n"
  f"  price_input:=200;price_read:=200;price_write:=250;price_output:=1200;output_limit:={OUTPUT_LIMIT};\n", before=True)
gate = "(q->>'model'='gpt-5.6-luna' and q->>'stage'='knowledge_natural_validation')) then return null; end if;"
assert new.count(gate) == 1
new = new.replace(gate, "(q->>'model'='gpt-5.6-luna' and q->>'stage' in ('knowledge_natural_validation','booking_reply'))) then return null; end if;")
after("  if q->>'stage'='conversation' and maximum>50000000 then return jsonb_build_object('denied','budget_exhausted'); end if;\n",
  "  -- Booking-reply pilot: per-request cap and a LIFETIME total over every booking_reply row of every account and period. Held and\n"
  "  -- unknown rows count at their full maximum. The transaction lock serializes the total across accounts.\n"
  "  if q->>'stage'='booking_reply' then\n"
  "   perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ai_money.booking_reply',0));\n"
  f"   if maximum>{REQUEST_CAP} or (select coalesce(sum(coalesce(actual_nano_usd,maximum_nano_usd)),0) from ai_money.reservations\n"
  f"    where stage='booking_reply')+maximum>{PILOT_TOTAL} then return jsonb_build_object('denied','budget_exhausted'); end if;\n"
  "  end if;\n")
after("    and request_key=q->>'requestKey' and stage='conversation') then return null; end if;\n",
  "  -- Booking-reply pilot: active body only (rollback race, as above); only after THIS message's routing settled and with no other paid\n"
  "  -- stage; afterwards no other paid stage of the message. One per message through unique(account,business,request_key,stage).\n"
  "  if q->>'stage'='booking_reply' and (not exists(select 1 from pg_catalog.pg_proc where oid='" + FN + "'::regprocedure\n"
  f"    and position('{MARKER}' in prosrc)>0) or not exists(select 1 from ai_money.reservations where account_id=p_account and business_id=b\n"
  "    and request_key=q->>'requestKey' and stage='routing' and state='settled') or exists(select 1 from ai_money.reservations\n"
  "    where account_id=p_account and business_id=b and request_key=q->>'requestKey' and stage<>'routing')) then return null; end if;\n"
  "  if q->>'stage'<>'booking_reply' and exists(select 1 from ai_money.reservations where account_id=p_account and business_id=b\n"
  "    and request_key=q->>'requestKey' and stage='booking_reply') then return null; end if;\n")
NEW_MD5 = md5(new)
def script(title, frm, to, body, prefix, extra=''):
    return (title + "begin;\nset local lock_timeout='5s';\nset local statement_timeout='30s';\n"
      "-- Every money transition first locks its account's operator row, so this makes the guards and the body swap atomic with them.\n"
      "select count(*) as locked_operator_rows from (select 1 from ai_money.operators order by account_id for update) l;\n"
      f"create temp table booking_reply_acl on commit drop as\n select proacl::text as acl, proowner, prosecdef, proconfig::text as config from pg_proc where oid='{FN}'::regprocedure;\n"
      f"do $guard$\ndeclare core text;\nbegin\n select md5(prosrc) into core from pg_proc where oid='{FN}'::regprocedure;\n"
      f" if core = '{to}' then raise exception '{prefix}_already_applied'; end if;\n"
      f" if core is distinct from '{frm}' then raise exception '{prefix}_unexpected_function_body'; end if;\n" + extra + "end $guard$;\n"
      + SIG + body + "$$;\n"
      f"do $post$\nbegin\n if (select md5(prosrc) from pg_proc where oid='{FN}'::regprocedure) is distinct from '{to}' then raise exception '{prefix}_post_mismatch'; end if;\n"
      f" if exists(select 1 from pg_proc p, booking_reply_acl a where p.oid='{FN}'::regprocedure\n   and (p.proacl::text is distinct from a.acl or p.proowner<>a.proowner or p.prosecdef<>a.prosecdef or p.proconfig::text is distinct from a.config)) then\n"
      f"  raise exception '{prefix}_privileges_changed';\n end if;\nend $post$;\ncommit;\n")
unsettled = lambda p: f" if exists(select 1 from ai_money.reservations where stage='booking_reply' and state<>'settled') then raise exception '{p}_unsettled_rows'; end if;\n"
uniq = (" if not exists(select 1 from pg_constraint where conrelid='ai_money.reservations'::regclass and contype='u'\n"
        "   and pg_get_constraintdef(oid)='UNIQUE (account_id, business_id, request_key, stage)') then raise exception 'ai_money_booking_reply_missing_stage_uniqueness'; end if;\n")
fwd = script("-- Owner-only booking-reply pilot money stage (forward, v1). PREPARED 2026-12-22. NOT APPLIED. Outside automatic migration discovery.\n"
  "-- Apply only with separate explicit owner authorization, after preflight-readonly.sql. Replaces ONE function body; no table, grant, row,\n"
  "-- existing rate or existing limit changes. The stage stays unused until the application is attested AND one conversation is named.\n",
  OLD_MD5, NEW_MD5, new, 'ai_money_booking_reply', uniq + unsettled('ai_money_booking_reply'))
rb = script("-- Rollback for booking-reply-stage-v1. NOT APPLIED. Restores the exact conversation-stage-v2 body. Remove ODINLINK_BOOKING_REPLY_MONEY_STAGE\n"
  "-- first. Refuses while a booking_reply row is unsettled: the restored body could never settle it. Rows are never deleted.\n",
  NEW_MD5, OLD_MD5, old, 'ai_money_booking_reply_rollback', unsettled('ai_money_booking_reply_rollback'))
pre = ("-- READ-ONLY preflight and pilot spend report. No writes, no customer content. psql -X -qAt -v ON_ERROR_STOP=1 -f preflight-readonly.sql\n"
  "begin transaction isolation level repeatable read read only;\nselect jsonb_build_object(\n"
  f" 'bodyState',(select case md5(prosrc) when '{OLD_MD5}' then 'conversation-stage-v2 (ready to apply)' when '{NEW_MD5}' then 'booking-reply-stage-v1 (applied)' else 'unexpected' end from pg_proc where oid='{FN}'::regprocedure),\n"
  f" 'pilotTotalNanoUsd',{PILOT_TOTAL},\n"
  " 'chargedOrHeldNanoUsd',(select coalesce(sum(coalesce(actual_nano_usd,maximum_nano_usd)),0) from ai_money.reservations where stage='booking_reply'),\n"
  " 'rowsByState',(select coalesce(jsonb_object_agg(state,n),'{}'::jsonb) from (select state,count(*) n from ai_money.reservations where stage='booking_reply' group by state) x),\n"
  " 'inputTokens',(select coalesce(sum((usage->>'inputTokens')::bigint),0) from ai_money.reservations where stage='booking_reply' and state='settled'),\n"
  " 'outputTokens',(select coalesce(sum((usage->>'outputTokens')::bigint),0) from ai_money.reservations where stage='booking_reply' and state='settled'));\nrollback;\n")
out = {'booking-reply-stage-v1.sql': fwd, 'rollback-booking-reply-stage-v1.sql': rb, 'preflight-readonly.sql': pre}
for name, text in out.items(): open(os.path.join(HERE, name), 'w').write(text)
json.dump({'packageVersion': 'booking-reply-stage-v1', 'function': FN, 'stage': 'booking_reply', 'model': 'gpt-5.6-luna', 'ratesVersion': RATES,
  'outputTokenLimit': OUTPUT_LIMIT, 'requestCapNanoUsd': REQUEST_CAP, 'pilotTotalNanoUsd': PILOT_TOTAL, 'applied': False, 'automaticMigrationDiscovery': False,
  'applicationAttestation': 'ODINLINK_BOOKING_REPLY_MONEY_STAGE=luna-booking-reply-v1', 'pilotSelection': 'ODINLINK_BOOKING_REPLY_PILOT_OWNER_CONVERSATION=<business>:<channel>:<durable conversation id>',
  'expectedCurrentBodyMd5': OLD_MD5, 'newBodyMd5': NEW_MD5, 'sha256': {k: sha(v) for k, v in out.items()}},
  open(os.path.join(HERE, 'manifest.json'), 'w'), indent=2)
