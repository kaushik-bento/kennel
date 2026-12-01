import fs from "node:fs/promises";
import path from "node:path";

/** Per-request kennel timeout. Generous because a cold Modal container + CF tunnel can take 7-10s+ on first requests. */
export const KENNEL_TIMEOUT_MS = 25_000;

const ENDPOINTS = { digest: "/digest", sessions: "/sessions", flags: "/flags?unacknowledged=true", history: "/history?limit=1000" };

/** Shift every ISO timestamp so the fixture's newest moment lands at `now` (keeps "Today" populated). */
function shiftFixtures(data, now) {
  const anchor = Date.parse(data.meta?.anchor ?? "");
  if (!anchor) return data;
  const delta = now - anchor;
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    if (typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) return new Date(Date.parse(v) + delta).toISOString();
    return v;
  };
  return walk(data);
}

export async function fetchKennel(env, now = Date.now()) {
  if (env.KENNEL_FIXTURE_DIR) {
    const read = async (n) => JSON.parse(await fs.readFile(path.join(env.KENNEL_FIXTURE_DIR, `${n}.json`), "utf8"));
    const [digest, sessions, flags, history] = await Promise.all(["digest", "sessions", "flags", "history"].map(read));
    let meta = {};
    try { meta = await read("meta"); } catch {}
    return shiftFixtures({ meta, digest, sessions, flags, history }, now);
  }
  const get = kennelGetter(env);
  const out = {};
  await Promise.all(Object.entries(ENDPOINTS).map(async ([k, p]) => { out[k] = await get(p); }));
  return out;
}

function kennelGetter(env) {
  if (!env.KENNEL_URL) throw new Error("KENNEL_URL is not configured");
  const headers = { accept: "application/json" };
  if (env.KENNEL_TOKEN) headers.authorization = `Bearer ${env.KENNEL_TOKEN}`;
  if (env.CF_ACCESS_CLIENT_ID) headers["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID;
  if (env.CF_ACCESS_CLIENT_SECRET) headers["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET;
  const base = env.KENNEL_URL.replace(/\/+$/, "");
  return async (p) => {
    let res;
    try {
      res = await fetch(base + p, { headers, signal: AbortSignal.timeout(KENNEL_TIMEOUT_MS) });
    } catch (e) {
      throw new Error(`kennel ${p.split("?")[0]} unreachable (${e?.name === "TimeoutError" ? "timeout" : "network error"})`);
    }
    if (!res.ok) {
      const err = new Error(`kennel ${p.split("?")[0]} returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    try { return await res.json(); } catch { throw new Error(`kennel ${p.split("?")[0]} returned non-JSON (auth wall?)`); }
  };
}

/**
 * Kennel's estimate log (GET /estimates). Returns the raw body, or `null` when kennel doesn't have the
 * endpoint yet (HTTP 404, or no estimates.json in fixture mode). Other failures throw.
 */
export async function fetchEstimates(env, now = Date.now()) {
  if (env.KENNEL_FIXTURE_DIR) {
    let body, meta = {};
    try { body = JSON.parse(await fs.readFile(path.join(env.KENNEL_FIXTURE_DIR, "estimates.json"), "utf8")); }
    catch (e) { if (e?.code === "ENOENT") return null; throw new Error("estimates fixture unreadable"); }
    try { meta = JSON.parse(await fs.readFile(path.join(env.KENNEL_FIXTURE_DIR, "meta.json"), "utf8")); } catch {}
    return shiftFixtures({ meta, body }, now).body;
  }
  try {
    return await kennelGetter(env)("/estimates?limit=200");
  } catch (e) {
    if (e?.status === 404) return null;
    throw e;
  }
}
