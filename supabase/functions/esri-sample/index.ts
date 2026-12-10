// esri-sample: every 5 min (pg_cron) read the Esri World Traffic Service over downtown Toronto.
// Speeds: export the Live Traffic layer (6) as a PNG in Web Mercator, classify road pixels by the
// legend colours (Free Flow / Moderate / Slow / Stop and Go), bin r onto the same NX×NY grid as
// traffic-sample and insert one public.traffic_grid row with source='esri'.
// Events: page through incidents (layer 4) and road closures (layer 51), upsert public.traffic_events.
import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";

const BBOX = { s: 43.63, w: -79.43, n: 43.69, e: -79.35 };
const NX = 60,
  NY = 60;
const IMG_W = Number(Deno.env.get("ESRI_IMG_W") ?? "512");
const CLIENT_ID = Deno.env.get("ESRI_CLIENT_ID") ?? "";
const CLIENT_SECRET = Deno.env.get("ESRI_CLIENT_SECRET") ?? "";
const SVC = "https://traffic.arcgis.com/arcgis/rest/services/World/Traffic/MapServer";
const MAX_EVENTS = 600; // per layer
const MIN_PX = 3; // a cell needs this many road pixels to count

// r for each legend class
const CLASS_R: Record<string, number> = {
  "free flow": 1.0,
  moderate: 0.65,
  slow: 0.4,
  "stop and go": 0.2,
};
// fallback palette (colours seen in the rendered layer) if the legend cannot be read
const FALLBACK: [number, number][] = [
  [0x60c0a0, 1.0],
  [0x40a080, 1.0],
  [0x107050, 1.0],
  [0x50b090, 1.0],
  [0x309070, 1.0],
  [0xe0d040, 0.65],
  [0xc0a020, 0.65],
  [0x908000, 0.65],
  [0xe08000, 0.4],
  [0xc06000, 0.4],
  [0xe00020, 0.2],
  [0x903000, 0.2],
];

// ---------- minimal PNG decoder (8-bit RGBA / RGB / palette, non-interlaced) ----------
type Img = { w: number; h: number; rgba: Uint8Array };

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate");
  const out = new Response(new Blob([data]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
}

async function decodePng(buf: Uint8Array): Promise<Img> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0) !== 0x89504e47) throw new Error("not a PNG");
  let p = 8,
    w = 0,
    h = 0,
    depth = 0,
    ctype = 0,
    interlace = 0;
  let plte: Uint8Array | null = null,
    trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (p < buf.length) {
    const len = dv.getUint32(p);
    const type = String.fromCharCode(...buf.subarray(p + 4, p + 8));
    const body = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      w = dv.getUint32(p + 8);
      h = dv.getUint32(p + 12);
      depth = body[8];
      ctype = body[9];
      interlace = body[12];
    } else if (type === "PLTE") plte = body;
    else if (type === "tRNS") trns = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  if (depth !== 8 || interlace) throw new Error(`unsupported PNG depth=${depth} il=${interlace}`);
  const bpp =
    ctype === 6 ? 4 : ctype === 2 ? 3 : ctype === 3 ? 1 : ctype === 4 ? 2 : ctype === 0 ? 1 : 0;
  if (!bpp) throw new Error(`unsupported PNG colour type ${ctype}`);
  const total = idat.reduce((a, b) => a + b.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const c of idat) {
    z.set(c, o);
    o += c.length;
  }
  const raw = await inflate(z);
  const stride = w * bpp;
  const px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const b = y > 0 ? px[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - c,
          pa = Math.abs(pp - a),
          pb = Math.abs(pp - b),
          pc = Math.abs(pp - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[dst + x] = v & 255;
    }
  }
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    if (ctype === 6) rgba.set(px.subarray(i * 4, i * 4 + 4), i * 4);
    else if (ctype === 2) {
      rgba[i * 4] = px[i * 3];
      rgba[i * 4 + 1] = px[i * 3 + 1];
      rgba[i * 4 + 2] = px[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    } else if (ctype === 3) {
      const k = px[i];
      rgba[i * 4] = plte![k * 3];
      rgba[i * 4 + 1] = plte![k * 3 + 1];
      rgba[i * 4 + 2] = plte![k * 3 + 2];
      rgba[i * 4 + 3] = trns && k < trns.length ? trns[k] : 255;
    } else {
      const g = px[i * bpp];
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = g;
      rgba[i * 4 + 3] = ctype === 4 ? px[i * 2 + 1] : 255;
    }
  }
  return { w, h, rgba };
}

