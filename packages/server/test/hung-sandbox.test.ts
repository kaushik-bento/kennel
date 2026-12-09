import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { AgentEvent, AgentStartOptions, RunningAgent } from "../src/adapters/types.js";
import { Actor } from "../src/actor.js";
import type { KennelConfig } from "../src/config.js";
import { KennelDb } from "../src/db.js";
import { SessionManager } from "../src/manager.js";
import type { AgentConnection, SandboxBackend } from "../src/sandbox/index.js";
import { TimeoutError } from "../src/timeout.js";
import { startApp, waitFor } from "./helpers.js";

const never = <T>() => new Promise<T>(() => undefined);
const quiet = () => undefined;

/**
 * A sandbox backend whose behaviour depends on the repo: sessions on
 * `hung-repo` accept the agent start and then never answer deliver, interrupt,
 * finish, close, or release. `quiet-repo` accepts prompts and emits nothing
 * (the test drives its events). Every other repo behaves like a fast agent.
 */
function fakeBackend(): { backend: SandboxBackend; emitters: Map<string, (event: AgentEvent) => void>; started: string[] } {
  const emitters = new Map<string, (event: AgentEvent) => void>();
  const started: string[] = [];
  const backend: SandboxBackend = {
    kind: "modal",
    async provision(input) {
      return { worktreePath: `/tmp/fake/${input.sessionId}`, sourcePath: "/tmp/fake/src", sandboxId: null, volumeName: `vol-${input.sessionId}` };
    },
    async acquire(session): Promise<AgentConnection> {
      const hung = session.repo === "hung-repo";
      const quietAgent = session.repo === "quiet-repo";
      return {
        sandboxId: `sb-${session.id}`,
        async startAgent(options: AgentStartOptions): Promise<RunningAgent> {
          started.push(session.id);
          emitters.set(session.id, options.onEvent);
          options.onNativeId(`native-${session.id}`);
          return {
            nativeId: `native-${session.id}`,
            deliver: async (text) => {
              if (hung) return never();
              if (quietAgent) return;
              setTimeout(() => {
                options.onEvent({ type: "message_delta", data: { text: `echo ${text}` } });
                options.onEvent({ type: "tool_call", data: { toolUseId: "t1", name: "echo", input: {} } });
                options.onEvent({ type: "tool_result", data: { toolUseId: "t1", name: "echo", output: "ok" } });
                options.onEvent({ type: "turn_completed", data: { status: "completed", result: `echo:${text}` } });
              }, 5);
            },
            steer: async () => (hung ? never() : undefined),
            interrupt: async () => (hung ? never() : undefined),
            close: async () => (hung ? never() : undefined),
          };
        },
        release: async () => (hung ? never() : undefined),
      };
    },
    async finish(session) {
      if (session.repo === "hung-repo") return never();
      return { committed: true, commit: "abc123", pushed: true, prUrl: null, prError: null };
    },
    async destroy() {
      return undefined;
    },
  };
  return { backend, emitters, started };
}

function testConfig(dataDir: string, overrides: Partial<KennelConfig> = {}): KennelConfig {
  return {
    token: "t",
    host: "127.0.0.1",
    port: 0,
    dataDir,
    maxConcurrent: 4,
    codexBin: "codex",
    echoDelayMs: 5,
    backend: "modal",
    sandboxIdleMs: 60_000,
    sandboxBusyMaxMs: 0,
    modalExtraSecrets: [],
    modalApp: "kennel-test",
    modalImage: "kennel-agent",
    modalSecret: "kennel-agent",
    modalSandboxTimeoutMs: 60_000,
    triageMode: "off",
    triageModel: "grok-4.3",
    envAutobuild: false,
    rpcTimeoutMs: 400,
    rpcSlowTimeoutMs: 400,
    modalTimeoutMs: 50,
    actionTimeoutMs: 5_000,
    ...overrides,
  };
}

