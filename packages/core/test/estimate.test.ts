import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Bm25,
  buildTaskSamples,
  calibrate,
  complexityOf,
  countItems,
  extractFeatures,
  fitLogLinear,
  leaveOneOut,
  normalizeRepo,
  TaskEstimator,
  tokenize,
  weightedQuantiles,
  type HistoryEvent,
  type TaskSample,
} from "../src/index.js";

const T0 = Date.parse("2026-11-29T20:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function sample(promptId: string, text: string, minutes: number, extra: Partial<TaskSample> = {}): TaskSample {
  return {
    sessionId: `s-${promptId}`,
    promptId,
    repo: "bentolabs-ai/tago-demo",
    agent: "claude",
    model: null,
    text,
    textSource: "prompt",
    startedAt: at(0),
    finishedAt: at(minutes),
    wallMinutes: minutes,
    activeMinutes: minutes,
    idleExcludedMinutes: 0,
    numTurns: 10,
    outputTokens: 1000,
    costUsd: 1,
    filesChanged: 1,
    diffLines: 10,
    e2e: false,
    ui: true,
    steers: 0,
    ...extra,
  };
}

const HISTORY: TaskSample[] = [
  sample("p01", "Rebuild the claim screen as a chat thread with avatars, side panel and Playwright e2e for every flow", 70),
  sample("p02", "Redesign the onboarding page: new chat-first flow, widget cards, real logos, e2e spec and screenshots", 65),
  sample("p03", "Fix the typo in the header copy", 4),
  sample("p04", "Remove the word Simulated from every page", 8),
  sample("p05", "Rename the Talk to Tago button and fix its alignment", 6),
  sample("p06", "Add API endpoint and database migration for claim notes, with unit tests", 30),
  sample("p07", "Build a new home dashboard with charts, add and delete charts from chat, Playwright e2e", 55),
  sample("p08", "Fix flaky unit test in the queue worker", 10),
];

describe("text", () => {
  it("tokenizes deterministically with stemming and stop words", () => {
    assert.deepEqual(tokenize("Rebuilding the Claim screens and pages"), ["rebuild", "claim", "screen", "page"]);
    assert.deepEqual(tokenize("Fix it"), ["fix"]);
  });

  it("ranks the matching document first with BM25", () => {
    const bm = new Bm25([tokenize("rebuild claim screen"), tokenize("database migration"), tokenize("fix header typo")]);
    const s = bm.scores(tokenize("claim screen rebuild"));
    assert.ok((s[0] ?? 0) > (s[1] ?? 0));
    assert.ok((s[0] ?? 0) > (s[2] ?? 0));
    assert.equal(s[1], 0);
  });
});

describe("features", () => {
  it("counts bullets, numbered points and clauses", () => {
    assert.equal(countItems("1. one thing\n2. two things\n3. three things"), 3);
    assert.equal(countItems("- a b\n- c d"), 2);
    assert.equal(countItems("Rebuild claim screen as Slack-style thread with avatars, single-threaded typing, right side panel, remove coordinator block"), 4);
    assert.equal(countItems("fix"), 1);
  });

  it("extracts screens, files, verbs and flags", () => {
    const f = extractFeatures("Rebuild the claim screen in src/pages/ClaimPage.tsx, remove the old panel, add Playwright e2e and unit tests. Take screenshots.", {
      repo: "https://github.com/BentoLabs-ai/tago-demo.git",
      agent: "claude",
    });
    assert.deepEqual(f.files, ["src/pages/ClaimPage.tsx"]);
    assert.ok(f.screens.includes("claim screen"));
    assert.deepEqual(f.heavyVerbs, ["rebuild"]);
    assert.deepEqual(f.lightVerbs, ["remove"]);
    assert.deepEqual(f.mediumVerbs, ["add"]);
    assert.equal(f.ui, true);
    assert.equal(f.tests, true);
    assert.equal(f.e2e, true);
    assert.equal(f.visualCheck, true);
    assert.equal(f.repo, "bentolabs-ai/tago-demo");
  });

  it("normalizes repo spellings", () => {
    assert.equal(normalizeRepo("https://github.com/BentoLabs-ai/tago-demo.git"), "bentolabs-ai/tago-demo");
    assert.equal(normalizeRepo("github.com/BentoLabs-ai/tago-demo"), "bentolabs-ai/tago-demo");
    assert.equal(normalizeRepo(null), null);
  });

  it("scores a rebuild above a small fix and explains the score", () => {
    const big = complexityOf(extractFeatures(HISTORY[0]?.text ?? ""));
    const small = complexityOf(extractFeatures("Fix the typo in the header copy"));
    assert.ok(big.score > small.score);
    assert.ok(big.score <= 100 && small.score >= 0);
    assert.ok(big.breakdown.some((t) => t.feature === "big-change verbs"));
    assert.ok(small.breakdown.some((t) => t.feature === "small-fix-only brief" && t.contribution < 0));
    const sum = big.breakdown.reduce((a, t) => a + t.contribution, 0);
    assert.ok(Math.abs(sum - big.rawPoints) < 0.05);
  });
});