// ---------- Esri helpers ----------
async function getToken(): Promise<string> {
  const body = new URLSearchParams({
    f: "json",
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: "client_credentials",
    expiration: "20160",
  });
  const res = await fetch("https://www.arcgis.com/sharing/rest/oauth2/token", {
    method: "POST",
    body,
  });
  const j = await res.json();
  if (!j.access_token) throw new Error(`token: ${JSON.stringify(j.error ?? j).slice(0, 200)}`);
  return j.access_token;
}

// Legend swatches of layer 6 -> palette of [rgb, r]. Each swatch contributes its dominant opaque colours.
async function getPalette(token: string): Promise<{ pal: [number, number][]; legend: unknown[] }> {
  const res = await fetch(`${SVC}/legend?f=json&token=${token}`);
  const j = await res.json();
  const layer = (j.layers ?? []).find((l: { layerId: number }) => l.layerId === 6);
  const pal: [number, number][] = [];
  const legend: unknown[] = [];
  for (const item of layer?.legend ?? []) {
    const r = CLASS_R[String(item.label).trim().toLowerCase()];
    if (r === undefined || !item.imageData) continue;
    const img = await decodePng(Uint8Array.from(atob(item.imageData), (c) => c.charCodeAt(0)));
    const hist = new Map<number, number>();
    for (let i = 0; i < img.w * img.h; i++) {
      if (img.rgba[i * 4 + 3] < 200) continue;
      const c = (img.rgba[i * 4] << 16) | (img.rgba[i * 4 + 1] << 8) | img.rgba[i * 4 + 2];
      hist.set(c, (hist.get(c) ?? 0) + 1);
    }
    const n = [...hist.values()].reduce((a, b) => a + b, 0);
    const cols = [...hist].filter(([, k]) => k >= 0.08 * n).sort((a, b) => b[1] - a[1]);
    for (const [c] of cols) pal.push([c, r]);
    legend.push({ label: item.label, r, colours: cols.map(([c, k]) => [hex(c), k]) });
  }
  return { pal, legend };
}

const hex = (c: number) => "#" + c.toString(16).padStart(6, "0");

// ---------- projection ----------
const R_EARTH = 6378137;
const mx = (lon: number) => (R_EARTH * lon * Math.PI) / 180;
const my = (lat: number) => R_EARTH * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const ilat = (y: number) => (Math.atan(Math.sinh(y / R_EARTH)) * 180) / Math.PI;

async function sampleSpeeds(token: string, pal: [number, number][]) {
  // square pixels in 3857: width fixed, height rounded up, top edge moved to match
  const x0 = mx(BBOX.w),
    x1 = mx(BBOX.e),
    y0 = my(BBOX.s);
  const res = (x1 - x0) / IMG_W;
  const H = Math.ceil((my(BBOX.n) - y0) / res);
  const y1 = y0 + H * res;
  const url =
    `${SVC}/export?f=image&format=png32&transparent=true&bbox=${x0},${y0},${x1},${y1}` +
    `&bboxSR=3857&imageSR=3857&size=${IMG_W},${H}&layers=show:6&token=${token}`;
  const r0 = await fetch(url);
  const ct = r0.headers.get("content-type") ?? "";
  if (!r0.ok || !ct.includes("image"))
    throw new Error(`export ${r0.status} ${ct}: ${(await r0.text()).slice(0, 200)}`);
  const bytes = new Uint8Array(await r0.arrayBuffer());
  const tc = performance.now();
  const img = await decodePng(bytes);
  if (img.w !== IMG_W || img.h !== H)
    throw new Error(`image size ${img.w}x${img.h} != ${IMG_W}x${H}`);

  // column -> grid i, row -> grid j (rows are top = north)
  const dLon = (BBOX.e - BBOX.w) / NX,
    dLat = (BBOX.n - BBOX.s) / NY;
  const colI = new Int16Array(img.w);
  for (let x = 0; x < img.w; x++) {
    const lon = BBOX.w + ((x + 0.5) / img.w) * (BBOX.e - BBOX.w);
    colI[x] = Math.min(NX - 1, Math.floor((lon - BBOX.w) / dLon));
  }
  const rowJ = new Int16Array(img.h);
  for (let y = 0; y < img.h; y++) {
    const lat = ilat(y1 - (y + 0.5) * res);
    const j = Math.floor((lat - BBOX.s) / dLat);
    rowJ[y] = j >= 0 && j < NY ? j : -1;
  }

  const cache = new Map<number, number>(); // rgb -> r, or -1 if not a traffic colour
  const classify = (c: number) => {
    let v = cache.get(c);
    if (v !== undefined) return v;
    const R = c >> 16,
      G = (c >> 8) & 255,
      B = c & 255;
    let best = Infinity;
    v = -1;
    for (const [pc, pr] of pal) {
      const d = (R - (pc >> 16)) ** 2 + (G - ((pc >> 8) & 255)) ** 2 + (B - (pc & 255)) ** 2;
      if (d < best) {
        best = d;
        v = pr;
      }
    }
    if (best > 70 * 70) v = -1;
    cache.set(c, v);
    return v;
  };

  const sum = new Float64Array(NX * NY),
    cnt = new Uint32Array(NX * NY);
  const counts: Record<string, number> = {};
  let opaque = 0,
    unmatched = 0;
  const d = img.rgba;
  for (let y = 0; y < img.h; y++) {
    const j = rowJ[y];
    if (j < 0) continue;
    for (let x = 0; x < img.w; x++) {
      const k = (y * img.w + x) * 4;
      if (d[k + 3] < 160) continue;
      opaque++;
      const r = classify((d[k] << 16) | (d[k + 1] << 8) | d[k + 2]);
      if (r < 0) {
        unmatched++;
        continue;
      }
      counts[r] = (counts[r] ?? 0) + 1;
      const cell = j * NX + colI[x];
      sum[cell] += r;
      cnt[cell]++;
    }
  }
  const grid: (number | null)[] = Array.from(sum, (v, i) =>
    cnt[i] >= MIN_PX ? Math.round((v / cnt[i]) * 1000) / 1000 : null,
  );
  const decode_ms = Math.round(performance.now() - tc);
  return { grid, size: [img.w, img.h], opaque, unmatched, counts, decode_ms };
}

