// Frosty Tunes Worker v4.9 (Cloudflare Worker)
// v4.9: sleep switches on /guild/:id/settings: idle_sleep (anyone with access), hibernate {year, month, day} and wake
//       (managers only, not helpers). The bot reports idle_sleep, hibernating and wake_at per server.
//
// Public (as before):
//   GET  /stats                 latest counts-only snapshot for the website
//   POST /stats                 the bot sends that snapshot (Bearer STATS_KEY)
//
// Bot only (Bearer STATS_KEY):
//   POST /bot/status            full private status, every few minutes
//   GET  /bot/commands          waiting changes (read only, cheap, polled often)
//   POST /bot/ack               the bot reports which changes it handled
//   POST /bot/access            the bot's access state (helpers, approved hours, locks); stored only when it is sent
//
// Login (only on the api host, so the cookie stays on frostytunes.com):
//   GET  /auth/login?next=dashboard|housekeeping
//   GET  /auth/callback
//   POST /auth/logout
//
// Logged-in users:
//   GET  /me                          who they are + the servers they manage that the bot is in
//   POST /guild/:id/station {station}  queue a station change for one of those servers
//   POST /guild/:id/settings {station_lock?, volume?, allowed_stations?, advent_mode?, idle_sleep?, hibernate? {year, month, day}, wake?}  queue a settings change
//   POST /guild/:id/helpers {op: add|remove, user_id}  the server's OWNER adds or removes a helper (helpers can change everything else)
// A user may use /guild/:id/station and /settings for a server when they manage it, are a helper there, or (the bot owner only)
// have an approved hour for it. /me lists every such server with an "access" field.
//
// Maintenance (the site and dashboard show a pop-up while it is on):
//   GET  /maintenance                 public {on, message, since, incident} (incident = the open one shown as the red site bar, or null)
//
// News (the public page frostytunes.com/news):
//   GET  /news                        public list of updates that are live, newest first
//
// Status page (frostytunes.com/status):
//   GET  /status                      public: today's state, the last 30 days (daily totals) and the incident list
//
// Owner only (OWNER_ID):
//   POST /incidents                   open an incident {title, status, impact, components, message}
//   POST /incidents/:id               add an update {status?, impact?, components?, message?} or rename {title}
//   POST /incidents/:id/delete        remove one
//   GET  /admin/status                everything the bot reported
//   GET  /news/all                    every post, including scheduled ones
//   POST /news                        publish or schedule {title, body, tag, publish_at?, announce?}
//   POST /news/:id                    edit one {..., update_discord?}
//   POST /news/:id/delete             remove one
//   POST /admin/maintenance           {on, message?} turn the maintenance pop-up (and the bot's maintenance mode) on or off
//   POST /admin/rejoin                {guild_id} or {all: true}: the bot leaves and rejoins voice
//   POST /admin/reload                {guild_id} or {all: true}: reloads the stream, the bot stays in voice
//   POST /admin/access/request        {guild_id}: ask to open another server's settings (the bot DMs you, then the server's owner)
// Announcing: the Worker queues "announce_news" / "edit_news" for the bot (same queue the bot already polls), and
// the bot posts them in the support server. A scheduled post is announced when its time comes: the bot's
// regular poll is what notices (no cron needed).
//
// How the status page works: every private status the bot sends (about every 5 minutes) is also a heartbeat. The
// Worker adds the time since the last one to today's totals for "bot", "streams" and "site" (ok / degraded / down).
// No report for 12 minutes means the bot is down. Only daily totals are kept, for 30 days; no server names or ids.
// An open incident (investigating / identified) raises the state of the parts it lists. Incidents are deleted
// 30 days after they are fixed.
//
// Bindings: KV "STATS"; secrets STATS_KEY, DISCORD_CLIENT_SECRET; variables DISCORD_CLIENT_ID, OWNER_ID.

const SITE = "https://frostytunes.com";
const API_HOST = "api.frostytunes.com";
const ALLOWED_ORIGINS = ["https://frostytunes.com", "https://www.frostytunes.com"];
const REDIRECT_URI = `https://${API_HOST}/auth/callback`;
const SESSION_SECONDS = 3600;
const COMMAND_COOLDOWN_MS = 5000;
const MAX_BODY_BYTES = 65536;
const MAX_STATIONS = 25;
const MAX_GUILDS = 500;
const COOKIE = "ft_session";
const STATE_COOKIE = "ft_state";
const MAX_NEWS_POSTS = 50;
const NEWS_TAGS = ["new", "fixed", "heads-up", "maintenance", "incident", "event", "tips", "christmas"];
const NEWS_TITLE_MAX = 100;
const NEWS_BODY_MAX = 6000;
const MAX_SCHEDULE_DAYS = 366;
const MAINT_MESSAGE_MAX = 300;
const DEFAULT_MAINT_MESSAGE = "Frosty Tunes is under maintenance right now. Music may pause for a bit and the dashboard may not save changes. We'll be back soon!";
const SCHEDULE_NOW_SLACK_MS = 30000;
const HELPER_MAX = 10;
const ACCESS_LIST_MAX = 300;   // a time within 30 seconds of now just means now

// ---------- small helpers ----------

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = { Vary: "Origin" };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
  }
  return headers;
}

function json(data, status, request, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(request), ...extra },
  });
}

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

function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isSnowflake(value) {
  return typeof value === "string" && /^[0-9]{15,22}$/.test(value);
}

function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

