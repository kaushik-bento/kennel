import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  backfillEstimates,
  briefHash,
  briefLabel,
  estimateError,
  estimateStats,
  redactSecrets,
  TaskEstimator,
  type TaskSample,
} from "../src/index.js";

const T0 = Date.parse("2026-11-01T09:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function sample(promptId: string, text: string, minutes: number, startMin: number, extra: Partial<TaskSample> = {}): TaskSample {
  return {
    sessionId: `s-${promptId}`,
    promptId,
    repo: "acme/web",
    agent: "claude",
    model: null,
    text,
    textSource: "prompt",
    startedAt: at(startMin),
    finishedAt: at(startMin + minutes),
    wallMinutes: minutes,
    activeMinutes: minutes,
    idleExcludedMinutes: 0,
    numTurns: 5,
    outputTokens: 100,
    costUsd: 0.5,
    filesChanged: 1,
    diffLines: 10,
    e2e: false,
    ui: false,
    steers: 0,
    ...extra,
  };
}

const EARLY: TaskSample[] = [
  sample("e0", "Fix the typo in the header copy", 4, 0),
  sample("e1", "Remove the word Simulated from every page", 8, 60),
  sample("e2", "Add API endpoint and database migration for claim notes, with unit tests", 30, 120),
  sample("e3", "Rename the Talk button and fix its alignment", 6, 180),
  sample("e4", "Build a new home dashboard with charts and Playwright e2e", 55, 240),
  sample("e5", "Fix flaky unit test in the queue worker", 10, 300),
];
const TARGET = sample("t", "Rebuild the billing settings screen with a plan picker and invoices table", 40, 600);

describe("backfillEstimates", () => {
  it("estimates each sample only from samples that finished before it started", () => {
    // Same text as the target and an extreme duration: if any of these leaked in, the target's estimate would move.
    const tie = sample("t-tie", TARGET.text, 900, 600, { sessionId: "s-tie" });
    const later = sample("t-later", TARGET.text, 900, 700, { sessionId: TARGET.sessionId });
    // Started 10 minutes before the target but finished long after it: its duration was not known yet.
    const overlap = sample("t-overlap", TARGET.text, 900, 590, { sessionId: "s-overlap" });
    // Finished exactly when the target started: not strictly before, so also excluded.
    const touching = sample("t-touch", TARGET.text, 300, 300, { sessionId: "s-touch" });
    const withLeaks = backfillEstimates([later, ...EARLY, tie, overlap, touching, TARGET]);
    const clean = backfillEstimates([...EARLY, TARGET]);

    const row = withLeaks.rows.find((r) => r.sample.promptId === "t");
    const cleanRow = clean.rows.find((r) => r.sample.promptId === "t");
    assert.ok(row && cleanRow);
    assert.equal(row.historySize, EARLY.length);
    assert.deepEqual(row.estimate, cleanRow.estimate);
    assert.deepEqual(row.estimate, new TaskEstimator(EARLY).estimate({ brief: TARGET.text, repo: "acme/web", agent: "claude" }));
    assert.ok(row.estimate.matches.every((m) => m.promptId.startsWith("e")));
    assert.equal(row.actualActiveMinutes, 40);
    assert.equal(row.actualWallMinutes, 40);

    // Sanity check that the leak would have mattered.
    const leaked = new TaskEstimator([...EARLY, overlap]).estimate({ brief: TARGET.text, repo: "acme/web", agent: "claude" });
    assert.notEqual(leaked.p50Minutes, row.estimate.p50Minutes);

    const overlapRow = withLeaks.rows.find((r) => r.sample.promptId === "t-overlap");
    assert.ok(overlapRow && overlapRow.estimate.matches.every((m) => m.promptId.startsWith("e")));

    // The later sample (starts at 700) sees the target (finished 640) and the touching one (finished 600),
    // but not the tie or the overlap, which were still running.
    const laterRow = withLeaks.rows.find((r) => r.sample.promptId === "t-later");
    assert.equal(laterRow?.historySize, EARLY.length + 2);
    assert.ok(laterRow?.estimate.matches.some((m) => m.promptId === "t"));
    assert.ok(laterRow?.estimate.matches.every((m) => !["t-tie", "t-overlap"].includes(m.promptId)));
  });

  it("skips samples with fewer than five samples finished before they started", () => {
    const report = backfillEstimates([...EARLY, TARGET]);
    assert.equal(report.considered, 7);
    assert.equal(report.skipped, 5);
    assert.deepEqual(report.rows.map((r) => r.sample.promptId), ["e5", "t"]);
    assert.equal(report.rows[0]?.historySize, 5);
    const strict = backfillEstimates([...EARLY, TARGET], {}, { minHistory: 7 });
    assert.equal(strict.rows.length, 0);
    assert.equal(strict.skipped, 7);

    // Five samples started before e5x, but one was still running when it started, so it is skipped.
    const running = sample("e4-long", "Migrate the store to the new schema", 120, 250);
    const e5x = sample("e5x", "Fix flaky unit test in the queue worker", 10, 300);
    const counted = backfillEstimates([...EARLY.slice(0, 4), running, e5x]);
    assert.equal(counted.rows.length, 0);
    assert.equal(counted.skipped, 6);
    const withFinished = backfillEstimates([...EARLY.slice(0, 5), running, e5x]);
    assert.deepEqual(withFinished.rows.map((r) => [r.sample.promptId, r.historySize]), [["e5x", 5]]);
  });

  it("limits output rows with include but still uses all earlier history", () => {
    const report = backfillEstimates([...EARLY, TARGET], {}, { include: (s) => s.promptId === "t" });
    assert.equal(report.considered, 1);
    assert.equal(report.rows[0]?.historySize, 6);
  });

  it("is deterministic on a 36-sample fixture", () => {
    const fixture = fixtureSamples();
    const a = backfillEstimates(fixture);
    const b = backfillEstimates([...fixture].reverse());
    assert.equal(a.rows.length, 31);
    assert.equal(a.skipped, 5);
    assert.deepEqual(
      a.rows.map((r) => [r.sample.promptId, r.estimate.p50Minutes, r.estimate.p80Minutes]),
      b.rows.map((r) => [r.sample.promptId, r.estimate.p50Minutes, r.estimate.p80Minutes]),
    );
  });
});

