-- New projects no longer auto-grant table privileges; give the sampler (service_role) write access
-- and the page (anon, authenticated) read access. RLS still limits anon to select.
grant select, insert, update, delete on table public.traffic_grid to service_role;
grant select on table public.traffic_grid to anon, authenticated;