function cookieString(name, value, maxAge) {
  return `${name}=${value}; Domain=frostytunes.com; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

async function botAuthorized(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const expected = env.STATS_KEY;
  return Boolean(expected) && (await safeEqual(auth, `Bearer ${expected}`));
}

async function readBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { error: "too large", status: 413 };
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { error: "invalid json", status: 400 };
  }
}

// Writes from the browser must come from our own site (blocks other sites from making requests as you).
function sameSiteWrite(request) {
  const origin = request.headers.get("Origin");
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) return false;
  const type = request.headers.get("Content-Type") || "";
  return type.toLowerCase().startsWith("application/json");
}

// ---------- the public stats feed (unchanged behaviour) ----------

function sanitizeStats(body) {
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
      .map((s) => ({ name: s.name.slice(0, 100), servers: count(s.servers) })),
  };
}

async function handleStats(request, env) {
  if (request.method === "GET") {
    const latest = await env.STATS.get("latest", "json");
    if (!latest) return json({ error: "no data yet" }, 404, request);
    return json(latest, 200, request, { "Cache-Control": "public, max-age=30" });
  }
  if (request.method === "POST") {
    if (!(await botAuthorized(request, env))) return json({ error: "unauthorized" }, 401, request);
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
    const clean = sanitizeStats(parsed.body);
    if (!clean) return json({ error: "invalid body" }, 400, request);
    await env.STATS.put("latest", JSON.stringify(clean));
    return json({ ok: true }, 200, request);
  }
  return json({ error: "method not allowed" }, 405, request);
}

// ---------- private bot status ----------

const ADVENT_MODES = ["private", "public", "off"];

function sanitizeStatus(body) {
  if (!body || typeof body !== "object") return null;

  const stations = (Array.isArray(body.stations) ? body.stations : [])
    .slice(0, MAX_STATIONS)
    .filter((s) => s && typeof s.key === "string" && s.key.length > 0 && s.key.length <= 100)
    .map((s) => ({ key: s.key.slice(0, 100), name: text(s.name, 100), genre: text(s.genre, 100) }));

  const nodes = (Array.isArray(body.nodes) ? body.nodes : []).slice(0, 5).map((n) => ({
    id: text(n && n.id, 40),
    up: Boolean(n && n.up),
  }));

  const guilds = (Array.isArray(body.guilds) ? body.guilds : [])
    .slice(0, MAX_GUILDS)
    .filter((g) => g && isSnowflake(String(g.id)))
    .map((g) => ({
      id: String(g.id),
      name: text(g.name, 100),
      icon: /^[a-zA-Z0-9_]{1,64}$/.test(String(g.icon || "")) ? String(g.icon) : null,
      station: text(g.station, 100),
      channel: g.channel == null ? null : text(g.channel, 100),
      playing: Boolean(g.playing),
      fallback: Boolean(g.fallback),
      nightly_refresh: g.nightly_refresh !== false,   // on unless the server turned it off
      station_lock: g.station_lock === true,
      idle_sleep: g.idle_sleep === true,
      hibernating: g.hibernating === true,
      wake_at: g.hibernating === true && Number.isFinite(g.wake_at) ? g.wake_at : null,   // epoch seconds
      volume: Number.isInteger(g.volume) ? Math.max(5, Math.min(100, g.volume)) : 100,
      blocked_stations: (Array.isArray(g.blocked_stations) ? g.blocked_stations : [])
        .slice(0, MAX_STATIONS)
        .filter((k) => typeof k === "string" && k.length > 0 && k.length <= 100),
      advent_mode: ADVENT_MODES.includes(g.advent_mode) ? g.advent_mode : "private",
      listeners: count(g.listeners, 100000),   // a number only, never names
    }));

  const errors = (Array.isArray(body.errors) ? body.errors : [])
    .slice(0, 20)
    .map((e) => text(e, 300));

  return {
    version: 1,
    received_at: new Date().toISOString(),
    uptime_seconds: count(body.uptime_seconds, 1e10),
    maintenance: body.maintenance === true,
    nodes,
    stations,
    guilds,
    errors,
  };
}

// ---------- access (helpers and approved hours; the bot is the source of truth) ----------

function sanitizeAccess(body) {
  if (!body || typeof body !== "object") return null;
  const ids = (list) => (Array.isArray(list) ? list.map(String).filter(isSnowflake).slice(0, HELPER_MAX) : []);
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : 0);
  const rows = (list, make) => (Array.isArray(list) ? list.slice(0, ACCESS_LIST_MAX).map(make).filter(Boolean) : []);
  const helpers = {};
  if (body.helpers && typeof body.helpers === "object") {
    for (const [gid, list] of Object.entries(body.helpers).slice(0, MAX_GUILDS)) {
      if (isSnowflake(gid) && ids(list).length) helpers[gid] = ids(list);
    }
  }
  const pair = (r, extra) => (r && isSnowflake(String(r.user_id)) && (r.guild_id === null || isSnowflake(String(r.guild_id)))
    ? { guild_id: r.guild_id === null ? null : String(r.guild_id), user_id: String(r.user_id), ...extra(r) } : null);
  return {
    helpers,
    grants: rows(body.grants, (r) => (r && isSnowflake(String(r.guild_id)) ? pair(r, (x) => ({ until: num(x.until) })) : null)),
    pending: rows(body.pending, (r) => (r && isSnowflake(String(r.guild_id)) ? pair(r, (x) => ({ stage: x.stage === 2 ? 2 : 1, expires: num(x.expires) })) : null)),
    locks: rows(body.locks, (r) => pair(r || {}, (x) => ({ until: num(x.until) }))),
    results: rows(body.results, (r) => pair(r || {}, (x) => ({ state: text(x.state, 24), at: num(x.at), until: x.until ? num(x.until) : null }))),
  };
}

async function readAccess(env) {
  const stored = await env.STATS.get("access", "json");
  const now = Date.now();
  const empty = { helpers: {}, grants: [], pending: [], locks: [], results: [] };
  if (!stored) return empty;
  return {
    helpers: stored.helpers || {},
    grants: (stored.grants || []).filter((g) => g.until > now),
    pending: (stored.pending || []).filter((p) => p.expires > now),
    locks: (stored.locks || []).filter((l) => l.until > now),
    results: stored.results || [],
  };
}

// "manager" (Discord says so), "helper" (named by the server's owner), "granted" (approved hour, bot owner only) or null
function guildAccess(session, env, access, guildId) {
  if (session.data.guilds.includes(guildId)) return "manager";
  if ((access.helpers[guildId] || []).includes(session.data.id)) return "helper";
  if (isOwner(session, env) && access.grants.some((g) => g.guild_id === guildId && g.user_id === session.data.id)) return "granted";
  return null;
}

async function handleBot(request, env, path) {
  if (!(await botAuthorized(request, env))) return json({ error: "unauthorized" }, 401, request);

  if (path === "/bot/status" && request.method === "POST") {
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
    const clean = sanitizeStatus(parsed.body);
    if (!clean) return json({ error: "invalid body" }, 400, request);
    await env.STATS.put("admin:status", JSON.stringify(clean));
    try {
      await recordStatus(env, clean, Date.now());   // the status page's daily totals; never allowed to fail the bot's report
    } catch (e) {
      /* ignore */
    }
    return json({ ok: true }, 200, request);
  }

  if (path === "/bot/access" && request.method === "POST") {
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
    const clean = sanitizeAccess(parsed.body);
    if (!clean) return json({ error: "invalid body" }, 400, request);
    await env.STATS.put("access", JSON.stringify(clean));
    return json({ ok: true }, 200, request);
  }

  if (path === "/bot/commands" && request.method === "GET") {
    const queue = (await env.STATS.get("cmds", "json")) || {};
    // Scheduled posts whose time has come are announced now (the bot's poll is the clock).
    if (await processDueNews(queue, env)) await env.STATS.put("cmds", JSON.stringify(queue));
    return json({ commands: visibleCommands(queue) }, 200, request);
  }

  if (path === "/bot/ack" && request.method === "POST") {
    const parsed = await readBody(request);
    if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
    const ids = Array.isArray(parsed.body && parsed.body.ids) ? parsed.body.ids.map(String).slice(0, 200) : [];
    if (ids.length === 0) return json({ ok: true, removed: 0 }, 200, request);
    const queue = (await env.STATS.get("cmds", "json")) || {};
    let removed = 0;
    for (const [key, cmd] of Object.entries(queue)) {
      if (cmd && cmd.id && ids.includes(cmd.id)) {
        delete queue[key];
        removed++;
      }
    }
    if (removed > 0) await env.STATS.put("cmds", JSON.stringify(queue));
    return json({ ok: true, removed }, 200, request);
  }

  return json({ error: "not found" }, 404, request);
}

// ---------- Discord login ----------

const MANAGE_GUILD = 0x20n;
const ADMINISTRATOR = 0x8n;

function canManage(guild) {
  if (guild.owner === true) return true;
  try {
    const perms = BigInt(guild.permissions || "0");
    return (perms & (MANAGE_GUILD | ADMINISTRATOR)) !== 0n;
  } catch {
    return false;
  }
}

function onApiHost(request) {
  return new URL(request.url).hostname === API_HOST;
}

async function handleLogin(request, env) {
  if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
  const url = new URL(request.url);
  const next = url.searchParams.get("next") === "housekeeping" ? "housekeeping" : "dashboard";
  const state = randomToken(16);
  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: "identify guilds",
    state,
    prompt: "none",
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://discord.com/oauth2/authorize?${params}`,
      "Set-Cookie": cookieString(STATE_COOKIE, `${state}.${next}`, 600),
      "Cache-Control": "no-store",
    },
  });
}

