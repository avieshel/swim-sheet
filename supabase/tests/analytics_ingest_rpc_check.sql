-- Analytics ingest RPC contract verification (local Supabase)
-- psql -h 127.0.0.1 -p 54322 -U postgres -d postgres -f supabase/tests/analytics_ingest_rpc_check.sql
--
-- Guards the anon-ingest RPC contract: idempotent by event_id, SECURITY INVOKER,
-- executable by anon/authenticated/service_role, and no table-level SELECT for anon.

begin;

do $$
declare
  v_prosecdef boolean;
  v_count bigint;
  v_anon_select boolean;
begin
  -- function exists and is executable by anon/authenticated/service_role
  assert has_function_privilege('anon', 'public.ingest_analytics_events(jsonb)', 'execute'),
    'anon must be able to execute public.ingest_analytics_events(jsonb)';
  assert has_function_privilege('authenticated', 'public.ingest_analytics_events(jsonb)', 'execute'),
    'authenticated must be able to execute public.ingest_analytics_events(jsonb)';
  assert has_function_privilege('service_role', 'public.ingest_analytics_events(jsonb)', 'execute'),
    'service_role must be able to execute public.ingest_analytics_events(jsonb)';

  -- function is SECURITY INVOKER (prosecdef = false) in public schema
  select p.prosecdef into v_prosecdef
  from pg_proc p
  where p.oid = to_regprocedure('public.ingest_analytics_events(jsonb)');

  assert v_prosecdef is not null,
    'public.ingest_analytics_events(jsonb) must exist in public schema';
  assert v_prosecdef = false,
    'public.ingest_analytics_events(jsonb) must be SECURITY INVOKER (prosecdef = false)';

  -- as anon, ingest one event twice; no error; exactly one row by event_id
  set local role anon;
  perform public.ingest_analytics_events(jsonb_build_array(jsonb_build_object(
    'event_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'event_name', 'app_opened',
    'properties', '{}'::jsonb,
    'user_id', null,
    'device_id', 'dev-test',
    'session_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'timestamp', 1795947092027,
    'device_created_tstamp', 1795947092027,
    'device_sent_tstamp', 1795947092027,
    'device_local_tstamp', 1795947092027,
    'timezone', 'UTC',
    'app_version', 'testver',
    'platform', 'pwa'
  )));
  -- repeat same call
  perform public.ingest_analytics_events(jsonb_build_array(jsonb_build_object(
    'event_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'event_name', 'app_opened',
    'properties', '{}'::jsonb,
    'user_id', null,
    'device_id', 'dev-test',
    'session_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'timestamp', 1795947092027,
    'device_created_tstamp', 1795947092027,
    'device_sent_tstamp', 1795947092027,
    'device_local_tstamp', 1795947092027,
    'timezone', 'UTC',
    'app_version', 'testver',
    'platform', 'pwa'
  )));
  reset role;

  -- as postgres, assert count(*) = 1 for that event_id
  select count(*) into v_count
  from public.analytics_events
  where event_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert v_count = 1,
    format('expected exactly 1 analytics_events row for test event_id, got %s', v_count);

  -- as anon, assert cannot SELECT from analytics_events (table-level privilege remains false)
  select has_table_privilege('anon', 'public.analytics_events', 'SELECT') into v_anon_select;
  assert v_anon_select = false,
    'anon must not have table-level SELECT on public.analytics_events';
end $$;

select 'ANALYTICS_INGEST_RPC_OK' as result;

rollback;
