// Tram Widget site Worker: serves the static site (./public) and a small keyless API
// for clients that may not hold a Golemio key (the Claude iPhone widget).
//
//   GET /api/departures?stop=U906Z3P[,U906Z4P]   next departures, max 4 platforms
//   GET /api/nearest?lat=50.08&lon=14.42[&mode=t][&limit=5]   nearest platforms
//
// The Golemio key lives only in the Worker secret GOLEMIO_API_KEY. Nothing here logs
// requests, coordinates or the key.

import INDEX from "./stops-index.json";

const GOLEMIO = "https://api.golemio.cz/v2/pid/departureboards";
const MAX_STOPS = 4;
const MAX_DEPARTURES = 10;
const CACHE_SECONDS = 20;
const STOP_ID = /^U\d{1,5}Z\d{1,3}P?$/;

// gtfsId -> [name, platform, mode, lat, lon, lines]
const PLATFORMS = new Map(INDEX.platforms.map((p) => [p[0], p.slice(1)]));

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": status === 200 ? `public, max-age=${CACHE_SECONDS}` : "no-store",
      ...CORS,
      ...extra,
    },
  });
}

const fail = (status, error, extra) => json({ error }, status, extra);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET") return fail(405, "Only GET is allowed", { Allow: "GET, OPTIONS" });

    switch (url.pathname) {
      case "/api/departures":
        return departures(url, request, env, ctx);
      case "/api/nearest":
        return nearest(url);
      default:
        return fail(404, "Unknown endpoint. Try /api/departures?stop=U906Z3P or /api/nearest?lat=..&lon=..");
    }
  },
};

// MARK: - /api/departures

async function departures(url, request, env, ctx) {
  const raw = (url.searchParams.get("stop") || url.searchParams.get("stops") || "").trim();
  if (!raw) return fail(400, "Missing ?stop=<platform id>, e.g. ?stop=U906Z3P");
  const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))].sort();
  if (ids.length > MAX_STOPS) return fail(400, `At most ${MAX_STOPS} stops per request`);
  for (const id of ids) {
    if (!STOP_ID.test(id)) return fail(400, `Not a platform id: ${id.slice(0, 20)}`);
    if (!PLATFORMS.has(id)) return fail(404, `Unknown platform id: ${id}`);
  }

  // One cache entry per set of platforms, shared by every caller for CACHE_SECONDS.
  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/api/departures?stop=${ids.join(",")}`);
  const hit = await cache.match(cacheKey);
  if (hit) {
    const res = new Response(hit.body, hit);
    res.headers.set("X-Cache", "HIT");
    return res;
  }

  // Only cache misses spend Golemio quota, so only they count against the per-IP limit.
  if (env.RATE_LIMITER) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    if (!success) return fail(429, "Too many requests, try again in a minute", { "Retry-After": "60" });
  }

  if (!env.GOLEMIO_API_KEY) return fail(503, "Departures are not configured on this server");

  const q = new URLSearchParams({ minutesBefore: "0", minutesAfter: "90", limit: "20", mode: "departures" });
  for (const id of ids) q.append("ids", id);
  let upstream;
  try {
    upstream = await fetch(`${GOLEMIO}?${q}`, {
      headers: { "X-Access-Token": env.GOLEMIO_API_KEY, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return fail(502, "Departure data is not reachable right now");
  }
  if (!upstream.ok) {
    // Do not pass Golemio's body through; it may echo request details.
    const status = upstream.status === 429 ? 503 : 502;
    return fail(status, `Departure data is not available right now (upstream ${upstream.status})`);
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return fail(502, "Departure data could not be read");
  }

  const res = json(shape(ids, data), 200, { "X-Cache": "MISS" });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

const iso = (s) => {
  const t = Date.parse(s || "");
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

// Same rules as Shared/Departures.swift and scriptable/TramWidget.js: Golemio fills `predicted`
// from the timetable even before the vehicle sets off, so a departure is live (and has a
// predicted time and a delay) only once Golemio reports `last_stop`.
function shape(ids, data) {
  const stops = ids.map((id) => {
    const [name, platform, mode] = PLATFORMS.get(id);
    return { id, name, platform, mode };
  });

  const deps = (data.departures || [])
    .map((d) => {
      const ts = d.departure_timestamp || {};
      const scheduled = iso(ts.scheduled);
      const live = !!(d.last_stop && (d.last_stop.id || d.last_stop.name));
      const predicted = live ? iso(ts.predicted) : null;
      return {
        line: String((d.route && d.route.short_name) || "?"),
        headsign: (d.trip && d.trip.headsign) || "",
        stop: (d.stop && d.stop.id) || null,
        platform: (d.stop && d.stop.platform_code) || null,
        scheduled,
        predicted,
        delay: predicted ? Math.round((Date.parse(predicted) - Date.parse(scheduled)) / 1000) : null,
        live: !!predicted,
        canceled: !!(d.trip && d.trip.is_canceled),
      };
    })
    .filter((d) => d.scheduled && !d.canceled)
    .sort((a, b) => Date.parse(a.predicted || a.scheduled) - Date.parse(b.predicted || b.scheduled))
    .slice(0, MAX_DEPARTURES)
    .map(({ canceled, ...d }) => d);

  return {
    name: stops[0].name,
    stops,
    fetchedAt: new Date().toISOString(),
    departures: deps,
  };
}

// MARK: - /api/nearest

function nearest(url) {
  const lat = Number(url.searchParams.get("lat"));
  const lon = Number(url.searchParams.get("lon"));
  if (!url.searchParams.has("lat") || !url.searchParams.has("lon") ||
      !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return fail(400, "Use ?lat=50.08&lon=14.42");
  }
  // ~100 m precision is plenty to find a stop, and keeps the exact position out of anything we compute.
  const la = Math.round(lat * 1000) / 1000;
  const lo = Math.round(lon * 1000) / 1000;
  const mode = (url.searchParams.get("mode") || "").trim();
  if (mode && !/^[tbmryfl]$/.test(mode)) return fail(400, "mode is one of t b m r y f l");
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "5", 10) || 5, 1), 10);

  const k = Math.cos((la * Math.PI) / 180);
  const best = [];
  for (const [id, [name, platform, m, plat, plon, lines]] of PLATFORMS) {
    if (mode && m !== mode) continue;
    const dy = (plat - la) * 111195;
    const dx = (plon - lo) * 111195 * k;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (best.length < limit || d < best[best.length - 1].distance) {
      best.push({ id, name, platform, mode: m, lines, distance: d });
      best.sort((a, b) => a.distance - b.distance);
      if (best.length > limit) best.pop();
    }
  }
  for (const b of best) b.distance = Math.round(b.distance / 10) * 10;
  return json({ platforms: best }, 200, { "Cache-Control": "public, max-age=3600" });
}