async function handleCallback(request, env) {
  if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state") || "";
  const saved = getCookie(request, STATE_COOKIE) || "";
  const [savedState, next] = saved.split(".");
  const clearState = cookieString(STATE_COOKIE, "", 0);

  const fail = (reason) =>
    new Response(null, {
      status: 302,
      headers: { Location: `${SITE}/dashboard/?error=${encodeURIComponent(reason)}`, "Set-Cookie": clearState },
    });

  if (!code || !savedState || !(await safeEqual(state, savedState))) return fail("login_failed");

  // Trade the code for a short-lived Discord token. It is used right here and never stored.
  let accessToken;
  try {
    const tokenResponse = await fetch("https://discord.com/api/v10/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
      }),
    });
    if (!tokenResponse.ok) return fail("login_failed");
    accessToken = (await tokenResponse.json()).access_token;
    if (!accessToken) return fail("login_failed");
  } catch {
    return fail("login_failed");
  }

  let user, guilds;
  try {
    const headers = { Authorization: `Bearer ${accessToken}` };
    const [userResponse, guildResponse] = await Promise.all([
      fetch("https://discord.com/api/v10/users/@me", { headers }),
      fetch("https://discord.com/api/v10/users/@me/guilds", { headers }),
    ]);
    if (!userResponse.ok || !guildResponse.ok) return fail("login_failed");
    user = await userResponse.json();
    guilds = await guildResponse.json();
  } catch {
    return fail("login_failed");
  }
  if (!user || !isSnowflake(String(user.id)) || !Array.isArray(guilds)) return fail("login_failed");

  // Hand the token back to Discord so it cannot be reused (best effort).
  try {
    await fetch("https://discord.com/api/v10/oauth2/token/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        token: accessToken,
      }),
    });
  } catch {
    /* ignore */
  }

  const session = {
    id: String(user.id),
    username: text(user.global_name || user.username, 80),
    guilds: guilds.filter((g) => isSnowflake(String(g.id)) && canManage(g)).map((g) => String(g.id)),
    owned: guilds.filter((g) => isSnowflake(String(g.id)) && g.owner === true).map((g) => String(g.id)),
    last_command: 0,
    expires: Date.now() + SESSION_SECONDS * 1000,
  };
  const sessionId = randomToken(32);
  await env.STATS.put(`sess:${sessionId}`, JSON.stringify(session), { expirationTtl: SESSION_SECONDS });

  const target = next === "housekeeping" ? "housekeeping" : "dashboard";
  const headers = new Headers({ Location: `${SITE}/${target}/`, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", cookieString(COOKIE, sessionId, SESSION_SECONDS));
  headers.append("Set-Cookie", clearState);
  return new Response(null, { status: 302, headers });
}

async function getSession(request, env) {
  const id = getCookie(request, COOKIE);
  if (!id || !/^[0-9a-f]{64}$/.test(id)) return null;
  const session = await env.STATS.get(`sess:${id}`, "json");
  if (!session || !isSnowflake(String(session.id))) return null;
  return { key: `sess:${id}`, data: session };
}

async function handleLogout(request, env) {
  if (!sameSiteWrite(request)) return json({ error: "forbidden" }, 403, request);
  const session = await getSession(request, env);
  if (session) await env.STATS.delete(session.key);
  return json({ ok: true }, 200, request, { "Set-Cookie": cookieString(COOKIE, "", 0) });
}

// ---------- logged-in users ----------

// How long this login has left, so the pages can show a countdown (null for logins made before this existed).
function secondsLeft(session) {
  const expires = Number(session.data.expires);
  if (!Number.isFinite(expires) || expires <= 0) return null;
  return Math.max(0, Math.round((expires - Date.now()) / 1000));
}

function isOwner(session, env) {
  return Boolean(env.OWNER_ID) && session.data.id === String(env.OWNER_ID);
}

async function handleMe(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "not logged in" }, 401, request);

  const status = await env.STATS.get("admin:status", "json");
  const access = await readAccess(env);
  const owned = new Set(session.data.owned || []);
  const queue = (await env.STATS.get("cmds", "json")) || {};

  const guilds = status
    ? status.guilds
        .map((g) => ({ g, level: guildAccess(session, env, access, g.id) }))
        .filter((x) => x.level)
        .map(({ g, level }) => {
          const waiting = queue[`settings:${g.id}`];
          const grant = access.grants.find((a) => a.guild_id === g.id && a.user_id === session.data.id);
          return {
            ...g,
            access: level,
            access_until: level === "granted" && grant ? grant.until : null,
            is_server_owner: owned.has(g.id),
            helpers: access.helpers[g.id] || [],
            pending: queue[g.id] ? queue[g.id].station : null,
            pending_settings: waiting
              ? {
                  nightly_refresh: waiting.nightly_refresh,
                  station_lock: waiting.station_lock,
                  idle_sleep: waiting.idle_sleep,
                  hibernate: waiting.hibernate,
                  wake: waiting.wake,
                  volume: waiting.volume,
                  allowed_stations: waiting.allowed_stations,
                  advent_mode: waiting.advent_mode,
                }
              : null,
          };
        })
    : [];

  return json(
    {
      id: session.data.id,
      username: session.data.username,
      is_owner: isOwner(session, env),
      reminders: env.REMINDERS === "on",   // the dashboard only shows "Remind me to return" when this is switched on
      session_seconds_left: secondsLeft(session),
      stations: status ? status.stations : [],
      guilds,
      status_age_seconds: status ? Math.max(0, Math.round((Date.now() - Date.parse(status.received_at)) / 1000)) : null,
    },
    200,
    request
  );
}

async function handleSetStation(request, env, guildId) {
  if (!sameSiteWrite(request)) return json({ error: "forbidden" }, 403, request);
  const session = await getSession(request, env);
  if (!session) return json({ error: "not logged in" }, 401, request);
  if (!isSnowflake(guildId)) return json({ error: "bad server" }, 400, request);

  // They must manage this server (checked at login), be its helper, or hold an approved hour; AND the bot must be in it.
  if (!guildAccess(session, env, await readAccess(env), guildId)) return json({ error: "you do not manage that server" }, 403, request);
  const status = await env.STATS.get("admin:status", "json");
  if (!status || !status.guilds.some((g) => g.id === guildId)) {
    return json({ error: "the bot is not in that server" }, 404, request);
  }

  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const station = parsed.body && parsed.body.station;
  if (typeof station !== "string" || !status.stations.some((s) => s.key === station)) {
    return json({ error: "unknown station" }, 400, request);
  }

  const now = Date.now();
  if (now - (session.data.last_command || 0) < COMMAND_COOLDOWN_MS) {
    return json({ error: "slow down a little" }, 429, request);
  }

  const queue = (await env.STATS.get("cmds", "json")) || {};
  const command = {
    id: randomToken(8),
    type: "set_station",
    guild_id: guildId,
    station,
    by: session.data.id,
    at: new Date(now).toISOString(),
  };
  queue[guildId] = command; // one waiting change per server: the newest wins
  await env.STATS.put("cmds", JSON.stringify(queue));

  session.data.last_command = now;
  session.data.expires = now + SESSION_SECONDS * 1000; // saving the session restarts its hour, so the countdown must too
  await env.STATS.put(session.key, JSON.stringify(session.data), { expirationTtl: SESSION_SECONDS });

  return json({ ok: true, queued: command.id }, 200, request);
}

