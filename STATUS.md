# Traffic curvature: status (2026-12-10)

**What it is:** a live map of downtown Toronto traffic shown as spacetime curvature. The refractive index is n = free-flow speed / current speed, φ = ln n and K = −Δφ/n².

**Done**
- **Supabase project:** yrwtfiswbqcgiwcpvbbn ("OneMetricTony's Project", us-east-2), linked here.
  - Migration `supabase/migrations/20261210223412_init.sql` is pushed: the `traffic_grid` table (public read, Realtime), pg_cron `traffic-sample-5min` and nightly `traffic-grid-retention`.
  - The Vault holds `project_url` and `secret_key`.
- **Edge Function `traffic-sample`** (`supabase/functions/traffic-sample/index.ts`) is deployed with `--no-verify-jwt`.
  - Source: TomTom Orbis v2 vector flow tiles at zoom 13, bbox 43.630–43.690 / −79.430 to −79.350, binned onto a 60×60 grid of r.
  - Quota: 200K tiles a month free, about 54–80K a month at zoom 13.
- **Page** `web/index.html` (single file, three.js):
  - Map tab: OSM tiles warped as an elastic sheet. 3D tab: rubber sheet coloured by K. Geo tab: geodesic fan.
  - Tap for a "time map from here".
  - Simulated rush hour works now. Live mode needs SUPABASE_URL and a publishable key in the URL params or the config block.
  - Node tests are at `/tmp/claude-1000/s/850479012162/scratchpad/tc/test.js`.

**Waiting on Tony:** a TomTom API key (developer.tomtom.com). Then:
`supabase secrets set TOMTOM_API_KEY=...`, call the function once, and check the grid.

**Next**
1. Serve the page to the phone over the tailnet and give it the project URL and publishable key.
2. Add layers Tony chose: Environment Canada weather, Bike Share GBFS (station_status) and Ontario 511 (needs a key).
3. TTC GTFS-RT, RoDARS closures and cameras were offered but not chosen.

**Declined:** Tony suggested the Apple AirTag / Find My network "to see who is near". It can't be done: the network is end-to-end encrypted and readable only by each tag's owner, and tracking other people's devices is off-limits.

## U of G ArcGIS test (2026-12-10)
- Portal is uofguelph.maps.arcgis.com (not "uoguelph"); U of G SSO login works, token from the signed-in session reads traffic.arcgis.com World Traffic Service.
- Live Traffic (layer 6) and Traffic (7) are "Network Dataset Layer": no fields, identify returns nothing, so speeds come only as rendered images (colour classes). Not a numeric replacement for TomTom.
- Incidents (layers 2/3/4) and road closures (49/50/51) ARE queryable features with type, severity, description, start/end times; maxRecordCount 10, so page through results.
- Licence is academic use only; tokens are short-lived and tied to Tony's login. Keep it off any public page.

## Live as of 2026-12-10 ~18:00
- TOMTOM_API_KEY set; migration 20261210231500_grants.sql pushed (new projects need explicit GRANTs: service_role write, anon read). First sample: 9/9 tiles, 40,979 segments, 2,356 cells, mean_r 0.753. Cron every 5 min.
- Manual invoke: POST /functions/v1/traffic-sample with header apikey = sb_secret_ key (get it with `supabase projects api-keys --reveal`); legacy JWT keys are rejected.
- Esri: registered app item 27c275249d334416bd6366bccad08ffc ("traffic-curvature", server type) in Tony's uofguelph ArcGIS account. Secrets ESRI_CLIENT_ID / ESRI_CLIENT_SECRET set in Supabase. Token: POST https://www.arcgis.com/sharing/rest/oauth2/token grant_type=client_credentials expiration=20160 -> 2-week token, verified to read World Traffic layers.
- Esri decode plan: export layer 6 PNG (show:6, png32, transparent, bbox in 4326, imageSR 3857). Colours seen: greens 60c0a0/40a080/107050 = Free Flow, yellow e0d040 = Moderate, orange e08000 = Slow, red e00020 = Stop and Go (darker shades are casings). Suggested r: free 1.0, moderate 0.65, slow 0.4, stop 0.2. Mind the 2 s Edge Function CPU limit (use ~512 px or a separate function). Incidents 2/3/4 and closures 49/50/51 queryable, 10 per page.
- Next: add source='esri' rows + incidents/closures layer; then Weather, Bike Share, Ontario 511; serve web/index.html to the phone in live mode.

