// Frosty Tunes stats relay (Cloudflare Worker)
//
//   POST /stats  -> the bot sends a counts-only snapshot (needs "Authorization: Bearer <STATS_KEY>")
//   GET  /stats  -> the website reads the latest snapshot (public, read-only)
//
// Bindings: KV namespace "STATS" and secret "STATS_KEY" (see README.md).

const ALLOWED_ORIGINS = ["https://frostytunes.com", "https://www.frostytunes.com"];
const MAX_BODY_BYTES = 8192;
const MAX_STATIONS = 25;

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = { "Vary": "Origin" };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
  }
  return headers;
}

function json(data, status, request, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request), ...extra },
  });
}

// Compare secrets without leaking length/position through timing.
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

function count(value, max = 1e9) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), max);
}

// Keep ONLY known counts, so nothing unexpected can ever be stored or shown publicly.
function sanitize(body) {
  if (!body || typeof body !== "object") return null;

  const stations = Array.isArray(body.stations) ? body.stations.slice(0, MAX_STATIONS) : [];
  const latency = Number(body.latency_ms);

  return {
    version: 1,
    received_at: new Date().toISOString(),
    servers: count(body.servers),
    streams: count(body.streams),
    fallback_servers: count(body.fallback_servers),
    uptime_seconds: count(body.uptime_seconds, 1e10),
    latency_ms: Number.isFinite(latency) && latency >= 0 ? Math.round(Math.min(latency, 60000)) : null,
    maintenance: body.maintenance === true,
    stations: stations
      .filter((s) => s && typeof s.name === "string")
      .map((s) => ({
        name: s.name.slice(0, 100),
        servers: count(s.servers),
      })),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== "/stats") {
      return json({ error: "not found" }, 404, request);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // --- public read ---
    if (request.method === "GET") {
      const latest = await env.STATS.get("latest", "json");
      if (!latest) return json({ error: "no data yet" }, 404, request, { "Cache-Control": "no-store" });
      return json(latest, 200, request, { "Cache-Control": "public, max-age=30" });
    }

    // --- authenticated write (the bot) ---
    if (request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      const expected = env.STATS_KEY;
      if (!expected || !(await safeEqual(auth, `Bearer ${expected}`))) {
        return json({ error: "unauthorized" }, 401, request);
      }

      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES) return json({ error: "too large" }, 413, request);

      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json({ error: "invalid json" }, 400, request);
      }

      const clean = sanitize(body);
      if (!clean) return json({ error: "invalid body" }, 400, request);

      await env.STATS.put("latest", JSON.stringify(clean));
      return json({ ok: true }, 200, request);
    }

    return json({ error: "method not allowed" }, 405, request);
  },
};
