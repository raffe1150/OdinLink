-- READ-ONLY preflight and pilot spend report. No writes, no customer content. psql -X -qAt -v ON_ERROR_STOP=1 -f preflight-readonly.sql
begin transaction isolation level repeatable read read only;
select jsonb_build_object(
 'bodyState',(select case md5(prosrc) when '332d2301485069b4f56e84b5df924292' then 'conversation-stage-v2 (ready to apply)' when 'd9db1d4d02aa2752c670ae278a297253' then 'booking-reply-stage-v1 (applied)' else 'unexpected' end from pg_proc where oid='ai_money.transition_core_v2(text,text,text,jsonb,jsonb)'::regprocedure),
 'pilotTotalNanoUsd',500000000,
 'chargedOrHeldNanoUsd',(select coalesce(sum(coalesce(actual_nano_usd,maximum_nano_usd)),0) from ai_money.reservations where stage='booking_reply'),
 'rowsByState',(select coalesce(jsonb_object_agg(state,n),'{}'::jsonb) from (select state,count(*) n from ai_money.reservations where stage='booking_reply' group by state) x),
 'inputTokens',(select coalesce(sum((usage->>'inputTokens')::bigint),0) from ai_money.reservations where stage='booking_reply' and state='settled'),
 'outputTokens',(select coalesce(sum((usage->>'outputTokens')::bigint),0) from ai_money.reservations where stage='booking_reply' and state='settled'));
rollback;
