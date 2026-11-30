import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { aggregate } from "../lib/aggregate.mjs";
import { fetchKennel } from "../lib/kennel.mjs";
import { signSession, verifySession, passwordMatches } from "../lib/auth.mjs";
import { createServer } from "../server.mjs";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const ENV = { KENNEL_FIXTURE_DIR: FIX, DASHBOARD_PASSWORD: "test-pw", SESSION_SECRET: "test-secret" };

async function withServer(env, fn) {
  const srv = createServer(env);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try { await fn(base); } finally { srv.close(); }
}

test("cookie signing round-trips and rejects tampering/expiry", () => {
  const c = signSession("s", 1000);
  assert.ok(verifySession(c, "s", 2000));
  assert.ok(!verifySession(c, "other", 2000));
  assert.ok(!verifySession(c.replace(/^\d/, "9"), "s", 2000));
  assert.ok(!verifySession(c, "s", 1000 + 8 * 86400e3));
  assert.ok(passwordMatches("a", "a") && !passwordMatches("b", "a") && !passwordMatches("a", ""));
});

test("aggregation: agents, attention, no prompt text", async () => {
  const now = Date.now();
  const raw = await fetchKennel({ KENNEL_FIXTURE_DIR: FIX }, now);
  const out = aggregate(raw, now);
  assert.deepEqual(out.agents.map((a) => a.key), ["grok", "claude", "codex"]);
  const inflight = raw.sessions.sessions.filter((s) => s.state === "running" || s.state === "queued").length;
  assert.equal(out.agents[0].workingNow, inflight);
  assert.equal(out.agents[1].workingNow + out.agents[2].workingNow, inflight);
  assert.ok(out.attention.some((a) => a.severity === "urgent"));
  assert.ok(out.attention.every((a) => a.severity !== "info"));
  assert.equal(out.sessions[0].state, "running");
  const s = JSON.stringify(out);
  assert.ok(!s.includes("SYNTHETIC PROMPT TEXT"));
  for (const k of ["worktreePath", "sandboxId", "nativeSessionId", "permissions", "evidence"]) assert.ok(!s.includes(k), k);
  const wk = out.chart.days.reduce((a, d) => a + (d.byAgent.claude || 0), 0);
  assert.ok(Math.abs(wk - out.agents[1].windows.week.activeHours) < 0.5);
});

test("unknown agent gets its own card", () => {
  const now = Date.now();
  const out = aggregate({ sessions: { sessions: [{ id: "x", agent: "gemini", state: "running", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }] } }, now);
  assert.equal(out.agents.find((a) => a.key === "gemini").workingNow, 1);
});

test("auth gate over HTTP", async () => {
  await withServer(ENV, async (base) => {
    assert.equal((await fetch(base + "/healthz")).status, 200);
    assert.equal((await fetch(base + "/api/workload")).status, 401);
    const bad = await fetch(base + "/login", { method: "POST", body: "password=nope", headers: { "content-type": "application/x-www-form-urlencoded" }, redirect: "manual" });
    assert.equal(bad.status, 401);
    const ok = await fetch(base + "/login", { method: "POST", body: "password=test-pw", headers: { "content-type": "application/x-www-form-urlencoded" }, redirect: "manual" });
    assert.equal(ok.status, 303);
    const cookie = ok.headers.get("set-cookie").split(";")[0];
    assert.match(ok.headers.get("set-cookie"), /HttpOnly/);
    const api = await fetch(base + "/api/workload", { headers: { cookie } });
    assert.equal(api.status, 200);
    const text = await api.text();
    assert.ok(!text.includes("SYNTHETIC PROMPT TEXT"));
    assert.equal((await fetch(base + "/app.js", { redirect: "manual" })).status, 303);
  });
});

test("fails closed without password", async () => {
  await withServer({ KENNEL_FIXTURE_DIR: FIX }, async (base) => {
    const r = await fetch(base + "/");
    assert.equal(r.status, 503);
    assert.match(await r.text(), /not configured/);
    assert.equal((await fetch(base + "/api/workload")).status, 503);
  });
});

test("login rate limit", async () => {
  await withServer(ENV, async (base) => {
    let last;
    for (let i = 0; i < 11; i++) last = await fetch(base + "/login", { method: "POST", body: "password=x", headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(last.status, 429);
  });
});

test("kennel failure: 502 without snapshot", async () => {
  await withServer({ ...ENV, KENNEL_FIXTURE_DIR: "", KENNEL_URL: "http://127.0.0.1:1" }, async (base) => {
    const ok = await fetch(base + "/login", { method: "POST", body: "password=test-pw", headers: { "content-type": "application/x-www-form-urlencoded" }, redirect: "manual" });
    const r = await fetch(base + "/api/workload", { headers: { cookie: ok.headers.get("set-cookie").split(";")[0] } });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /unreachable/);
  });
});