describe("math helpers", () => {
  it("computes weighted quantiles", () => {
    const q = weightedQuantiles([{ v: 1, w: 1 }, { v: 2, w: 1 }, { v: 3, w: 1 }, { v: 4, w: 1 }, { v: 5, w: 1 }]);
    assert.equal(q.q50, 3);
    assert.equal(q.q80, 4);
    assert.equal(weightedQuantiles([{ v: 1, w: 10 }, { v: 9, w: 1 }]).q50, 1);
  });

  it("fits a line", () => {
    const fit = fitLogLinear([{ x: 0, y: 1 }, { x: 1, y: 3 }, { x: 2, y: 5 }]);
    assert.ok(fit);
    assert.ok(Math.abs((fit?.slope ?? 0) - 2) < 1e-9);
    assert.ok(Math.abs((fit?.intercept ?? 0) - 1) < 1e-9);
    assert.equal(fitLogLinear([{ x: 1, y: 1 }]), null);
  });
});

describe("estimator", () => {
  it("is deterministic: same input, same output, regardless of history order", () => {
    const brief = "Rebuild claim screen as Slack-style thread with avatars, single-threaded typing, right side panel, remove coordinator block";
    const a = new TaskEstimator(HISTORY).estimate({ brief, repo: "BentoLabs-ai/tago-demo", agent: "claude" });
    const b = new TaskEstimator(HISTORY).estimate({ brief, repo: "BentoLabs-ai/tago-demo", agent: "claude" });
    const c = new TaskEstimator([...HISTORY].reverse()).estimate({ brief, repo: "BentoLabs-ai/tago-demo", agent: "claude" });
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
  });

  it("estimates a rebuild longer than a small fix and returns evidence", () => {
    const est = new TaskEstimator(HISTORY, { k: 3 });
    const big = est.estimate({ brief: "Rebuild the claim screen as a chat thread with avatars and a side panel, Playwright e2e" });
    const small = est.estimate({ brief: "Fix the typo in the footer copy" });
    assert.ok(big.p50Minutes > small.p50Minutes, `${big.p50Minutes} > ${small.p50Minutes}`);
    assert.ok(big.p80Minutes >= big.p50Minutes);
    assert.equal(big.matches.length, 3);
    assert.equal(big.matches[0]?.promptId, "p01");
    assert.ok(big.matches.every((m, i, arr) => i === 0 || (arr[i - 1]?.similarity ?? 0) >= m.similarity));
    assert.equal(big.historySize, HISTORY.length);
  });

  it("prefers the same repo", () => {
    const other = HISTORY.map((s) => (s.promptId === "p01" ? { ...s, repo: "bentolabs-ai/claims-workbench" } : s));
    const est = new TaskEstimator(other);
    const r = est.estimate({ brief: HISTORY[0]?.text ?? "", repo: "bentolabs-ai/claims-workbench" });
    const s = est.estimate({ brief: HISTORY[0]?.text ?? "", repo: "bentolabs-ai/tago-demo" });
    const simR = r.matches.find((m) => m.promptId === "p01")?.similarity ?? 0;
    const simS = s.matches.find((m) => m.promptId === "p01")?.similarity ?? 0;
    assert.ok(simR > simS);
  });

  it("falls back cleanly with no history", () => {
    const e = new TaskEstimator([]).estimate({ brief: "anything" });
    assert.equal(e.p50Minutes, 30);
    assert.equal(e.matches.length, 0);
  });

  it("runs leave-one-out and calibration deterministically", () => {
    const r1 = leaveOneOut(HISTORY);
    const r2 = leaveOneOut([...HISTORY].reverse());
    assert.deepEqual(r1, r2);
    assert.equal(r1.n, HISTORY.length);
    assert.ok(r1.rows.every((row) => row.p80 >= row.p50));
    assert.ok(r1.maeMinutes >= 0);
    const c = calibrate(HISTORY);
    assert.ok(c.grid.length > 0);
    assert.ok(c.best.maeMinutes <= Math.min(...c.grid.map((g) => g.mae)) + 1e-9 || c.best.p80Coverage >= 0.8);
  });
});

