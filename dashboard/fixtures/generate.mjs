// Regenerates the synthetic fixtures: node fixtures/generate.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const dir = path.dirname(fileURLToPath(import.meta.url));
const ANCHOR = Date.parse("2026-11-30T22:40:00Z"); // 5:40 PM ET
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const iso = (ms) => new Date(ms).toISOString();
const hex = () => Math.floor(rnd() * 0xffffffff).toString(16).padStart(8, "0");
const repos = ["BentoLabs-ai/tago-demo", "BentoLabs-ai/tagohealth-site", "BentoLabs-ai/kennel", "BentoLabs-ai/claims-engine", "BentoLabs-ai/payer-portal"];
const summaries = ["Refactoring the eligibility check into a shared helper", "Adding retries to the claims sync job", "Fixing date parsing in the remittance importer", "Building the payer settings page", "Writing tests for the denial classifier", "Updating onboarding copy and layout", "Migrating the scheduler to the new queue", "Tightening types in the EHR adapter"];
const states = ["running","running","running","running","running","queued","queued","idle","idle","idle","idle","idle","idle","idle","idle","idle","error","error","stopped","stopped","stopped","stopped","idle","running"];
const sessions = states.map((state, i) => {
  const id = `${hex()}-${hex().slice(0,4)}-4${hex().slice(0,3)}-${hex().slice(0,4)}-${hex()}${hex().slice(0,4)}`;
  const agent = i % 3 === 2 ? "codex" : "claude";
  const created = ANCHOR - Math.floor(rnd() * 6 * 86400e3) - 3600e3;
  const updated = Math.min(ANCHOR - 60e3, created + Math.floor(rnd() * 20 * 3600e3));
  return { id, agent, repo: pick(repos), baseBranch: "main", branch: `kennel/${agent}-${id.slice(0,6)}`, worktreePath: `/work/${id}`, state,
    queueDepth: state === "queued" ? 1 + (i % 3) : 0, nativeSessionId: `native-${id.slice(0,8)}`, model: agent === "claude" ? "claude-opus" : "gpt-codex",
    permissions: "workspace-write", error: state === "error" ? "Process exited with code 1 while running npm test" : null, backend: "modal", sandboxId: `sb-${id.slice(0,8)}`,
    sessionSummary: pick(summaries), lastBatchSummary: "Finished the last batch; tests pass locally.", openFlags: 0, createdAt: iso(created), updatedAt: iso(updated) };
});
sessions[3].updatedAt = iso(ANCHOR - 5 * 60e3);
const flags = [
  { s: 1, severity: "urgent", kind: "stuck", summary: "No progress for 45 minutes on the same failing test", action: "Check the test runner output and steer" },
  { s: 9, severity: "warn", kind: "scope", summary: "Edited files outside the requested area", action: "Review the diff before merging" },
  { s: 12, severity: "info", kind: "note", summary: "Skipped e2e run", action: "Run e2e before merge" },
].map((f, i) => {
  sessions[f.s].openFlags = 1;
  return { id: `flag-${i + 1}`, sessionId: sessions[f.s].id, promptId: `p-${i}`, severity: f.severity,
    reasons: [{ kind: f.kind, summary: f.summary, evidence: "synthetic evidence" }], suggestedAction: f.action,
    createdAt: iso(ANCHOR - (i + 1) * 40 * 60e3), acknowledgedAt: null };
});
const sev = { urgent: 3, warn: 2, info: 1 };
const digest = { sessions: sessions.map((s) => {
  const fl = flags.filter((f) => f.sessionId === s.id);
  return { id: s.id, repo: s.repo, agent: s.agent, state: s.state, sessionSummary: s.sessionSummary, openFlags: fl.length,
    highestSeverity: fl.sort((a, b) => sev[b.severity] - sev[a.severity])[0]?.severity ?? null };
}) };
const samples = Array.from({ length: 100 }, (_, i) => {
  const s = pick(sessions);
  const finished = ANCHOR - Math.floor(rnd() ** 1.3 * 7 * 86400e3 * 0.97);
  const wall = 5 + Math.floor(rnd() * 80); const active = Math.round(wall * (0.5 + rnd() * 0.5));
  return { sessionId: s.id, promptId: `prompt-${i}`, repo: s.repo, agent: s.agent, model: s.model, text: `SYNTHETIC PROMPT TEXT ${i}`, textSource: "prompt",
    startedAt: iso(finished - wall * 60e3), finishedAt: iso(finished), wallMinutes: wall, activeMinutes: active, idleExcludedMinutes: wall - active,
    numTurns: 3 + (i % 20), outputTokens: 2000 + i * 31, costUsd: Math.round(rnd() * 300) / 100, filesChanged: i % 9, diffLines: (i * 13) % 400, e2e: i % 4 === 0, ui: i % 5 === 0, steers: i % 3 };
});
const w = (n, d) => fs.writeFileSync(path.join(dir, `${n}.json`), JSON.stringify(d, null, 2) + "\n");
w("meta", { anchor: iso(ANCHOR) });
w("sessions", { sessions }); w("digest", digest); w("flags", { flags }); w("history", { samples, excluded: [{ sessionId: sessions[0].id, promptId: "prompt-x", reason: "no result" }] });