async function handleSetSettings(request, env, guildId) {
  if (!sameSiteWrite(request)) return json({ error: "forbidden" }, 403, request);
  const session = await getSession(request, env);
  if (!session) return json({ error: "not logged in" }, 401, request);
  if (!isSnowflake(guildId)) return json({ error: "bad server" }, 400, request);
  const accessLevel = guildAccess(session, env, await readAccess(env), guildId);
  if (!accessLevel) return json({ error: "you do not manage that server" }, 403, request);
  const status = await env.STATS.get("admin:status", "json");
  if (!status || !status.guilds.some((g) => g.id === guildId)) {
    return json({ error: "the bot is not in that server" }, 404, request);
  }

  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const body = parsed.body || {};
  const change = {};
  if (typeof body.nightly_refresh === "boolean") change.nightly_refresh = body.nightly_refresh;
  if (typeof body.station_lock === "boolean") change.station_lock = body.station_lock;

  // Sleep switches: idle sleep (anyone with access, including helpers) and hibernate / wake with the same
  // month-day-year picker as /hibernate (people who manage the server, like the slash command, and the bot owner on an approved hour)
  if (body.idle_sleep !== undefined || body.hibernate !== undefined || body.wake !== undefined) {
    const here = status.guilds.find((g) => g.id === guildId);
    if ((body.hibernate !== undefined || body.wake !== undefined) && accessLevel === "helper") {
      return json({ error: "only people who manage this server can hibernate it" }, 403, request);
    }
    if (body.idle_sleep !== undefined) {
      if (typeof body.idle_sleep !== "boolean") return json({ error: "idle sleep must be on or off" }, 400, request);
      change.idle_sleep = body.idle_sleep;
    }
    if (body.hibernate !== undefined && body.wake !== undefined) return json({ error: "pick hibernate or wake, not both" }, 400, request);
    if (body.hibernate !== undefined) {
      const h = body.hibernate;
      if (!h || !Number.isInteger(h.year) || !Number.isInteger(h.month) || !Number.isInteger(h.day) ||
          h.month < 1 || h.month > 12 || h.day < 1 || h.day > 31 || h.year < 2026 || h.year > 2100) {
        return json({ error: "pick a month, day and year" }, 400, request);
      }
      if (here && here.hibernating) return json({ error: "this server is already hibernating, wake it first" }, 409, request);
      change.hibernate = { year: h.year, month: h.month, day: h.day };
    }
    if (body.wake !== undefined) {
      if (body.wake !== true) return json({ error: "wake must be true" }, 400, request);
      if (here && !here.hibernating) return json({ error: "this server is not hibernating" }, 409, request);
      change.wake = true;
    }
  }
  if (body.volume !== undefined) {
    if (!Number.isInteger(body.volume) || body.volume < 5 || body.volume > 100) return json({ error: "volume must be 5 to 100" }, 400, request);
    change.volume = body.volume;
  }
  if (body.allowed_stations !== undefined) {
    const known = new Set(status.stations.map((s) => s.key));
    const list = Array.isArray(body.allowed_stations) ? [...new Set(body.allowed_stations)] : null;
    if (!list || list.length === 0 || !list.every((k) => typeof k === "string" && known.has(k))) {
      return json({ error: "pick at least one station" }, 400, request);
    }
    change.allowed_stations = list;
  }
  if (body.advent_mode !== undefined) {
    if (!ADVENT_MODES.includes(body.advent_mode)) return json({ error: "unknown advent option" }, 400, request);
    change.advent_mode = body.advent_mode;
  }
  if (Object.keys(change).length === 0) return json({ error: "nothing to change" }, 400, request);

  const now = Date.now();
  if (now - (session.data.last_command || 0) < COMMAND_COOLDOWN_MS) {
    return json({ error: "slow down a little" }, 429, request);
  }

  const queue = (await env.STATS.get("cmds", "json")) || {};
  const key = `settings:${guildId}`;
  const waiting = queue[key] && queue[key].type === "set_settings" ? queue[key] : {};
  const carry = {   // test switches already waiting; hibernate and wake cancel each other
    ...(typeof waiting.idle_sleep === "boolean" ? { idle_sleep: waiting.idle_sleep } : {}),
    ...(waiting.hibernate && typeof waiting.hibernate === "object" ? { hibernate: waiting.hibernate } : {}),
    ...(waiting.wake === true ? { wake: true } : {}),
  };
  if (change.hibernate) delete carry.wake;
  if (change.wake) delete carry.hibernate;
  const command = {
    id: randomToken(8),
    type: "set_settings",
    guild_id: guildId,
    ...(typeof waiting.nightly_refresh === "boolean" ? { nightly_refresh: waiting.nightly_refresh } : {}),
    ...(typeof waiting.station_lock === "boolean" ? { station_lock: waiting.station_lock } : {}),
    ...carry,
    ...(Number.isInteger(waiting.volume) ? { volume: waiting.volume } : {}),
    ...(Array.isArray(waiting.allowed_stations) ? { allowed_stations: waiting.allowed_stations } : {}),
    ...(ADVENT_MODES.includes(waiting.advent_mode) ? { advent_mode: waiting.advent_mode } : {}),
    ...change,   // two quick switches become one command; the newest value of each wins
    by: session.data.id,
    at: new Date(now).toISOString(),
  };
  queue[key] = command;
  await env.STATS.put("cmds", JSON.stringify(queue));

  session.data.last_command = now;
  session.data.expires = now + SESSION_SECONDS * 1000;
  await env.STATS.put(session.key, JSON.stringify(session.data), { expirationTtl: SESSION_SECONDS });

  return json({ ok: true, queued: command.id }, 200, request);
}

async function handleSetHelpers(request, env, guildId) {
  if (!sameSiteWrite(request)) return json({ error: "forbidden" }, 403, request);
  const session = await getSession(request, env);
  if (!session) return json({ error: "not logged in" }, 401, request);
  if (!isSnowflake(guildId)) return json({ error: "bad server" }, 400, request);
  if (!(session.data.owned || []).includes(guildId)) {
    return json({ error: "only the server's owner can add or remove helpers (log out and in again if you just became the owner)" }, 403, request);
  }
  const status = await env.STATS.get("admin:status", "json");
  if (!status || !status.guilds.some((g) => g.id === guildId)) return json({ error: "the bot is not in that server" }, 404, request);

  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const op = parsed.body && parsed.body.op;
  const userId = String((parsed.body && parsed.body.user_id) || "").trim();
  if (op !== "add" && op !== "remove") return json({ error: "unknown action" }, 400, request);
  if (!isSnowflake(userId)) return json({ error: "that does not look like a Discord ID (a long number)" }, 400, request);
  const access = await readAccess(env);
  const current = access.helpers[guildId] || [];
  if (op === "add") {
    if (userId === session.data.id) return json({ error: "you already have full access" }, 400, request);
    if (current.includes(userId)) return json({ error: "that person is already a helper" }, 400, request);
    if (current.length >= HELPER_MAX) return json({ error: `up to ${HELPER_MAX} helpers` }, 400, request);
  } else if (!current.includes(userId)) {
    return json({ error: "that person is not a helper" }, 400, request);
  }

  const now = Date.now();
  if (now - (session.data.last_command || 0) < COMMAND_COOLDOWN_MS) return json({ error: "slow down a little" }, 429, request);
  const queue = (await env.STATS.get("cmds", "json")) || {};
  const command = { id: randomToken(8), type: "set_helpers", guild_id: guildId, op, user_id: userId, by: session.data.id, at: new Date(now).toISOString() };
  queue[`helpers:${guildId}:${userId}`] = command;
  await env.STATS.put("cmds", JSON.stringify(queue));
  session.data.last_command = now;
  session.data.expires = now + SESSION_SECONDS * 1000;
  await env.STATS.put(session.key, JSON.stringify(session.data), { expirationTtl: SESSION_SECONDS });
  return json({ ok: true, queued: command.id }, 200, request);
}

