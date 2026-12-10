// ttc-sample: every minute (pg_cron) read TTC GTFS-Realtime vehicle positions twice, ~30 s apart,
// keep vehicles inside the padded downtown bbox, upsert public.ttc_vehicles (latest per vehicle)
// and append public.ttc_trail (last 10 min, for motion trails). Small protobuf decoder, no deps.
import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";

const FEED = Deno.env.get("TTC_FEED_URL") ?? "https://bustime.ttc.ca/gtfsrt/vehicles";
const PAD = 0.01;
const BBOX = { s: 43.63 - PAD, w: -79.43 - PAD, n: 43.69 + PAD, e: -79.35 + PAD };
const GAP_MS = 30_000; // second fetch this long after the first
const STALE = "3 minutes";
const TRAIL = "10 minutes";
const OCC = [
  "EMPTY",
  "MANY_SEATS_AVAILABLE",
  "FEW_SEATS_AVAILABLE",
  "STANDING_ROOM_ONLY",
  "CRUSHED_STANDING_ROOM_ONLY",
  "FULL",
  "NOT_ACCEPTING_PASSENGERS",
  "NO_DATA_AVAILABLE",
  "NOT_BOARDABLE",
];

// ---------- minimal protobuf reader ----------
type Field = { n: number; wt: number; v: number | Uint8Array; f32?: number };
function* fields(b: Uint8Array): Generator<Field> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  const varint = () => {
    let r = 0,
      m = 1,
      c: number;
    do {
      c = b[p++];
      r += (c & 0x7f) * m;
      m *= 128;
    } while (c & 0x80);
    return r;
  };
  while (p < b.length) {
    const key = varint();
    const n = Math.floor(key / 8),
      wt = key & 7;
    if (wt === 0) yield { n, wt, v: varint() };
    else if (wt === 1) {
      yield { n, wt, v: dv.getFloat64(p, true) };
      p += 8;
    } else if (wt === 2) {
      const len = varint();
      yield { n, wt, v: b.subarray(p, p + len) };
      p += len;
    } else if (wt === 5) {
      yield { n, wt, v: dv.getFloat32(p, true) };
      p += 4;
    } else throw new Error(`wire type ${wt}`);
  }
}
const td = new TextDecoder();
const str = (v: number | Uint8Array) => td.decode(v as Uint8Array);

type Veh = {
  vehicle_id: string;
  route_id: string | null;
  trip_id: string | null;
  lat: number;
  lon: number;
  bearing: number | null;
  speed: number | null;
  occupancy: string | null;
  observed_at: string;
};

function parseVehicle(b: Uint8Array, entityId: string, headerTs: number): Veh | null {
  let route_id: string | null = null,
    trip_id: string | null = null,
    lat = NaN,
    lon = NaN,
    bearing: number | null = null,
    speed: number | null = null,
    occupancy: string | null = null,
    ts = 0,
    vid: string | null = null;
  for (const f of fields(b)) {
    if (f.n === 1 && f.wt === 2)
      for (const t of fields(f.v as Uint8Array)) {
        if (t.n === 1 && t.wt === 2) trip_id = str(t.v);
        else if (t.n === 5 && t.wt === 2) route_id = str(t.v);
      }
    else if (f.n === 2 && f.wt === 2)
      for (const q of fields(f.v as Uint8Array)) {
        if (q.n === 1) lat = q.v as number;
        else if (q.n === 2) lon = q.v as number;
        else if (q.n === 3) bearing = q.v as number;
        else if (q.n === 5) speed = q.v as number;
      }
    else if (f.n === 5 && f.wt === 0) ts = f.v as number;
    else if (f.n === 8 && f.wt === 2)
      for (const d of fields(f.v as Uint8Array))
        if (d.n === 1 && d.wt === 2) vid = str(d.v);
        else if (f.n === 9 && f.wt === 0) occupancy = OCC[f.v as number] ?? String(f.v);
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    vehicle_id: vid || entityId,
    route_id,
    trip_id,
    lat,
    lon,
    bearing,
    speed,
    occupancy,
    observed_at: new Date((ts || headerTs) * 1000).toISOString(),
  };
}

