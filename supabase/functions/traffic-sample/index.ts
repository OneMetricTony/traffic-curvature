// traffic-sample: every 5 min (pg_cron) fetch TomTom Orbis v2 traffic flow vector tiles over downtown Toronto,
// bin r = current speed / free-flow speed onto an NX×NY grid, insert one row into public.traffic_grid.
import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";
import { VectorTile } from "npm:@mapbox/vector-tile@2";
import Protobuf from "npm:pbf@4";

const BBOX = { s: 43.63, w: -79.43, n: 43.69, e: -79.35 };
const NX = 60,
  NY = 60;
const ZOOM = Number(Deno.env.get("TRAFFIC_ZOOM") ?? "13");
const KEY = Deno.env.get("TOMTOM_API_KEY") ?? "";

const lon2x = (lon: number, z: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

async function fetchTile(z: number, x: number, y: number): Promise<VectorTile | null> {
  const url =
    `https://api.tomtom.com/maps/orbis/traffic/flow/vector/tile/${z}/${x}/${y}` +
    `?apiVersion=2&attributes=tags(relative_speed,absolute_speed,road_category,road_closure)`;
  const res = await fetch(url, { headers: { "TomTom-Api-Key": KEY } });
  if (!res.ok) {
    console.error(`tile ${z}/${x}/${y}: ${res.status} ${await res.text()}`);
    return null;
  }
  return new VectorTile(new Protobuf(new Uint8Array(await res.arrayBuffer())));
}

export default {
  fetch: withSupabase({ auth: ["secret"] }, async (_req, ctx) => {
    if (!KEY) return Response.json({ error: "TOMTOM_API_KEY not set" }, { status: 500 });

    const x0 = lon2x(BBOX.w, ZOOM),
      x1 = lon2x(BBOX.e, ZOOM);
    const y0 = lat2y(BBOX.n, ZOOM),
      y1 = lat2y(BBOX.s, ZOOM);
    const coords: [number, number][] = [];
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) coords.push([x, y]);
    }
    const tiles = await Promise.all(coords.map(([x, y]) => fetchTile(ZOOM, x, y)));

    const sum = new Float64Array(NX * NY);
    const wsum = new Float64Array(NX * NY);
    const dLon = (BBOX.e - BBOX.w) / NX;
    const dLat = (BBOX.n - BBOX.s) / NY;
    const step = Math.min(dLon, dLat) / 2;
    const add = (lon: number, lat: number, r: number, w: number) => {
      const i = Math.floor((lon - BBOX.w) / dLon);
      const j = Math.floor((lat - BBOX.s) / dLat);
      if (i < 0 || j < 0 || i >= NX || j >= NY) return;
      sum[j * NX + i] += r * w;
      wsum[j * NX + i] += w;
    };
    // weight bigger roads more: they carry most of the travel
    const W: Record<string, number> = {
      motorway: 3,
      trunk: 2.5,
      primary: 2,
      secondary: 1.5,
      tertiary: 1.2,
      street: 1,
    };

    let segments = 0;
    tiles.forEach((tile, k) => {
      const layer = tile && Object.values(tile.layers)[0];
      if (!layer) return;
      const [tx, ty] = coords[k];
      for (let f = 0; f < layer.length; f++) {
        const feat = layer.feature(f);
        const p = feat.properties as Record<string, unknown>;
        let r = Number(p.relative_speed ?? p.traffic_level);
        if (p.road_closure) r = 0.15;
        if (!Number.isFinite(r)) continue;
        r = Math.min(1, Math.max(0.05, r));
        const w = W[String(p.road_category)] ?? 1;
        const g = feat.toGeoJSON(tx, ty, ZOOM).geometry;
        const lines =
          g.type === "LineString"
            ? [g.coordinates]
            : g.type === "MultiLineString"
              ? g.coordinates
              : [];
        for (const line of lines as number[][][]) {
          for (let m = 0; m + 1 < line.length; m++) {
            const [ax, ay] = line[m],
              [bx, by] = line[m + 1];
            const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
            for (let s = 0; s < n; s++)
              add(ax + ((bx - ax) * s) / n, ay + ((by - ay) * s) / n, r, w);
            segments++;
          }
        }
      }
    });

    const r: (number | null)[] = Array.from(sum, (v, i) =>
      wsum[i] > 0 ? Math.round((v / wsum[i]) * 1000) / 1000 : null,
    );
    const known = r.filter((v): v is number => v !== null);
    const mean_r = known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;

    // Skip partial samples: a failed tile or a near-empty grid would show up as fake free flow.
    const okTiles = tiles.filter(Boolean).length;
    if (okTiles < coords.length || known.length < 500)
      return Response.json(
        { skipped: true, tiles: coords.length, ok: okTiles, cells: known.length },
        { status: 502 },
      );
    const { data: row, error } = await ctx.supabaseAdmin
      .from("traffic_grid")
      .insert({ source: `tomtom-orbis-z${ZOOM}`, nx: NX, ny: NY, bbox: BBOX, r, mean_r })
      .select("id")
      .single();
    if (error) return Response.json({ error: error.message }, { status: 500 });
    const { error: fe } = await ctx.supabaseAdmin.rpc("fold_traffic_baseline", { p_grid_id: row.id });
    return Response.json({
      tiles: coords.length,
      ok: tiles.filter(Boolean).length,
      segments,
      cells: known.length,
      mean_r,
      baseline_error: fe?.message ?? null,
    });
  }),
};