describe("estimate stats", () => {
  it("computes median, mean, bias, coverage and ratio over rows with an actual", () => {
    const rows = [
      { p50Minutes: 10, p80Minutes: 15, actualActiveMinutes: 12 }, // err +2, within, ratio 1.2
      { p50Minutes: 20, p80Minutes: 30, actualActiveMinutes: 10 }, // err -10, within, ratio 0.5
      { p50Minutes: 10, p80Minutes: 14, actualActiveMinutes: 25 }, // err +15, outside, ratio 2.5
      { p50Minutes: 40, p80Minutes: 60, actualActiveMinutes: 44 }, // err +4, within, ratio 1.1
      { p50Minutes: 30, p80Minutes: 40, actualActiveMinutes: null },
    ];
    const s = estimateStats(rows);
    assert.equal(s.count, 5);
    assert.equal(s.withActual, 4);
    assert.equal(s.medianAbsErrorMinutes, 7); // |2|,|4|,|10|,|15| -> (4 + 10) / 2
    assert.equal(s.meanAbsErrorMinutes, 7.75); // 31 / 4
    assert.equal(s.meanErrorMinutes, 2.75); // 11 / 4
    assert.equal(s.p80Coverage, 0.75);
    assert.equal(s.medianRatio, 1.15); // 0.5, 1.1, 1.2, 2.5
  });

  it("returns nulls when nothing has an actual yet", () => {
    assert.deepEqual(estimateStats([{ p50Minutes: 10, p80Minutes: 15, actualActiveMinutes: null }]), {
      count: 1,
      withActual: 0,
      medianAbsErrorMinutes: null,
      meanAbsErrorMinutes: null,
      meanErrorMinutes: null,
      p80Coverage: null,
      medianRatio: null,
    });
    assert.equal(estimateStats([]).count, 0);
  });

  it("computes per-estimate error fields", () => {
    assert.deepEqual(estimateError(30, 45, 42.5), { errorMinutes: 12.5, absErrorMinutes: 12.5, withinP80: true });
    assert.deepEqual(estimateError(30, 45, 20), { errorMinutes: -10, absErrorMinutes: 10, withinP80: true });
    assert.deepEqual(estimateError(30, 45, 46), { errorMinutes: 16, absErrorMinutes: 16, withinP80: false });
  });
});

