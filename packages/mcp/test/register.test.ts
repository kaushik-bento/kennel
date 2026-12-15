import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { KennelApi } from "@kennel/core";
import { registerKennelTools } from "../src/register.js";

/** A KennelApi that records the calls it receives. Only the estimate methods return anything useful. */
function fakeApi(calls: Array<[string, unknown[]]>): KennelApi {
  return new Proxy({} as KennelApi, {
    get(_target, prop: string) {
      return async (...args: unknown[]) => {
        calls.push([prop, args]);
        if (prop === "estimateTask") return { estimateId: "est_1", p50Minutes: 10 };
        if (prop === "estimateAccuracy") return { rows: [], summary: {} };
        if (prop === "linkEstimate") return { id: args[0] };
        if (prop === "sendPrompt") return { promptId: "p1", estimate: { estimateId: "est_auto", p50Minutes: 10, p80Minutes: 15, expectedFinishAt: "2026-01-01T00:10:00.000Z", k: 3, source: "auto" } };
        if (prop === "createSession") return { id: "s2", prompt: { promptId: "p2", estimate: null, estimateError: "estimator failed: boom" } };
        return {};
      };
    },
  });
}

async function connect(api: KennelApi): Promise<Client> {
  const server = new McpServer({ name: "kennel", version: "0.0.0" });
  registerKennelTools(server, api);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("estimate tools", () => {
  it("registers link_estimate and estimate_accuracy and passes estimate fields through", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const client = await connect(fakeApi(calls));
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      for (const name of ["estimate_task", "link_estimate", "estimate_accuracy", "send_prompt"]) assert.ok(names.includes(name), name);

      const est = await client.callTool({ name: "estimate_task", arguments: { brief: "Fix it", sessionId: "s1", promptId: "p1" } });
      assert.equal(est.isError, undefined);
      assert.deepEqual(calls.at(-1), ["estimateTask", [{ brief: "Fix it", sessionId: "s1", promptId: "p1" }]]);

      await client.callTool({ name: "link_estimate", arguments: { estimateId: "est_1", sessionId: "s1" } });
      assert.deepEqual(calls.at(-1), ["linkEstimate", ["est_1", { sessionId: "s1" }]]);

      await client.callTool({ name: "estimate_accuracy", arguments: { source: "live", limit: 5, linked: true } });
      assert.deepEqual(calls.at(-1), ["estimateAccuracy", [{ source: "live", limit: 5, linked: true }]]);

      await client.callTool({ name: "send_prompt", arguments: { sessionId: "s1", text: "go", mode: "queue", estimateId: "est_1" } });
      assert.deepEqual(calls.at(-1), ["sendPrompt", ["s1", { text: "go", mode: "queue", estimateId: "est_1" }]]);
    } finally {
      await client.close();
    }
  });

  it("passes initialPrompt through create_session and returns the automatic estimate", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const client = await connect(fakeApi(calls));
    try {
      const sent = await client.callTool({ name: "send_prompt", arguments: { sessionId: "s1", text: "go", mode: "queue" } });
      assert.deepEqual(calls.at(-1), ["sendPrompt", ["s1", { text: "go", mode: "queue" }]]);
      const body = JSON.parse((sent.content as Array<{ text: string }>)[0]!.text);
      assert.equal(body.estimate.estimateId, "est_auto");

      const created = await client.callTool({
        name: "create_session",
        arguments: { repo: "/r", baseBranch: "main", agent: "echo", initialPrompt: "Fix it" },
      });
      assert.deepEqual(calls.at(-1), ["createSession", [{ repo: "/r", baseBranch: "main", agent: "echo", initialPrompt: "Fix it" }]]);
      const session = JSON.parse((created.content as Array<{ text: string }>)[0]!.text);
      assert.equal(session.prompt.estimate, null);
      assert.equal(session.prompt.estimateError, "estimator failed: boom");

      const tools = (await client.listTools()).tools;
      assert.match(tools.find((tool) => tool.name === "send_prompt")!.description!, /time estimate/);
    } finally {
      await client.close();
    }
  });
});