function openManager(overrides: Partial<KennelConfig> = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "kennel-hung-"));
  const db = KennelDb.open(path.join(dataDir, "kennel.sqlite"));
  const fake = fakeBackend();
  const manager = new SessionManager(db, fake.backend, testConfig(dataDir, overrides));
  return {
    db,
    manager,
    ...fake,
    actor: (manager as unknown as { actor: Actor }).actor,
    async close() {
      await manager.shutdown();
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function eventTypes(db: KennelDb, id: string): string[] {
  return db.eventsAfter(id, 0, 500, { includeRaw: false }).map((event) => event.type);
}

describe("hung sandbox isolation", () => {
  const cleanup: Array<() => Promise<void>> = [];
  after(async () => {
    for (const fn of cleanup) await fn();
  });

  it("fails the hung session after the timeout while another session runs a full cycle", async () => {
    const env = openManager();
    cleanup.push(env.close);
    const { manager, db } = env;

    const hung = await manager.createSession({ repo: "hung-repo", baseBranch: "main", agent: "claude" });
    const sent = await manager.sendPrompt(hung.id, { text: "this never gets an answer", mode: "queue" });
    assert.equal(sent.state, "running");
    await waitFor(async () => env.started.includes(hung.id));
    const hungAt = Date.now();

    // While the hung deliver is outstanding, a second session works end to end.
    const ok = await manager.createSession({ repo: "ok-repo", baseBranch: "main", agent: "claude" });
    const okSent = await manager.sendPrompt(ok.id, { text: "hello", mode: "queue" });
    assert.equal(okSent.delivery, "started");
    await waitFor(async () => (await manager.getSession(ok.id)).state === "idle");
    const okEvents = await manager.getEvents(ok.id, { after: 0 });
    const types: string[] = okEvents.events.map((event) => event.type);
    for (const type of ["message_delta", "tool_call", "tool_result", "turn_completed"]) assert.ok(types.includes(type), `missing ${type}`);
    const finished = await manager.finishSession(ok.id, { commitMessage: "ship", openPr: false });
    assert.equal(finished.committed, true);
    assert.ok(Date.now() - hungAt < 400, "second session waited for the hung one");
    assert.equal((await manager.getSession(hung.id)).state, "running");

    // Interrupt on the hung sandbox is bounded too and does not block the other session.
    const interrupted = manager.interrupt(hung.id).then(
      () => null,
      (err: unknown) => err,
    );

    await waitFor(async () => (await manager.getSession(hung.id)).state === "error", 3000);
    const failed = await manager.getSession(hung.id);
    assert.match(failed.error ?? "", /sandbox (deliver|interrupt) for .* timed out after 400ms/);
    assert.equal(failed.sandboxId, null);
    const hungTypes = eventTypes(db, hung.id);
    assert.ok(hungTypes.includes("error"));
    assert.ok(hungTypes.includes("turn_completed"));
    const interruptErr = await interrupted;
    assert.ok(interruptErr instanceof TimeoutError, String(interruptErr));

    // The hung session's finish times out instead of hanging.
    await assert.rejects(manager.finishSession(hung.id, { commitMessage: "x", openPr: false }), /sandbox finish for .* timed out/);

    // The ok session still takes prompts after all of that.
    await manager.sendPrompt(ok.id, { text: "again", mode: "queue" });
    await waitFor(async () => db.eventsAfter(ok.id, 0, 500, { includeRaw: false }).filter((event) => event.type === "turn_completed").length === 2);
    assert.equal(manager.queueHealth().ok, true);
  });

  it("persists agent events while the actor is blocked, in order", async () => {
    const env = openManager({ actionTimeoutMs: 10_000 });
    cleanup.push(env.close);
    const { manager, db, actor } = env;
    const session = await manager.createSession({ repo: "quiet-repo", baseBranch: "main", agent: "claude" });
    await manager.sendPrompt(session.id, { text: "work", mode: "queue" });
    await waitFor(async () => env.emitters.has(session.id));
    const emit = env.emitters.get(session.id)!;

    let unblock: () => void = () => undefined;
    const blocker = actor.run(() => new Promise<void>((resolve) => (unblock = resolve)), "test:blocker");
    await waitFor(async () => actor.stats().runningAction === "test:blocker");

    emit({ type: "message_delta", data: { text: "one" } });
    emit({ type: "tool_call", data: { toolUseId: "a", name: "Bash", input: {} } });
    emit({ type: "tool_result", data: { toolUseId: "a", name: "Bash", output: "fine" } });
    emit({ type: "message_delta", data: { text: "two" } });
    // Persisted immediately, without waiting for the actor.
    const texts = () => db.eventsAfter(session.id, 0, 500, { includeRaw: false }).filter((event) => event.type === "message_delta").map((event) => event.data.text);
    assert.deepEqual(texts(), ["one", "two"]);

    // turn_completed needs the actor; output after it waits behind it so order is kept.
    emit({ type: "turn_completed", data: { status: "completed" } });
    emit({ type: "message_delta", data: { text: "three" } });
    assert.deepEqual(texts(), ["one", "two"]);
    assert.equal((await manager.getSession(session.id)).state, "running");

    unblock();
    await blocker;
    await waitFor(async () => texts().length === 3);
    const tail = eventTypes(db, session.id).filter((type) => type === "turn_completed" || type === "message_delta");
    assert.deepEqual(tail.slice(-4), ["message_delta", "message_delta", "turn_completed", "message_delta"]);
    assert.deepEqual(texts(), ["one", "two", "three"]);
    // Output after the turn ended is an agent-started turn, handled after turn_completed as before.
    const statuses = db.eventsAfter(session.id, 0, 500, { includeRaw: false }).filter((event) => event.type === "status").map((event) => event.data);
    assert.equal(statuses.at(-1)?.autonomous, true);
    assert.equal((await manager.getSession(session.id)).state, "running");
  });
});

describe("actor watchdog", () => {
  it("fails a task that never settles, runs the next one, and ignores the late result", async () => {
    const lines: string[] = [];
    const actor = new Actor({ actionTimeoutMs: 50, log: (line) => lines.push(line) });
    let finishLate: (value: string) => void = () => undefined;
    let failLate: (err: Error) => void = () => undefined;
    const stuck = actor.run(() => new Promise<string>((resolve) => (finishLate = resolve)), "sendPrompt:s1");
    const stuckReject = actor.run(() => new Promise<string>((_, reject) => (failLate = reject)), "interrupt:s2");
    const next = actor.run(() => "ran", "stop:s3");

    await assert.rejects(stuck, /actor action 'sendPrompt:s1' timed out after 50ms/);
    await assert.rejects(stuckReject, /timed out after 50ms/);
    assert.equal(await next, "ran");
    assert.ok(lines.includes("[kennel] actor action 'sendPrompt:s1' exceeded 50ms, failing it"));
    assert.ok(lines.some((line) => /^\[kennel\] action end sendPrompt:s1 \d+ms timeout$/.test(line)));
    assert.ok(lines.some((line) => /^\[kennel\] action end stop:s3 \d+ms ok$/.test(line)));
    assert.ok(lines.includes("[kennel] action start stop:s3"));

    // Late settlement is swallowed: no unhandled rejection, no second log line, nothing re-run.
    const before = lines.length;
    finishLate("late");
    failLate(new Error("late failure"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lines.length, before);
    assert.equal(await actor.run(() => 42, "after"), 42);
    assert.deepEqual(actor.stats().depth, 0);
  });

  it("reports the running action and queue age", async () => {
    const actor = new Actor({ actionTimeoutMs: 5_000, log: quiet });
    let release: () => void = () => undefined;
    const blocker = actor.run(() => new Promise<void>((resolve) => (release = resolve)), "finishSession:abc");
    const queued = actor.run(() => undefined, "sendPrompt:def");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stats = actor.stats();
    assert.equal(stats.runningAction, "finishSession:abc");
    assert.equal(stats.depth, 1);
    assert.ok(stats.runningForMs >= 25);
    assert.ok(stats.oldestQueuedMs >= 25);
    release();
    await Promise.all([blocker, queued]);
    assert.deepEqual(actor.stats(), { depth: 0, runningAction: null, runningForMs: 0, oldestQueuedMs: 0 });
  });

  it("propagates errors of a task without failing the queue", async () => {
    const actor = new Actor({ log: quiet });
    await assert.rejects(actor.run(() => {
      throw new Error("boom");
    }, "bad"), /boom/);
    assert.equal(await actor.run(() => "fine", "good"), "fine");
  });
});

describe("health", () => {
  it("returns 503 with queue info while an action is stuck and 200 when healthy", async () => {
    const app = await startApp({ actionTimeoutMs: 10_000, healthMaxAgeMs: 100 });
    try {
      const healthy = await app.api("GET", "/health");
      assert.equal(healthy.status, 200);
      assert.deepEqual(healthy.body, { ok: true, service: "kennel", queue: { depth: 0, runningAction: null, runningForMs: 0, oldestQueuedMs: 0 } });

      const actor = (app.app.manager as unknown as { actor: Actor }).actor;
      let release: () => void = () => undefined;
      const stuck = actor.run(() => new Promise<void>((resolve) => (release = resolve)), "sendPrompt:stuck1");
      const waiting = actor.run(() => undefined, "interrupt:stuck2");
      await new Promise((resolve) => setTimeout(resolve, 150));
      const down = await app.api("GET", "/health");
      assert.equal(down.status, 503);
      assert.equal(down.body.ok, false);
      assert.equal(down.body.queue.runningAction, "sendPrompt:stuck1");
      assert.equal(down.body.queue.depth, 1);
      assert.ok(down.body.queue.runningForMs >= 100);
      assert.ok(down.body.queue.oldestQueuedMs >= 100);
      // Reads still answer while the actor is jammed.
      assert.equal((await app.api("GET", "/sessions")).status, 200);

      release();
      await Promise.all([stuck, waiting]);
      const back = await app.api("GET", "/health");
      assert.equal(back.status, 200);
      assert.equal(back.body.ok, true);
    } finally {
      await app.stop();
    }
  });
});
