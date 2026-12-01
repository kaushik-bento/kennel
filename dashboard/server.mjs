import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aggregate } from "./lib/aggregate.mjs";
import { fetchKennel, fetchEstimates } from "./lib/kennel.mjs";
import { shapeEstimates } from "./lib/estimates.mjs";
import { COOKIE, passwordMatches, signSession, verifySession, parseCookies, makeRateLimiter } from "./lib/auth.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const CACHE_MS = 15_000;
const EST_CACHE_MS = 30_000;
/** A failure with no last-good payload to fall back on is cached only briefly, so the next request retries (cold starts). */
export const FAIL_CACHE_MS = 5_000;
export const EST_UNAVAILABLE = "Estimate log not available on kennel yet";

function loginPage(msg = "", notConfigured = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent workload</title><style>
body{margin:0;font:15px/1.4 system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;background:#fafafa;color:#1a1a1a;display:grid;place-items:center;min-height:100vh}
form{width:320px;background:#fff;border:1px solid #e7e7e7;border-radius:16px;padding:32px;display:grid;gap:12px}
h1{font-size:18px;margin:0 0 4px}input{font:inherit;padding:10px 12px;border:1px solid #d2d2d2;border-radius:10px}
input:focus{outline:2px solid #1f7a4d;outline-offset:1px}button{font:inherit;font-weight:600;background:#111;color:#fff;border:0;border-radius:10px;padding:10px}
.err{color:#b42318;font-size:13px;margin:0}.muted{color:#6b6b6b;margin:0}</style></head><body>
${notConfigured ? `<form><h1>Agent workload</h1><p class="muted">Dashboard not configured.</p></form>` : `<form method="post" action="/login"><h1>Agent workload</h1>
<input type="password" name="password" placeholder="Password" aria-label="Password" autocomplete="current-password" autofocus required>
${msg ? `<p class="err" role="alert">${msg}</p>` : ""}<button type="submit">Sign in</button></form>`}</body></html>`;
}

export function createServer(env = process.env) {
  const rateOk = makeRateLimiter(10, 60_000);
  let cache = null; // { at, payload }
  let lastGood = null;
  let inflight = null;

  async function workload() {
    const now = Date.now();
    if (cache && now - cache.at < (cache.ttl ?? CACHE_MS)) return cache;
    if (!inflight) {
      inflight = (async () => {
        try {
          const raw = await fetchKennel(env, now);
          const payload = aggregate(raw, now);
          lastGood = cache = { at: now, status: 200, payload };
        } catch (e) {
          const msg = String(e?.message ?? "kennel request failed").slice(0, 200);
          cache = lastGood
            ? { at: now, status: 200, payload: { ...lastGood.payload, stale: true, error: msg } }
            : { at: now, ttl: FAIL_CACHE_MS, status: 502, payload: { error: `Could not load data from kennel: ${msg}` } };
        } finally { inflight = null; }
        return cache;
      })();
    }
    return inflight;
  }

  // Estimates are cached and fetched independently so a failure never touches /api/workload.
  let estCache = null, estLastGood = null, estInflight = null;
  async function estimates() {
    const now = Date.now();
    if (estCache && now - estCache.at < (estCache.ttl ?? EST_CACHE_MS)) return estCache;
    if (!estInflight) {
      estInflight = (async () => {
        try {
          const body = await fetchEstimates(env, now);
          const payload = body == null
            ? { available: false, message: EST_UNAVAILABLE, summary: null, rows: [] }
            : shapeEstimates(body);
          estCache = { at: now, status: 200, payload: { ...payload, generatedAt: new Date(now).toISOString() } };
          if (body != null) estLastGood = estCache;
        } catch (e) {
          const msg = String(e?.message ?? "kennel request failed").replace(/https?:\/\/\S+/g, "[url]").slice(0, 200);
          estCache = estLastGood
            ? { at: now, status: 200, payload: { ...estLastGood.payload, stale: true, error: msg } }
            : { at: now, ttl: FAIL_CACHE_MS, status: 502, payload: { available: false, error: `Could not load estimates: ${msg}`, summary: null, rows: [] } };
        } finally { estInflight = null; }
        return estCache;
      })();
    }
    return estInflight;
  }

  const configured = () => Boolean(env.DASHBOARD_PASSWORD && env.SESSION_SECRET);
  const authed = (req) => configured() && verifySession(parseCookies(req.headers.cookie)[COOKIE], env.SESSION_SECRET);
  const isLocal = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host ?? "");
  const cookieAttrs = (req) => `Path=/; HttpOnly; SameSite=Lax${isLocal(req) ? "" : "; Secure"}`;
  const sec = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "cache-control": "no-store" };

  const send = (res, status, body, type = "text/html; charset=utf-8", extra = {}) => {
    res.writeHead(status, { "content-type": type, ...sec, ...extra });
    res.end(body);
  };
  const json = (res, status, obj) => send(res, status, JSON.stringify(obj), "application/json");

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      const p = url.pathname;
      if (p === "/healthz") return send(res, 200, "ok", "text/plain");
      if (!configured()) {
        if (p.startsWith("/api/")) return json(res, 503, { error: "Dashboard not configured" });
        return send(res, 503, loginPage("", true));
      }
      if (p === "/login" && req.method === "POST") {
        const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.socket.remoteAddress;
        if (!rateOk(ip)) return send(res, 429, loginPage("Too many attempts. Try again in a minute."));
        let body = "";
        for await (const c of req) { body += c; if (body.length > 4096) return send(res, 413, "too large", "text/plain"); }
        const pw = new URLSearchParams(body).get("password") ?? "";
        if (!passwordMatches(pw, env.DASHBOARD_PASSWORD)) return send(res, 401, loginPage("Wrong password."));
        res.writeHead(303, { location: "/", "set-cookie": `${COOKIE}=${signSession(env.SESSION_SECRET)}; Max-Age=604800; ${cookieAttrs(req)}`, ...sec });
        return res.end();
      }
      if (p === "/logout") {
        res.writeHead(303, { location: "/", "set-cookie": `${COOKIE}=; Max-Age=0; ${cookieAttrs(req)}`, ...sec });
        return res.end();
      }
      if (!authed(req)) {
        if (p.startsWith("/api/")) return json(res, 401, { error: "unauthorized" });
        if (p === "/") return send(res, 200, loginPage());
        res.writeHead(303, { location: "/", ...sec });
        return res.end();
      }
      if (p === "/api/workload") {
        const r = await workload();
        return json(res, r.status, r.payload);
      }
      if (p === "/api/estimates") {
        const r = await estimates();
        return json(res, r.status, r.payload);
      }
      const file = p === "/" ? "index.html" : p.slice(1);
      if (!/^[\w.-]+$/.test(file)) return send(res, 404, "not found", "text/plain");
      try {
        const data = await fs.readFile(path.join(PUBLIC, file));
        return send(res, 200, data, TYPES[path.extname(file)] ?? "application/octet-stream");
      } catch { return send(res, 404, "not found", "text/plain"); }
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 8000);
  createServer().listen(port, "0.0.0.0", () => console.log(`agent-dashboard listening on :${port}`));
}