// ---------- events ----------
type Feat = { attributes: Record<string, unknown>; geometry?: Record<string, unknown> };

async function queryAll(token: string, layer: number): Promise<{ feats: Feat[]; pages: number }> {
  const base = {
    f: "json",
    where: "1=1",
    geometry: `${BBOX.w},${BBOX.s},${BBOX.e},${BBOX.n}`,
    geometryType: "esriGeometryEnvelope",
    inSR: "4326",
    spatialRel: "esriSpatialRelIntersects",
    token,
  };
  // ids are not capped by maxRecordCount; then fetch features 10 ids per request, a few at a time
  const idj = await (
    await fetch(`${SVC}/${layer}/query?${new URLSearchParams({ ...base, returnIdsOnly: "true" })}`)
  ).json();
  if (idj.error) throw new Error(`layer ${layer} ids: ${JSON.stringify(idj.error).slice(0, 200)}`);
  const ids: number[] = (idj.objectIds ?? []).slice(0, MAX_EVENTS);
  const batches: number[][] = [];
  for (let i = 0; i < ids.length; i += 10) batches.push(ids.slice(i, i + 10));
  const feats: Feat[] = [];
  const one = async (b: number[]) => {
    const q = new URLSearchParams({
      f: "json",
      objectIds: b.join(","),
      outSR: "4326",
      outFields: "*",
      returnGeometry: "true",
      token,
    });
    const j = await (await fetch(`${SVC}/${layer}/query?${q}`)).json();
    if (j.error) throw new Error(`layer ${layer}: ${JSON.stringify(j.error).slice(0, 200)}`);
    feats.push(...(j.features ?? []));
  };
  for (let i = 0; i < batches.length; i += 10) await Promise.all(batches.slice(i, i + 10).map(one));
  return { feats, pages: batches.length };
}

// case-insensitive attribute lookup over candidate names
const pick = (a: Record<string, unknown>, ...names: string[]) => {
  const keys = Object.keys(a);
  for (const n of names) {
    const k = keys.find((x) => x.toLowerCase() === n.toLowerCase());
    if (k && a[k] !== null && a[k] !== undefined && a[k] !== "") return a[k];
  }
  return null;
};
const ts = (v: unknown) =>
  typeof v === "number" ? new Date(v).toISOString() : v ? String(v) : null;

function toGeoJSON(g?: Record<string, unknown>) {
  if (!g) return null;
  if (typeof g.x === "number") return { type: "Point", coordinates: [g.x, g.y] };
  const paths = g.paths as number[][][] | undefined;
  if (paths?.length === 1) return { type: "LineString", coordinates: paths[0] };
  if (paths?.length) return { type: "MultiLineString", coordinates: paths };
  return null;
}