describe("brief hash and label", () => {
  it("hashes the trimmed brief", () => {
    assert.equal(briefHash("  Fix it\n"), briefHash("Fix it"));
    assert.match(briefHash("Fix it"), /^[0-9a-f]{64}$/);
    assert.notEqual(briefHash("Fix it"), briefHash("Fix it!"));
  });

  it("collapses whitespace to one line and truncates to about 80 characters", () => {
    const label = briefLabel(`Rebuild   the claim\nscreen\t\twith ${"many words ".repeat(20)}`);
    assert.ok(!label.includes("\n"));
    assert.ok(!label.includes("  "));
    assert.ok(label.startsWith("Rebuild the claim screen with many words"));
    assert.ok(label.length <= 81);
    assert.equal(briefLabel("Fix the typo"), "Fix the typo");
  });

  it("redacts secret-looking strings", () => {
    // Synthetic values only.
    const hex = "0123456789abcdef0123456789abcdef";
    const b64 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVld4eXo0NTY3";
    const cases = [
      `use key sk-test0000000000000000aaaa now`,
      `token ghp_${"A1b2C3d4".repeat(4)} here`,
      `curl -H "Authorization: Bearer abc.def.ghi" x`,
      `login with password=hunter2-fake`,
      `commit ${hex} broke it`,
      `blob ${b64} attached`,
    ];
    for (const text of cases) {
      const out = redactSecrets(text);
      assert.match(out, /\[redacted\]/, text);
    }
    assert.ok(!redactSecrets(cases[0] ?? "").includes("sk-test"));
    assert.ok(!redactSecrets(cases[2] ?? "").includes("abc.def.ghi"));
    assert.ok(!redactSecrets(cases[3] ?? "").includes("hunter2"));
    assert.ok(!redactSecrets(cases[4] ?? "").includes(hex));
    assert.ok(!redactSecrets(cases[5] ?? "").includes(b64));
    // Ordinary text, paths and repo names survive.
    const plain = "Refactor packages/server/src/manager.ts for github.com/BentoLabs-ai/tago-demo";
    assert.equal(redactSecrets(plain), plain);
    assert.equal(briefLabel(`Deploy with password=${"x".repeat(10)} please`), "Deploy with password=[redacted] please");
  });
});

/** 36 samples over six weeks: a mix of small fixes, medium features and large rebuilds, two repos and two agents. */
export function fixtureSamples(): TaskSample[] {
  const kinds: Array<[string, number]> = [
    ["Fix the typo in the {s} header copy", 4],
    ["Remove the Simulated badge from the {s} page", 7],
    ["Rename the {s} button and fix its alignment", 6],
    ["Fix flaky unit test in the {s} worker", 12],
    ["Add API endpoint and migration for {s} notes, with unit tests", 28],
    ["Wire the {s} form to the backend and show validation errors", 22],
    ["Add a filter dropdown and pagination to the {s} table", 25],
    ["Build a new {s} dashboard with charts, delete charts from chat, Playwright e2e", 58],
    ["Rebuild the {s} screen as a chat thread with avatars and side panel, e2e for every flow", 75],
    ["Redesign the {s} onboarding: new flow, widget cards, real logos, screenshots", 64],
    ["Refactor the {s} service into modules and update the tests", 40],
    ["Migrate the {s} store to the new database schema with a backfill script", 50],
  ];
  const screens = ["claims", "billing", "settings"];
  const out: TaskSample[] = [];
  for (let i = 0; i < 36; i += 1) {
    const [template, base] = kinds[(i * 7) % kinds.length] ?? ["Fix {s}", 5];
    const screen = screens[i % screens.length] ?? "home";
    // Deterministic noise around the base duration.
    const factor = 0.7 + (((i * 37) % 11) / 10) * 0.6;
    const minutes = Math.round(base * factor * 10) / 10;
    out.push(
      sample(`f${String(i).padStart(2, "0")}`, template.replace("{s}", screen), minutes, i * 24 * 60 + (i % 5) * 17, {
        repo: i % 4 === 0 ? "acme/api" : "acme/web",
        agent: i % 3 === 0 ? "codex" : "claude",
        sessionId: `fs${Math.floor(i / 2)}`,
      }),
    );
  }
  return out;
}
