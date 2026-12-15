import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerKennelTools } from "kennel-mcp/register";
import { startApp, waitFor, type RunningApp } from "./helpers.js";

/** The send_prompt / create_session tools driven against the real session manager. */
async function connect(app: RunningApp): Promise<Client> {
  const server = new McpServer({ name: "kennel", version: "0.0.0" });
  registerKennelTools(server, app.app.manager);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
  assert.equal(result.isError, undefined, text);
  return JSON.parse(text);
}

async function idle(app: RunningApp, id: string): Promise<void> {
  await waitFor(async () => {
    const s = (await app.api("GET", `/sessions/${id}`)).body;
    return s.state === "idle" && s.queueDepth === 0;
  });
}

async function liveRows(app: RunningApp): Promise<any[]> {
  return (await app.api("GET", "/estimates?source=live")).body.rows;
}

/** Make the estimator throw, as a corrupt history would. Returns a restore function. */
function breakEstimator(app: RunningApp): () => void {
  const manager = app.app.manager as any;
  const original = manager.history;
  manager.historyCache = null;
  manager.history = () => {
    throw new Error("history unavailable");
  };
  return () => {
    manager.history = original;
  };
}

function assertEstimate(estimate: any, sentBefore: number, sentAfter: number): void {
  assert.match(estimate.estimateId, /^est_[0-9a-f]+$/);
  assert.equal(typeof estimate.p50Minutes, "number");
  assert.ok(estimate.p80Minutes >= estimate.p50Minutes);
  assert.equal(typeof estimate.k, "number");
  const finish = Date.parse(estimate.expectedFinishAt);
  assert.equal(new Date(finish).toISOString(), estimate.expectedFinishAt);
  assert.ok(finish >= sentBefore + estimate.p50Minutes * 60_000 && finish <= sentAfter + estimate.p50Minutes * 60_000);
}

describe("automatic estimates", () => {
  let app: RunningApp;
  let client: Client;
  before(async () => {
    app = await startApp({ echoDelayMs: 10, estimateMinActiveMinutes: 0 });
    client = await connect(app);
  });
  after(async () => {
    await client?.close();
    await app?.stop();
  });
  let sessionId: string;
  beforeEach(async () => {
    sessionId = (await call(client, "create_session", { repo: app.repo, baseBranch: "main", agent: "echo" })).id;
  });

  it("send_prompt returns an estimate linked to the prompt", async () => {
    const before = Date.now();
    const sent = await call(client, "send_prompt", { sessionId, text: "Fix the header typo", mode: "queue" });
    const afterSend = Date.now();
    assert.equal(sent.estimateError, undefined);
    assertEstimate(sent.estimate, before, afterSend);
    assert.equal(sent.estimate.source, "auto");

    const row = (await liveRows(app)).find((r) => r.id === sent.estimate.estimateId);
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.promptId, sent.promptId);
    assert.ok(row.linkedAt);
    assert.equal(row.p50Minutes, sent.estimate.p50Minutes);
    assert.equal(row.agent, "echo");
    assert.equal(row.comparables.length, sent.estimate.k);

    // Same logic as estimate_task: the same brief, repo and agent give the same numbers.
    const manual = await call(client, "estimate_task", { brief: "Fix the header typo", repo: app.repo, agent: "echo" });
    assert.equal(manual.p50Minutes, sent.estimate.p50Minutes);
    assert.equal(manual.p80Minutes, sent.estimate.p80Minutes);

    await idle(app, sessionId);
    const done = (await liveRows(app)).find((r) => r.id === sent.estimate.estimateId);
    assert.equal(done.actualStatus, "completed");
  });

  it("send_prompt with a manual estimateId links it once and makes no second estimate", async () => {
    const est = await call(client, "estimate_task", { brief: "Rename the save button" });
    const count = (await liveRows(app)).length;
    const sent = await call(client, "send_prompt", { sessionId, text: "Rename the save button", mode: "queue", estimateId: est.estimateId });
    assert.equal(sent.estimate.estimateId, est.estimateId);
    assert.equal(sent.estimate.source, "manual");
    assert.equal(sent.estimate.p50Minutes, est.p50Minutes);
    const rows = await liveRows(app);
    assert.equal(rows.length, count);
    assert.equal(rows.filter((r) => r.promptId === sent.promptId).length, 1);
    assert.equal(rows.find((r) => r.id === est.estimateId).promptId, sent.promptId);

    // An estimate_task linked to the session ahead of time is used for the next prompt, not duplicated.
    await idle(app, sessionId);
    const pending = await call(client, "estimate_task", { brief: "Rename the cancel button", sessionId });
    const next = await call(client, "send_prompt", { sessionId, text: "Rename the cancel button", mode: "queue" });
    assert.equal(next.estimate.estimateId, pending.estimateId);
    assert.equal(next.estimate.source, "manual");
    assert.equal((await liveRows(app)).length, count + 1);

    // The one after that gets its own automatic estimate again.
    await idle(app, sessionId);
    const third = await call(client, "send_prompt", { sessionId, text: "Rename the ok button", mode: "queue" });
    assert.equal(third.estimate.source, "auto");
    assert.equal((await liveRows(app)).length, count + 2);
    await idle(app, sessionId);
  });

  it("send_prompt still sends when the estimator fails", async () => {
    const count = (await liveRows(app)).length;
    const restore = breakEstimator(app);
    let sent: any;
    try {
      sent = await call(client, "send_prompt", { sessionId, text: "Fix the footer typo", mode: "queue" });
    } finally {
      restore();
    }
    assert.equal(sent.estimate, null);
    assert.match(sent.estimateError, /estimator failed: history unavailable/);
    assert.ok(sent.promptId);
    assert.ok(["started", "queued"].includes(sent.delivery));
    await idle(app, sessionId);
    assert.equal((await liveRows(app)).length, count);
  });

  it("create_session with initialPrompt queues it and returns its estimate", async () => {
    const before = Date.now();
    const created = await call(client, "create_session", { repo: app.repo, baseBranch: "main", agent: "echo", initialPrompt: "Fix the nav typo" });
    const afterCreate = Date.now();
    assert.ok(created.id);
    assert.ok(created.prompt.promptId);
    assert.equal(created.promptError, undefined);
    assertEstimate(created.prompt.estimate, before, afterCreate);
    assert.equal(created.prompt.estimate.source, "auto");
    const row = (await liveRows(app)).find((r) => r.id === created.prompt.estimate.estimateId);
    assert.equal(row.sessionId, created.id);
    assert.equal(row.promptId, created.prompt.promptId);
    await idle(app, created.id);
  });

  it("create_session with initialPrompt still creates and queues when the estimator fails", async () => {
    const restore = breakEstimator(app);
    let created: any;
    try {
      created = await call(client, "create_session", { repo: app.repo, baseBranch: "main", agent: "echo", initialPrompt: "Fix the nav typo" });
    } finally {
      restore();
    }
    assert.ok(created.id);
    assert.ok(created.prompt.promptId);
    assert.equal(created.prompt.estimate, null);
    assert.match(created.prompt.estimateError, /estimator failed/);
    await idle(app, created.id);
    const page = await app.app.manager.getEvents(created.id, {});
    assert.ok(page.events.some((event) => event.type === "turn_completed"));
  });

  it("create_session without initialPrompt sends nothing", async () => {
    const created = await call(client, "create_session", { repo: app.repo, baseBranch: "main", agent: "echo" });
    assert.equal(created.prompt, undefined);
    assert.equal(created.state, "idle");
  });
});