function toRow(f: Feat, kind: "incident" | "closure") {
  const a = f.attributes;
  const id = pick(a, "objectid", "incidentid", "id", "fid");
  return {
    source: "esri",
    ext_id: `${kind}:${id}`,
    kind,
    severity: pick(a, "severity", "severitydesc", "severity_desc")?.toString() ?? null,
    event_type:
      pick(a, "incidenttype", "incident_type", "eventtype", "type", "category")?.toString() ?? null,
    description:
      pick(
        a,
        "description",
        "fulldescription",
        "full_description",
        "shortdescription",
        "message",
      )?.toString() ?? null,
    starts_at: ts(pick(a, "start_utctime", "starttime", "start_time")),
    ends_at: ts(pick(a, "end_utctime", "endtime", "end_time")),
    updated_at: ts(pick(a, "lastupdated_utctime", "lastupdated", "last_updated")),
    geom: toGeoJSON(f.geometry),
    fetched_at: new Date().toISOString(),
  };
}

export default {
  fetch: withSupabase({ auth: ["secret"] }, async (req, ctx) => {
    if (!CLIENT_ID || !CLIENT_SECRET)
      return Response.json({ error: "ESRI_CLIENT_ID/SECRET not set" }, { status: 500 });
    const debug = new URL(req.url).searchParams.has("debug");
    const t0 = performance.now();
    const out: Record<string, unknown> = {};
    try {
      const token = await getToken();
      let { pal, legend } = await getPalette(token).catch(() => ({ pal: [], legend: [] }));
      if (pal.length < 4) pal = FALLBACK;
      out.palette = pal.length;
      if (debug) out.legend = legend;

      const runStart = new Date().toISOString();
      const [sp, incR, cloR] = await Promise.allSettled([
        sampleSpeeds(token, pal),
        queryAll(token, 4),
        queryAll(token, 51),
      ]);
      if (sp.status === "rejected") throw sp.reason;
      const speeds = sp.value;
      const empty = { feats: [] as Feat[], pages: 0 };
      const inc = incR.status === "fulfilled" ? incR.value : empty;
      const clo = cloR.status === "fulfilled" ? cloR.value : empty;
      const eventsOk = incR.status === "fulfilled" && cloR.status === "fulfilled";
      if (!eventsOk)
        out.events_error = String(
          incR.status === "rejected" ? incR.reason : (cloR as PromiseRejectedResult).reason,
        );
      const known = speeds.grid.filter((v): v is number => v !== null);
      const mean_r = known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
      // A blank or failed export would insert an all-null grid; skip it.
      if (known.length < 500) out.grid_skipped = known.length;
      else {
        const { data: row, error } = await ctx.supabaseAdmin
          .from("traffic_grid")
          .insert({ source: "esri", nx: NX, ny: NY, bbox: BBOX, r: speeds.grid, mean_r })
          .select("id")
          .single();
        if (error) throw new Error(`grid insert: ${error.message}`);
        const { error: fe } = await ctx.supabaseAdmin.rpc("fold_traffic_baseline", { p_grid_id: row.id });
        if (fe) out.baseline_error = fe.message;
      }
      Object.assign(out, {
        size: speeds.size,
        decode_ms: speeds.decode_ms,
        opaque: speeds.opaque,
        unmatched: speeds.unmatched,
        class_px: speeds.counts,
        cells: known.length,
        mean_r,
      });

      const rows = [
        ...inc.feats.map((f) => toRow(f, "incident")),
        ...clo.feats.map((f) => toRow(f, "closure")),
      ];
      const uniq = [...new Map(rows.map((r) => [r.ext_id, r])).values()];
      if (uniq.length) {
        const { error: e2 } = await ctx.supabaseAdmin
          .from("traffic_events")
          .upsert(uniq, { onConflict: "source,ext_id" });
        if (e2) throw new Error(`events upsert: ${e2.message}`);
      }
      // Events Esri no longer lists have cleared: drop them, but only after a complete fetch.
      if (eventsOk) {
        const { error: e3 } = await ctx.supabaseAdmin
          .from("traffic_events")
          .delete()
          .eq("source", "esri")
          .lt("fetched_at", runStart);
        if (e3) out.prune_error = e3.message;
      }
      Object.assign(out, {
        incidents: inc.feats.length,
        closures: clo.feats.length,
        pages: [inc.pages, clo.pages],
        events: uniq.length,
      });
      if (debug)
        out.sample_attrs = {
          incident: inc.feats[0]?.attributes ?? null,
          closure: clo.feats[0]?.attributes ?? null,
        };
    } catch (e) {
      out.error = String(e instanceof Error ? e.message : e);
      out.ms = Math.round(performance.now() - t0);
      console.error(out.error);
      return Response.json(out, { status: 500 });
    }
    out.ms = Math.round(performance.now() - t0);
    return Response.json(out);
  }),
};
