-- Live TTC vehicle positions (GTFS-Realtime) over downtown Toronto, written by the ttc-sample Edge Function.
create table if not exists public.ttc_vehicles (
  vehicle_id   text primary key,
  route_id     text,
  trip_id      text,
  lat          double precision not null,
  lon          double precision not null,
  bearing      real,
  speed        real,                    -- m/s when the feed gives it
  occupancy    text,                    -- GTFS-RT OccupancyStatus name
  observed_at  timestamptz,
  fetched_at   timestamptz not null default now()
);
create index if not exists ttc_vehicles_fetched_at on public.ttc_vehicles (fetched_at);

-- Last 10 minutes of positions, for motion trails
create table if not exists public.ttc_trail (
  vehicle_id   text not null,
  lat          double precision not null,
  lon          double precision not null,
  observed_at  timestamptz not null,
  primary key (vehicle_id, observed_at)
);
create index if not exists ttc_trail_observed_at on public.ttc_trail (observed_at);

alter table public.ttc_vehicles enable row level security;
alter table public.ttc_trail enable row level security;
create policy "public read" on public.ttc_vehicles for select using (true);
create policy "public read" on public.ttc_trail for select using (true);

grant select, insert, update, delete on table public.ttc_vehicles, public.ttc_trail to service_role;
grant select on table public.ttc_vehicles, public.ttc_trail to anon, authenticated;

alter publication supabase_realtime add table public.ttc_vehicles;
alter publication supabase_realtime add table public.ttc_trail;

-- Sampler: every minute; the function fetches twice ~30 s apart and prunes stale rows itself
select cron.schedule('ttc-sample-1min', '* * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/ttc-sample',
    headers := jsonb_build_object('Content-Type','application/json',
               'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 45000);
$$);