async function handleAccessRequest(request, env) {
  const gate = await requireOwner(request, env, { write: true });
  if (gate.response) return gate.response;
  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const guildId = String((parsed.body && parsed.body.guild_id) || "");
  if (!isSnowflake(guildId)) return json({ error: "bad server" }, 400, request);
  const status = await env.STATS.get("admin:status", "json");
  if (!status || !status.guilds.some((g) => g.id === guildId)) return json({ error: "the bot is not in that server" }, 404, request);
  const me = gate.session.data.id;
  const access = await readAccess(env);
  if (gate.session.data.guilds.includes(guildId)) return json({ error: "you already manage that server" }, 400, request);
  if (access.grants.some((g) => g.guild_id === guildId && g.user_id === me)) return json({ error: "you already have access to that server" }, 409, request);
  if (access.pending.some((p) => p.guild_id === guildId && p.user_id === me)) return json({ error: "a request for that server is already waiting" }, 409, request);
  if (access.locks.some((l) => l.user_id === me && (l.guild_id === null || l.guild_id === guildId))) {
    return json({ error: "locked for now: a request was denied in the last 24 hours" }, 409, request);
  }
  const queue = (await env.STATS.get("cmds", "json")) || {};
  const command = { id: randomToken(8), type: "access_request", guild_id: guildId, by: me, at: new Date().toISOString() };
  queue[`access:${guildId}`] = command;
  await env.STATS.put("cmds", JSON.stringify(queue));
  return json({ ok: true, queued: command.id }, 200, request);
}

// ---------- owner only ----------

async function handleAdminStatus(request, env) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "not logged in" }, 401, request);
  if (!isOwner(session, env)) return json({ error: "not allowed" }, 403, request);
  const status = await env.STATS.get("admin:status", "json");
  const queue = (await env.STATS.get("cmds", "json")) || {};
  const maintenance = await readMaintenance(env);
  const access = await readAccess(env);
  const activity = await readActivity(env);
  return json({ status, pending: visibleCommands(queue), session_seconds_left: secondsLeft(session), maintenance, access, activity }, 200, request);
}

// ---------- "remind me to return" (any logged-in person) ----------

const REMINDER_COOLDOWN_MS = 60 * 60 * 1000;

async function handleReminderSignup(request, env) {
  if (!sameSiteWrite(request)) return json({ error: "forbidden" }, 403, request);
  if (env.REMINDERS !== "on") return json({ error: "Reminders are not open right now." }, 404, request);
  const session = await getSession(request, env);
  if (!session) return json({ error: "not logged in" }, 401, request);
  const now = Date.now();
  if (now - (session.data.last_reminder || 0) < REMINDER_COOLDOWN_MS) {
    return json({ error: "A message was just sent. Check your direct messages from Frosty Tunes." }, 429, request);
  }
  // the bot sends this person ONE direct message with Yes / No buttons; nothing is saved until they press Yes
  const queue = (await env.STATS.get("cmds", "json")) || {};
  const command = { id: randomToken(8), type: "reminder_signup", by: session.data.id, at: new Date(now).toISOString() };
  queue[`reminder:${session.data.id}`] = command;
  await env.STATS.put("cmds", JSON.stringify(queue));
  session.data.last_reminder = now;
  session.data.expires = now + SESSION_SECONDS * 1000;
  await env.STATS.put(session.key, JSON.stringify(session.data), { expirationTtl: SESSION_SECONDS });
  return json({ ok: true, queued: command.id }, 200, request);
}

// ---------- the bot's custom status (owner) ----------

const ACTIVITY_KINDS = ["playing", "listening", "watching"];
const ACTIVITY_MAX = 60;
const ACTIVITY_BAD = /(https?:|www\.|discord\.gg|discord\.com\/invite|[@<>`]|\.(com|net|org|gg|io)\b)/i;

async function readActivity(env) {
  const a = await env.STATS.get("activity", "json");
  return a && ACTIVITY_KINDS.includes(a.kind) && typeof a.text === "string" ? { kind: a.kind, text: a.text } : null;
}

async function handleActivitySet(request, env) {
  const gate = await requireOwner(request, env, { write: true });
  if (gate.response) return gate.response;
  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const body = parsed.body || {};
  const clear = body.text === undefined || body.text === null || String(body.text).trim() === "";
  let kind = "";
  let textValue = "";
  if (!clear) {
    textValue = String(body.text).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
    kind = String(body.kind || "").toLowerCase();
    if (!ACTIVITY_KINDS.includes(kind)) return json({ error: "pick playing, listening or watching" }, 400, request);
    if (!textValue || textValue.length > ACTIVITY_MAX) return json({ error: `the text must be 1 to ${ACTIVITY_MAX} characters` }, 400, request);
    if (ACTIVITY_BAD.test(textValue)) return json({ error: "no links, mentions or markup in the status" }, 400, request);
  }
  const now = Date.now();
  if (clear) await env.STATS.delete("activity");
  else await env.STATS.put("activity", JSON.stringify({ kind, text: textValue }));
  const queue = (await env.STATS.get("cmds", "json")) || {};
  queue.activity = { id: randomToken(8), type: "set_activity", kind, text: clear ? "" : textValue, by: gate.session.data.id, at: new Date(now).toISOString() };
  await env.STATS.put("cmds", JSON.stringify(queue));
  return json({ ok: true, activity: clear ? null : { kind, text: textValue } }, 200, request);
}

// ---------- maintenance + rejoin (owner) ----------

async function readMaintenance(env) {
  const m = await env.STATS.get("maint", "json");
  return { on: Boolean(m && m.on), message: (m && m.message) || DEFAULT_MAINT_MESSAGE, since: (m && m.since) || null };
}

// The newest open incident the owner chose to show as a red bar, for every page of the site. Never throws.
async function bannerIncident(env) {
  try {
    const open = (await readIncidents(env, Date.now()))
      .filter((i) => i.banner === true && (i.status === "investigating" || i.status === "identified" || i.status === "monitoring"))
      .sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
    if (!open.length) return null;
    const last = (open[0].updates || [])[open[0].updates.length - 1];
    return { title: open[0].title, message: last ? last.message : "", more: open.length - 1 };
  } catch (e) {
    return null;
  }
}

async function handleMaintenanceGet(request, env) {
  const m = await readMaintenance(env);
  const incident = await bannerIncident(env);
  return json({ on: m.on, message: m.on ? m.message : "", since: m.on ? m.since : null, incident }, 200, request, { "Cache-Control": "public, max-age=30" });
}

async function handleMaintenanceSet(request, env) {
  const gate = await requireOwner(request, env, { write: true });
  if (gate.response) return gate.response;
  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const body = parsed.body || {};
  if (typeof body.on !== "boolean") return json({ error: "on must be true or false" }, 400, request);
  let message = DEFAULT_MAINT_MESSAGE;
  if (body.message !== undefined && body.message !== null && body.message !== "") {
    if (typeof body.message !== "string") return json({ error: "bad message" }, 400, request);
    message = body.message.trim().slice(0, MAINT_MESSAGE_MAX) || DEFAULT_MAINT_MESSAGE;
  }
  const now = Date.now();
  const previous = await readMaintenance(env);
  const state = { on: body.on, message, since: body.on ? (previous.on ? previous.since : new Date(now).toISOString()) : null };
  await env.STATS.put("maint", JSON.stringify(state));

  // the bot flips its own maintenance mode (status text, and it tells the site in its stats)
  const queue = (await env.STATS.get("cmds", "json")) || {};
  queue.maintenance = { id: randomToken(8), type: "set_maintenance", on: body.on, by: gate.session.data.id, at: new Date(now).toISOString() };
  await env.STATS.put("cmds", JSON.stringify(queue));
  return json({ ok: true, maintenance: state }, 200, request);
}

async function handleVoiceCommand(request, env, type) {
  const gate = await requireOwner(request, env, { write: true });
  if (gate.response) return gate.response;
  const parsed = await readBody(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status, request);
  const body = parsed.body || {};
  const now = Date.now();
  const queue = (await env.STATS.get("cmds", "json")) || {};
  const base = { id: randomToken(8), type, by: gate.session.data.id, at: new Date(now).toISOString() };
  if (body.all === true) {
    queue[`${type}:all`] = { ...base, all: true, guild_id: null };
    for (const key of Object.keys(queue)) if (key.startsWith(`${type}:`) && key !== `${type}:all`) delete queue[key];   // "all" covers them
  } else {
    const guildId = String(body.guild_id || "");
    if (!isSnowflake(guildId)) return json({ error: "bad server" }, 400, request);
    const status = await env.STATS.get("admin:status", "json");
    if (!status || !status.guilds.some((g) => g.id === guildId)) return json({ error: "the bot is not in that server" }, 404, request);
    if (queue[`${type}:all`]) return json({ ok: true, queued: queue[`${type}:all`].id, note: "a request for every server is already waiting" }, 200, request);
    queue[`${type}:${guildId}`] = { ...base, all: false, guild_id: guildId };
  }
  await env.STATS.put("cmds", JSON.stringify(queue));
  return json({ ok: true, queued: base.id }, 200, request);
}


const handleRejoin = (request, env) => handleVoiceCommand(request, env, "rejoin");
const handleReload = (request, env) => handleVoiceCommand(request, env, "reload");

// ---------- news ----------

const NEWS_URL = `${SITE}/news/`;

// Keys that start with "_" in the command queue are the Worker's own notes, never commands for the bot.
function visibleCommands(queue) {
  return Object.entries(queue).filter(([key]) => !key.startsWith("_")).map(([, cmd]) => cmd);
}

function isLive(post, now) {
  return Date.parse(post.created) <= now;
}

function publicPost(post) {
  const out = { id: post.id, title: post.title, body: post.body, tag: post.tag, created: post.created };
  if (post.edited) out.edited = post.edited;
  return out;
}

function ownerPost(post, now) {
  return { ...publicPost(post), announce: Boolean(post.announce), announced: Boolean(post.announced), scheduled: !isLive(post, now) };
}

function byNewest(a, b) {
  return Date.parse(b.created) - Date.parse(a.created);
}

// Returns {title, body, tag, announce, update_discord, publish_at} or {error}.
// publish_at: undefined = not given, null = "now", otherwise an ISO time.
function cleanNews(body, now) {
  if (!body || typeof body !== "object") return { error: "invalid body" };
  const title = text(body.title, NEWS_TITLE_MAX).trim();
  const message = text(body.body, NEWS_BODY_MAX).trim();
  const tag = NEWS_TAGS.includes(body.tag) ? body.tag : null;
  if (!title || !message || !tag) return { error: "needs a title, a message and a tag (new, fixed, heads-up, maintenance, incident, event, tips or christmas)" };

  let publishAt;
  if (body.publish_at === null || body.publish_at === "") {
    publishAt = null;
  } else if (body.publish_at !== undefined) {
    const when = typeof body.publish_at === "string" ? Date.parse(body.publish_at) : NaN;
    if (!Number.isFinite(when)) return { error: "that publish time is not valid" };
    if (when > now + MAX_SCHEDULE_DAYS * 86400000) return { error: "that publish time is too far away" };
    publishAt = new Date(when).toISOString();
  }

  return {
    title,
    body: message,
    tag,
    publish_at: publishAt,
    announce: typeof body.announce === "boolean" ? body.announce : undefined,
    update_discord: body.update_discord !== false,
  };
}

function newsCommand(type, post, env, now) {
  return {
    id: randomToken(8),
    type,
    post_id: post.id,
    title: post.title,
    body: post.body,
    tag: post.tag,
    url: `${NEWS_URL}#${post.id}`,
    by: String(env.OWNER_ID),
    at: new Date(now).toISOString(),
  };
}

