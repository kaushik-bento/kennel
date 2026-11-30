import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { backfillEstimates, type TaskSample } from "@kennel/core";
import { startApp, waitFor, type RunningApp } from "./helpers.js";

// Synthetic, secret-looking values. None of them is a real credential.
const FAKE_KEY = "sk-test" + "0".repeat(24);
const FAKE_PAT = "ghp_" + "Ab1".repeat(12);

function sha256(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

function allEstimateText(dataDir: string): string {
  const db = new DatabaseSync(path.join(dataDir, "kennel.sqlite"));
  try {
    return JSON.stringify(db.prepare("SELECT * FROM estimates").all());
  } finally {
    db.close();
  }
}

async function idle(app: RunningApp, id: string): Promise<void> {
  await waitFor(async () => {
    const s = (await app.api("GET", `/sessions/${id}`)).body;
    return s.state === "idle" && s.queueDepth === 0;
  });
}

describe("estimate log", () => {
  it("persists every estimate, links it, and fills the actual once the turn completes", async () => {
    // Echo turns take milliseconds; let them count as samples so the actual is filled.
    const app = await startApp({ echoDelayMs: 10, estimateMinActiveMinutes: 0 });
    try {
      const created = await app.api("POST", "/sessions", { repo: app.repo, baseBranch: "main", agent: "echo" });
      const id = created.body.id as string;

      const brief = `  Fix the header typo.\n\nUse   ${FAKE_KEY} and ${FAKE_PAT} with Authorization: Bearer fake.jwt.value and password=notreal123 ${"then more words ".repeat(10)}`;
      const est = await app.api("POST", "/estimate", { brief, agent: "echo", repo: app.repo });
      assert.equal(est.status, 200);
      assert.match(est.body.estimateId, /^est_[0-9a-f]+$/);
      assert.equal(typeof est.body.p50Minutes, "number");

      let log = await app.api("GET", "/estimates?source=live");
      assert.equal(log.status, 200);
      assert.equal(log.body.rows.length, 1);
      const row = log.body.rows[0];
      assert.equal(row.id, est.body.estimateId);
      assert.equal(row.source, "live");
      assert.equal(row.briefHash, sha256(brief));
      assert.equal(row.p50Minutes, est.body.p50Minutes);
      assert.equal(row.p80Minutes, est.body.p80Minutes);
      assert.equal(row.complexity, est.body.complexity.score);
      assert.equal(row.k, est.body.params.k);
      assert.equal(row.agent, "echo");
      assert.equal(row.sessionId, null);
      assert.equal(row.actualStatus, null);
      assert.ok(row.briefLabel.startsWith("Fix the header typo. Use [redacted] and [redacted]"), row.briefLabel);
      assert.ok(row.briefLabel.length <= 81);
      assert.equal(row.brief, undefined);
      const stored = allEstimateText(app.dataDir);
      for (const secret of [FAKE_KEY, FAKE_PAT, "fake.jwt.value", "notreal123", "then more words then more words"]) {
        assert.ok(!stored.includes(secret), `stored estimate contains ${secret}`);
      }

      // Link through send_prompt and run the echo turn to completion.
      const sent = await app.api("POST", `/sessions/${id}/prompts`, { text: "Fix the header typo", mode: "queue", estimateId: est.body.estimateId });
      assert.equal(sent.status, 202);
      await idle(app, id);
      log = await app.api("GET", "/estimates?source=live");
      const linked = log.body.rows.find((r: { id: string }) => r.id === est.body.estimateId);
      assert.equal(linked.sessionId, id);
      assert.equal(linked.promptId, sent.body.promptId);
      assert.ok(linked.linkedAt);
      assert.equal(linked.actualStatus, "completed");
      assert.equal(typeof linked.actualActiveMinutes, "number");
      assert.equal(typeof linked.actualWallMinutes, "number");
      assert.ok(linked.actualAt);
      assert.equal(linked.errorMinutes, Math.round((linked.actualActiveMinutes - linked.p50Minutes) * 100) / 100);
      assert.equal(linked.absErrorMinutes, Math.abs(linked.errorMinutes));
      assert.equal(linked.withinP80, linked.actualActiveMinutes <= linked.p80Minutes);

      // Reading again changes nothing.
      const reread = await app.api("GET", "/estimates?source=live");
      assert.deepEqual(reread.body, log.body);

      // sessionId without promptId links to the next prompt sent after the estimate.
      const lazy = await app.api("POST", "/estimate", { brief: "Rename the save button", sessionId: id });
      assert.equal(lazy.status, 200);
      const second = await app.api("POST", `/sessions/${id}/prompts`, { text: "Rename the save button", mode: "queue" });
      await idle(app, id);

      // Link an existing estimate to a past prompt through the link endpoint.
      const late = await app.api("POST", "/estimate", { brief: "Fix the header typo" });
      const unlinked = await app.api("GET", "/estimates?linked=false");
      assert.deepEqual(unlinked.body.rows.map((r: { id: string }) => r.id), [late.body.estimateId]);
      const linkedLate = await app.api("POST", `/estimates/${late.body.estimateId}/link`, { sessionId: id, promptId: sent.body.promptId });
      assert.equal(linkedLate.status, 200);
      assert.equal(linkedLate.body.promptId, sent.body.promptId);
      assert.equal(linkedLate.body.actualStatus, "completed");

      log = await app.api("GET", "/estimates");
      const lazyRow = log.body.rows.find((r: { id: string }) => r.id === lazy.body.estimateId);
      assert.equal(lazyRow.promptId, second.body.promptId);
      assert.equal(lazyRow.actualStatus, "completed");

      // Newest first, and the summary matches the rows.
      assert.deepEqual(log.body.rows.map((r: { id: string }) => r.id), [late.body.estimateId, lazy.body.estimateId, est.body.estimateId]);
      const rows = log.body.rows as Array<{ p50Minutes: number; p80Minutes: number; actualActiveMinutes: number }>;
      const errs = rows.map((r) => r.actualActiveMinutes - r.p50Minutes);
      const abs = errs.map(Math.abs).sort((a, b) => a - b);
      const live = log.body.summary.live;
      assert.equal(live.count, 3);
      assert.equal(live.withActual, 3);
      assert.equal(live.medianAbsErrorMinutes, Math.round((abs[1] ?? 0) * 100) / 100);
      assert.equal(live.meanAbsErrorMinutes, Math.round((abs.reduce((a, b) => a + b, 0) / 3) * 100) / 100);
      assert.equal(live.meanErrorMinutes, Math.round((errs.reduce((a, b) => a + b, 0) / 3) * 100) / 100);
      assert.equal(live.p80Coverage, Math.round((rows.filter((r) => r.actualActiveMinutes <= r.p80Minutes).length / 3) * 1000) / 1000);
      assert.equal(log.body.summary.backfill.count, 0);
      assert.equal(log.body.summary.all.count, 3);
      const limited = await app.api("GET", "/estimates?limit=1");
      assert.equal(limited.body.rows.length, 1);
      assert.equal(limited.body.summary.all.count, 3);
      assert.equal((await app.api("GET", "/estimates?agent=echo")).body.summary.all.count, 1);

      // Not found and bad input.
      assert.equal((await app.api("POST", "/estimates/est_missing/link", { sessionId: id })).status, 404);
      assert.equal((await app.api("POST", `/estimates/${late.body.estimateId}/link`, { sessionId: "missing" })).status, 404);
      assert.equal((await app.api("POST", `/estimates/${late.body.estimateId}/link`, { sessionId: id, promptId: "missing" })).status, 404);
      assert.equal((await app.api("POST", `/estimates/${late.body.estimateId}/link`, {})).status, 400);
      assert.equal((await app.api("POST", "/estimate", { brief: "x", sessionId: "missing" })).status, 404);
      assert.equal((await app.api("POST", "/estimate", { brief: "x", promptId: sent.body.promptId })).status, 400);
      assert.equal((await app.api("POST", `/sessions/${id}/prompts`, { text: "x", mode: "queue", estimateId: "est_missing" })).status, 404);
      assert.equal((await app.api("GET", "/estimates?limit=2001")).status, 400);
      assert.equal((await app.api("GET", "/estimates?source=nope")).status, 400);
      assert.equal((await app.api("GET", "/estimates?linked=maybe")).status, 400);
      const unauth = await fetch(`${app.base}/estimates`);
      assert.equal(unauth.status, 401);
    } finally {
      await app.stop();
    }
  });

  it("marks a linked turn that history excluded with the reason", async () => {
    const app = await startApp({ echoDelayMs: 10 });
    try {
      const id = (await app.api("POST", "/sessions", { repo: app.repo, baseBranch: "main", agent: "echo" })).body.id as string;
      const est = await app.api("POST", "/estimate", { brief: "Fix the header typo" });
      const sent = await app.api("POST", `/sessions/${id}/prompts`, { text: "Fix the header typo", mode: "queue", estimateId: est.body.estimateId });
      await idle(app, id);
      const row = (await app.api("GET", "/estimates")).body.rows[0];
      assert.equal(row.promptId, sent.body.promptId);
      assert.equal(row.actualStatus, "excluded:too_short");
      assert.equal(row.actualActiveMinutes, null);
      assert.equal(row.errorMinutes, null);
      assert.equal(row.withinP80, null);
    } finally {
      await app.stop();
    }
  });

  it("creates the table on a database from the old schema and backfills idempotently", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "kennel-data-"));
    const texts = [
      "Fix the typo in the header copy",
      "Remove the Simulated badge from every page",
      "Add API endpoint and migration for claim notes, with unit tests",
      "Rename the Talk button and fix its alignment",
      `Build a new home dashboard with charts, token=${FAKE_PAT}`,
      "Fix flaky unit test in the queue worker",
      "Rebuild the billing screen with a plan picker and invoices table",
      "Wire the settings form to the backend and show validation errors",
    ];
    const minutes = [4, 8, 30, 6, 55, 10, 45, 20];
    seedOldDatabase(path.join(dataDir, "kennel.sqlite"), texts, minutes);

    const app = await startApp({ dataDir });
    try {
      // The boot backfill fills rows for samples with at least five earlier ones: 8 samples, 5 skipped.
      await waitFor(async () => (await app.api("GET", "/estimates?source=backfill")).body.rows.length === 3);
      const live = await app.api("POST", "/estimate", { brief: "Fix the header typo", agent: "claude" });
      const before = await app.api("GET", "/estimates");
      const liveBefore = before.body.rows.find((r: { id: string }) => r.id === live.body.estimateId);

      const rerun = await app.api("POST", "/estimates/backfill", {});
      assert.equal(rerun.status, 200);
      assert.deepEqual(rerun.body, { written: 0, unchanged: 3, skipped: 5, total: 3 });
      const replaced = await app.api("POST", "/estimates/backfill", { replace: true });
      assert.deepEqual(replaced.body, { written: 3, unchanged: 0, skipped: 5, total: 3 });

      const after = await app.api("GET", "/estimates");
      assert.equal(after.body.rows.length, 4);
      assert.deepEqual(after.body.rows.find((r: { id: string }) => r.id === live.body.estimateId), liveBefore);
      // Replacing keeps each row's id.
      const ids = (rows: Array<{ id: string; source: string }>) => rows.filter((r) => r.source === "backfill").map((r) => r.id).sort();
      assert.deepEqual(ids(after.body.rows), ids(before.body.rows));

      // Each backfill row matches the core backfill over the same history, and carries its actual.
      const history = (await app.api("GET", "/history")).body as { samples: TaskSample[] };
      assert.equal(history.samples.length, 8);
      const expected = backfillEstimates(history.samples);
      const backfill = (await app.api("GET", "/estimates?source=backfill")).body;
      assert.equal(backfill.rows.length, expected.rows.length);
      for (const exp of expected.rows) {
        const row = backfill.rows.find((r: { promptId: string }) => r.promptId === exp.sample.promptId);
        assert.ok(row, exp.sample.promptId);
        assert.equal(row.sessionId, exp.sample.sessionId);
        assert.equal(row.createdAt, exp.sample.startedAt);
        assert.equal(row.p50Minutes, exp.estimate.p50Minutes);
        assert.equal(row.p80Minutes, exp.estimate.p80Minutes);
        assert.equal(row.actualStatus, "completed");
        assert.equal(row.actualActiveMinutes, exp.sample.activeMinutes);
        assert.equal(row.errorMinutes, Math.round((exp.sample.activeMinutes - exp.estimate.p50Minutes) * 100) / 100);
        assert.ok(row.comparables.length > 0);
        for (const c of row.comparables) assert.deepEqual(Object.keys(c).sort(), ["activeMinutes", "promptId", "score", "sessionId"]);
      }
      assert.equal(backfill.summary.backfill.withActual, 3);
      assert.equal(backfill.summary.live.count, 0);
      assert.ok(!allEstimateText(app.dataDir).includes(FAKE_PAT));
    } finally {
      await app.stop();
    }
  });
});