async function fetchFeed(): Promise<{ total: number; vehs: Veh[]; header_ts: number }> {
  const r = await fetch(FEED, { signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`feed HTTP ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  let headerTs = Math.floor(Date.now() / 1000),
    total = 0;
  const vehs: Veh[] = [];
  for (const f of fields(buf)) {
    if (f.n === 1 && f.wt === 2) {
      for (const h of fields(f.v as Uint8Array))
        if (h.n === 3 && h.wt === 0) headerTs = h.v as number;
    } else if (f.n === 2 && f.wt === 2) {
      let id = "",
        vp: Uint8Array | null = null;
      for (const e of fields(f.v as Uint8Array)) {
        if (e.n === 1 && e.wt === 2) id = str(e.v);
        else if (e.n === 4 && e.wt === 2) vp = e.v as Uint8Array;
      }
      if (!vp) continue;
      total++;
      const v = parseVehicle(vp, id, headerTs);
      if (v && v.lat >= BBOX.s && v.lat <= BBOX.n && v.lon >= BBOX.w && v.lon <= BBOX.e)
        vehs.push(v);
    }
  }
  // one row per vehicle (keep the newest)
  const by = new Map<string, Veh>();
  for (const v of vehs) {
    const o = by.get(v.vehicle_id);
    if (!o || o.observed_at < v.observed_at) by.set(v.vehicle_id, v);
  }
  return { total, vehs: [...by.values()], header_ts: headerTs };
}

export default {
  fetch: withSupabase({ auth: ["secret"] }, async (req, ctx) => {
    const once = new URL(req.url).searchParams.has("once");
    const db = ctx.supabaseAdmin;
    const t0 = Date.now();
    const runs: Record<string, unknown>[] = [];

    const sampleOnce = async () => {
      const { total, vehs, header_ts } = await fetchFeed();
      const fetched_at = new Date().toISOString();
      const up = await db.from("ttc_vehicles").upsert(
        vehs.map((v) => ({ ...v, fetched_at })),
        { onConflict: "vehicle_id" },
      );
      if (up.error) throw new Error(`vehicles: ${up.error.message}`);
      const tr = await db.from("ttc_trail").upsert(
        vehs.map(({ vehicle_id, lat, lon, observed_at }) => ({
          vehicle_id,
          lat,
          lon,
          observed_at,
        })),
        { onConflict: "vehicle_id,observed_at", ignoreDuplicates: true },
      );
      if (tr.error) throw new Error(`trail: ${tr.error.message}`);
      const routes = new Set(vehs.map((v) => v.route_id).filter(Boolean));
      runs.push({
        at_ms: Date.now() - t0,
        feed_total: total,
        in_bbox: vehs.length,
        routes: routes.size,
        feed_age_s: Math.round(Date.now() / 1000 - header_ts),
      });
    };

    try {
      await sampleOnce();
      if (!once) {
        await new Promise((r) => setTimeout(r, Math.max(0, GAP_MS - (Date.now() - t0))));
        await sampleOnce().catch((e) => runs.push({ error: String(e) }));
      }
      const stale = new Date(Date.now() - 3 * 60_000).toISOString();
      const old = new Date(Date.now() - 10 * 60_000).toISOString();
      const d1 = await db.from("ttc_vehicles").delete().lt("fetched_at", stale);
      const d2 = await db.from("ttc_trail").delete().lt("observed_at", old);
      return Response.json({
        ok: true,
        runs,
        prune: { stale: STALE, trail: TRAIL, errors: [d1.error?.message, d2.error?.message] },
        ms: Date.now() - t0,
      });
    } catch (e) {
      return Response.json({ ok: false, runs, error: String(e) }, { status: 500 });
    }
  }),
};