// Estimate log (kennel GET /estimates): ~40 backfill + 8 live rows, the newest live ones still pending.
const labels = ["eligibility helper refactor", "claims sync retries", "remittance date parsing", "payer settings page", "denial classifier tests",
  "onboarding copy update", "scheduler queue migration", "EHR adapter types", "fix flaky login e2e", "add audit log export"];
const estRows = Array.from({ length: 48 }, (_, i) => {
  const live = i >= 40;
  const agent = rnd() < 0.7 ? "claude" : "codex";
  const created = live ? ANCHOR - (47 - i) * 50 * 60e3 - 2 * 60e3 : ANCHOR - 8 * 86400e3 - (40 - i) * 7 * 3600e3;
  const p50 = 10 + Math.floor(rnd() * 50); const p80 = Math.round(p50 * (1.4 + rnd() * 0.6));
  const pending = live && i >= 45;
  const actual = pending ? null : Math.max(2, Math.round(p50 * (0.5 + rnd() * 1.3)));
  const sessionId = pick(sessions).id;
  const comparables = Array.from({ length: 3 + (i % 4) }, (_, j) => ({ sessionId: pick(sessions).id, promptId: `prompt-${(i * 7 + j) % 100}`, activeMinutes: 5 + Math.floor(rnd() * 60), score: Math.round((0.9 - j * 0.1) * 100) / 100 }));
  return { id: `est-${String(i + 1).padStart(3, "0")}`, createdAt: iso(created), source: live ? "live" : "backfill", briefHash: hex() + hex(), briefLabel: pick(labels),
    repo: pick(repos), agent, k: comparables.length, p50Minutes: p50, p80Minutes: p80, complexity: pick(["small", "medium", "large"]), comparables,
    sessionId: pending && i === 47 ? null : sessionId, promptId: pending && i === 47 ? null : `prompt-live-${i}`, linkedAt: pending && i === 47 ? null : iso(created + 60e3),
    actualActiveMinutes: actual, actualWallMinutes: actual == null ? null : Math.round(actual * 1.3), actualStatus: pending ? (i === 46 ? "running" : null) : "completed",
    actualAt: actual == null ? null : iso(created + actual * 1.3 * 60e3), errorMinutes: actual == null ? null : actual - p50,
    absErrorMinutes: actual == null ? null : Math.abs(actual - p50), withinP80: actual == null ? null : actual <= p80 };
});
const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const estStats = (rows) => {
  const done = rows.filter((r) => r.actualActiveMinutes != null);
  return { count: rows.length, withActual: done.length, medianAbsErrorMinutes: r1(med(done.map((r) => r.absErrorMinutes))),
    meanAbsErrorMinutes: r1(mean(done.map((r) => r.absErrorMinutes))), meanErrorMinutes: r1(mean(done.map((r) => r.errorMinutes))),
    p80Coverage: done.length ? Math.round((done.filter((r) => r.withinP80).length / done.length) * 1000) / 1000 : null,
    medianRatio: done.length ? Math.round(med(done.map((r) => r.actualActiveMinutes / r.p50Minutes)) * 100) / 100 : null };
};
estRows.reverse();
w("estimates", { rows: estRows, summary: { live: estStats(estRows.filter((r) => r.source === "live")), backfill: estStats(estRows.filter((r) => r.source === "backfill")), all: estStats(estRows) } });