describe("history builder", () => {
  const session = { id: "s1", repo: "https://github.com/BentoLabs-ai/tago-demo.git", agent: "claude", model: "opus" };
  const ev = (id: number, min: number, type: string, data: Record<string, unknown>): HistoryEvent => ({ id, type, createdAt: at(min), data });

  it("measures running to turn_completed, removes idle gaps, and records metrics", () => {
    const events = [
      ev(1, 0, "status", { state: "running", queueDepth: 0, promptId: "pA" }),
      ev(2, 1, "tool_call", { name: "Write", input: { file_path: "src/App.tsx", content: "a\nb\nc" } }),
      ev(3, 2, "tool_call", { name: "Edit", input: { file_path: "server/db.ts", old_string: "x", new_string: "y\nz" } }),
      ev(4, 3, "status", { state: "running", queueDepth: 1, promptId: "pB" }),
      ev(5, 4, "tool_call", { name: "Bash", input: { command: "npx playwright test" } }),
      ev(6, 5, "status", { state: "running", queueDepth: 1, steer: "also do X", promptId: "pS" }),
      ev(7, 45, "message_delta", {}),
      ev(8, 50, "turn_completed", { status: "completed", subtype: "success", promptId: "pA", numTurns: 12, costUsd: 1.5, usage: { output_tokens: 900 } }),
      ev(9, 50, "status", { state: "running", queueDepth: 0, promptId: "pB" }),
      ev(10, 60, "turn_completed", { status: "interrupted", promptId: "pB" }),
    ];
    const { samples, excluded } = buildTaskSamples(session, [{ id: "pA", text: "Build it" }, { id: "pB", text: "Next" }], events);
    assert.equal(samples.length, 1);
    const s = samples[0];
    assert.equal(s?.promptId, "pA");
    assert.equal(s?.wallMinutes, 50);
    assert.equal(s?.idleExcludedMinutes, 40);
    assert.equal(s?.activeMinutes, 10);
    assert.equal(s?.numTurns, 12);
    assert.equal(s?.outputTokens, 900);
    assert.equal(s?.costUsd, 1.5);
    assert.equal(s?.filesChanged, 2);
    assert.equal(s?.e2e, true);
    assert.equal(s?.ui, true);
    assert.equal(s?.steers, 1);
    assert.equal(s?.repo, "bentolabs-ai/tago-demo");
    assert.deepEqual(excluded.map((e) => [e.promptId, e.reason]), [["pB", "interrupted"]]);
  });

  it("extends a task through background continuation turns until the next prompt", () => {
    const events = [
      ev(1, 0, "status", { state: "running", promptId: "pA" }),
      ev(2, 5, "turn_completed", { status: "completed", subtype: "success", promptId: "pA", numTurns: 5, costUsd: 1 }),
      ev(3, 5, "status", { state: "idle" }),
      ev(4, 12, "status", { state: "running", autonomous: true }),
      ev(5, 20, "turn_completed", { status: "completed", subtype: "success", numTurns: 3, costUsd: 0.5, result: "done for real" }),
      ev(6, 30, "status", { state: "running", promptId: "pB" }),
      ev(7, 30.5, "turn_completed", { status: "completed", subtype: "success", promptId: "pB" }),
    ];
    const { samples, excluded } = buildTaskSamples(session, [{ id: "pA", text: "Long task" }, { id: "pB", text: "ack" }], events);
    assert.equal(samples.length, 1);
    assert.equal(samples[0]?.activeMinutes, 20);
    assert.equal(samples[0]?.numTurns, 8);
    assert.equal(samples[0]?.costUsd, 1.5);
    assert.deepEqual(excluded.map((e) => [e.promptId, e.reason]), [["pB", "too_short"]]);
  });

  it("excludes errored turns and uses the final report only when allowed", () => {
    const events = [
      ev(1, 0, "status", { state: "running", promptId: "pA" }),
      ev(2, 5, "turn_completed", { status: "failed", promptId: "pA" }),
      ev(3, 6, "status", { state: "running", promptId: "pC" }),
      ev(4, 16, "turn_completed", { status: "completed", subtype: "success", promptId: "pC", result: "I rebuilt the page." }),
    ];
    const strict = buildTaskSamples(session, [], events);
    assert.equal(strict.samples.length, 0);
    assert.deepEqual(strict.excluded.map((e) => e.reason).sort(), ["errored", "no_text"]);
    const loose = buildTaskSamples(session, [], events, { allowResultFallback: true });
    assert.equal(loose.samples.length, 1);
    assert.equal(loose.samples[0]?.textSource, "result");
    assert.equal(loose.samples[0]?.text, "I rebuilt the page.");
  });
});