// One waiting command per post: the newest wins. But an edit that arrives before the bot has posted the
// announcement must stay an announcement (there is no Discord message to edit yet), just with the new text.
function queueNews(queue, type, post, env, now) {
  const key = `news:${post.id}`;
  const waiting = queue[key];
  const finalType = waiting && waiting.type === "announce_news" ? "announce_news" : type;
  queue[key] = newsCommand(finalType, post, env, now);
}

// Remember when the next scheduled announcement is due, so the bot's poll only has to look at the queue.
function recomputeDue(queue, posts) {
  let next = null;
  for (const post of posts) {
    if (post.announce && !post.announced) {
      const when = Date.parse(post.created);
      if (next === null || when < next) next = when;
    }
  }
  if (next === null) delete queue._due;
  else queue._due = { at: next };
}

// Called on the bot's regular poll. True if the queue changed.
async function processDueNews(queue, env) {
  const due = queue._due;
  const now = Date.now();
  if (!due || now < due.at) return false;
  const posts = (await env.STATS.get("news", "json")) || [];
  let changed = false;
  for (const post of posts) {
    if (post.announce && !post.announced && isLive(post, now)) {
      queueNews(queue, "announce_news", post, env, now);
      post.announced = true;
      changed = true;
    }
  }
  if (changed) await env.STATS.put("news", JSON.stringify(posts));
  recomputeDue(queue, posts);
  return true;
}

async function handleNewsList(request, env) {
  const now = Date.now();
  const posts = ((await env.STATS.get("news", "json")) || []).filter((p) => isLive(p, now)).sort(byNewest);
  return json({ posts: posts.map(publicPost) }, 200, request, { "Cache-Control": "public, max-age=60" });
}

async function requireOwner(request, env, { write }) {
  if (!onApiHost(request)) return { response: json({ error: "use the api address" }, 400, request) };
  if (write && !sameSiteWrite(request)) return { response: json({ error: "forbidden" }, 403, request) };
  const session = await getSession(request, env);
  if (!session) return { response: json({ error: "not logged in" }, 401, request) };
  if (!isOwner(session, env)) return { response: json({ error: "not allowed" }, 403, request) };
  return { session };
}

async function handleNewsAll(request, env) {
  const gate = await requireOwner(request, env, { write: false });
  if (gate.response) return gate.response;
  const now = Date.now();
  const posts = ((await env.STATS.get("news", "json")) || []).sort(byNewest);
  return json({ posts: posts.map((p) => ownerPost(p, now)), now: new Date(now).toISOString() }, 200, request);
}

async function saveNews(env, posts, queue, before) {
  await env.STATS.put("news", JSON.stringify(posts));
  const after = JSON.stringify(queue);
  if (after !== before) await env.STATS.put("cmds", after);
}

async function handleNewsWrite(request, env, id, action) {
  const gate = await requireOwner(request, env, { write: true });
  if (gate.response) return gate.response;

  const posts = (await env.STATS.get("news", "json")) || [];
  const queue = (await env.STATS.get("cmds", "json")) || {};
  const before = JSON.stringify(queue);
  const now = Date.now();

  if (action === "delete") {
    const next = posts.filter((p) => p.id !== id);
    if (next.length === posts.length) return json({ error: "not found" }, 404, request);
    delete queue[`news:${id}`];   // a waiting announcement for a deleted post must not go out
    recomputeDue(queue, next);
    await saveNews(env, next, queue, before);
    return json({ ok: true }, 200, request);
  }

  const read = await readBody(request);
  if (read.error) return json({ error: read.error }, read.status, request);
  const clean = cleanNews(read.body, now);
  if (clean.error) return json({ error: clean.error }, 400, request);

  // ----- a new post -----
  if (!id) {
    const when = clean.publish_at ? Date.parse(clean.publish_at) : null;
    const scheduled = when !== null && when > now + SCHEDULE_NOW_SLACK_MS;
    const post = {
      id: randomToken(4),
      title: clean.title,
      body: clean.body,
      tag: clean.tag,
      created: new Date(scheduled ? when : now).toISOString(),
      announce: clean.announce !== false,
      announced: false,
    };
    if (!scheduled && post.announce) {
      queueNews(queue, "announce_news", post, env, now);
      post.announced = true;
    }
    const next = [post, ...posts].sort(byNewest).slice(0, MAX_NEWS_POSTS);
    recomputeDue(queue, next);
    await saveNews(env, next, queue, before);
    return json({ ok: true, post: ownerPost(post, now) }, 200, request);
  }

  // ----- an edit -----
  const post = posts.find((p) => p.id === id);
  if (!post) return json({ error: "not found" }, 404, request);
  const wasLive = isLive(post, now);

  post.title = clean.title;
  post.body = clean.body;
  post.tag = clean.tag;

  if (!wasLive && clean.publish_at !== undefined) {
    // only a scheduled post can change its time; null (or a time that is now) means publish it now
    const when = clean.publish_at === null ? null : Date.parse(clean.publish_at);
    post.created = new Date(when === null || when <= now + SCHEDULE_NOW_SLACK_MS ? now : when).toISOString();
  }
  if (typeof clean.announce === "boolean" && !post.announced) post.announce = clean.announce;
  const isLiveNow = isLive(post, now);

  if (isLiveNow && post.announce && !post.announced) {
    // just published, or an old post the owner now wants announced
    queueNews(queue, "announce_news", post, env, now);
    post.announced = true;
  } else if (isLiveNow && wasLive && post.announced && clean.update_discord) {
    queueNews(queue, "edit_news", post, env, now);
  }
  if (wasLive) post.edited = new Date(now).toISOString();

  recomputeDue(queue, posts);
  await saveNews(env, posts, queue, before);
  return json({ ok: true, post: ownerPost(post, now) }, 200, request);
}

