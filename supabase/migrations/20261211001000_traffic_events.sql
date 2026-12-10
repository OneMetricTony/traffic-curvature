-- Traffic incidents and road closures (Esri World Traffic Service layers 4 and 51), upserted by esri-sample
create table if not exists public.traffic_events (
  id           bigint generated always as identity primary key,
  source       text not null,
  ext_id       text not null,
  kind         text not null check (kind in ('incident', 'closure')),
  severity     text,
  event_type   text,
  description  text,
  starts_at    timestamptz,
  ends_at      timestamptz,
  updated_at   timestamptz,
  geom         jsonb,                   -- GeoJSON Point / LineString / MultiLineString, [lon, lat]
  fetched_at   timestamptz not null default now(),
  unique (source, ext_id)
);
create index if not exists traffic_events_fetched_at on public.traffic_events (fetched_at desc);

alter table public.traffic_events enable row level security;
create policy "public read" on public.traffic_events for select using (true);

grant select, insert, update, delete on table public.traffic_events to service_role;
grant select on table public.traffic_events to anon, authenticated;

alter publication supabase_realtime add table public.traffic_events;

-- Retention: drop events the sampler has not seen for a day
select cron.schedule('traffic-events-retention', '23 * * * *', $$
  delete from public.traffic_events where fetched_at < now() - interval '1 day';
$$);

-- Esri sampler: every 5 minutes, offset 2 min from traffic-sample
select cron.schedule('esri-sample-5min', '2-59/5 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/esri-sample',
    headers := jsonb_build_object('Content-Type','application/json',
               'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')),
    body := '{}'::jsonb);
$$);
