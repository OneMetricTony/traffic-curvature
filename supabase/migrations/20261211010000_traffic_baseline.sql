-- Historical baseline per cell, day-of-week and hour (America/Toronto local time), as a running Welford mean/variance.
-- cell = row-major index into traffic_grid.r, 0-based: j*nx+i (j from the south edge, i from the west edge).
create table if not exists public.traffic_baseline (
  source     text not null,
  cell       int  not null,
  dow        smallint not null check (dow between 0 and 6),   -- 0 = Sunday
  hour       smallint not null check (hour between 0 and 23),
  n          bigint not null default 0,
  mean_r     double precision not null,
  m2         double precision not null default 0,             -- sum of squared deviations; variance = m2/(n-1)
  updated_at timestamptz not null default now(),
  primary key (source, cell, dow, hour)
);
alter table public.traffic_baseline enable row level security;
create policy "public read" on public.traffic_baseline for select to anon, authenticated using (true);
grant select on table public.traffic_baseline to anon, authenticated;
grant select, insert, update, delete on table public.traffic_baseline to service_role;

-- Fold one traffic_grid row into the baseline (one Welford step per non-null cell). Called by the samplers after insert.
create or replace function public.fold_traffic_baseline(p_grid_id bigint)
returns integer language plpgsql set search_path = public as $$
declare g record; cnt integer;
begin
  select source, sampled_at, r into g from public.traffic_grid where id = p_grid_id;
  if not found then return 0; end if;
  insert into public.traffic_baseline as b (source, cell, dow, hour, n, mean_r, m2, updated_at)
  select g.source, (t.ord - 1)::int,
         extract(dow  from g.sampled_at at time zone 'America/Toronto')::smallint,
         extract(hour from g.sampled_at at time zone 'America/Toronto')::smallint,
         1, t.v::double precision, 0, now()
  from unnest(g.r) with ordinality as t(v, ord)
  where t.v is not null
  on conflict (source, cell, dow, hour) do update set
    n = b.n + 1,
    mean_r = b.mean_r + (excluded.mean_r - b.mean_r) / (b.n + 1),
    m2 = b.m2 + (excluded.mean_r - b.mean_r) * (excluded.mean_r - (b.mean_r + (excluded.mean_r - b.mean_r) / (b.n + 1))),
    updated_at = now();
  get diagnostics cnt = row_count;
  return cnt;
end $$;
revoke execute on function public.fold_traffic_baseline(bigint) from public, anon, authenticated;
grant execute on function public.fold_traffic_baseline(bigint) to service_role;

-- Backfill from existing raw rows (group stats equal the sequential Welford result).
insert into public.traffic_baseline (source, cell, dow, hour, n, mean_r, m2)
select g.source, (t.ord - 1)::int,
       extract(dow  from g.sampled_at at time zone 'America/Toronto')::smallint,
       extract(hour from g.sampled_at at time zone 'America/Toronto')::smallint,
       count(*), avg(t.v::double precision),
       coalesce(var_pop(t.v::double precision) * count(*), 0)
from public.traffic_grid g, unnest(g.r) with ordinality as t(v, ord)
where t.v is not null
group by 1, 2, 3, 4
on conflict do nothing;

-- Nowcast: latest sample per cell, baseline for the current Toronto dow/hour, blended as the sample ages.
create or replace function public.traffic_nowcast(p_source text)
returns table (cell int, i int, j int, latest_r double precision, sampled_at timestamptz, age_s double precision,
               baseline_mean double precision, baseline_sd double precision, n bigint, nowcast double precision)
language sql stable set search_path = public as $$
  with lt as (
    select id, nx, r, sampled_at from public.traffic_grid
    where source = p_source order by sampled_at desc limit 1
  ), cells as (
    select (t.ord - 1)::int as cell, lt.nx, t.v::double precision as v, lt.sampled_at,
           extract(epoch from now() - lt.sampled_at)::double precision as age
    from lt, unnest(lt.r) with ordinality as t(v, ord)
  )
  select c.cell, c.cell % c.nx, c.cell / c.nx, c.v, c.sampled_at, c.age,
         b.mean_r,
         case when b.n > 1 then sqrt(b.m2 / (b.n - 1)) end,
         b.n,
         case when c.v is null then null
              when c.age < 120 or b.n is null or b.n < 3 then c.v
              else exp(-c.age / 600.0) * c.v + (1 - exp(-c.age / 600.0)) * b.mean_r end
  from cells c
  left join public.traffic_baseline b
    on b.source = p_source and b.cell = c.cell
   and b.dow  = extract(dow  from now() at time zone 'America/Toronto')::smallint
   and b.hour = extract(hour from now() at time zone 'America/Toronto')::smallint
$$;
grant execute on function public.traffic_nowcast(text) to anon, authenticated, service_role;

-- TomTom sampler: every 4 minutes (3240 tiles/day, ~97K/month = 49% of the 200K free monthly tiles). 30 s pg_net timeout kept.
select cron.unschedule('traffic-sample-5min');
select cron.schedule('traffic-sample-4min', '*/4 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/traffic-sample',
    headers := jsonb_build_object('Content-Type','application/json',
               'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000);
$$);
