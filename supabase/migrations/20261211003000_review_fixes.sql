-- Fixes from the 2026-12-10 review.
-- 1. Retention keeps one row per hour PER SOURCE (before, one feed could lose its history).
select cron.unschedule('traffic-grid-retention');
select cron.schedule('traffic-grid-retention', '17 3 * * *', $$
  delete from public.traffic_grid t
  where sampled_at < now() - interval '30 days'
    and id <> (select min(id) from public.traffic_grid u
               where u.source = t.source
                 and date_trunc('hour', u.sampled_at) = date_trunc('hour', t.sampled_at));
$$);

-- 2. Samplers: 30 s HTTP timeout (pg_net default is 5 s; a run takes ~1-3 s, slow upstreams more).
select cron.unschedule('traffic-sample-5min');
select cron.schedule('traffic-sample-5min', '*/5 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/traffic-sample',
    headers := jsonb_build_object('Content-Type','application/json',
               'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000);
$$);
select cron.unschedule('esri-sample-5min');
select cron.schedule('esri-sample-5min', '2-59/5 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/esri-sample',
    headers := jsonb_build_object('Content-Type','application/json',
               'apikey', (select decrypted_secret from vault.decrypted_secrets where name = 'secret_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000);
$$);

-- 3. Keep cron's own run log from growing forever.
select cron.schedule('cron-log-prune', '41 4 * * *', $$
  delete from cron.job_run_details where end_time < now() - interval '7 days';
$$);
