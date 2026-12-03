import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAdapter, type ClaudeQuery, type ClaudeSdk } from "../src/adapters/claude.js";
import type { AgentStartOptions, RunningAgent } from "../src/adapters/types.js";
import { startApp, waitFor, type RunningApp } from "./helpers.js";

function hangingClaudeSdk(waitForCrash?: Promise<void>): ClaudeSdk {
  return {
    query({ prompt }) {
      const messages: SDKUserMessage[] = [];
      const waiter: { wake: (() => void) | null } = { wake: null };
      let closed = false;
      void (async () => {
        for await (const msg of prompt) {
          messages.push(msg);
          waiter.wake?.();
          waiter.wake = null;
        }
      })();
      const iterator: ClaudeQuery = {
        async interrupt() {
          return undefined;
        },
        async return() {
          closed = true;
          waiter.wake?.();
          waiter.wake = null;
        },
        async *[Symbol.asyncIterator]() {
          yield { type: "system", subtype: "init", session_id: "sess_starve" };
          while (messages.length === 0 && !closed) {
            await new Promise<void>((resolve) => {
              waiter.wake = resolve;
            });
          }
          if (closed) return;
          if (waitForCrash) {
            await waitForCrash;
            if (!closed) throw new Error("simulated claude crash");
            return;
          }
          while (!closed) {
            await new Promise<void>((resolve) => {
              waiter.wake = resolve;
            });
          }
        },
      };
      return iterator;
    },
  };
}

describe("session queue starvation", () => {
  const apps: RunningApp[] = [];

  after(async () => {
    await Promise.all(apps.map((app) => app.stop().catch(() => undefined)));
  });

  it("pumps queued sessions when a running session is closed", async () => {
    const app = await startApp({
      maxConcurrent: 1,
      echoDelayMs: 20,
      adapters: { claude: new ClaudeAdapter(hangingClaudeSdk()) },
    });
    apps.push(app);

    const a = await app.api("POST", "/sessions", { agent: "claude", repo: app.repo, baseBranch: "main" });
    const b = await app.api("POST", "/sessions", { agent: "echo", repo: app.repo, baseBranch: "main" });

    await app.api("POST", `/sessions/${a.body.id}/prompts`, { text: "hold slot", mode: "queue" });
    await waitFor(async () => (await app.api("GET", `/sessions/${a.body.id}`)).body.state === "running");

    const queued = await app.api("POST", `/sessions/${b.body.id}/prompts`, { text: "waiting work", mode: "queue" });
    assert.equal(queued.body.delivery, "queued");
    assert.equal(queued.body.state, "queued");

    const del = await app.api("DELETE", `/sessions/${a.body.id}`);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);

    await waitFor(async () => (await app.api("GET", `/sessions/${b.body.id}`)).body.state === "idle", 2500);
    const bEvents = await app.api("GET", `/sessions/${b.body.id}/events`, undefined, { Accept: "application/json" });
    assert.ok(bEvents.body.events.some((e: { type: string }) => e.type === "turn_completed"));
  });

  it("pumps queued sessions when a running session crashes with processExited", async () => {
    let triggerCrash!: () => void;
    const crashReady = new Promise<void>((resolve) => {
      triggerCrash = resolve;
    });
    const app = await startApp({
      maxConcurrent: 1,
      echoDelayMs: 20,
      adapters: { claude: new ClaudeAdapter(hangingClaudeSdk(crashReady)) },
    });
    apps.push(app);

    const a = await app.api("POST", "/sessions", { agent: "claude", repo: app.repo, baseBranch: "main" });
    const b = await app.api("POST", "/sessions", { agent: "echo", repo: app.repo, baseBranch: "main" });

    await app.api("POST", `/sessions/${a.body.id}/prompts`, { text: "crash", mode: "queue" });
    const queued = await app.api("POST", `/sessions/${b.body.id}/prompts`, { text: "next up", mode: "queue" });
    assert.equal(queued.body.delivery, "queued");
    assert.equal(queued.body.state, "queued");

    triggerCrash();

    await waitFor(async () => (await app.api("GET", `/sessions/${a.body.id}`)).body.state === "error", 2500);
    await waitFor(async () => (await app.api("GET", `/sessions/${b.body.id}`)).body.state === "idle", 2500);
  });

  it("pumps queued sessions when deliver() throws on a running session's next prompt", async () => {
    let releaseTurn1: (() => void) | null = null;
    let callCount = 0;
    const flakyClaude = new ClaudeAdapter();
    flakyClaude.start = async (options: AgentStartOptions): Promise<RunningAgent> => ({
      nativeId: options.nativeId,
      async deliver() {
        callCount += 1;
        if (callCount === 1) {
          releaseTurn1 = () => options.onEvent({ type: "turn_completed", data: { status: "completed" } });
          return;
        }
        throw new Error("deliver boom on turn 2");
      },
      async steer() {
        return undefined;
      },
      async interrupt() {
        return undefined;
      },
      async close() {
        return undefined;
      },
    });

    const app = await startApp({
      maxConcurrent: 1,
      echoDelayMs: 20,
      sandboxIdleMs: 5000,
      adapters: { claude: flakyClaude },
    });
    apps.push(app);

    const a = await app.api("POST", "/sessions", { agent: "claude", repo: app.repo, baseBranch: "main" });
    const b = await app.api("POST", "/sessions", { agent: "echo", repo: app.repo, baseBranch: "main" });

    await app.api("POST", `/sessions/${a.body.id}/prompts`, { text: "turn 1", mode: "queue" });
    await app.api("POST", `/sessions/${a.body.id}/prompts`, { text: "turn 2 fails deliver", mode: "queue" });
    const queuedB = await app.api("POST", `/sessions/${b.body.id}/prompts`, { text: "queued session b", mode: "queue" });
    assert.equal(queuedB.body.delivery, "queued");
    assert.equal(queuedB.body.state, "queued");

    await waitFor(async () => Boolean(releaseTurn1), 2500);
    releaseTurn1!();

    await waitFor(async () => (await app.api("GET", `/sessions/${a.body.id}`)).body.state === "error", 2500);
    await waitFor(async () => (await app.api("GET", `/sessions/${b.body.id}`)).body.state === "idle", 2500);
  });
});