/** A database as the server before the estimate log wrote it: no estimates table, no triage columns. */
function seedOldDatabase(file: string, texts: string[], minutes: number[]): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, agent TEXT NOT NULL, repo TEXT NOT NULL, base_branch TEXT NOT NULL, branch TEXT NOT NULL,
      worktree_path TEXT NOT NULL, source_path TEXT NOT NULL, backend TEXT NOT NULL DEFAULT 'local', sandbox_id TEXT,
      volume_name TEXT, state TEXT NOT NULL, native_session_id TEXT, model TEXT, permissions_json TEXT NOT NULL DEFAULT '{}',
      error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
    );
    CREATE TABLE prompts (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
      position INTEGER NOT NULL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, type TEXT NOT NULL, data_json TEXT NOT NULL,
      raw_json TEXT, created_at TEXT NOT NULL
    );
  `);
  const t0 = Date.parse("2026-10-01T09:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const insertSession = db.prepare(
    `INSERT INTO sessions (id, agent, repo, base_branch, branch, worktree_path, source_path, state, created_at, updated_at, deleted_at)
     VALUES (?, 'claude', 'https://github.com/acme/web.git', 'main', ?, '/tmp/x', '/tmp/x', 'stopped', ?, ?, ?)`,
  );
  const insertPrompt = db.prepare(
    `INSERT INTO prompts (id, session_id, text, mode, status, position, created_at) VALUES (?, ?, ?, 'queue', 'done', 1, ?)`,
  );
  const insertEvent = db.prepare(`INSERT INTO events (session_id, type, data_json, created_at) VALUES (?, ?, ?, ?)`);
  texts.forEach((text, i) => {
    const sid = `old${i}`;
    const pid = `oldp${i}`;
    const start = t0 + i * 3 * 3_600_000;
    const end = start + (minutes[i] ?? 5) * 60_000;
    insertSession.run(sid, `kennel/${sid}`, iso(start), iso(end), iso(end));
    insertPrompt.run(pid, sid, text, iso(start));
    insertEvent.run(sid, "status", JSON.stringify({ state: "running", queueDepth: 0, promptId: pid }), iso(start));
    insertEvent.run(sid, "tool_call", JSON.stringify({ name: "Edit", input: { file_path: "src/a.ts", old_string: "a", new_string: "b" } }), iso(start + 60_000));
    // Keep gaps under the 20-minute idle threshold so active time equals wall time.
    for (let t = start + 5 * 60_000; t < end; t += 5 * 60_000) insertEvent.run(sid, "message_delta", "{}", iso(t));
    insertEvent.run(sid, "turn_completed", JSON.stringify({ status: "completed", subtype: "success", promptId: pid, numTurns: 3 }), iso(end));
  });
  db.close();
}
