-- Idempotent analytics ingest RPC for anon/authenticated clients.
-- SECURITY INVOKER keeps RLS/grants in force. Per-row unique_violation catch
-- preserves idempotency without requiring anon SELECT on analytics_events
-- (ON CONFLICT requires conflict-target visibility under RLS, which anon lacks).

create or replace function public.ingest_analytics_events(events jsonb)
returns void
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  rec record;
  v_constraint text;
begin
  for rec in
    select value as e
    from jsonb_array_elements(coalesce(events, '[]'::jsonb))
  loop
    begin
      insert into public.analytics_events (
        event_id, user_id, device_id, session_id, event_name, properties,
        app_version, platform, timezone,
        timestamp, device_created_tstamp, device_sent_tstamp, device_local_tstamp,
        device_country, device_language, device_os, device_type, device_screen, device_connection
      )
      values (
        (rec.e->>'event_id')::uuid,
        nullif(rec.e->>'user_id', '')::uuid,
        rec.e->>'device_id',
        nullif(rec.e->>'session_id', '')::uuid,
        rec.e->>'event_name',
        coalesce(rec.e->'properties', '{}'::jsonb),
        rec.e->>'app_version',
        rec.e->>'platform',
        rec.e->>'timezone',
        nullif(rec.e->>'timestamp', '')::bigint,
        nullif(rec.e->>'device_created_tstamp', '')::bigint,
        nullif(rec.e->>'device_sent_tstamp', '')::bigint,
        nullif(rec.e->>'device_local_tstamp', '')::bigint,
        rec.e->>'device_country',
        rec.e->>'device_language',
        rec.e->>'device_os',
        rec.e->>'device_type',
        rec.e->>'device_screen',
        rec.e->>'device_connection'
      );
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint is distinct from 'idx_analytics_events_event_id' then
        raise;
      end if;
    end;
  end loop;
end;
$$;

revoke execute on function public.ingest_analytics_events(jsonb) from public;
grant execute on function public.ingest_analytics_events(jsonb) to anon, authenticated, service_role;