// ---------- status page: daily totals + incidents ----------

const STATUS_TZ = "America/Toronto";
const STATUS_DAYS = 30;
const RECORD_GAP_MS = 12 * 60000;       // no report for this long: the bot is down
const ASSUMED_OK_MS = 5 * 60000;        // the first 5 minutes after a report still count as what it reported
const MAX_ATTRIBUTE_MS = 8 * 86400000;  // never fill in more than 8 days of silence at once
const DAY_DOWN_SECONDS = 3600;          // a day with an hour or more of "down" shows red
const DAY_AFFECTED_SECONDS = 600;       // a day with 10 minutes or more of trouble shows orange
const COMPONENTS = ["bot", "streams", "site"];
const STATE_RANK = { ok: 0, degraded: 1, down: 2 };
const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "fixed"];
const INCIDENT_IMPACTS = ["partial", "down"];
const MAX_INCIDENTS = 50;
const MAX_INCIDENT_UPDATES = 30;
const INCIDENT_TITLE_MAX = 100;
const INCIDENT_MESSAGE_MAX = 1000;
const INCIDENT_KEEP_MS = 30 * 86400000;

const dayFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: STATUS_TZ, year: "numeric", month: "2-digit", day: "2-digit" });

function dayKey(ms) {
  return dayFormatter.format(new Date(ms));   // "2026-12-06"
}

