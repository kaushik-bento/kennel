import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { startApp, waitFor, type RunningApp } from "./helpers.js";

describe("estimator api", () => {
  let app: RunningApp;
  after(async () => {
    await app?.stop();
  });

  it("serves GET /history and POST /estimate from the session log", async () => {
    app = await startApp({ maxConcurrent: 1, echoDelayMs: 10 });
    const created = await app.api("POST", "/sessions", { repo: app.repo, baseBranch: "main", agent: "echo" });
    const id = created.body.id as string;
    await app.api("POST", `/sessions/${id}/prompts`, { text: "Fix the header typo", mode: "queue" });
    await waitFor(async () => (await app.api("GET", `/sessions/${id}`)).body.state === "idle");

    const history = await app.api("GET", "/history");
    assert.equal(history.status, 200);
    assert.deepEqual(history.body.samples, []);
    // Echo turns finish in milliseconds, so they are dropped as too short to learn from.
    assert.ok(history.body.excluded.some((e: { sessionId: string; reason: string }) => e.sessionId === id && e.reason === "too_short"));

    const estimate = await app.api("POST", "/estimate", { brief: "Rebuild the claim screen with a side panel", agent: "claude" });
    assert.equal(estimate.status, 200);
    assert.equal(estimate.body.historySize, 0);
    assert.equal(estimate.body.p50Minutes, 30);
    assert.ok(estimate.body.complexity.score > 0);
    assert.ok(Array.isArray(estimate.body.complexity.breakdown));
    const again = await app.api("POST", "/estimate", { brief: "Rebuild the claim screen with a side panel", agent: "claude" });
    // Same answer; only the estimate-log id differs.
    const { estimateId: firstId, ...first } = estimate.body;
    const { estimateId: secondId, ...second } = again.body;
    assert.deepEqual(second, first);
    assert.notEqual(firstId, secondId);

    assert.equal((await app.api("POST", "/estimate", {})).status, 400);
    assert.equal((await app.api("POST", "/estimate", { brief: "x", agent: "gpt" })).status, 400);
    assert.equal((await app.api("GET", "/history?limit=0")).status, 400);
  });
});
