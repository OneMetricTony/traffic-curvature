-- One row per sample: a grid of r = current speed / free-flow speed (row-major from south-west; null = no road)
create table if not exists public.traffic_grid (
  id          bigint generated always as identity primary key,
  sampled_at  timestamptz not null default now(),
  source      text not null default 'tomtom',
  nx          int  not null,
  ny          int  not null,
  bbox        jsonb not null,           -- {s,w,n,e}
  r           real[] not null,
  mean_r      real
);
create index if not exists traffic_grid_sampled_at on public.traffic_grid (sampled_at desc);

-- Public read-only (the page uses the publishable key); writes only by the service role in the Edge Function
alter table public.traffic_grid enable row level security;
create policy "public read" on public.traffic_grid for select using (true);

-- Live push to the page
alter publication supabase_realtime add table public.traffic_grid;

-- Retention: full detail for 30 days, then keep one sample per hour
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('traffic-grid-retention', '17 3 * * *', $$
  delete from public.traffic_grid t
  where sampled_at < now() - interval '30 days'
    and id <> (select min(id) from public.traffic_grid u
               where date_trunc('hour', u.sampled_at) = date_trunc('hour', t.sampled_at));
$$);

-- Sampler: call the Edge Function every 5 minutes (URL and secret key come from Vault, set after deploy)
select cron.schedule('traffic-sample-5min', '*/5 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/traffic-sample',
    headers := jsonb_build_object('Content-Type','application/json',
               'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')),
    body := '{}'::jsonb);
$$);