// Calendar arithmetic on a "YYYY-MM-DD" key (noon UTC so a daylight-saving change can never skip or repeat a day).
function shiftDay(key, days) {
  return new Date(Date.parse(`${key}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

function worse(a, b) {
  return STATE_RANK[b] > STATE_RANK[a] ? b : a;
}

async function readIncidents(env, now) {
  const list = (await env.STATS.get("incidents", "json")) || [];
  return list.filter((i) => !i.resolved || now - Date.parse(i.resolved) < INCIDENT_KEEP_MS);
}

// The state an open incident forces on each part. "monitoring" and "fixed" no longer count.
function incidentStates(incidents) {
  const states = { bot: "ok", streams: "ok", site: "ok" };
  for (const inc of incidents) {
    if (inc.status !== "investigating" && inc.status !== "identified") continue;
    const level = inc.impact === "down" ? "down" : "degraded";
    for (const c of inc.components || []) if (c in states) states[c] = worse(states[c], level);
  }
  return states;
}

// What the bot's own report says, plus whatever the owner declared with an incident.
function computeStates(clean, incidents) {
  const states = { bot: clean.maintenance ? "degraded" : "ok", streams: "ok", site: "ok" };
  const inVoice = clean.guilds.filter((g) => g.channel != null);
  const affected = inVoice.filter((g) => g.fallback || !g.playing).length;
  if (inVoice.length > 0 && affected > 0) states.streams = affected / inVoice.length >= 0.5 ? "down" : "degraded";
  if (clean.nodes.length > 0) {
    if (clean.nodes.every((n) => !n.up)) states.streams = "down";
    // The first music server in the list is the main one. If it is out and a backup is carrying the servers,
    // listeners may notice a short gap, so the page says "some servers affected". A backup that is out alone changes nothing for them.
    else if (!clean.nodes[0].up) states.streams = worse(states.streams, "degraded");
  }
  const declared = incidentStates(incidents);
  for (const c of COMPONENTS) states[c] = worse(states[c], declared[c]);
  return states;
}

function emptyDay() {
  const day = {};
  for (const c of COMPONENTS) day[c] = { ok: 0, degraded: 0, down: 0 };
  return day;
}

// Adds the time between two moments to the days it falls on (a minute at a time, so midnight splits correctly).
function attribute(days, from, to, states) {
  if (to - from > MAX_ATTRIBUTE_MS) from = to - MAX_ATTRIBUTE_MS;
  for (let t = from; t < to; ) {
    const step = Math.min(60000, to - t);
    const key = dayKey(t);
    const day = (days[key] = days[key] || emptyDay());
    for (const c of COMPONENTS) day[c][states[c]] += step / 1000;
    t += step;
  }
}

async function recordStatus(env, clean, now) {
  const data = (await env.STATS.get("status:data", "json")) || { last: null, states: null, days: {} };
  const incidents = await readIncidents(env, now);
  const states = computeStates(clean, incidents);

  if (data.last != null && now > data.last) {
    const gap = now - data.last;
    if (gap <= RECORD_GAP_MS) {
      attribute(data.days, data.last, now, states);
    } else {
      attribute(data.days, data.last, data.last + ASSUMED_OK_MS, data.states || states);
      const declared = incidentStates(incidents);
      attribute(data.days, data.last + ASSUMED_OK_MS, now, { bot: "down", streams: "down", site: declared.site });
    }
  }
  data.last = now;
  data.states = states;
  if (!data.since) data.since = dayKey(now);

  const oldest = shiftDay(dayKey(now), -(STATUS_DAYS + 1));
  for (const key of Object.keys(data.days)) if (key < oldest) delete data.days[key];   // self-deleting after 30 days
  await env.STATS.put("status:data", JSON.stringify(data));
}

function dayLevel(part) {
  const total = part.ok + part.degraded + part.down;
  if (total <= 0) return "none";
  if (part.down >= DAY_DOWN_SECONDS) return "down";
  if (part.degraded + part.down >= DAY_AFFECTED_SECONDS) return "degraded";
  return "ok";
}

function publicIncident(inc) {
  return {
    id: inc.id, title: inc.title, status: inc.status, impact: inc.impact, components: inc.components, banner: inc.banner === true,
    created: inc.created, resolved: inc.resolved || null,
    updates: (inc.updates || []).map((u) => ({ at: u.at, status: u.status, message: u.message })),
  };
}

async function handleStatusGet(request, env) {
  const now = Date.now();
  const data = (await env.STATS.get("status:data", "json")) || { last: null, states: null, days: {} };
  const incidents = await readIncidents(env, now);
  const declared = incidentStates(incidents);

  let current = null;
  if (data.last != null) {
    const silent = now - data.last > RECORD_GAP_MS;
    current = {};
    for (const c of COMPONENTS) {
      const base = silent && c !== "site" ? "down" : (data.states && data.states[c]) || "ok";
      current[c] = worse(base, declared[c]);
    }
  }
  const overall = current ? COMPONENTS.reduce((acc, c) => worse(acc, current[c]), "ok") : "unknown";

  const today = dayKey(now);
  const days = [];
  for (let i = STATUS_DAYS - 1; i >= 0; i--) {
    const key = shiftDay(today, -i);
    const raw = data.days[key] || emptyDay();
    const entry = { date: key };
    for (const c of COMPONENTS) {
      const p = raw[c];
      entry[c] = { ok: Math.round(p.ok), degraded: Math.round(p.degraded), down: Math.round(p.down), level: dayLevel(p) };
    }
    days.push(entry);
  }

  const out = {
    now: new Date(now).toISOString(),
    since: data.since || null,
    overall,
    current,
    days,
    incidents: incidents.slice().sort((a, b) => Date.parse(b.created) - Date.parse(a.created)).map(publicIncident),
  };
  return json(out, 200, request, { "Cache-Control": "public, max-age=60" });
}

// Returns {title?, status?, impact?, components?, message?} or {error}.
function cleanIncident(body, { create }) {
  if (!body || typeof body !== "object") return { error: "invalid body" };
  const out = {};
  if (body.title !== undefined) {
    out.title = text(body.title, INCIDENT_TITLE_MAX).trim();
    if (!out.title) return { error: "the title cannot be empty" };
  }
  if (body.status !== undefined) {
    if (!INCIDENT_STATUSES.includes(body.status)) return { error: "status must be investigating, identified, monitoring or fixed" };
    out.status = body.status;
  }
  if (body.impact !== undefined) {
    if (!INCIDENT_IMPACTS.includes(body.impact)) return { error: "impact must be partial or down" };
    out.impact = body.impact;
  }
  if (body.components !== undefined) {
    const list = Array.isArray(body.components) ? [...new Set(body.components)] : [];
    if (list.length === 0 || !list.every((c) => COMPONENTS.includes(c))) return { error: "pick at least one of bot, streams, site" };
    out.components = list;
  }
  if (body.banner !== undefined) {
    if (typeof body.banner !== "boolean") return { error: "banner must be true or false" };
    out.banner = body.banner;
  }
  if (body.message !== undefined) {
    out.message = text(body.message, INCIDENT_MESSAGE_MAX).trim();
    if (!out.message) return { error: "the message cannot be empty" };
  }
  if (create && (!out.title || !out.status || !out.components || !out.message)) {
    return { error: "a new incident needs a title, a status, what is affected and a message" };
  }
  return out;
}

async function handleIncidentWrite(request, env, id, action) {
  const gate = await requireOwner(request, env, { write: true });
  if (gate.response) return gate.response;
  const now = Date.now();
  const list = await readIncidents(env, now);

  if (action === "delete") {
    const next = list.filter((i) => i.id !== id);
    if (next.length === list.length) return json({ error: "not found" }, 404, request);
    await env.STATS.put("incidents", JSON.stringify(next));
    return json({ ok: true }, 200, request);
  }

  const read = await readBody(request);
  if (read.error) return json({ error: read.error }, read.status, request);
  const clean = cleanIncident(read.body, { create: !id });
  if (clean.error) return json({ error: clean.error }, 400, request);
  const iso = new Date(now).toISOString();

  if (!id) {
    const incident = {
      id: randomToken(4),
      title: clean.title,
      status: clean.status,
      impact: clean.impact || "partial",
      components: clean.components,
      banner: clean.banner !== false,
      created: iso,
      resolved: clean.status === "fixed" ? iso : null,
      updates: [{ at: iso, status: clean.status, message: clean.message }],
    };
    const next = [incident, ...list].sort((a, b) => Date.parse(b.created) - Date.parse(a.created)).slice(0, MAX_INCIDENTS);
    await env.STATS.put("incidents", JSON.stringify(next));
    return json({ ok: true, incident: publicIncident(incident) }, 200, request);
  }

  const incident = list.find((i) => i.id === id);
  if (!incident) return json({ error: "not found" }, 404, request);
  if (clean.status !== undefined && clean.message === undefined) return json({ error: "add a message with the new status" }, 400, request);
  if (clean.message !== undefined) {
    if ((incident.updates || []).length >= MAX_INCIDENT_UPDATES) return json({ error: "this incident has too many updates" }, 400, request);
    incident.updates = [...(incident.updates || []), { at: iso, status: clean.status || incident.status, message: clean.message }];
  }
  if (clean.title !== undefined) incident.title = clean.title;
  if (clean.impact !== undefined) incident.impact = clean.impact;
  if (clean.components !== undefined) incident.components = clean.components;
  if (clean.banner !== undefined) incident.banner = clean.banner;
  if (clean.status !== undefined) {
    incident.status = clean.status;
    if (clean.status === "fixed") incident.resolved = incident.resolved || iso;
    else incident.resolved = null;   // reopened
  }
  await env.STATS.put("incidents", JSON.stringify(list));
  return json({ ok: true, incident: publicIncident(incident) }, 200, request);
}

// ---------- router ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      if (path === "/stats") return await handleStats(request, env);
      if (path.startsWith("/bot/")) return await handleBot(request, env, path);

      if (path === "/auth/login" && request.method === "GET") return await handleLogin(request, env);
      if (path === "/auth/callback" && request.method === "GET") return await handleCallback(request, env);
      if (path === "/auth/logout" && request.method === "POST") return await handleLogout(request, env);

      if (path === "/me" && request.method === "GET") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleMe(request, env);
      }
      const stationMatch = path.match(/^\/guild\/([0-9]+)\/station$/);
      if (stationMatch && request.method === "POST") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleSetStation(request, env, stationMatch[1]);
      }
      const settingsMatch = path.match(/^\/guild\/([0-9]+)\/settings$/);
      if (settingsMatch && request.method === "POST") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleSetSettings(request, env, settingsMatch[1]);
      }
      if (path === "/news" && request.method === "GET") return await handleNewsList(request, env);
      if (path === "/news/all" && request.method === "GET") return await handleNewsAll(request, env);
      if (path === "/news" && request.method === "POST") return await handleNewsWrite(request, env, null, "publish");
      const newsMatch = path.match(/^\/news\/([0-9a-f]{8})(\/delete)?$/);
      if (newsMatch && request.method === "POST") {
        return await handleNewsWrite(request, env, newsMatch[1], newsMatch[2] ? "delete" : "edit");
      }
      if (path === "/status" && request.method === "GET") return await handleStatusGet(request, env);
      if (path === "/incidents" && request.method === "POST") return await handleIncidentWrite(request, env, null, "write");
      const incidentMatch = path.match(/^\/incidents\/([0-9a-f]{8})(\/delete)?$/);
      if (incidentMatch && request.method === "POST") {
        return await handleIncidentWrite(request, env, incidentMatch[1], incidentMatch[2] ? "delete" : "write");
      }
      if (path === "/maintenance" && request.method === "GET") return await handleMaintenanceGet(request, env);
      if (path === "/admin/maintenance" && request.method === "POST") return await handleMaintenanceSet(request, env);
      if (path === "/admin/rejoin" && request.method === "POST") return await handleRejoin(request, env);
      if (path === "/admin/activity" && request.method === "POST") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleActivitySet(request, env);
      }
      if (path === "/reminder" && request.method === "POST") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleReminderSignup(request, env);
      }
      if (path === "/admin/reload" && request.method === "POST") return await handleReload(request, env);
      const helpersMatch = path.match(/^\/guild\/([0-9]+)\/helpers$/);
      if (helpersMatch && request.method === "POST") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleSetHelpers(request, env, helpersMatch[1]);
      }
      if (path === "/admin/access/request" && request.method === "POST") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleAccessRequest(request, env);
      }
      if (path === "/admin/status" && request.method === "GET") {
        if (!onApiHost(request)) return json({ error: "use the api address" }, 400, request);
        return await handleAdminStatus(request, env);
      }

      return json({ error: "not found" }, 404, request);
    } catch (e) {
      return json({ error: "server error" }, 500, request);
    }
  },
};