## Esri source live (2026-12-10 ~18:05)
- Edge Function `esri-sample` (`supabase/functions/esri-sample/index.ts`, deployed `--no-verify-jwt`): client-credentials token each run, legend swatches of layer 6 as the palette (Stop and Go #e6002e/#c90023/#730000, Slow #ec8d00/#d87900/#9c3d00, Moderate #e9d14c/#d5bd39/#998100, Free Flow #6dccac/#59b898/#1e7c5d; r 0.2/0.4/0.65/1.0), 512x531 PNG export in 3857 with square pixels, own PNG decoder (DecompressionStream, no npm deps), rows mapped to latitude via inverse Mercator, same 60x60 grid as traffic-sample, cell needs >= 3 road pixels. Inserts traffic_grid source='esri'.
- Events: layers 4 (incidents) and 51 (closures): returnIdsOnly, then objectIds 10 per request, 10 in parallel (cap 600 per layer). Upsert into `public.traffic_events` on (source, ext_id); ext_id = 'incident:<objectid>' / 'closure:<objectid>'. Times from *_utctime fields.
- Migration `20261211001000_traffic_events.sql`: table, RLS public read, grants, Realtime, hourly retention (fetched_at older than 1 day), cron `esri-sample-5min` at '2-59/5 * * * *'.
- First run: 1584 cells, mean_r 0.636 (TomTom 0.753, 2356 cells); correlation with TomTom over 1343 shared cells 0.29 (row-flipped 0.04, so orientation is right). 508 incidents (273 construction, 144 congestion), 82 closures. Decode+bin 36 ms, whole run ~1.0 s wall.
- PROBLEM: every pg_cron http_post so far got 401 "Invalid API key": the Vault `secret_key` does not match the current sb_secret_ key, so neither cron sampler is working. Fix (needs Tony's OK): `select vault.update_secret((select id from vault.secrets where name='secret_key'), '<sb_secret_ key>');`.

## TTC live vehicles (2026-12-10 ~18:20)
- Edge Function `ttc-sample` (`supabase/functions/ttc-sample/index.ts`, `--no-verify-jwt`): reads GTFS-RT vehicle positions from https://bustime.ttc.ca/gtfsrt/vehicles (same bytes as https://gtfsrt.ttc.ca/vehicles/position?format=binary; override with secret TTC_FEED_URL), own small protobuf decoder (no npm deps), keeps vehicles in the bbox padded 0.01°. Each call fetches twice ~30 s apart (`?once` for a single fetch), so positions refresh ~every 30 s.
- Tables (migration `20261211005000_ttc_vehicles.sql`): `ttc_vehicles` (vehicle_id PK, route_id, trip_id, lat, lon, bearing, speed m/s, occupancy, observed_at, fetched_at) upserted latest per vehicle, rows unseen for 3 min deleted; `ttc_trail` (vehicle_id, lat, lon, observed_at; PK vehicle_id+observed_at) kept 10 min. Both public read, Realtime, explicit grants. Pruning runs inside the function.
- Cron `ttc-sample-1min` ('* * * * *', 45 s timeout). First run: 1825 vehicles in feed, 305 in bbox, 40 routes (streetcars 501/503-512 most), speed and bearing present, occupancy not provided by TTC.

## Faster TomTom + historical baseline (2026-12-10 ~23:30)
- TomTom quota: free tier is 200K Traffic Flow vector tile requests per MONTH (https://developer.tomtom.com/pricing). One run = 9 tiles. Every minute = ~389K/month (194%), every 3 min = 130K (65%, over the 60% target), every 4 min = 97K (49%). Cron is now `traffic-sample-4min` (`*/4 * * * *`, 30 s timeout); old 5-min job unscheduled. Esri stays at 5 min (source refreshes about every 5 min).
- Migration `20261211010000_traffic_baseline.sql`: table `traffic_baseline(source, cell, dow, hour, n, mean_r, m2, updated_at)`, PK (source, cell, dow, hour), Toronto local time, dow 0 = Sunday, cell = j*nx+i (row-major from SW, 0-based). Welford fold via rpc `fold_traffic_baseline(p_grid_id)` (service_role only), called by both samplers right after the traffic_grid insert; backfilled from existing rows. Variance = m2/(n-1).
- rpc `traffic_nowcast(p_source)` (anon ok) returns cell, i, j, latest_r, sampled_at, age_s, baseline_mean, baseline_sd, n, nowcast. Nowcast = latest if age < 120 s or n < 3, else exp(-age/600 s)*latest + (1-w)*baseline_mean. Sources: 'esri', 'tomtom-orbis-z13'.
